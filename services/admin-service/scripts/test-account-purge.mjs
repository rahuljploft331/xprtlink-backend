/**
 * Integration test for src/services/accountPurge.js. Needs a THROWAWAY database with all migrations applied:
 *   DATABASE_URL=postgresql://.../purge_test node scripts/test-account-purge.mjs
 * Refuses to run unless the database name contains "purge_test".
 */
import assert from "node:assert/strict";
import { getDb, disconnectDb } from "@xprtlink/shared/db/getClient.js";
import { purgeDeletedAccounts, retryPendingFiles } from "../src/services/accountPurge.js";

assert.match(new URL(process.env.DATABASE_URL).pathname, /purge_test/, "refusing to run outside a purge_test database");
const db = getDb();
const day = 86_400_000, now = new Date(), ago = (d) => new Date(now.getTime() - d * day), later = new Date(now.getTime() + day);
const rid = Math.random().toString(36).slice(2, 8);
const E = (n) => `${n}-${rid}@test.invalid`;
let phoneN = 5550100000 + Math.floor(Math.random() * 90000) * 10;
const P = () => `+1${phoneN++}`;

async function mkUser(email, status, deletedAt, { customer, expert }) {
  return db.user.create({
    data: {
      email, phone: P(), passwordHash: "hash", firebaseUid: `fb-${email}`, status, deletedAt,
      ...(customer && { customerProfile: { create: { firstName: "Cust", lastName: customer, passwordHash: "h", preferences: { a: 1 } } } }),
      ...(expert && { expertProfile: { create: { firstName: "Exp", lastName: expert, bio: "secret bio", headline: "hl", title: "t", businessName: "biz", languages: ["en"], consultationRateCents: 5000, searchEligible: true, passwordHash: "h" } } }),
    },
    include: { customerProfile: true, expertProfile: true },
  });
}
async function mkMedia(userId, purpose) {
  return db.mediaAsset.create({ data: { ownerUserId: userId, purpose, storageKey: `test/${rid}/${userId}/${purpose}`, mimeType: "image/png", sizeBytes: 1, status: "ready" } });
}

// ── cast ────────────────────────────────────────────────────────────────────
const admin = await db.adminUser.create({ data: { email: E("admin"), passwordHash: "h", name: "Adm", role: "super_admin" } });
const act = await mkUser(E("active-expert"), "active", null, { expert: "Active" });
const actCust = await mkUser(E("active-cust"), "active", null, { customer: "Active" });
const D = await mkUser(E("dual"), "deleted", ago(31), { customer: "Dual", expert: "Dual" });
const U29 = await mkUser(E("u29"), "deleted", ago(29), { customer: "Recent" });
const reuse = await db.user.create({ data: { email: D.email, phone: P(), status: "active", refreshTokens: { create: { tokenHash: `r-${rid}`, expiresAt: later } } } }); // same email as D, legit new owner
const cD = D.customerProfile.id, eD = D.expertProfile.id;

const avatar = await mkMedia(D.id, "avatar"), vdoc = await mkMedia(D.id, "verification_doc"), chat = await mkMedia(D.id, "chat_attachment");
await db.refreshToken.create({ data: { userId: D.id, tokenHash: `d-${rid}`, expiresAt: later } });
await db.authSession.create({ data: { userId: D.id, expiresAt: later } });
await db.otpChallenge.create({ data: { userId: D.id, codeHash: "h", purpose: "login", expiresAt: later, createdAt: ago(40) } });
await db.otpChallenge.create({ data: { email: D.email, codeHash: "h", purpose: "register", expiresAt: later, createdAt: ago(40) } }); // old owner's, by address
await db.otpChallenge.create({ data: { email: D.email, codeHash: "h", purpose: "register", expiresAt: later } }); // NEW owner's pending signup, created after deletion
await db.deviceToken.create({ data: { userId: D.id, platform: "ios", token: `tok-${rid}` } });
await db.notification.create({ data: { userId: D.id, type: "x", title: "t", body: "b" } });
await db.notificationPreference.create({ data: { userId: D.id } });
await db.paymentMethod.create({ data: { customerProfileId: cD, stripePaymentMethodId: `pm_${rid}`, brand: "visa", last4: "4242", expMonth: 1, expYear: 2030 } });
await db.customerSavedExpert.create({ data: { customerProfileId: cD, expertProfileId: act.expertProfile.id } });
await db.customerSavedExpert.create({ data: { customerProfileId: actCust.customerProfile.id, expertProfileId: eD } });
await db.expertBanner.create({ data: { expertProfileId: eD, mediaUrl: "https://x/y.png" } });
const ver = await db.expertVerification.create({ data: { expertProfileId: eD, reviewNotes: "private note" } });
await db.expertVerificationDocument.create({ data: { verificationId: ver.id, mediaId: vdoc.id, docType: "government_id" } });
await db.quoteRequest.create({ data: { customerId: cD, expertId: act.expertProfile.id, title: "q", description: "d", locationDetails: "12 Home St", notes: "gate code" } });
await db.supportTicket.create({ data: { userId: D.id, body: "my address is ...", category: "other" } });
await db.platformIssue.create({ data: { userId: D.id, category: "bug", urgency: "low", description: "text" } });
const c1 = await db.consultation.create({ data: { customerId: cD, expertId: act.expertProfile.id, ratePerMinuteCents: 100 } });
const c2 = await db.consultation.create({ data: { customerId: actCust.customerProfile.id, expertId: eD, ratePerMinuteCents: 100 } });
const tr = await db.consultationTranscript.create({ data: { consultationId: c1.id } });
await db.consultationTranscriptSegment.create({ data: { transcriptId: tr.id, text: "spoken words" } });
await db.expertEarningsLedger.create({ data: { expertProfileId: eD, consultationId: c2.id, grossCents: 100, commissionCents: 10, netCents: 90 } });
await db.expertPayout.create({ data: { expertProfileId: eD, amountCents: 90, periodStart: ago(10), periodEnd: ago(3) } });
await db.review.create({ data: { consultationId: c1.id, customerId: cD, expertId: act.expertProfile.id, rating: 5 } });
const conv = await db.conversation.create({ data: { customerId: cD, expertId: act.expertProfile.id } });
await db.message.create({ data: { conversationId: conv.id, senderUserId: D.id, body: "hello there" } });
await db.adminAuditLog.create({ data: { actorAdminId: admin.id, action: "customer.delete", entityType: "User", entityId: D.id, payload: { email: D.email, phone: D.phone, firstName: "Cust", lastName: "Dual", keep: "yes" } } });
// control rows that must never change
await db.deviceToken.create({ data: { userId: U29.id, platform: "ios", token: `t29-${rid}` } });
await db.deviceToken.create({ data: { userId: act.id, platform: "ios", token: `tact-${rid}` } });

const counts = async () => Object.fromEntries(await Promise.all(["consultation", "expertPayout", "expertEarningsLedger", "message", "review", "conversation", "user", "customerProfile", "expertProfile"].map(async (m) => [m, await db[m].count()])));
const snap = async (ids) => JSON.stringify(await Promise.all(ids.map(async (id) => [
  await db.user.findUnique({ where: { id }, include: { customerProfile: true, expertProfile: true, deviceTokens: true, refreshTokens: true } }),
])));
const controlIds = [act.id, actCust.id, U29.id, reuse.id];
const before = await counts(), controlBefore = await snap(controlIds);
const opts = { days: 30, limit: 100 };

// ── 1. dry run changes nothing ─────────────────────────────────────────────
let r = await purgeDeletedAccounts({ ...opts, dryRun: true });
assert.equal(r.eligible >= 1, true); assert.equal(r.purged, 0);
assert.equal((await db.user.findUnique({ where: { id: D.id } })).email, D.email, "dry run must not touch data");

// ── 2. real run; files via injected deleter ────────────────────────────────
const deletedKeys = [];
r = await purgeDeletedAccounts({ ...opts, dryRun: false, deleteFile: async (k) => (deletedKeys.push(k), true) });
assert.equal(r.failed, 0); assert.equal(r.purged >= 1, true);
assert.deepEqual(deletedKeys.sort(), [avatar.storageKey, vdoc.storageKey].sort(), "only avatar + verification doc are removed from storage");
assert.equal((await db.mediaAsset.findUnique({ where: { id: avatar.id } })).status, "deleted");
assert.equal((await db.mediaAsset.findUnique({ where: { id: chat.id } })).status, "ready", "chat attachments are kept");

const u = await db.user.findUnique({ where: { id: D.id }, include: { customerProfile: true, expertProfile: true } });
assert.deepEqual([u.email, u.phone, u.passwordHash, u.firebaseUid], [null, null, null, null]);
assert.ok(u.purgedAt); assert.equal(u.status, "deleted");
for (const p of [u.customerProfile, u.expertProfile]) { assert.equal(p.firstName, "Deleted"); assert.equal(p.lastName, "User"); assert.equal(p.passwordHash, null); assert.equal(p.avatarMediaId, null); }
assert.deepEqual([u.expertProfile.bio, u.expertProfile.headline, u.expertProfile.title, u.expertProfile.businessName, u.expertProfile.languages.length, u.expertProfile.searchEligible], [null, null, null, null, 0, false]);

const zero = {
  refreshToken: { userId: D.id }, authSession: { userId: D.id }, deviceToken: { userId: D.id }, notification: { userId: D.id }, notificationPreference: { userId: D.id },
  paymentMethod: { customerProfileId: cD }, customerSavedExpert: { OR: [{ customerProfileId: cD }, { expertProfileId: eD }] }, expertBanner: { expertProfileId: eD },
  supportTicket: { userId: D.id }, platformIssue: { userId: D.id }, consultationTranscriptSegment: { transcript: { consultation: { customerId: cD } } },
  otpChallenge: { OR: [{ userId: D.id }, { email: D.email, createdAt: { lte: ago(30) } }] },
};
for (const [m, where] of Object.entries(zero)) assert.equal(await db[m].count({ where }), 0, `${m} should be empty`);
assert.equal(await db.otpChallenge.count({ where: { email: D.email, createdAt: { gt: ago(1) } } }), 1, "the new owner's pending OTP survives");
assert.equal((await db.quoteRequest.findFirst({ where: { customerId: cD } })).locationDetails, null);
assert.equal((await db.expertVerification.findUnique({ where: { id: ver.id } })).reviewNotes, null);
const audit = (await db.adminAuditLog.findFirst({ where: { entityId: D.id } })).payload;
assert.deepEqual(audit, { keep: "yes" }, "audit payload loses PII but keeps the event");
assert.deepEqual(await counts(), before, "payments, ledger, consultations, messages, reviews and profiles must not be deleted");
assert.equal(await snap(controlIds), controlBefore, "active users, the 29-day user and the new owner of the reused email are untouched");

// ── 3. idempotent ───────────────────────────────────────────────────────────
const after1 = await snap([D.id]);
r = await purgeDeletedAccounts({ ...opts, dryRun: false, deleteFile: async () => true });
assert.equal(r.purged, 0); assert.equal(await snap([D.id]), after1);

// ── 4. storage failure leaves the row for retry ─────────────────────────────
const D2 = await mkUser(E("fail"), "deleted", ago(40), { customer: "Fail" });
const m2 = await mkMedia(D2.id, "avatar");
r = await purgeDeletedAccounts({ ...opts, dryRun: false, deleteFile: async () => false });
assert.equal(r.purged, 1); assert.equal(r.filesFailed, 1);
assert.equal((await db.mediaAsset.findUnique({ where: { id: m2.id } })).status, "ready");
const retried = await retryPendingFiles({ deleteFile: async () => true });
assert.equal(retried.deleted >= 1, true);
assert.equal((await db.mediaAsset.findUnique({ where: { id: m2.id } })).status, "deleted");

console.log("account purge: all assertions passed");
await disconnectDb();
