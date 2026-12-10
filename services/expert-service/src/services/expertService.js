import { getDb } from "@xprtlink/shared/db";
import { logger } from "@xprtlink/shared/lib/logger.js";
const log = logger.child({ module: "expertService" });
import {
  toExpertPublicDto,
  toExpertMeDto,
  toExpertReviewDto,
  toExpertVerificationDto,
  toExpertDashboardDto,
  toExpertSettingsDto,
} from "@xprtlink/shared/mappers/expert.mapper.js";
import { amountToCents } from "@xprtlink/shared/mappers/common.js";
import { badRequest, notFound, unauthorized } from "@xprtlink/shared/utils/errors.js";
import { getMessage } from "@xprtlink/shared/utils/messages.js";
import { cancelBillingForDeletedUser } from "@xprtlink/shared/lib/billingHooks.js";
import { liveBannerWhere } from "@xprtlink/shared/lib/bannerVisibility.js";
import { anyWordWhere, buildVocabulary, closestWord, expandWord, matchScore, tokenize } from "./searchText.js";
import { parsePagination, paginatedResult } from "@xprtlink/shared/utils/pagination.js";

const PUBLIC_WHERE = { searchEligible: true, verificationStatus: "approved", user: { status: "active" } };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Expert ids are UUIDs. Guard lookups so malformed ids (from bots/scanners)
// return a clean 404 instead of surfacing a Prisma P2023 stack trace.
function assertExpertId(id) {
  if (typeof id !== "string" || !UUID_RE.test(id)) {
    throw notFound("expertNotFound");
  }
}

// Rank of each subscription visibility boost for featured ordering (higher = better).
// Mirrors SubscriptionPlan.visibilityBoost (listing | top_25 | top_5) → Core / Professional / Elite.
const VISIBILITY_BOOST_RANK = { top_5: 3, top_25: 2, listing: 1 };

function activeBoostRank(expert) {
  const boost = expert.subscriptions?.[0]?.plan?.visibilityBoost;
  return VISIBILITY_BOOST_RANK[boost] ?? 0;
}

/**
 * Featured experts (MFS §9.7.3, CUS-HOME-003).
 *
 * Selection is configurable rather than hardcoded:
 *  1. Admin/manually promoted experts (`isFeatured`, not expired) ordered by `featuredRank`.
 *  2. Backfilled by active subscription tier (Elite > Professional > Core) when fewer
 *     than `limit` experts are explicitly featured.
 * Rating / founding-member are only tiebreakers. All candidates must still satisfy
 * marketplace eligibility (approved + search-eligible) and also appear in normal search.
 */
export async function getFeatured(limit = 10, categoryId = null, auth = null) {
  const db = getDb();
  const now = new Date();
  const include = {
    categories: true,
    avatarMedia: true,
    subscriptions: {
      where: { status: "active" },
      take: 1,
      include: { plan: { select: { visibilityBoost: true } } },
    },
  };

  const categoryFilter = categoryId ? { categories: { some: { id: categoryId } } } : {};

  // 1. Admin-pinned featured experts (respecting optional expiry), ordered by rank.
  const pinned = await db.expertProfile.findMany({
    where: {
      ...PUBLIC_WHERE,
      ...categoryFilter,
      isFeatured: true,
      OR: [{ featuredUntil: null }, { featuredUntil: { gt: now } }],
    },
    take: limit,
    orderBy: [
      { featuredRank: "asc" },
      { ratingAvg: "desc" },
      { foundingMember: "desc" },
    ],
    include,
  });

  let selected = pinned;

  // 2. Backfill by subscription tier when there aren't enough pinned experts.
  if (pinned.length < limit) {
    const backfill = await db.expertProfile.findMany({
      where: {
        ...PUBLIC_WHERE,
        ...categoryFilter,
        id: { notIn: pinned.map((e) => e.id) },
        subscriptions: { some: { status: "active" } },
      },
      // Over-fetch, then sort by tier (boost) in memory since visibilityBoost lives on the plan.
      take: (limit - pinned.length) * 20,
      orderBy: [{ createdAt: "desc" }],
      include,
    });

    // Fetch configured weights
    const weightsRow = await db.platformSetting.findUnique({ where: { key: "featuredExpertWeights" } });
    const weights = weightsRow?.value || { tierWeight: 100, ratingWeight: 10 };

    backfill.sort((a, b) => {
      const scoreA = (activeBoostRank(a) * weights.tierWeight) + (Number(a.ratingAvg || 0) * weights.ratingWeight);
      const scoreB = (activeBoostRank(b) * weights.tierWeight) + (Number(b.ratingAvg || 0) * weights.ratingWeight);
      
      // If scores are equal, fallback to rating
      if (scoreB === scoreA) {
        return Number(b.ratingAvg) - Number(a.ratingAvg);
      }
      return scoreB - scoreA;
    });

    selected = [...pinned, ...backfill.slice(0, limit - pinned.length)];
  }

  return selected.map((e) => toExpertPublicDto(e, { categories: e.categories, viewerUserId: auth?.userId }));
}

/**
 * Trending experts (Placeholder logic).
 * Currently reuses getFeatured() logic as requested by the client,
 * to be updated later with actual trending calculation (e.g. by activity/popularity).
 */
export async function getTrending(limit = 10, categoryId = null, auth = null) {
  return getFeatured(limit, categoryId, auth);
}


/**
 * Expert search. If the text finds nothing, retry once with typos corrected against
 * words our experts actually use and return that as `didYouMean`.
 */
export async function searchExperts(query, auth) {
  const result = await searchExpertsOnce(query, auth);
  const words = tokenize(query.q);
  if (result.pagination.total > 0 || words.length === 0) return result;

  // shortcut: vocabulary built from all listed experts per miss; fine at hundreds of experts,
  // move to a cached word list or pg_trgm once the marketplace is large.
  const db = getDb();
  const [experts, categories] = await Promise.all([
    db.expertProfile.findMany({ where: PUBLIC_WHERE, select: { firstName: true, lastName: true, businessName: true, headline: true, title: true } }),
    db.category.findMany({ where: { isActive: true }, select: { name: true } }),
  ]);
  const vocab = buildVocabulary(experts, categories.map((c) => c.name));
  const corrected = words.map((w) => closestWord(w, vocab) || w);
  if (corrected.join(" ") === words.join(" ")) return result;

  const retry = await searchExpertsOnce({ ...query, q: corrected.join(" ") }, auth);
  return retry.pagination.total > 0 ? { ...retry, didYouMean: corrected.join(" ") } : result;
}

async function searchExpertsOnce(query, auth) {
  const { page, limit, skip } = parsePagination(query);
  const where = { ...PUBLIC_WHERE };

  if (query.category) {
    // Match experts linked to the given category slug (many-to-many).
    where.categories = { some: { slug: query.category } };
  }
  if (query.priceMin) where.consultationRateCents = { gte: amountToCents(Number(query.priceMin)) };
  if (query.priceMax) {
    where.consultationRateCents = { ...(where.consultationRateCents || {}), lte: amountToCents(Number(query.priceMax)) };
  }
  if (query.rating) where.ratingAvg = { gte: Number(query.rating) };
  if (query.ratingMax) {
    where.ratingAvg = { ...(where.ratingAvg || {}), lte: Number(query.ratingMax) };
  }
  if (query.experience) where.experienceYears = { gte: Number(query.experience) };
  if (query.experienceMax) {
    where.experienceYears = { ...(where.experienceYears || {}), lte: Number(query.experienceMax) };
  }
  if (query.online === "true") {
    where.availabilityStatus = "online";
  } else if (query.online === "false") {
    where.availabilityStatus = { not: "online" };
  }
  if (query.verified === "true") where.verificationStatus = "approved";

  // Any typed word may match (ranked by how many match below); each word also matches its stem and synonyms.
  const wordTerms = tokenize(query.q).map(expandWord);
  if (wordTerms.length > 0) where.OR = anyWordWhere(wordTerms);

  // Location filter: lat, lng, radius (km) — uses Haversine post-filter on serviceAreas Json
  const hasLocationFilter = query.lat && query.lng;
  const customerLat = hasLocationFilter ? Number(query.lat) : null;
  const customerLng = hasLocationFilter ? Number(query.lng) : null;
  const radiusKm = hasLocationFilter ? Number(query.radius || 50) : null; // default 50 km

  const orderBy = buildSort(query.sort);

  const db = getDb();

  if (hasLocationFilter) {
    // For geo filtering, fetch all matching experts (without pagination) then post-filter by distance
    const allExperts = await db.expertProfile.findMany({
      where,
      orderBy,
      include: { categories: true, avatarMedia: true },
    });

    // Filter experts who have at least one serviceArea within the radius
    const filtered = allExperts.filter((expert) => {
      const areas = expert.serviceAreas;
      if (!Array.isArray(areas) || areas.length === 0) return false;
      return areas.some((area) =>
        haversineKm(customerLat, customerLng, area.lat, area.lng) <= radiusKm
      );
    });

    // Sort by nearest service area distance
    filtered.sort((a, b) => {
      const distA = nearestDistance(customerLat, customerLng, a.serviceAreas);
      const distB = nearestDistance(customerLat, customerLng, b.serviceAreas);
      return distA - distB;
    });

    const total = filtered.length;
    const paged = filtered.slice(skip, skip + limit);

    let savedIds = new Set();
    if (auth?.customerProfileId) {
      const saved = await db.customerSavedExpert.findMany({
        where: { customerProfileId: auth.customerProfileId, expertProfileId: { in: paged.map((e) => e.id) } },
      });
      savedIds = new Set(saved.map((s) => s.expertProfileId));
    }

    const items = paged.map((e) => ({
      ...toExpertPublicDto(e, { categories: e.categories, isSaved: savedIds.has(e.id), viewerUserId: auth?.userId }),
      distance: Math.round(nearestDistance(customerLat, customerLng, e.serviceAreas) * 10) / 10,
    }));
    return paginatedResult(items, { page, limit, total });
  }

  let experts;
  let total;
  if (wordTerms.length > 1) {
    // Multi-word text: direct word matches beat synonym-only matches (stable over the normal sort).
    // shortcut: ranks in memory over all matches; fine for hundreds of experts, use DB full-text search beyond that.
    const all = await db.expertProfile.findMany({ where, orderBy, include: { categories: true, avatarMedia: true } });
    all.sort((x, y) => matchScore(y, wordTerms) - matchScore(x, wordTerms));
    total = all.length;
    experts = all.slice(skip, skip + limit);
  } else {
    // Standard non-geo search with DB-level pagination
    [experts, total] = await Promise.all([
      db.expertProfile.findMany({ where, skip, take: limit, orderBy, include: { categories: true, avatarMedia: true } }),
      db.expertProfile.count({ where }),
    ]);
  }

  let savedIds = new Set();
  if (auth?.customerProfileId) {
    const saved = await db.customerSavedExpert.findMany({
      where: { customerProfileId: auth.customerProfileId, expertProfileId: { in: experts.map((e) => e.id) } },
    });
    savedIds = new Set(saved.map((s) => s.expertProfileId));
  }

  const items = experts.map((e) =>
    toExpertPublicDto(e, { categories: e.categories, isSaved: savedIds.has(e.id), viewerUserId: auth?.userId })
  );
  return paginatedResult(items, { page, limit, total });
}

// ─── Geo helpers ──────────────────────────────────────────────────────────────

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371; // Earth radius in km
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function toRad(deg) { return deg * (Math.PI / 180); }

function nearestDistance(lat, lng, serviceAreas) {
  if (!Array.isArray(serviceAreas) || serviceAreas.length === 0) return Infinity;
  return Math.min(...serviceAreas.map((a) => haversineKm(lat, lng, a.lat, a.lng)));
}

function buildSort(sort) {
  switch (sort) {
    case "rating": return { ratingAvg: "desc" };
    case "price_asc": return { consultationRateCents: "asc" };
    case "price_desc": return { consultationRateCents: "desc" };
    case "experience": return { experienceYears: "desc" };
    case "availability": return { availabilityStatus: "asc" };
    default: return [{ foundingMember: "desc" }, { ratingAvg: "desc" }];
  }
}

export async function getExpertById(id, auth) {
  assertExpertId(id);
  const expert = await getDb().expertProfile.findUnique({
    where: { id },
    include: { categories: true, avatarMedia: true },
  });
  if (!expert) throw notFound("expertNotFound");

  let isSaved;
  if (auth?.customerProfileId) {
    const saved = await getDb().customerSavedExpert.findFirst({
      where: { customerProfileId: auth.customerProfileId, expertProfileId: id },
    });
    isSaved = Boolean(saved);

    // Record recently viewed (fire-and-forget — don't block the response)
    getDb().customerRecentlyViewed.upsert({
      where: {
        customerProfileId_expertProfileId: {
          customerProfileId: auth.customerProfileId,
          expertProfileId: id,
        },
      },
      create: { customerProfileId: auth.customerProfileId, expertProfileId: id },
      update: { viewedAt: new Date() },
    }).catch((err) => {
      log.error({ err: err.message }, `[getExpertById] Failed to record recently viewed for expert ${id}:`);
    });
  }
  // Only banners a customer may see anywhere (approved, on, entitled + unexpired plan).
  const banners = await getDb().expertBanner.findMany({
    where: { ...liveBannerWhere(), expertProfileId: id },
    select: { id: true, mediaUrl: true, linkUrl: true, text: true },
    orderBy: { createdAt: "desc" },
  });
  return { ...toExpertPublicDto(expert, { categories: expert.categories, isSaved, viewerUserId: auth?.userId }), banners };
}

export async function getExpertReviews(id, query) {
  assertExpertId(id);
  const { page, limit, skip } = parsePagination(query);
  const db = getDb();
  
  const where = { expertId: id, status: "published" };
  if (query.filter === "critical") {
    where.rating = { lte: 3 };
  }

  const [reviews, total] = await Promise.all([
    db.review.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: "desc" },
      include: {
        customer: { include: { avatarMedia: true } },
        consultation: true,
        expert: true,
      },
    }),
    db.review.count({ where }),
  ]);
  const items = reviews.map((r) => toExpertReviewDto(r));
  return paginatedResult(items, { page, limit, total });
}

export async function getExpertAvailability(id) {
  assertExpertId(id);
  const expert = await getDb().expertProfile.findUnique({ where: { id } });
  if (!expert) throw notFound("expertNotFound");
  return {
    expertId: id,
    availabilityStatus: expert.availabilityStatus,
    callable: expert.availabilityStatus === "online" && expert.searchEligible,
  };
}

async function getExpertProfileOrThrow(auth) {
  const expert = await getDb().expertProfile.findFirst({
    where: { userId: auth.userId },
    include: {
      categories: true,
      avatarMedia: true,
      subscriptions: { where: { status: "active" }, take: 1, include: { plan: true } },
      settings: true,
    },
  });
  if (!expert) throw notFound("expertProfileNotFound");
  const user = await getDb().user.findUnique({ where: { id: auth.userId } });
  // subscriptionActive is true when expert has an active subscription,
  // including those scheduled to cancel at period end (access remains until currentPeriodEnd)
  const subscriptionActive = expert.subscriptions.length > 0;
  const maxBanners = expert.subscriptions[0]?.plan?.maxBanners || 0;

  // Auto-heal search discoverability if expert is approved and holds an active subscription
  if (expert.verificationStatus === "approved" && subscriptionActive && !expert.searchEligible) {
    expert.searchEligible = true;
    getDb().expertProfile.update({
      where: { id: expert.id },
      data: { searchEligible: true },
    }).catch(() => {});
  }

  return { expert, user, subscriptionActive, maxBanners };
}

export async function resolveSubscriptionState(expertProfileId, subscriptionActive) {
  if (subscriptionActive) {
    return {
      subscriptionStatus: "active",
      subscriptionMessage: null,
      subscriptionMessageKey: null,
    };
  }

  const pastSubscription = await getDb().expertSubscription.findFirst({
    where: { expertProfileId },
    select: { id: true },
  });

  if (pastSubscription) {
    return {
      subscriptionStatus: "expired",
      subscriptionMessage: getMessage("subscriptionInactiveRenew"),
      subscriptionMessageKey: "subscriptionInactiveRenew",
    };
  }

  return {
    subscriptionStatus: "no_subscription",
    subscriptionMessage: getMessage("subscriptionRequiredNewUser"),
    subscriptionMessageKey: "subscriptionRequiredNewUser",
  };
}

export async function getExpertMe(auth) {
  const { expert, user, subscriptionActive, maxBanners } = await getExpertProfileOrThrow(auth);
  const subState = await resolveSubscriptionState(expert.id, subscriptionActive);
  const data = toExpertMeDto(expert, {
    user,
    categories: expert.categories,
    subscriptionActive,
    subscriptionStatus: subState.subscriptionStatus,
    subscriptionMessage: subState.subscriptionMessage,
    maxBanners,
  });
  return {
    data,
    message: subState.subscriptionMessage || getMessage("expertProfile"),
  };
}

export async function updateExpertMe(auth, body) {
  const { expert, user, subscriptionActive } = await getExpertProfileOrThrow(auth);
  const subState = await resolveSubscriptionState(expert.id, subscriptionActive);

  if (body.availabilityStatus === "online" && !subscriptionActive) {
    throw badRequest(subState.subscriptionMessageKey);
  }

  if (body.avatarMediaId) {
    const media = await getDb().mediaAsset.findFirst({
      where: { id: body.avatarMediaId, ownerUserId: auth.userId, status: "ready" }
    });
    if (!media) throw badRequest("invalidAvatarMediaAsset");
  }

  if (body.consultationRate !== undefined && body.consultationRate < 15) {
    throw badRequest("consultationRateTooLow");
  }

  // Resolve categories when provided: must be a non-empty set of active categories.
  const categoryConnect = await resolveCategoryConnect(body.categoryIds);

  const updated = await getDb().expertProfile.update({
    where: { id: expert.id },
    data: {
      ...(body.firstName !== undefined ? { firstName: body.firstName } : {}),
      ...(body.lastName !== undefined ? { lastName: body.lastName } : {}),
      ...(body.headline !== undefined ? { headline: body.headline } : {}),
      ...(body.bio !== undefined ? { bio: body.bio } : {}),
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.businessName !== undefined ? { businessName: body.businessName } : {}),
      ...(body.languages !== undefined ? { languages: body.languages } : {}),
      ...(body.serviceAreas !== undefined ? { serviceAreas: body.serviceAreas } : {}),
      ...(body.consultationRate !== undefined
        ? { 
            consultationRateCents: amountToCents(body.consultationRate),
            pricingUpdatedAt: new Date()
          }
        : {}),
      ...(body.experienceYears !== undefined ? { experienceYears: body.experienceYears } : {}),
      ...(body.availabilityStatus ? { availabilityStatus: body.availabilityStatus } : {}),
      ...(categoryConnect ? { categories: { set: categoryConnect } } : {}),
      ...(body.otherCategory !== undefined ? { otherCategory: body.otherCategory || null } : {}),
      ...(body.avatarMediaId !== undefined ? { avatarMediaId: body.avatarMediaId } : {}),
    },
    include: { categories: true, avatarMedia: true, subscriptions: { where: { status: "active" }, take: 1, include: { plan: true } } },
  });
  const updatedSubActive = updated.subscriptions.length > 0;
  const updatedSubState = await resolveSubscriptionState(updated.id, updatedSubActive);
  const data = toExpertMeDto(updated, {
    user,
    categories: updated.categories,
    subscriptionActive: updatedSubActive,
    subscriptionStatus: updatedSubState.subscriptionStatus,
    subscriptionMessage: updatedSubState.subscriptionMessage,
    maxBanners: updated.subscriptions[0]?.plan?.maxBanners || 0,
  });
  return {
    data,
    message: getMessage("expertProfileUpdated"),
  };
}

/**
 * Validate a categoryIds array and return a Prisma connect/set list ([{ id }]).
 * Returns null when categoryIds is not provided (caller leaves the relation
 * untouched). Throws when the array is empty or references missing/inactive
 * categories — experts must always have at least one valid category.
 */
export async function resolveCategoryConnect(categoryIds) {
  if (categoryIds === undefined) return null;
  if (!Array.isArray(categoryIds) || categoryIds.length === 0) {
    throw badRequest("atLeastOneCategoryRequired", "VALIDATION_ERROR", "categoryIds");
  }
  const unique = [...new Set(categoryIds)];
  const found = await getDb().category.findMany({
    where: { id: { in: unique }, isActive: true },
    select: { id: true },
  });
  if (found.length !== unique.length) {
    throw badRequest("categoriesInvalidOrInactive", "VALIDATION_ERROR", "categoryIds");
  }
  return unique.map((id) => ({ id }));
}

export async function submitOnboarding(auth, body) {
  const db = getDb();
  const expert = await db.expertProfile.findFirst({ where: { userId: auth.userId } });
  if (!expert) throw notFound("expertProfileNotFound");

  // Validate avatar if provided
  if (body.avatarMediaId) {
    const media = await db.mediaAsset.findFirst({
      where: { id: body.avatarMediaId, ownerUserId: auth.userId, status: "ready" }
    });
    if (!media) throw badRequest("invalidAvatarMediaAsset");
  }

  if (body.consultationRate !== undefined && body.consultationRate < 15) {
    throw badRequest("consultationRateTooLow");
  }

  // Resolve categories when provided (must be a non-empty set of active categories).
  const categoryConnect = await resolveCategoryConnect(body.categoryIds);

  await db.$transaction(async (tx) => {
    // Save profile data + mark onboarding complete in one shot
    await tx.expertProfile.update({
      where: { id: expert.id },
      data: {
        ...(body.headline !== undefined ? { headline: body.headline } : {}),
        ...(body.bio !== undefined ? { bio: body.bio } : {}),
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(body.businessName !== undefined ? { businessName: body.businessName } : {}),
        ...(body.languages !== undefined ? { languages: body.languages } : {}),
        ...(body.serviceAreas !== undefined ? { serviceAreas: body.serviceAreas } : {}),
        ...(body.consultationRate !== undefined
          ? { consultationRateCents: amountToCents(body.consultationRate) }
          : {}),
        ...(body.experienceYears !== undefined ? { experienceYears: body.experienceYears } : {}),
        ...(categoryConnect ? { categories: { set: categoryConnect } } : {}),
        ...(body.otherCategory !== undefined ? { otherCategory: body.otherCategory || null } : {}),
        ...(body.avatarMediaId !== undefined ? { avatarMediaId: body.avatarMediaId } : {}),
        onboardingCompletedAt: new Date(),
        verificationStatus: "pending",
      },
    });

    const existing = await tx.expertVerification.findFirst({
      where: { expertProfileId: expert.id },
      orderBy: { submittedAt: "desc" },
    });
    if (existing) {
      await tx.expertVerification.update({
        where: { id: existing.id },
        data: { status: "pending", submittedAt: new Date() },
      });
    } else {
      await tx.expertVerification.create({
        data: { expertProfileId: expert.id, status: "pending" },
      });
    }
  });

  return { submitted: true };
}

export async function getVerification(auth) {
  const expert = await getDb().expertProfile.findFirst({ where: { userId: auth.userId } });
  if (!expert) throw notFound("expertProfileNotFound");
  const verification = await getDb().expertVerification.findFirst({
    where: { expertProfileId: expert.id },
    orderBy: { submittedAt: "desc" },
    include: { documents: { include: { media: true } } },
  });
  return toExpertVerificationDto(verification, verification?.documents ?? []);
}

export async function submitVerificationDocuments(auth, body) {
  const db = getDb();
  const expert = await db.expertProfile.findFirst({ where: { userId: auth.userId } });
  if (!expert) throw notFound("expertProfileNotFound");

  // Validate submitted media IDs — must exist, belong to this user, and be ready
  const docIds = [];
  if (body.primaryId) docIds.push(body.primaryId);
  if (body.secondaryId) docIds.push(body.secondaryId);

  if (docIds.length === 0) {
    throw badRequest("atLeastOneDocumentRequired", "VALIDATION_ERROR", "primaryId");
  }

  const mediaAssets = await db.mediaAsset.findMany({
    where: {
      id: { in: docIds },
      ownerUserId: auth.userId,
      status: "ready",
    },
  });

  if (mediaAssets.length !== docIds.length) {
    const foundIds = new Set(mediaAssets.map((m) => m.id));
    const missing = docIds.filter((id) => !foundIds.has(id));
    throw badRequest(
      `Document media asset(s) not found or not ready: ${missing.join(", ")}`,
      "INVALID_MEDIA",
      "primaryId"
    );
  }

  await db.$transaction(async (tx) => {
    let verification = await tx.expertVerification.findFirst({
      where: { expertProfileId: expert.id },
      orderBy: { submittedAt: "desc" },
    });
    if (!verification) {
      verification = await tx.expertVerification.create({
        data: { expertProfileId: expert.id, status: "in_progress" },
      });
    } else {
      await tx.expertVerification.update({
        where: { id: verification.id },
        data: { status: "in_progress", submittedAt: new Date() },
      });
    }

    for (const media of mediaAssets) {
      await tx.expertVerificationDocument.create({
        data: {
          verificationId: verification.id,
          mediaId: media.id,
          docType: body.docType || "government_id",
        },
      });
    }

    // Documents uploaded successfully — verification is now in review.
    await tx.expertProfile.update({
      where: { id: expert.id },
      data: { verificationStatus: "in_progress" },
    });
  });

  return {
    submitted: true,
    documentCount: docIds.length,
    primaryId: docIds[0],
    secondaryId: docIds[1] || null,
  };
}

/**
 * Resubmit verification documents after a rejection.
 *
 * Only allowed when verificationStatus is "rejected" or "resubmit_required".
 * In a single transaction:
 *   1. Resets the existing ExpertVerification row back to "in_progress".
 *   2. Deletes the old ExpertVerificationDocument rows.
 *   3. Creates fresh ExpertVerificationDocument rows from the new media IDs.
 *   4. Flips ExpertProfile.verificationStatus → "in_progress".
 */
export async function resubmitVerificationDocuments(auth, body) {
  const db = getDb();
  const expert = await db.expertProfile.findFirst({ where: { userId: auth.userId } });
  if (!expert) throw notFound("expertProfileNotFound");

  const ALLOWED_STATUSES = ["rejected", "resubmit_required"];
  if (!ALLOWED_STATUSES.includes(expert.verificationStatus)) {
    throw badRequest("resubmitNotAllowed");
  }

  // Validate submitted media IDs — must exist, belong to this user, and be ready.
  const docIds = [];
  if (body.primaryId) docIds.push(body.primaryId);
  if (body.secondaryId) docIds.push(body.secondaryId);

  if (docIds.length === 0) {
    throw badRequest("atLeastOneDocumentRequired", "VALIDATION_ERROR", "primaryId");
  }

  const mediaAssets = await db.mediaAsset.findMany({
    where: { id: { in: docIds }, ownerUserId: auth.userId, status: "ready" },
  });

  if (mediaAssets.length !== docIds.length) {
    const foundIds = new Set(mediaAssets.map((m) => m.id));
    const missing = docIds.filter((id) => !foundIds.has(id));
    throw badRequest(
      `Document media asset(s) not found or not ready: ${missing.join(", ")}`,
      "INVALID_MEDIA",
      "primaryId"
    );
  }

  await db.$transaction(async (tx) => {
    // Find the latest verification row.
    const verification = await tx.expertVerification.findFirst({
      where: { expertProfileId: expert.id },
      orderBy: { submittedAt: "desc" },
    });

    if (!verification) {
      // Edge case: no verification row yet — create one fresh.
      const created = await tx.expertVerification.create({
        data: { expertProfileId: expert.id, status: "in_progress", submittedAt: new Date() },
      });
      for (const media of mediaAssets) {
        await tx.expertVerificationDocument.create({
          data: {
            verificationId: created.id,
            mediaId: media.id,
            docType: body.docType || "government_id",
          },
        });
      }
    } else {
      // Reset the verification row.
      await tx.expertVerification.update({
        where: { id: verification.id },
        data: {
          status: "in_progress",
          submittedAt: new Date(),
          reviewedAt: null,
          reviewNotes: null,
        },
      });

      // Remove old documents so admin only sees the fresh set.
      await tx.expertVerificationDocument.deleteMany({
        where: { verificationId: verification.id },
      });

      // Insert the new documents.
      for (const media of mediaAssets) {
        await tx.expertVerificationDocument.create({
          data: {
            verificationId: verification.id,
            mediaId: media.id,
            docType: body.docType || "government_id",
          },
        });
      }
    }

    // Flip the profile status so the login gate re-routes correctly.
    await tx.expertProfile.update({
      where: { id: expert.id },
      data: { verificationStatus: "in_progress" },
    });
  });

  return {
    submitted: true,
    documentCount: docIds.length,
    primaryId: docIds[0],
    secondaryId: docIds[1] || null,
  };
}

export async function getDashboard(auth) {
  const { expert, subscriptionActive } = await getExpertProfileOrThrow(auth);
  const subState = await resolveSubscriptionState(expert.id, subscriptionActive);
  const db = getDb();

  const now = new Date();
  const startOfWeek = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  const [
    pendingQuoteCount,
    activeConsultationCount,
    unreadNotificationCount,
    earningsWeek,
    earningsToday,
    earningsMonth,
    subscription,
    latestQuote,
    latestMessage,
    lastCompleted,
    lifetimeEarnings,
    totalConsultationsCompleted,
    consultationsThisMonth,
    satisfactionReviews,
    recentEarningsLedger,
  ] = await Promise.all([
    db.quoteRequest.count({
      where: { expertId: expert.id, status: { in: ["pending_expert_review", "submitted"] } },
    }),
    // Dashboard "Consultations" tile = today's consultations that actually went ahead
    // (accepted / in progress / completed). Field name stays activeConsultationCount
    // for Flutter compatibility.
    db.consultation.count({
      where: {
        expertId: expert.id,
        status: { in: ["accepted", "in_progress", "completed"] },
        requestedAt: { gte: startOfDay },
      },
    }),
    // clearedAt must be excluded here too — notifications are soft-deleted, and a
    // cleared item must not keep the dashboard badge lit (see notification-service).
    // recipientRole keeps a dual-role account's customer notifications out of the
    // expert dashboard badge.
    db.notification.count({
      where: {
        userId: auth.userId,
        recipientRole: { in: ["expert", "all"] },
        readAt: null,
        clearedAt: null,
      },
    }),
    db.expertEarningsLedger.aggregate({
      where: { expertProfileId: expert.id, createdAt: { gte: startOfWeek } },
      _sum: { netCents: true },
    }),
    db.expertEarningsLedger.aggregate({
      where: { expertProfileId: expert.id, createdAt: { gte: startOfDay } },
      _sum: { netCents: true },
    }),
    db.expertEarningsLedger.aggregate({
      where: { expertProfileId: expert.id, createdAt: { gte: startOfMonth } },
      _sum: { netCents: true },
    }),
    // Active subscription (with plan) for the subscription card
    db.expertSubscription.findFirst({
      where: { expertProfileId: expert.id, status: "active" },
      orderBy: { createdAt: "desc" },
      include: { plan: { select: { name: true } } },
    }),
    // Recent Activity → NEW REQUEST: latest quote received but not yet reviewed/accepted
    db.quoteRequest.findFirst({
      where: { expertId: expert.id, status: { in: ["pending_expert_review", "submitted"] } },
      orderBy: { createdAt: "desc" },
      include: { customer: { select: { firstName: true, lastName: true } } },
    }),
    // Recent Activity → LATEST MESSAGE: latest inbound message across this expert's conversations
    db.message.findFirst({
      where: {
        senderUserId: { not: auth.userId },
        conversation: { expertId: expert.id },
      },
      orderBy: { createdAt: "desc" },
      include: {
        conversation: { include: { customer: { select: { firstName: true, lastName: true } } } },
      },
    }),
    // Recent Activity → COMPLETED: last finished call (with review if present)
    db.consultation.findFirst({
      where: { expertId: expert.id, status: "completed" },
      orderBy: { endedAt: "desc" },
      include: {
        customer: { select: { firstName: true, lastName: true } },
        review: { select: { rating: true, comment: true } },
      },
    }),
    db.expertEarningsLedger.aggregate({
      where: { expertProfileId: expert.id },
      _sum: { netCents: true },
    }),
    db.consultation.count({
      where: { expertId: expert.id, status: "completed" },
    }),
    db.consultation.count({
      where: { expertId: expert.id, status: "completed", endedAt: { gte: startOfMonth } },
    }),
    // Satisfaction: count total published reviews and those with rating >= 4
    db.review.findMany({
      where: { expertId: expert.id, status: "published" },
      select: { rating: true },
    }),
    db.expertEarningsLedger.findMany({
      where: { expertProfileId: expert.id, createdAt: { gte: new Date(startOfDay.getTime() - 6 * 24 * 60 * 60 * 1000) } },
      select: { netCents: true, createdAt: true },
    }),
  ]);

  const earningsTrend = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(startOfDay);
    d.setDate(d.getDate() - i);
    const endOfThatDay = new Date(d);
    endOfThatDay.setDate(endOfThatDay.getDate() + 1);

    const sumCents = recentEarningsLedger
      .filter((e) => e.createdAt >= d && e.createdAt < endOfThatDay)
      .reduce((acc, curr) => acc + curr.netCents, 0);

    earningsTrend.push({
      day: d.toLocaleDateString("en-US", { weekday: "short" }),
      netIncomeCents: sumCents,
    });
  }

  // Satisfaction rate: % of published reviews with rating >= 4
  const totalReviews = satisfactionReviews.length;
  const positiveReviews = satisfactionReviews.filter((r) => r.rating >= 4).length;
  const satisfactionRate = totalReviews > 0 ? Math.round((positiveReviews / totalReviews) * 100) : null;

  return toExpertDashboardDto({
    expert,
    pendingQuoteCount,
    activeConsultationCount,
    unreadNotificationCount,
    earningsThisWeekCents: earningsWeek._sum.netCents ?? 0,
    earningsTodayCents: earningsToday._sum.netCents ?? 0,
    earningsThisMonthCents: earningsMonth._sum.netCents ?? 0,
    lifetimeEarningsCents: lifetimeEarnings._sum.netCents ?? 0,
    totalConsultationsCompleted: totalConsultationsCompleted - consultationsThisMonth,
    consultationsThisMonth,
    satisfactionRate,
    earningsTrend,
    subscriptionActive,
    subscriptionStatus: subState.subscriptionStatus,
    subscriptionMessage: subState.subscriptionMessage,
    subscription,
    latestQuote,
    latestMessage,
    lastCompleted,
  });
}

export async function getRatingSummary(auth) {
  const expert = await getDb().expertProfile.findFirst({ where: { userId: auth.userId } });
  if (!expert) throw notFound("expertProfileNotFound");
  const reviews = await getDb().review.groupBy({
    by: ["rating"],
    where: { expertId: expert.id, status: "published" },
    _count: true,
  });
  const dist = { five: 0, four: 0, three: 0, two: 0, one: 0 };
  for (const r of reviews) {
    if (r.rating === 5) dist.five = r._count;
    if (r.rating === 4) dist.four = r._count;
    if (r.rating === 3) dist.three = r._count;
    if (r.rating === 2) dist.two = r._count;
    if (r.rating === 1) dist.one = r._count;
  }
  return {
    averageRating: Number(expert.ratingAvg),
    reviewCount: expert.ratingCount,
    distribution: dist,
  };
}

export async function getMyReviews(auth, query) {
  const expert = await getDb().expertProfile.findFirst({ where: { userId: auth.userId } });
  if (!expert) throw notFound("expertProfileNotFound");
  return getExpertReviews(expert.id, query);
}

export async function getSettings(auth) {
  const { expert } = await getExpertProfileOrThrow(auth);
  return toExpertSettingsDto(expert.settings);
}

export async function updateSettings(auth, body) {
  const expert = await getDb().expertProfile.findFirst({
    where: { userId: auth.userId },
    include: { settings: true },
  });
  if (!expert) throw notFound("expertProfileNotFound");
  const settings = await getDb().expertSettings.upsert({
    where: { expertProfileId: expert.id },
    create: { expertProfileId: expert.id, preferences: body.preferences || {} },
    update: { preferences: body.preferences || {} },
  });
  return toExpertSettingsDto(settings);
}

export async function deleteExpertAccount(auth) {
  const db = getDb();
  await db.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: auth.userId },
      data: { status: "deleted", deletedAt: new Date(), firebaseUid: null },
    });
    
    await tx.expertProfile.updateMany({
      where: { userId: auth.userId },
      data: { 
        availabilityStatus: "offline", 
        searchEligible: false,
        isFeatured: false
      }
    });
  });

  await cancelBillingForDeletedUser(auth.userId);
  return { deleted: true };
}
