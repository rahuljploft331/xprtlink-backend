import { Router } from "express";
import { ResponseFormatter } from "@xprtlink/shared/utils/responseFormatter.js";
import { asyncHandler } from "@xprtlink/shared/middleware/asyncHandler.js";
import { authenticate, optionalAuthenticate, requireRole } from "@xprtlink/shared/middleware/auth.js";
import { expertMeUpdateRequestSchema, expertOnboardingRequestSchema, expertSettingsUpdateRequestSchema, expertVerificationDocumentsRequestSchema } from "@xprtlink/shared/contracts";
import * as svc from "../services/expertService.js";
import * as bannerCtrl from "../controllers/banners.controller.js";
import { getMessage } from "@xprtlink/shared/utils/messages.js";
import { parsePagination } from "@xprtlink/shared/utils/pagination.js";


const router = Router();

router.get(
  "/featured",
  optionalAuthenticate,
  asyncHandler(async (req, res) => {
    const { limit } = parsePagination(req.query, { defaultLimit: 10, maxLimit: 50 });
    const categoryId = req.query.categoryId;
    const data = await svc.getFeatured(limit, categoryId, req.auth);
    return ResponseFormatter.success(res, { message: getMessage("featuredExperts"), data });
  })
);

router.get(
  "/trending",
  optionalAuthenticate,
  asyncHandler(async (req, res) => {
    const { limit } = parsePagination(req.query, { defaultLimit: 10, maxLimit: 50 });
    const categoryId = req.query.categoryId;
    const data = await svc.getTrending(limit, categoryId, req.auth);
    return ResponseFormatter.success(res, { message: getMessage("trendingExperts"), data });
  })
);

router.get(
    "/banners/public",
    optionalAuthenticate,
    asyncHandler(async (req, res) => {
      const data = await bannerCtrl.getPublicBanners(req.query.categoryId, req.query, req.auth);
      return ResponseFormatter.success(res, { data });
  })
);

router.post(
  "/banners/:id/click",
  optionalAuthenticate,
  asyncHandler(async (req, res) => {
    await bannerCtrl.recordBannerClick(req.params.id, bannerCtrl.bannerViewerKey(req));
    return ResponseFormatter.success(res, { message: getMessage("updatedSuccessfully") });
  })
);

router.get(
  "/me",
  authenticate,
  requireRole("expert"),
  asyncHandler(async (req, res) => {
    const result = await svc.getExpertMe(req.auth);
    return ResponseFormatter.success(res, { message: result.message, data: result.data });
  })
);

router.patch(
  "/me",
  authenticate,
  requireRole("expert"),
  asyncHandler(async (req, res) => {
    const body = expertMeUpdateRequestSchema.parse(req.body);
    const result = await svc.updateExpertMe(req.auth, body);
    return ResponseFormatter.success(res, { message: result.message, data: result.data });
  })
);

router.post(
  "/me/onboarding/submit",
  authenticate,
  requireRole("expert"),
  asyncHandler(async (req, res) => {
    const body = expertOnboardingRequestSchema.parse(req.body);
    const data = await svc.submitOnboarding(req.auth, body);
    return ResponseFormatter.success(res, { message: getMessage("onboardingSubmitted"), data });
  })
);

router.get(
  "/me/verification",
  authenticate,
  requireRole("expert"),
  asyncHandler(async (req, res) => {
    const data = await svc.getVerification(req.auth);
    return ResponseFormatter.success(res, { message: getMessage("verificationStatus"), data });
  })
);

router.post(
  "/me/verification/documents",
  authenticate,
  requireRole("expert"),
  asyncHandler(async (req, res) => {
    const body = expertVerificationDocumentsRequestSchema.parse(req.body);
    const data = await svc.submitVerificationDocuments(req.auth, body);
    return ResponseFormatter.success(res, { message: getMessage("documentsSubmitted"), data });
  })
);

router.post(
  "/me/verification/resubmit",
  authenticate,
  requireRole("expert"),
  asyncHandler(async (req, res) => {
    const body = expertVerificationDocumentsRequestSchema.parse(req.body);
    const data = await svc.resubmitVerificationDocuments(req.auth, body);
    return ResponseFormatter.success(res, { message: getMessage("resubmitSubmitted"), data });
  })
);

router.get(
  "/me/dashboard",
  authenticate,
  requireRole("expert"),
  asyncHandler(async (req, res) => {
    const data = await svc.getDashboard(req.auth);
    return ResponseFormatter.success(res, { message: getMessage("dashboard"), data });
  })
);

router.get(
  "/me/rating-summary",
  authenticate,
  requireRole("expert"),
  asyncHandler(async (req, res) => {
    const data = await svc.getRatingSummary(req.auth);
    return ResponseFormatter.success(res, { message: getMessage("ratingSummary"), data });
  })
);

router.get(
  "/me/reviews",
  authenticate,
  requireRole("expert"),
  asyncHandler(async (req, res) => {
    const data = await svc.getMyReviews(req.auth, req.query);
    return ResponseFormatter.paginated(res, { message: getMessage("reviews"), ...data });
  })
);

router.get(
  "/me/settings",
  authenticate,
  requireRole("expert"),
  asyncHandler(async (req, res) => {
    const data = await svc.getSettings(req.auth);
    return ResponseFormatter.success(res, { message: getMessage("settings"), data });
  })
);

router.patch(
  "/me/settings",
  authenticate,
  requireRole("expert"),
  asyncHandler(async (req, res) => {
    const body = expertSettingsUpdateRequestSchema.parse(req.body);
    const data = await svc.updateSettings(req.auth, body);
    return ResponseFormatter.success(res, { message: getMessage("settingsUpdated"), data });
  })
);

router.post(
  "/me/delete",
  authenticate,
  requireRole("expert"),
  asyncHandler(async (req, res) => {
    const data = await svc.deleteExpertAccount(req.auth);
    return ResponseFormatter.success(res, { message: getMessage("accountDeleted"), data });
  })
);

router.get(
  "/me/banners",
  authenticate,
  requireRole("expert"),
  asyncHandler(async (req, res) => {
    const data = await bannerCtrl.getMyBanners(req.auth);
    return ResponseFormatter.success(res, { data });
  })
);

router.post(
  "/me/banners",
  authenticate,
  requireRole("expert"),
  asyncHandler(async (req, res) => {
    // We expect { mediaUrl, linkUrl, isActive }
    const data = await bannerCtrl.createBanner(req.auth, req.body);
    return ResponseFormatter.success(res, { data });
  })
);

router.delete(
  "/me/banners/:id",
  authenticate,
  requireRole("expert"),
  asyncHandler(async (req, res) => {
    await bannerCtrl.deleteBanner(req.auth, req.params.id);
    return ResponseFormatter.success(res, { message: getMessage("bannerDeleted") });
  })
);


router.get(
  "/:id/reviews",
  optionalAuthenticate,
  asyncHandler(async (req, res) => {
    const data = await svc.getExpertReviews(req.params.id, req.query);
    return ResponseFormatter.paginated(res, { message: getMessage("expertReviews"), ...data });
  })
);

router.get(
  "/:id/availability",
  optionalAuthenticate,
  asyncHandler(async (req, res) => {
    const data = await svc.getExpertAvailability(req.params.id);
    return ResponseFormatter.success(res, { message: getMessage("availability"), data });
  })
);

router.get(
  "/:id",
  optionalAuthenticate,
  asyncHandler(async (req, res) => {
    const data = await svc.getExpertById(req.params.id, req.auth);
    return ResponseFormatter.success(res, { message: getMessage("expertProfile"), data });
  })
);

export default router;
