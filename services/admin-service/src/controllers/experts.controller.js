import { getDb } from "@xprtlink/shared/db/getClient.js";
import { ResponseFormatter } from "@xprtlink/shared/utils/responseFormatter.js";
import { parsePagination } from "@xprtlink/shared/utils/pagination.js";
import { resolveMediaUrl } from "@xprtlink/shared/mappers/common.js";
import { getMessage } from "@xprtlink/shared/utils/messages.js";
import { logAdminAction } from "#utils/audit.js";
import { adminSetFeaturedSchema } from "@xprtlink/shared/contracts/expert.schema.js";
import { sendEmail, renderEmailTemplate } from "@xprtlink/shared/lib/email.js";
import { cancelBillingForDeletedUser } from "@xprtlink/shared/lib/billingHooks.js";
import { logger } from "@xprtlink/shared/lib/logger.js";
const log = logger.child({ module: "experts.controller" });

const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;


/** GET /api/v1/admin/experts */
export async function list(req, res, next) {
  try {
    const db = getDb();
    const { page, limit, skip } = parsePagination(req.query);
    const q = req.query.q?.trim();
    const status = req.query.status;
    const accountStatus = req.query.accountStatus;
    const poorReviewsAlert = req.query.poorReviewsAlert;

    const where = {};
    if (status) where.verificationStatus = status;
    if (accountStatus) where.user = { status: accountStatus };
    if (poorReviewsAlert === "Yes" || poorReviewsAlert === "true") where.poorReviewsAlert = true;
    else if (poorReviewsAlert === "No" || poorReviewsAlert === "false") where.poorReviewsAlert = false;
    
    if (q) {
      where.OR = [
        { firstName: { contains: q, mode: "insensitive" } },
        { lastName: { contains: q, mode: "insensitive" } },
        { user: { email: { contains: q, mode: "insensitive" } } },
      ];
    }

    const sortField = req.query.sort || "createdAt";
    const sortOrder = req.query.order === "asc" ? "asc" : "desc";
    let orderBy = { createdAt: sortOrder };

    if (sortField === "name") {
      orderBy = { firstName: sortOrder };
    } else if (sortField === "status") {
      orderBy = { verificationStatus: sortOrder };
    } else if (sortField === "rating") {
      orderBy = { ratingAvg: sortOrder };
    }

    const [total, experts] = await Promise.all([
      db.expertProfile.count({ where }),
      db.expertProfile.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: {
          avatarMedia: true,
          categories: { select: { id: true, name: true, slug: true } },
          subscriptions: {
            where: { status: "active" },
            take: 1,
            include: { plan: { select: { name: true, code: true } } },
          },
          user: { select: { status: true, email: true } },
        },
      }),
    ]);

    const items = experts.map((e) => ({
      id: e.id,
      firstName: e.firstName,
      lastName: e.lastName,
      avatarUrl: resolveMediaUrl(e.avatarMedia?.storageKey),
      categories: e.categories,
      otherCategory: e.otherCategory,
      verificationStatus: e.verificationStatus,
      email: e.user?.email ?? null,
      accountStatus: e.user?.status,
      availabilityStatus: e.availabilityStatus,
      ratingAvg: e.ratingAvg,
      ratingCount: e.ratingCount,
      poorReviewsAlert: e.poorReviewsAlert,
      activeSubscription: e.subscriptions[0] ?? null,
      isFeatured: e.isFeatured,
      foundingMember: e.foundingMember,
      signupPlatform: e.signupPlatform,
      featuredRank: e.featuredRank,
      featuredUntil: e.featuredUntil,
      createdAt: e.createdAt,
    }));

    return ResponseFormatter.paginated(res, { items, page, limit, total });
  } catch (err) {
    next(err);
  }
}

/** GET /api/v1/admin/experts/:id */
export async function getById(req, res, next) {
  try {
    if (!uuidRegex.test(req.params.id)) {
      return res.status(404).json({ success: false, message: getMessage("expertNotFound"), code: "NOT_FOUND" });
    }
    const db = getDb();
    const expert = await db.expertProfile.findUnique({
      where: { id: req.params.id },
      include: {
        avatarMedia: true,
        categories: true,
        verifications: { include: { documents: true }, orderBy: { createdAt: "desc" }, take: 5 },
        subscriptions: { include: { plan: true }, orderBy: { createdAt: "desc" }, take: 20 },
        reviews: { take: 10, orderBy: { createdAt: "desc" } },
        payouts: { take: 5, orderBy: { createdAt: "desc" } },
        user: { select: { email: true, phone: true, status: true, createdAt: true } },
        reports: {
          take: 10,
          orderBy: { createdAt: "desc" },
          include: { customer: { select: { firstName: true, lastName: true } } }
        },
        banners: {
          orderBy: { createdAt: "desc" },
        },
      },
    });
    if (!expert) {
      return res.status(404).json({ success: false, message: getMessage("expertNotFound"), code: "NOT_FOUND" });
    }
    if (expert) {
      expert.avatarUrl = resolveMediaUrl(expert.avatarMedia?.storageKey);
      expert.activeSubscription = expert.subscriptions?.find((s) => s.status === "active") || null;
      if (!expert.activeSubscription) {
        const activeSub = await db.expertSubscription.findFirst({
          where: { expertProfileId: expert.id, status: "active" },
          include: { plan: true },
        });
        if (activeSub) {
          expert.activeSubscription = activeSub;
          if (!expert.subscriptions.some((s) => s.id === activeSub.id)) {
            expert.subscriptions.unshift(activeSub);
          }
        }
      }
      if (expert.banners?.length > 0) {
        const categories = await db.category.findMany({ select: { id: true, name: true } });
        const catMap = categories.reduce((acc, c) => { acc[c.id] = c.name; return acc; }, {});
        expert.banners = expert.banners.map((b) => ({
          ...b,
          categoryName: b.targetCategoryId ? catMap[b.targetCategoryId] || "Unknown Category" : "All Categories",
        }));
      }
    }

    return ResponseFormatter.success(res, { data: expert });
  } catch (err) {
    next(err);
  }
}

/** DELETE /api/v1/admin/experts/:id/avatar — remove an inappropriate profile photo */
export async function removeAvatar(req, res, next) {
  try {
    if (!uuidRegex.test(req.params.id)) {
      return res.status(404).json({ success: false, message: getMessage("expertNotFound"), code: "NOT_FOUND" });
    }
    const db = getDb();
    const expert = await db.expertProfile.findUnique({ where: { id: req.params.id } });
    if (!expert) {
      return res.status(404).json({ success: false, message: getMessage("expertNotFound"), code: "NOT_FOUND" });
    }
    if (expert.avatarMediaId) {
      await db.$transaction([
        db.expertProfile.update({ where: { id: expert.id }, data: { avatarMediaId: null } }),
        db.mediaAsset.update({ where: { id: expert.avatarMediaId }, data: { status: "deleted" } }),
      ]);
    }
    await logAdminAction(req, "expert.removeAvatar", "ExpertProfile", expert.id, { mediaId: expert.avatarMediaId });
    return ResponseFormatter.success(res, { message: "Profile photo removed", data: { id: expert.id } });
  } catch (err) {
    next(err);
  }
}

/** PATCH /api/v1/admin/experts/:id/featured */
export async function setFeatured(req, res, next) {
  try {
    if (!uuidRegex.test(req.params.id)) {
      return res.status(404).json({ success: false, message: getMessage("expertNotFound"), code: "NOT_FOUND" });
    }
    const db = getDb();
    const { isFeatured, featuredRank, featuredUntil } = adminSetFeaturedSchema.parse(req.body);

    const existing = await db.expertProfile.findUnique({ where: { id: req.params.id } });
    if (!existing) {
      return res.status(404).json({ success: false, message: getMessage("expertNotFound"), code: "NOT_FOUND" });
    }

    const expert = await db.expertProfile.update({
      where: { id: req.params.id },
      data: {
        isFeatured,
        // Clear ordering/expiry when un-featuring so stale values can't leak back in.
        featuredRank: isFeatured ? (featuredRank ?? null) : null,
        featuredUntil: isFeatured ? (featuredUntil ? new Date(featuredUntil) : null) : null,
      },
    });

    await logAdminAction(req, "expert.setFeatured", "ExpertProfile", expert.id, {
      isFeatured,
      featuredRank: expert.featuredRank,
      featuredUntil: expert.featuredUntil,
    });

    return ResponseFormatter.success(res, {
      message: getMessage("expertFeaturedUpdated"),
      data: {
        id: expert.id,
        isFeatured: expert.isFeatured,
        featuredRank: expert.featuredRank,
        featuredUntil: expert.featuredUntil,
      },
    });
  } catch (err) {
    next(err);
  }
}

export async function update(req, res, next) {
  try {
    const db = getDb();
    const { 
      email, phone, status, 
      firstName, lastName, headline, bio, title, businessName, 
      consultationRateCents, currency, experienceYears, searchEligible, serviceAreas, foundingMember
    } = req.body;
    
    const userData = {};
    if (email !== undefined) userData.email = email;
    if (phone !== undefined) userData.phone = phone;
    if (status !== undefined) {
      userData.status = status;
      if (status === "deleted") {
        userData.deletedAt = new Date();
        userData.firebaseUid = null;
      }
    }
    
    const profileData = {};
    if (firstName !== undefined) profileData.firstName = firstName;
    if (lastName !== undefined) profileData.lastName = lastName;
    if (headline !== undefined) profileData.headline = headline;
    if (bio !== undefined) profileData.bio = bio;
    if (title !== undefined) profileData.title = title;
    if (businessName !== undefined) profileData.businessName = businessName;
    if (consultationRateCents !== undefined) {
      const parsedRate = parseInt(consultationRateCents, 10);
      if (isNaN(parsedRate) || parsedRate < 1500) {
        return res.status(400).json({ success: false, message: getMessage("consultationRateTooLow"), code: "VALIDATION_ERROR" });
      }
      profileData.consultationRateCents = parsedRate;
    }
    if (currency !== undefined) profileData.currency = currency;
    if (experienceYears !== undefined) {
      const parsedExperience = parseInt(experienceYears, 10);
      if (isNaN(parsedExperience) || parsedExperience < 0 || parsedExperience > 99) {
        return res.status(400).json({ success: false, message: getMessage("invalidQueryParameters"), code: "VALIDATION_ERROR" });
      }
      profileData.experienceYears = parsedExperience;
    }
    if (searchEligible !== undefined) profileData.searchEligible = searchEligible;
    if (serviceAreas !== undefined) profileData.serviceAreas = serviceAreas;
    if (typeof foundingMember === "boolean") profileData.foundingMember = foundingMember;

    const expertProfile = await db.expertProfile.findUnique({ where: { id: req.params.id } });
    if (!expertProfile) {
      return res.status(404).json({ success: false, message: getMessage("expertNotFound"), code: "NOT_FOUND" });
    }

    const expert = await db.user.update({
      where: { id: expertProfile.userId },
      data: {
        ...userData,
        ...(Object.keys(profileData).length > 0 && {
          expertProfile: {
            update: profileData
          }
        })
      },
      include: {
        expertProfile: true
      }
    });

    if (status === "deleted") await cancelBillingForDeletedUser(expert.id);

    if (typeof foundingMember === "boolean" && foundingMember !== expertProfile.foundingMember) {
      await logAdminAction(req, "expert.setFoundingMember", "ExpertProfile", expertProfile.id, { foundingMember });
    }

    return ResponseFormatter.success(res, { data: expert });
  } catch (err) {
    next(err);
  }
}

export async function setStatus(req, res, next) {
  try {
    const db = getDb();
    const expertProfile = await db.expertProfile.findUnique({ where: { id: req.params.id } });
    if (!expertProfile) {
      return res.status(404).json({ success: false, message: getMessage("expertNotFound"), code: "NOT_FOUND" });
    }

    const status = req.path.endsWith("suspend") ? "suspended" : "active";
    const expert = await db.user.update({
      where: { id: expertProfile.userId },
      data: { status },
    });

    if (status === "suspended") {
      const { revokeAllUserSessions } = await import("@xprtlink/shared/auth/tokens.js");
      await revokeAllUserSessions(expertProfile.userId);

      try {
        const { getConfig } = await import("@xprtlink/shared/config/loadEnv.js");
        const { internalPost } = await import("@xprtlink/shared/lib/internalFetch.js");
        const messagingUrl = getConfig("admin-service").serviceUrls.messaging;
        await internalPost(messagingUrl, "/api/internal/events/account-disabled", { userId: expertProfile.userId });
      } catch (err) {
        log.error({ err: err }, "Failed to notify messaging service about disabled account");
      }
    }

    return ResponseFormatter.success(res, { data: expert });
  } catch (err) {
    next(err);
  }
}

export async function getTransactions(req, res, next) {
  try {
    const db = getDb();
    const { page, limit, skip } = parsePagination(req.query);
    
    const expertProfile = await db.expertProfile.findUnique({ where: { id: req.params.id } });
    if (!expertProfile) {
      return res.status(404).json({ success: false, message: getMessage("expertNotFound"), code: "NOT_FOUND" });
    }

    const expertProfileId = expertProfile.id;

    const [total, items] = await Promise.all([
      db.transaction.count({
        where: {
          OR: [
            { consultationCharge: { consultation: { expertId: expertProfileId } } },
          ]
        }
      }),
      db.transaction.findMany({
        where: {
          OR: [
            { consultationCharge: { consultation: { expertId: expertProfileId } } },
          ]
        },
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
        include: {
          consultationCharge: {
            include: {
              consultation: {
                include: {
                  customer: {
                    include: {
                      paymentMethods: {
                        orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
                        take: 1,
                        select: { brand: true, last4: true },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      }),
    ]);

    const formattedItems = items.map(t => {
      const pm = t.consultationCharge?.consultation?.customer?.paymentMethods?.[0] || null;
      const brand = t.metadata?.brand || pm?.brand;
      const last4 = t.metadata?.last4 || pm?.last4;
      const brandLabel = brand ? brand.charAt(0).toUpperCase() + brand.slice(1).toLowerCase() : null;
      const method = t.metadata?.paymentMethod || (brandLabel && last4 ? `${brandLabel} •••• ${last4}` : "Card");
      return {
        id: t.id,
        type: t.type,
        amountCents: t.amountCents,
        currency: t.currency,
        status: t.status,
        method,
        customerName: t.consultationCharge ? `${t.consultationCharge.consultation.customer.firstName} ${t.consultationCharge.consultation.customer.lastName}` : null,
        createdAt: t.createdAt,
      };
    });

    return ResponseFormatter.paginated(res, { items: formattedItems, page, limit, total });
  } catch (err) {
    next(err);
  }
}

export async function getSupportChats(req, res, next) {
  try {
    const db = getDb();
    const { page, limit, skip } = parsePagination(req.query);

    const expertProfile = await db.expertProfile.findUnique({ where: { id: req.params.id } });
    if (!expertProfile) {
      return res.status(404).json({ success: false, message: getMessage("expertNotFound"), code: "NOT_FOUND" });
    }

    const [total, items] = await Promise.all([
      db.supportConversation.count({
        where: { userId: expertProfile.userId }
      }),
      db.supportConversation.findMany({
        where: { userId: expertProfile.userId },
        skip,
        take: limit,
        orderBy: { lastMessageAt: "desc" },
        include: {
          admin: { select: { name: true } },
          _count: { select: { messages: true } }
        }
      })
    ]);

    const formattedItems = items.map(c => ({
      id: c.id,
      status: c.status,
      assignedAdmin: c.admin?.name ?? "Unassigned",
      messageCount: c._count.messages,
      lastMessageAt: c.lastMessageAt,
      createdAt: c.createdAt,
    }));

    return ResponseFormatter.paginated(res, { items: formattedItems, page, limit, total });
  } catch (err) {
    next(err);
  }
}

export async function sendEmailToExpert(req, res, next) {
  try {
    const db = getDb();
    const { subject, bodyHtml } = req.body;

    const expertProfile = await db.expertProfile.findUnique({
      where: { id: req.params.id },
      include: { user: true }
    });

    if (!expertProfile) {
      return res.status(404).json({ success: false, message: getMessage("expertNotFound"), code: "NOT_FOUND" });
    }

    if (!expertProfile.user || !expertProfile.user.email) {
      return res.status(400).json({ success: false, message: getMessage("expertNoEmail"), code: "BAD_REQUEST" });
    }

    const html = await renderEmailTemplate({
      title: subject,
      bodyHtml,
    });

    await sendEmail({ category: "expert_outreach",
      to: expertProfile.user.email,
      subject,
      html,
    });

    await logAdminAction(req, "expert.sendEmail", "ExpertProfile", expertProfile.id, {
      subject,
    });

    return ResponseFormatter.success(res, { message: getMessage("emailSentSuccessfully") });
  } catch (err) {
    next(err);
  }
}

/** DELETE /api/v1/admin/experts/:id */
export async function remove(req, res, next) {
  try {
    const db = getDb();
    let expertProfile = await db.expertProfile.findUnique({
      where: { id: req.params.id },
      include: { user: true },
    });

    if (!expertProfile && req.params.id) {
      expertProfile = await db.expertProfile.findFirst({
        where: { userId: req.params.id },
        include: { user: true },
      });
    }

    if (!expertProfile) {
      return res.status(404).json({
        success: false,
        message: getMessage("expertNotFound"),
        code: "NOT_FOUND",
      });
    }

    if (expertProfile.user?.status === "deleted") {
      return res.status(400).json({
        success: false,
        message: getMessage("cannotDeleteAlreadyDeleted"),
        code: "BAD_REQUEST",
      });
    }

    const userId = expertProfile.userId;

    await db.$transaction(async (tx) => {
      // 1. Soft delete user row, freeing email/phone unique constraint
      await tx.user.update({
        where: { id: userId },
        data: {
          status: "deleted",
          deletedAt: new Date(),
          firebaseUid: null,
        },
      });

      // 2. Disable expert availability, search eligibility, and featured status
      await tx.expertProfile.update({
        where: { id: expertProfile.id },
        data: {
          availabilityStatus: "offline",
          searchEligible: false,
          isFeatured: false,
          featuredRank: null,
          featuredUntil: null,
        },
      });

      // 3. Cancel any active expert subscriptions. Stripe ones are left for billing-service, which
      // flips them only after Stripe confirms (marking them here would hide them from the sweep).
      await tx.expertSubscription.updateMany({
        where: { expertProfileId: expertProfile.id, status: "active", store: { not: "stripe" } },
        data: { status: "canceled", canceledAt: new Date() },
      });

      // 4. Revoke active refresh tokens and sessions
      await tx.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      await tx.authSession.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });

      // 5. Remove push notification device tokens
      await tx.deviceToken.deleteMany({
        where: { userId },
      });
    });

    // Stop Stripe billing (an expert profile may hang off this user too).
    await cancelBillingForDeletedUser(userId);

    // Invalidate in-memory userStatusCache
    try {
      const { invalidateUserStatusCache } = await import("@xprtlink/shared/middleware/auth.js");
      invalidateUserStatusCache(userId);
    } catch (err) {
      log.error({ err }, "Failed to invalidate user status cache");
    }

    // Notify messaging service to kick sockets in real time
    try {
      const { getConfig } = await import("@xprtlink/shared/config/loadEnv.js");
      const { internalPost } = await import("@xprtlink/shared/lib/internalFetch.js");
      const messagingUrl = getConfig("admin-service").serviceUrls.messaging;
      await internalPost(messagingUrl, "/api/internal/events/account-disabled", { userId });
    } catch (err) {
      log.error({ err }, "Failed to notify messaging service about deleted expert account");
    }

    // Log admin audit action
    await logAdminAction(req, "expert.delete", "ExpertProfile", expertProfile.id, {
      userId,
      email: expertProfile.user?.email,
      phone: expertProfile.user?.phone,
      name: `${expertProfile.firstName} ${expertProfile.lastName}`.trim(),
    });

    return ResponseFormatter.success(res, {
      message: getMessage("expertDeleted"),
      data: { id: expertProfile.id, userId, status: "deleted" },
    });
  } catch (err) {
    next(err);
  }
}

// ─── Expert-suggested category ("My category isn't listed") ──────────────────
// Decided per expert from the verification page: approve creates/reuses the category and attaches the
// expert; reject clears the text and, if the expert has no category, files them under "Others".

const slugify = (v) =>
  v.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);

async function findOrCreateCategory(tx, name) {
  const existing = await tx.category.findFirst({ where: { name: { equals: name, mode: "insensitive" } } });
  if (existing) return { category: existing, created: false };
  const base = slugify(name) || "category";
  let slug = base;
  for (let i = 2; await tx.category.findUnique({ where: { slug } }); i += 1) slug = `${base}-${i}`;
  const { _max } = await tx.category.aggregate({ _max: { sortOrder: true } });
  const category = await tx.category.create({ data: { name, slug, sortOrder: (_max.sortOrder ?? 0) + 1, isActive: true } });
  return { category, created: true };
}

async function decideSuggestion(req, res, next, decide) {
  try {
    if (!uuidRegex.test(req.params.id)) {
      return res.status(404).json({ success: false, message: getMessage("expertNotFound"), code: "NOT_FOUND" });
    }
    const result = await getDb().$transaction(async (tx) => {
      const expert = await tx.expertProfile.findUnique({
        where: { id: req.params.id },
        select: { id: true, otherCategory: true, _count: { select: { categories: true } } },
      });
      if (!expert?.otherCategory) return null;
      return { suggestion: expert.otherCategory, ...(await decide(tx, expert)) };
    });
    if (!result) {
      return res.status(404).json({ success: false, message: getMessage("notFound"), code: "NOT_FOUND" });
    }
    await logAdminAction(req, result.action, "ExpertProfile", req.params.id, {
      suggestion: result.suggestion, category: result.category?.name ?? null,
    });
    return ResponseFormatter.success(res, { data: { category: result.category, created: result.created } });
  } catch (err) { next(err); }
}

/** POST /api/v1/admin/experts/:id/category-suggestion/approve  { name? } */
export function approveCategorySuggestion(req, res, next) {
  const name = (typeof req.body?.name === "string" ? req.body.name.trim() : "");
  if (name && (name.length < 3 || name.length > 120)) {
    return res.status(400).json({ success: false, message: "Category name must be 3 to 120 characters", code: "VALIDATION_ERROR", field: "name" });
  }
  return decideSuggestion(req, res, next, async (tx, expert) => {
    const { category, created } = await findOrCreateCategory(tx, name || expert.otherCategory);
    await tx.expertProfile.update({
      where: { id: expert.id },
      data: { categories: { connect: { id: category.id } }, otherCategory: null },
    });
    return { category, created, action: "expert.category_suggestion.approve" };
  });
}

/** POST /api/v1/admin/experts/:id/category-suggestion/reject */
export function rejectCategorySuggestion(req, res, next) {
  return decideSuggestion(req, res, next, async (tx, expert) => {
    const needsFallback = expert._count.categories === 0; // only then does "Others" get created/attached
    const { category = null, created = false } = needsFallback ? await findOrCreateCategory(tx, "Others") : {};
    await tx.expertProfile.update({
      where: { id: expert.id },
      data: { otherCategory: null, ...(category ? { categories: { connect: { id: category.id } } } : {}) },
    });
    return { category, created, action: "expert.category_suggestion.reject" };
  });
}
