import { getDb } from "@xprtlink/shared/db/getClient.js";
import { deleteS3Object } from "@xprtlink/shared/utils/s3.js";
import { logger } from "@xprtlink/shared/lib/logger.js";

const log = logger.child({ module: "account-purge" });

// Uploads that identify a person. Chat/quote attachments stay: they are part of
// messages the other party keeps (see the Privacy Policy, "Data Retention").
const PERSONAL_MEDIA = ["avatar", "verification_doc", "banner", "support_attachment"];

/**
 * De-identify accounts that were deleted more than `days` ago.
 *
 * Rows are NEVER deleted from users / customer_profiles / expert_profiles: payouts,
 * ledger, reviews, messages and consultations cascade or restrict from them and
 * must be kept. We blank identifying fields in place and delete credentials,
 * tokens, saved data and personal uploads instead.
 *
 * Everything is selected and updated by user id, never by email or phone: a
 * deleted address can be registered again by someone else.
 *
 * Logs carry ids and counts only, no personal data.
 */
export async function purgeDeletedAccounts({ days = 30, limit = 100, dryRun = true, now = new Date(), deleteFile = deleteS3Object } = {}) {
  const db = getDb();
  const cutoff = new Date(now.getTime() - days * 86_400_000);
  const users = await db.user.findMany({
    where: { status: "deleted", purgedAt: null, deletedAt: { lte: cutoff } },
    select: {
      id: true,
      email: true,
      phone: true,
      deletedAt: true,
      customerProfile: { select: { id: true } },
      expertProfile: { select: { id: true } },
    },
    orderBy: { deletedAt: "asc" },
    take: limit,
  });

  const result = { dryRun, cutoff: cutoff.toISOString(), eligible: users.length, purged: 0, failed: 0, filesDeleted: 0, filesFailed: 0 };
  if (dryRun) return result;

  for (const user of users) {
    try {
      const files = await purgeOne(db, user, now, deleteFile);
      result.purged += 1;
      result.filesDeleted += files.deleted;
      result.filesFailed += files.failed;
    } catch (err) {
      result.failed += 1;
      log.error({ userId: user.id, err: err.message }, "purge failed; will retry next run");
    }
  }
  return result;
}

async function purgeOne(db, user, now, deleteFile) {
  const userId = user.id;
  const profileIds = [user.customerProfile?.id, user.expertProfile?.id].filter(Boolean);
  const customerId = user.customerProfile?.id;
  const expertId = user.expertProfile?.id;
  const anyProfile = profileIds.length ? profileIds : ["00000000-0000-0000-0000-000000000000"];

  const media = await db.mediaAsset.findMany({
    where: { ownerUserId: userId, purpose: { in: PERSONAL_MEDIA }, status: { not: "deleted" } },
    select: { id: true, storageKey: true },
  });

  await db.$transaction(async (tx) => {
    // Credentials, sessions, tokens, OTPs (also by the old destination: OtpChallenge.userId is SetNull).
    // Only challenges from before the deletion: a new owner of the same address may have one pending.
    const dest = [user.email && { email: user.email }, user.phone && { phone: user.phone }]
      .filter(Boolean)
      .map((d) => ({ ...d, userId: null, createdAt: { lte: user.deletedAt } }));
    await tx.refreshToken.deleteMany({ where: { userId } });
    await tx.authSession.deleteMany({ where: { userId } });
    await tx.otpChallenge.deleteMany({ where: { OR: [{ userId }, ...dest] } });
    await tx.deviceToken.deleteMany({ where: { userId } });
    await tx.notification.deleteMany({ where: { userId } });
    await tx.notificationPreference.deleteMany({ where: { userId } });

    // The account itself, in place.
    await tx.user.update({
      where: { id: userId },
      data: { email: null, phone: null, passwordHash: null, firebaseUid: null, emailVerifiedAt: null, phoneVerifiedAt: null, purgedAt: now },
    });
    if (customerId) {
      await tx.customerProfile.update({
        where: { id: customerId },
        data: { firstName: "Deleted", lastName: "User", avatarMediaId: null, passwordHash: null, preferences: {} },
      });
      await tx.customerSavedExpert.deleteMany({ where: { customerProfileId: customerId } });
      await tx.customerRecentlyViewed.deleteMany({ where: { customerProfileId: customerId } });
      await tx.paymentMethod.deleteMany({ where: { customerProfileId: customerId } });
      await tx.quoteRequest.updateMany({ where: { customerId }, data: { locationDetails: null, notes: null } });
    }
    if (expertId) {
      await tx.expertProfile.update({
        where: { id: expertId },
        data: {
          firstName: "Deleted", lastName: "User", headline: null, bio: null, title: null, businessName: null,
          languages: [], serviceAreas: [], otherCategory: null, avatarMediaId: null, passwordHash: null,
          availabilityStatus: "offline", searchEligible: false, isFeatured: false, featuredRank: null, featuredUntil: null,
        },
      });
      await tx.customerSavedExpert.deleteMany({ where: { expertProfileId: expertId } });
      await tx.customerRecentlyViewed.deleteMany({ where: { expertProfileId: expertId } });
      await tx.expertBanner.deleteMany({ where: { expertProfileId: expertId } });
      await tx.expertVerification.updateMany({ where: { expertProfileId: expertId }, data: { reviewNotes: null } });
    }

    // Free text the person wrote to support.
    await tx.supportTicket.deleteMany({ where: { userId } });
    await tx.platformIssue.deleteMany({ where: { userId } });
    await tx.supportMessage.updateMany({ where: { senderUserId: userId }, data: { body: "[removed]" } });

    // Spoken words of consultations they took part in (we say we do not keep call content).
    await tx.consultationTranscript.deleteMany({
      where: { consultation: { OR: [{ customerId: { in: anyProfile } }, { expertId: { in: anyProfile } }] } },
    });

    // Admin audit rows about this person carry email/phone/name in their payload; keep the event, drop the PII.
    await tx.$executeRaw`
      UPDATE admin_audit_logs
         SET payload = payload - 'email' - 'phone' - 'firstName' - 'lastName' - 'name' - 'fullName'
       WHERE entity_id = ANY(${[userId, ...profileIds]}::text[])`;
  });

  // Files last, after the commit. A file is marked deleted only once S3 confirms, so a failure retries
  // on the next run (the user row is already purged, so the retry is picked up below).
  return deleteFiles(db, userId, media, deleteFile);
}

/** Delete personal uploads still marked live for already-purged users, including leftovers from earlier failures. */
export async function retryPendingFiles({ limit = 200, deleteFile = deleteS3Object } = {}) {
  const db = getDb();
  const rows = await db.mediaAsset.findMany({
    where: { purpose: { in: PERSONAL_MEDIA }, status: { not: "deleted" }, owner: { purgedAt: { not: null } } },
    select: { id: true, storageKey: true, ownerUserId: true },
    take: limit,
  });
  return deleteFiles(db, null, rows, deleteFile);
}

async function deleteFiles(db, userId, media, deleteFile) {
  const out = { deleted: 0, failed: 0 };
  for (const m of media) {
    if (await deleteFile(m.storageKey)) {
      await db.mediaAsset.update({ where: { id: m.id }, data: { status: "deleted" } });
      out.deleted += 1;
    } else {
      out.failed += 1;
      log.warn({ userId, mediaId: m.id }, "file delete failed; will retry next run");
    }
  }
  return out;
}
