import { centsToAmount, fullName, resolveMediaUrl, toIso } from "./common.js";

export function toCategoryRefDto(category) {
  return {
    id: category.id,
    slug: category.slug,
    name: category.name,
  };
}

// viewerUserId: signed-in user's id; isOwnProfile lets clients disable chat/consult on their own expert card.
export function toExpertPublicDto(expert, { categories, isSaved, viewerUserId } = {}) {
  const cats = categories ?? expert.categories ?? [];
  return {
    id: expert.id,
    firstName: expert.firstName,
    lastName: expert.lastName,
    avatarUrl: resolveMediaUrl(expert.avatarMedia?.storageKey),
    categories: cats.map(toCategoryRefDto),
    headline: expert.headline,
    bio: expert.bio,
    title: expert.title ?? null,
    businessName: expert.businessName ?? null,
    languages: expert.languages ?? [],
    serviceAreas: expert.serviceAreas ?? [],
    consultationRate: centsToAmount(expert.consultationRateCents),
    currency: expert.currency,
    experienceYears: expert.experienceYears,
    availabilityStatus: expert.availabilityStatus,
    verificationStatus: expert.verificationStatus,
    rating: expert.ratingCount > 0 ? Number(expert.ratingAvg) : null,
    reviewCount: expert.ratingCount,
    foundingMember: expert.foundingMember,
    isFeatured: expert.isFeatured ?? false,
    isOwnProfile: Boolean(viewerUserId) && expert.userId === viewerUserId,
    ...(isSaved !== undefined ? { isSaved } : {}),
  };
}

export function toExpertMeDto(
  expert,
  {
    user,
    categories,
    subscriptionActive = false,
    subscriptionStatus = "no_subscription",
    subscriptionMessage = null,
    maxBanners = 0,
  }
) {
  return {
    ...toExpertPublicDto(expert, { categories, viewerUserId: user.id }),
    userId: user.id,
    email: user.email,
    phone: user.phone,
    hasPassword: Boolean(user.passwordHash),
    passwordUpdatedAt: user.passwordUpdatedAt ? toIso(user.passwordUpdatedAt) : null,
    pricingUpdatedAt: expert.pricingUpdatedAt ? toIso(expert.pricingUpdatedAt) : null,
    onboardingStep: expert.onboardingStep,
    onboardingComplete: Boolean(expert.onboardingCompletedAt),
    searchEligible: expert.searchEligible,
    subscriptionActive,
    subscriptionStatus,
    subscriptionMessage,
    maxBanners,
    // Stripe Connect payout setup flags — used by the Flutter Payment & Payouts screen.
    // kycComplete: legacy flag for older app builds (in-app KYC form) — true once a
    //   Stripe account exists. Unchanged so those builds still reach the bank step.
    // payoutsActive: Stripe can send this expert transfers (cached from Stripe; the
    //   live answer is GET /billing/experts/connect/status). Use this in new builds.
    kycComplete: Boolean(expert.stripeAccountId),
    payoutsActive: Boolean(expert.stripeTransfersActive),
    updatedAt: toIso(expert.updatedAt),
  };
}

export function toExpertReviewDto(review) {
  const customer = review.customer;
  const consultation = review.consultation;
  const expert = review.expert;

  return {
    id: review.id,
    rating: review.rating,
    comment: review.comment,
    customerName: customer ? fullName(customer.firstName, customer.lastName) : "Customer",
    customerInitials: customer?.firstName?.charAt(0)?.toUpperCase() ?? "?",
    customerAvatarUrl: resolveMediaUrl(customer?.avatarMedia?.storageKey) ?? null,
    consultationTitle: consultation?.title || "Consultation",
    serviceDate: consultation?.endedAt ? toIso(consultation.endedAt) : null,
    // Generate a shorter recognizable ID for display purposes from the UUID
    projectId: consultation?.id ? `#PRJ-${consultation.id.split('-')[0].toUpperCase()}` : null,
    durationMinutes: consultation?.durationSeconds ? Math.round(consultation.durationSeconds / 60) : 0,
    expertAssigned: expert ? fullName(expert.firstName, expert.lastName) : "Expert",
    // Note: The database does not currently support expertise chips on reviews. 
    // Sending static chips for the UI until the DB model is updated.
    expertiseChips: ["Detail Oriented", "Professional", "Technical Proficiency"],
    createdAt: toIso(review.createdAt),
  };
}

export function toExpertVerificationDto(verification, documents = []) {
  return {
    status: verification?.status ?? "unverified",
    submittedAt: verification ? toIso(verification.submittedAt) : null,
    reviewedAt: verification ? toIso(verification.reviewedAt) : null,
    reviewNotes: verification?.reviewNotes ?? null,
    documents: documents.map((doc) => ({
      id: doc.id,
      mediaId: doc.mediaId,
      docType: doc.docType,
      mimeType: doc.media?.mimeType ?? null,
      url: resolveMediaUrl(doc.media?.storageKey),
    })),
  };
}

export function toExpertDashboardDto({
  expert,
  pendingQuoteCount,
  activeConsultationCount,
  unreadNotificationCount,
  earningsThisWeekCents,
  earningsTodayCents = 0,
  earningsThisMonthCents = 0,
  lifetimeEarningsCents = 0,
  totalConsultationsCompleted = 0,
  consultationsThisMonth = 0,
  satisfactionRate = null,
  earningsTrend = [],
  subscriptionActive,
  subscriptionStatus = "no_subscription",
  subscriptionMessage = null,
  subscription = null,
  latestQuote = null,
  latestMessage = null,
  lastCompleted = null,
}) {
  return {
    availabilityStatus: expert.availabilityStatus,
    verificationStatus: expert.verificationStatus,
    subscriptionActive,
    subscriptionStatus,
    subscriptionMessage,
    pendingQuoteCount,
    activeConsultationCount,
    unreadNotificationCount,
    earningsThisWeekCents,
    earningsTodayCents,
    earningsThisMonthCents,
    lifetimeEarningsCents,
    totalConsultationsCompleted,
    consultationsThisMonth,
    satisfactionRate,
    earningsTrend,
    subscription: toDashboardSubscriptionDto(subscription),
    recentActivity: {
      newRequest: toNewRequestActivityDto(latestQuote),
      latestMessage: toLatestMessageActivityDto(latestMessage),
      lastCompleted: toLastCompletedActivityDto(lastCompleted),
    },
  };
}

function toDashboardSubscriptionDto(subscription) {
  if (!subscription) return null;
  return {
    planName: subscription.plan?.name ?? null,
    maxBanners: subscription.plan?.maxBanners ?? 0,
    status: subscription.status,
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
    currentPeriodEnd: toIso(subscription.currentPeriodEnd),
  };
}

function toNewRequestActivityDto(quote) {
  if (!quote) return null;
  return {
    type: "quote",
    id: quote.id,
    title: quote.title,
    description: quote.description,
    customerName: fullName(quote.customer?.firstName, quote.customer?.lastName) || "Customer",
    status: quote.status,
    createdAt: toIso(quote.createdAt),
  };
}

function toLatestMessageActivityDto(message) {
  if (!message) return null;
  const customer = message.conversation?.customer;
  return {
    conversationId: message.conversationId,
    peerName: fullName(customer?.firstName, customer?.lastName) || "Customer",
    preview: message.body ?? null,
    createdAt: toIso(message.createdAt),
  };
}

function toLastCompletedActivityDto(consultation) {
  if (!consultation) return null;
  return {
    consultationId: consultation.id,
    customerName: fullName(consultation.customer?.firstName, consultation.customer?.lastName) || "Customer",
    endedAt: toIso(consultation.endedAt),
    rating: consultation.review?.rating ?? null,
    comment: consultation.review?.comment ?? null,
  };
}

export function toExpertSettingsDto(settings) {
  return {
    preferences: settings?.preferences ?? {},
    updatedAt: settings?.updatedAt ? toIso(settings.updatedAt) : null,
  };
}

export function expertDisplayName(expertOrUser) {
  if (!expertOrUser) return "Expert";
  if (expertOrUser.firstName) {
    return fullName(expertOrUser.firstName, expertOrUser.lastName);
  }
  if (expertOrUser.customerProfile) {
    return fullName(
      expertOrUser.customerProfile.firstName,
      expertOrUser.customerProfile.lastName
    );
  }
  return expertOrUser.email?.split("@")[0] ?? "Expert";
}
