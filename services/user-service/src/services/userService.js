import { getDb } from "@xprtlink/shared/db";
import { issueTokens, loadUserContext, revokeRefreshToken, lookupRefreshToken, revokeAllUserSessions } from "@xprtlink/shared/auth/tokens.js";
import { hashPassword, verifyPassword, verifyTokenHash } from "@xprtlink/shared/auth/password.js";
import { logger } from "@xprtlink/shared/lib/logger.js";
const log = logger.child({ module: "userService" });
import {
  createAndDeliverOtp,
  findValidOtpChallenge,
  verifyOtpCode,
} from "@xprtlink/shared/auth/otp.js";
import { getOtpConfig } from "@xprtlink/shared/auth/otpDelivery.js";
import { verifyFirebaseIdToken, isFirebaseConfigured } from "@xprtlink/shared/auth/firebaseAdmin.js";
import { signCompletionToken, verifyCompletionToken } from "@xprtlink/shared/auth/jwt.js";
import { toAuthSessionDto } from "@xprtlink/shared/mappers/auth.mapper.js";
import { toCustomerMeDto, toCustomerPublicDto } from "@xprtlink/shared/mappers/customer.mapper.js";
import { toExpertPublicDto } from "@xprtlink/shared/mappers/expert.mapper.js";
import { badRequest, conflict, notFound, unauthorized, forbidden } from "@xprtlink/shared/utils/errors.js";
import { cancelBillingForDeletedUser } from "@xprtlink/shared/lib/billingHooks.js";
import { parsePagination, paginatedResult } from "@xprtlink/shared/utils/pagination.js";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "@xprtlink/shared/constants/index.js";

// ─── Session ──────────────────────────────────────────────────────────────────

export async function getSession(req) {
  const user = await loadUserContext(req.auth.userId);
  if (!user || user.status !== "active") throw unauthorized("sessionInvalid");

  const role = req.auth.role;
  const subscriptionActive = Boolean(user.expertProfile?.subscriptions?.length);

  const db = getDb();
  const latestToken = await db.refreshToken.findFirst({
    where: { userId: user.id, role, revokedAt: null },
    orderBy: { createdAt: "desc" }
  });

  const isPrimaryCallDevice = latestToken 
    ? (req.auth.iat >= Math.floor(latestToken.createdAt.getTime() / 1000) - 5)
    : true;

  return toAuthSessionDto({
    user,
    role,
    customerProfile: user.customerProfile,
    expertProfile: user.expertProfile,
    gates: { expertSubscriptionActive: subscriptionActive, isPrimaryCallDevice },
  });
}

// ─── Registration (2-step) ────────────────────────────────────────────────────
//
// Step 1 → POST /auth/register
//   Creates User with status=pending_verification (email + phone required).
//   Sends OTP to phone by default (or email if otpChannel=email).
//
// Step 2 → POST /auth/otp/verify  { purpose: "register" }
//   Verifies OTP, creates profile, activates account, issues tokens.

const claimedAvailabilityFilter = {
  status: { notIn: ["pending_verification", "deleted"] },
  deletedAt: null,
};

async function assertIdentifierAvailable({ email, phone, excludeUserId }) {
  const db = getDb();
  if (email) {
    const row = await db.user.findFirst({
      where: {
        email,
        ...claimedAvailabilityFilter,
        ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
      },
    });
    if (row) {
      throw conflict("emailAlreadyExists", "EMAIL_TAKEN");
    }
  }
  if (phone) {
    const row = await db.user.findFirst({
      where: {
        phone,
        ...claimedAvailabilityFilter,
        ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
      },
    });
    if (row) {
      throw conflict("phoneAlreadyInUse", "PHONE_TAKEN");
    }
  }
}

export const ROLE_LABEL = { customer: "Customer", expert: "Expert" };
const otherRoleOf = (role) => (role === "customer" ? "expert" : "customer");
export const roleParams = (role) => ({ role: ROLE_LABEL[role] ?? "account", otherRole: ROLE_LABEL[otherRoleOf(role)] });
const profileKey = (role) => (role === "customer" ? "customerProfile" : "expertProfile");
const roleHash = (user, role) => user[profileKey(role)]?.passwordHash ?? null;

// Password a freshly created profile starts with: the hash of the account's other
// profile when adding a second role (the user proved it at register), else the
// hash staged on the users row by the first-time register.
async function resolveInitialPasswordHash(tx, userId) {
  const u = await tx.user.findUnique({
    where: { id: userId },
    select: {
      passwordHash: true,
      passwordUpdatedAt: true,
      customerProfile: { select: { passwordHash: true } },
      expertProfile: { select: { passwordHash: true } },
    },
  });
  const passwordHash =
    u?.customerProfile?.passwordHash ?? u?.expertProfile?.passwordHash ?? u?.passwordHash ?? null;
  return passwordHash ? { passwordHash, passwordUpdatedAt: new Date() } : {};
}

async function createProfileForRole(
  tx,
  userId,
  role,
  firstName,
  lastName,
  { categoryIds, otherCategory, avatarMediaId, withPassword = false, passwordHash } = {}
) {
  const pw = passwordHash
    ? { passwordHash, passwordUpdatedAt: new Date() }
    : withPassword
    ? await resolveInitialPasswordHash(tx, userId)
    : {};
  if (role === "customer") {
    return tx.user.update({
      where: { id: userId },
      data: {
        customerProfile: {
          create: { firstName, lastName, ...pw, ...(avatarMediaId ? { avatarMediaId } : {}) },
        },
      },
      include: profileInclude(),
    });
  }

  // Resolve the expert's categories (many-to-many). Keep only the provided IDs
  // that map to active categories; if none are valid, fall back to the first
  // active category so every expert always has at least one.
  let resolvedCategoryIds = [];
  const requested = Array.isArray(categoryIds) ? [...new Set(categoryIds)] : [];
  if (requested.length > 0) {
    const active = await tx.category.findMany({
      where: { id: { in: requested }, isActive: true },
      select: { id: true },
    });
    resolvedCategoryIds = active.map((c) => c.id);
  }
  // A custom-only expert stays uncategorised until an admin approves their suggested category.
  if (resolvedCategoryIds.length === 0 && !otherCategory) {
    const category = await tx.category.findFirst({
      where: { isActive: true },
      orderBy: { sortOrder: "asc" },
    });
    if (!category) throw badRequest("noCategoriesConfigured");
    resolvedCategoryIds = [category.id];
  }

  return tx.user.update({
    where: { id: userId },
    data: {
      expertProfile: {
        create: {
          firstName,
          lastName,
          ...pw,
          ...(resolvedCategoryIds.length ? { categories: { connect: resolvedCategoryIds.map((id) => ({ id })) } } : {}),
          ...(otherCategory ? { otherCategory } : {}),
          consultationRateCents: 0,
          ...(avatarMediaId ? { avatarMediaId } : {}),
          settings: { create: { preferences: {} } },
        },
      },
    },
    include: profileInclude(),
  });
}

function profileInclude() {
  return {
    customerProfile: true,
    expertProfile: {
      include: { subscriptions: { where: { status: "active" }, take: 1 } },
    },
  };
}

async function ensureProfileForRole(user, role, firstName, lastName) {
  const hasProfile =
    role === "customer" ? Boolean(user.customerProfile) : Boolean(user.expertProfile);
  if (hasProfile) return user;

  const resolvedFirst = firstName ?? user.customerProfile?.firstName ?? user.expertProfile?.firstName ?? "User";
  const resolvedLast = lastName ?? user.customerProfile?.lastName ?? user.expertProfile?.lastName ?? "";

  return createProfileForRole(getDb(), user.id, role, resolvedFirst, resolvedLast);
}

export async function register(body) {
  const {
    role,
    email,
    phone,
    password,
    firstName,
    lastName,
    otpChannel = "phone",
    categoryIds,
    otherCategory,
    avatarMediaId,
  } = body;

  const db = getDb();
  let existingActiveUserWithEmail = null;

  if (email) {
    existingActiveUserWithEmail = await db.user.findFirst({
      where: { email, ...claimedAvailabilityFilter },
      include: { customerProfile: true, expertProfile: true }
    });
  }

  if (existingActiveUserWithEmail) {
    const hasRequestedRole = role === "customer"
      ? Boolean(existingActiveUserWithEmail.customerProfile)
      : Boolean(existingActiveUserWithEmail.expertProfile);

    if (hasRequestedRole) {
      throw conflict("emailAlreadyExists", "EMAIL_TAKEN");
    }

    // Proof of ownership is the phone: it must match the account's phone and have
    // been OTP-verified (checked below). The password typed here becomes the new
    // role's own password, independent of the other role's.
    if (existingActiveUserWithEmail.phone !== phone) {
      throw conflict("emailRegisteredWithDifferentPhone", "PHONE_MISMATCH");
    }
  } else {
    // Pre-flight availability check (fast-fails common case; real enforcement is inside the transaction)
    await assertIdentifierAvailable({ email, phone });

    // Fast-fail if there is already an active pending registration session with this phone (different email)
    if (phone) {
      const pendingWithSamePhone = await db.user.findFirst({
        where: {
          phone,
          status: "pending_verification",
          ...(email ? { email: { not: email } } : {}),
        },
      });
      if (pendingWithSamePhone) {
        const activeOtp = await db.otpChallenge.findFirst({
          where: {
            userId: pendingWithSamePhone.id,
            purpose: "register",
            consumedAt: null,
            expiresAt: { gt: new Date() },
          },
        });
        if (activeOtp) {
          throw conflict("mobileRegistrationInProgress", "REGISTRATION_IN_PROGRESS");
        }
      }
    }

    // Fast-fail if there is already an active pending registration session with this email (different phone)
    if (email) {
      const pendingWithSameEmail = await db.user.findFirst({
        where: {
          email,
          status: "pending_verification",
          ...(phone ? { phone: { not: phone } } : {}),
        },
      });
      if (pendingWithSameEmail) {
        const activeOtp = await db.otpChallenge.findFirst({
          where: {
            userId: pendingWithSameEmail.id,
            purpose: "register",
            consumedAt: null,
            expiresAt: { gt: new Date() },
          },
        });
        if (activeOtp) {
          throw conflict("emailRegistrationInProgress", "REGISTRATION_IN_PROGRESS");
        }
      }
    }
  }

  // Require phone to be pre-verified via OTP (consumed verify_phone challenge within 30 min)
  const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000);
  const phoneVerification = await getDb().otpChallenge.findFirst({
    where: {
      phone,
      purpose: "verify_phone",
      consumedAt: { not: null, gte: thirtyMinAgo },
    },
    orderBy: { createdAt: "desc" },
  });
  if (!phoneVerification) {
    throw badRequest(
      "Phone number must be verified before registration. Please verify your phone first.",
      "PHONE_NOT_VERIFIED",
      "phone"
    );
  }

  const passwordHash = await hashPassword(password);
  const termsAcceptedAt = new Date();

  let userId;

  try {
    userId = await db.$transaction(async (tx) => {
      // Re-check availability inside the transaction to close the TOCTOU window.
      // The partial unique indexes (added in Phase 1) provide the ultimate guard,
      // but this gives a clearer error message before hitting the constraint.
      if (email && !existingActiveUserWithEmail) {
        const dup = await tx.user.findFirst({
          where: { email, ...claimedAvailabilityFilter },
        });
        if (dup) throw conflict("emailAlreadyExists", "EMAIL_TAKEN");
      }
      if (phone && !existingActiveUserWithEmail) {
        const dup = await tx.user.findFirst({
          where: { phone, ...claimedAvailabilityFilter },
        });
        if (dup) throw conflict("phoneAlreadyInUse", "PHONE_TAKEN");
      }

      if (existingActiveUserWithEmail) {
        return existingActiveUserWithEmail.id;
      }

      // Look for any pending user that matches EITHER identifier.
      // If we find them, delete all but one to free up the unique constraints,
      // and update the remaining one to act as our new pending user.
      const pendings = await tx.user.findMany({
        where: {
          status: "pending_verification",
          OR: [
            ...(email ? [{ email }] : []),
            ...(phone ? [{ phone }] : []),
          ],
        },
      });

      if (pendings.length > 0) {
        const now = new Date();
        for (const p of pendings) {
          const hasDifferentEmail = Boolean(phone && p.phone === phone && p.email && p.email !== email);
          const hasDifferentPhone = Boolean(email && p.email === email && p.phone && p.phone !== phone);

          if (hasDifferentEmail || hasDifferentPhone) {
            const activeOtp = await tx.otpChallenge.findFirst({
              where: {
                userId: p.id,
                purpose: "register",
                consumedAt: null,
                expiresAt: { gt: now },
              },
            });

            if (activeOtp) {
              if (hasDifferentEmail) {
                throw conflict("mobileRegistrationInProgress", "REGISTRATION_IN_PROGRESS");
              }
              if (hasDifferentPhone) {
                throw conflict("emailRegistrationInProgress", "REGISTRATION_IN_PROGRESS");
              }
            }
          }
        }

        const [keep, ...rest] = pendings;
        for (const p of rest) {
          await tx.otpChallenge.deleteMany({ where: { userId: p.id } }).catch(() => {});
          await tx.user.delete({ where: { id: p.id } });
        }
        await tx.otpChallenge.updateMany({
          where: { userId: keep.id, purpose: "register", consumedAt: null },
          data: { consumedAt: now },
        });
        await tx.user.update({
          where: { id: keep.id },
          data: { email, phone, passwordHash, termsAcceptedAt },
        });
        return keep.id;
      }

      const user = await tx.user.create({
        data: {
          email,
          phone,
          passwordHash,
          termsAcceptedAt,
          status: "pending_verification",
        },
      });
      return user.id;
    });
  } catch (err) {
    // Handle Prisma unique constraint violation (P2002) from the partial unique indexes
    if (err?.code === "P2002") {
      const field = err.meta?.target?.includes("email") ? "email" : "phone";
      throw conflict(
        field === "email" ? "emailAlreadyExists" : "phoneAlreadyInUse",
        field === "email" ? "EMAIL_TAKEN" : "PHONE_TAKEN"
      );
    }
    throw err;
  }

  return createAndDeliverOtp({
    email: otpChannel === "email" ? email : undefined,
    phone: otpChannel === "phone" ? phone : undefined,
    purpose: "register",
    channel: otpChannel,
    userId,
    registrationData: {
      role,
      firstName,
      lastName,
      otpChannel,
      categoryIds,
      otherCategory,
      avatarMediaId,
      ...(existingActiveUserWithEmail ? { passwordHash } : {}),
    },
  });
}

// Enumeration safety: for an unknown account (or a role the account doesn't have)
// we still write an OTP row — same resend cooldown, attempt counting and response
// shape as a real one — but deliver nothing and mark it so it can never succeed.
async function sendDummyOtp({ email, phone, purpose, channel, role }) {
  return createAndDeliverOtp({
    email,
    phone,
    purpose,
    channel: channel ?? (phone ? "phone" : "email"),
    userId: null,
    registrationData: { role: role ?? null, dummy: true },
    skipDelivery: true,
  });
}

// ─── Login ────────────────────────────────────────────────────────────────────

export async function login(body) {
  const { role, email, phone, password } = body;
  if (!email && !phone) throw badRequest("emailOrPhoneRequired", "VALIDATION_ERROR", "email");

  const db = getDb();
  const user = await db.user.findFirst({
    where: email ? { email, deletedAt: null } : { phone, deletedAt: null },
    include: {
      customerProfile: true,
      expertProfile: { include: { subscriptions: { where: { status: "active" }, take: 1 } } },
    },
  });

  const hasRequestedRole = user
    ? role === "customer"
      ? Boolean(user.customerProfile)
      : role === "expert"
      ? Boolean(user.expertProfile)
      : true
    : false;

  if (!user || !hasRequestedRole) {
    // M7: constant-time dummy compare to prevent timing-based email enumeration.
    // Without this, nonexistent emails return ~0ms while valid ones take ~100ms (bcrypt).
    await verifyPassword("__dummy_password_that_never_matches__", "$2b$10$abcdefghijklmnopqrstuvuXzGO7fMC7VYzWH4HmM0vXcB9tBr7bq");
    // Phone login is OTP-based and has no credentials to fail — answer exactly like a
    // known account (a code is "sent") so unknown phones can't be told apart.
    if (phone) return { needsOtp: true, ...(await sendDummyOtp({ phone, purpose: "login", channel: "phone", role })) };
    throw unauthorized("invalidRoleCredentials", "UNAUTHORIZED", roleParams(role));
  }

  if (phone) {
    // Phone auth relies on OTP; we don't verify password here
  } else {
    // One generic failure for every cause (wrong password, other role's password,
    // no password set) so nothing about the account leaks. A missing hash still
    // pays for a bcrypt compare to keep timing uniform.
    const hash = roleHash(user, role) ?? "$2b$10$abcdefghijklmnopqrstuvuXzGO7fMC7VYzWH4HmM0vXcB9tBr7bq";
    const valid = await verifyPassword(password, hash);
    if (!valid || !roleHash(user, role)) {
      throw unauthorized("invalidRoleCredentials", "UNAUTHORIZED", roleParams(role));
    }
  }

  // Give a clear, actionable error instead of a generic 401
  if (user.status === "pending_verification") {
    throw forbidden(
      "Account not verified. Please check your email/phone for the verification code.",
      "EMAIL_NOT_VERIFIED"
    );
  }

  if (user.status === "suspended") {
    throw forbidden("accountSuspended", "ACCOUNT_SUSPENDED");
  }

  if (user.status !== "active") throw unauthorized("invalidCredentials");

  if (phone) {
    const otpResult = await createAndDeliverOtp({
      phone,
      purpose: "login",
      channel: "phone",
      userId: user.id,
      registrationData: { role },
    });
    return { needsOtp: true, ...otpResult };
  }

  const tokens = await issueTokens(user, role);
  if (!tokens) throw badRequest("noProfileForRole", "PROFILE_MISSING", null, { role });
  return tokens;
}

// ─── Logout & Token Refresh ───────────────────────────────────────────────────

export async function logout(userId, refreshToken, deviceToken) {
  if (refreshToken) {
    await revokeRefreshToken(refreshToken);
  } else {
    // No specific token provided — revoke ALL sessions for this user as a safety measure
    await revokeAllUserSessions(userId);
  }

  // Remove the device's push token so the user stops receiving
  // notifications on this device after logout.
  // 1. If deviceToken is provided, delete all records with this token regardless of userId
  //    so neither this user nor any other user receives pushes on this logged-out physical device.
  // 2. If deviceToken is not provided, delete all device tokens for this userId as a fallback.
  const db = getDb();
  if (deviceToken) {
    await db.deviceToken.deleteMany({
      where: { token: deviceToken },
    }).catch(() => {});
  } else {
    await db.deviceToken.deleteMany({
      where: { userId },
    }).catch(() => {});
  }
}

export async function refresh(refreshToken, role) {
  if (!refreshToken) throw unauthorized("refreshTokenRequired");

  // O(1) SHA-256 indexed lookup — no more linear scan of all active tokens
  const result = await lookupRefreshToken(refreshToken, role);
  if (!result) throw unauthorized("invalidRefreshToken");

  const issued = await issueTokens(result.user, result.resolvedRole, { isRefresh: true });
  if (!issued) throw unauthorized("sessionInvalid");
  return issued;
}

// ─── OTP ──────────────────────────────────────────────────────────────────────

export async function sendOtp(body) {
  const { email, phone, purpose, role } = body;
  if (!email && !phone) throw badRequest("emailOrPhoneRequired");

  if (purpose === "register" || purpose === "reset_password") {
    throw badRequest(
      "Use the dedicated endpoints for registration and password resets.",
      "INVALID_PURPOSE"
    );
  }

  const db = getDb();
  let user = null;
  let userId = body.userId || null;
  let registrationData = body.registrationData || null;

  if (purpose === "login") {
    user = await db.user.findFirst({
      where: email ? { email, deletedAt: null } : { phone, deletedAt: null },
      include: { customerProfile: true, expertProfile: true },
    });
    const hasRole =
      !role || (role === "customer" ? Boolean(user?.customerProfile) : role === "expert" ? Boolean(user?.expertProfile) : true);
    if (!user || !hasRole) {
      return sendDummyOtp({ email, phone, purpose, channel: phone ? "phone" : "email", role });
    }
    userId = user.id;
    if (!registrationData) {
      const targetRole = role || (user.expertProfile && !user.customerProfile ? "expert" : "customer");
      registrationData = { role: targetRole };
    }
  }

  const channel = phone ? "phone" : "email";
  return createAndDeliverOtp({
    email,
    phone,
    purpose,
    channel,
    userId,
    registrationData,
  });
}

/**
 * Verify an OTP code.
 *
 * Purpose = "register":
 *   Atomically creates the user profile, activates the account, stamps
 *   emailVerifiedAt/phoneVerifiedAt, and returns full auth tokens.
 *   This is the completion step of the 2-step registration flow.
 *
 * Purpose = "verify_email" | "verify_phone":
 *   Stamps the corresponding verified timestamp on an already-active user.
 *   Returns { verified: true }.
 *
 * Purpose = "reset_password":
 *   Validates the code only (actual password update is in resetPassword()).
 *   Returns { verified: true }.
 */
export async function verifyOtp(body) {
  const { email, phone, code, purpose } = body;
  if (!email && !phone) throw badRequest("emailOrPhoneRequired");

  const db = getDb();
  const challenge = await findValidOtpChallenge({ email, phone, purpose });
  await verifyOtpCode(challenge, code);
  // Decoy challenge (unknown account) — never redeemable; same error as a wrong code.
  if (challenge.registrationData?.dummy) throw badRequest("otpIncorrect", "INVALID_OTP", email ? "email" : "phone");

  if (purpose === "reset_password") {
    return { verified: true };
  }

  if (purpose === "login") {
    const user = await db.$transaction(async (tx) => {
      await tx.otpChallenge.update({
        where: { id: challenge.id },
        data: { consumedAt: new Date() },
      });
      if (challenge.userId) {
        return tx.user.findUnique({
          where: { id: challenge.userId },
          include: {
            customerProfile: true,
            expertProfile: { include: { subscriptions: { where: { status: "active" }, take: 1 } } },
          },
        });
      }
      return tx.user.findFirst({
        where: {
          ...(challenge.phone ? { phone: challenge.phone } : { email: challenge.email }),
          deletedAt: null,
        },
        include: {
          customerProfile: true,
          expertProfile: { include: { subscriptions: { where: { status: "active" }, take: 1 } } },
        },
      });
    });

    if (!user) throw badRequest("otpIncorrect", "INVALID_OTP", email ? "email" : "phone");

    const targetRole = challenge.registrationData?.role || (user.expertProfile && !user.customerProfile ? "expert" : "customer");
    const tokens = await issueTokens(user, targetRole);
    if (!tokens) throw badRequest("noProfileForRole", "PROFILE_MISSING", null, { role: targetRole });
    return tokens;
  }

  if (purpose === "register") {
    if (!challenge.registrationData || !challenge.userId) {
      throw badRequest(
        "Registration session expired. Please register again.",
        "REGISTRATION_EXPIRED"
      );
    }

    const { role, firstName, lastName, otpChannel, categoryIds, otherCategory, avatarMediaId, passwordHash: roleOwnHash } =
      challenge.registrationData;

    // Validate the optional sign-up avatar: it must be a "ready" avatar asset
    // owned by the user completing registration. Invalid/foreign/unready ids are
    // ignored (profile is created without an avatar) rather than failing signup.
    let resolvedAvatarMediaId = null;
    if (avatarMediaId) {
      const media = await db.mediaAsset.findFirst({
        where: {
          id: avatarMediaId,
          ownerUserId: challenge.userId,
          purpose: "avatar",
          status: "ready",
        },
        select: { id: true },
      });
      if (media) resolvedAvatarMediaId = media.id;
    }

    // C1: Only stamp the channel that was actually verified.
    // The other channel remains null until it is separately verified.
    const verifiedViaPhone = otpChannel === "phone" || (!otpChannel && challenge.phone);

    // Check if phone was pre-verified before registration (signup screen flow).
    // When otpChannel=email, the register challenge won't have phone — look it up from the User row.
    let phonePreVerified = false;
    if (!verifiedViaPhone) {
      const pendingUser = await db.user.findUnique({ where: { id: challenge.userId }, select: { phone: true } });
      if (pendingUser?.phone) {
        const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000);
        const consumed = await db.otpChallenge.findFirst({
          where: {
            phone: pendingUser.phone,
            purpose: "verify_phone",
            consumedAt: { not: null, gte: thirtyMinAgo },
          },
          orderBy: { createdAt: "desc" },
        });
        phonePreVerified = Boolean(consumed);
      }
    }

    const user = await db.$transaction(async (tx) => {
      await tx.otpChallenge.update({
        where: { id: challenge.id },
        data: { consumedAt: new Date() },
      });

      await tx.user.update({
        where: { id: challenge.userId },
        data: {
          status: "active",
          ...(verifiedViaPhone || phonePreVerified
            ? { phoneVerifiedAt: new Date() }
            : {}),
          ...(!verifiedViaPhone
            ? { emailVerifiedAt: new Date() }
            : {}),
        },
      });

      return createProfileForRole(tx, challenge.userId, role, firstName, lastName, {
        categoryIds,
        otherCategory,
        avatarMediaId: resolvedAvatarMediaId,
        withPassword: true,
        passwordHash: roleOwnHash,
      });
    });

    // Create default notification preferences for the newly verified user
    const defaults = DEFAULT_NOTIFICATION_PREFERENCES[role] ?? {};
    await db.notificationPreference.create({
      data: { userId: challenge.userId, preferences: defaults },
    }).catch(() => { /* ignore if already exists */ });

    const tokens = await issueTokens(user, role);
    if (!tokens) throw badRequest("failedToCreateSession");
    return tokens;
  }

  if (purpose === "verify_phone" && challenge.registrationData?.isSocialCompletion) {
    const { role, firstName, lastName } = challenge.registrationData;

    const user = await db.$transaction(async (tx) => {
      await tx.otpChallenge.update({
        where: { id: challenge.id },
        data: { consumedAt: new Date() },
      });

      await tx.user.update({
        where: { id: challenge.userId },
        data: {
          status: "active",
          phoneVerifiedAt: new Date(),
        },
      });

      return createProfileForRole(tx, challenge.userId, role, firstName, lastName);
    });

    // Create default notification preferences for the newly verified user
    const socialDefaults = DEFAULT_NOTIFICATION_PREFERENCES[role] ?? {};
    await db.notificationPreference.create({
      data: { userId: challenge.userId, preferences: socialDefaults },
    }).catch(() => { /* ignore if already exists */ });

    const tokens = await issueTokens(user, role);
    if (!tokens) throw badRequest("failedToCreateSession");
    return tokens;
  }

  await db.$transaction([
    db.otpChallenge.update({
      where: { id: challenge.id },
      data: { consumedAt: new Date() },
    }),
    // Only stamp verified timestamps if the challenge is linked to an existing user
    // (pre-registration phone verification won't have a userId)
    ...(purpose === "verify_email" && challenge.userId
      ? [db.user.update({ where: { id: challenge.userId }, data: { emailVerifiedAt: new Date() } })]
      : []),
    ...(purpose === "verify_phone" && challenge.userId
      ? [db.user.update({ where: { id: challenge.userId }, data: { phoneVerifiedAt: new Date() } })]
      : []),
  ]);

  return { verified: true };
}

export async function resendOtp(body) {
  const { email, phone, purpose } = body;
  const db = getDb();
  const prevChallenge = await db.otpChallenge.findFirst({
    where: {
      purpose,
      ...(email ? { email } : { phone }),
    },
    orderBy: { createdAt: "desc" },
  });

  return sendOtp({
    ...body,
    userId: prevChallenge?.userId,
    registrationData: prevChallenge?.registrationData,
  });
}

// ─── Password ─────────────────────────────────────────────────────────────────

export async function forgotPassword(body) {
  const { email, phone } = body;
  const db = getDb();

  // Check whether this email/phone actually belongs to an active account.
  // If not found, we silently return the same success-shaped response to
  // prevent user enumeration (attacker cannot tell if an email is registered).
  const user = await db.user.findFirst({
    where: {
      ...(email ? { email } : { phone }),
      deletedAt: null,
      status: { not: "pending_verification" },
    },
    include: { customerProfile: { select: { id: true } }, expertProfile: { select: { id: true } } },
  });

  // Reset is per role. If the caller names a role, that profile must exist; if
  // not (older clients), fall back to the only profile, or both when they have two.
  const role = body.role === "customer" || body.role === "expert" ? body.role : null;
  const { ttlMs } = getOtpConfig();
  const channel = email ? "email" : "phone";

  // A missing role looks exactly like an unknown account: same 200 shape, same
  // cooldown behaviour, nothing delivered, and the code can never be redeemed.
  if (!user || (role && !user[profileKey(role)])) {
    try {
      await sendDummyOtp({ email, phone, purpose: "reset_password", channel, role });
    } catch (err) {
      log.error({ err: err.message }, "[forgotPassword] dummy OTP failed:");
    }
    return { sent: true, role, expiresInSeconds: ttlMs / 1000, channel };
  }


  // Await so the OTP challenge row is persisted before we respond. Previously this
  // was fire-and-forget, which raced the immediate /password/reset call and made
  // findValidOtpChallenge miss the row (400 OTP_EXPIRED). Delivery failures are
  // still logged rather than thrown, preserving the enumeration-safe 200 shape.
  try {
    await createAndDeliverOtp({
      email,
      phone,
      purpose: "reset_password",
      channel: email ? "email" : "phone",
      registrationData: { role },
    });
  } catch (err) {
    log.error({ err: err.message }, "[forgotPassword] OTP delivery failed:");
  }

  return { sent: true, role, expiresInSeconds: ttlMs / 1000, channel: email ? "email" : "phone" };
}

export async function resetPassword(body) {
  const { email, phone, code, newPassword } = body;
  const challenge = await findValidOtpChallenge({ email, phone, purpose: "reset_password" });
  await verifyOtpCode(challenge, code);

  const db = getDb();
  const user = await db.user.findFirst({
    where: email ? { email, deletedAt: null } : { phone, deletedAt: null },
    include: { customerProfile: { select: { id: true } }, expertProfile: { select: { id: true } } },
  });

  // Role was recorded when the code was requested. No role (older clients) =
  // every profile on the account, which is the previous behaviour.
  const role = challenge.registrationData?.role ?? null;
  // Decoy challenge, deleted account, or a role the account doesn't have: all
  // look exactly like a wrong code.
  if (challenge.registrationData?.dummy || !user || (role && !user[profileKey(role)])) {
    throw badRequest("otpIncorrect", "INVALID_OTP", email ? "email" : "phone");
  }
  const roles = role ? [role] : ["customer", "expert"].filter((r) => user[profileKey(r)]);
  const passwordHash = await hashPassword(newPassword);
  const passwordUpdatedAt = new Date();

  await db.$transaction([
    ...roles.map((r) =>
      r === "customer"
        ? db.customerProfile.updateMany({ where: { userId: user.id }, data: { passwordHash, passwordUpdatedAt } })
        : db.expertProfile.updateMany({ where: { userId: user.id }, data: { passwordHash, passwordUpdatedAt } })
    ),
    db.otpChallenge.update({
      where: { id: challenge.id },
      data: { consumedAt: new Date() },
    }),
    // C3: revoke this role's sessions (legacy tokens with no role included) so an
    // attacker is locked out; the user's other role stays signed in.
    db.refreshToken.updateMany({
      where: {
        userId: user.id,
        revokedAt: null,
        ...(role ? { OR: [{ role }, { role: null }] } : {}),
      },
      data: { revokedAt: new Date() },
    }),
  ]);
  return { reset: true, role };
}

export async function changePassword(userId, body, role) {
  const { currentPassword, newPassword } = body;
  const db = getDb();
  const user = await db.user.findUnique({
    where: { id: userId },
    include: { customerProfile: true, expertProfile: true },
  });
  if (!user) throw notFound("userNotFound");
  if (role !== "customer" && role !== "expert") throw badRequest("noProfileForRole", "PROFILE_MISSING", null, { role });

  const params = roleParams(role);
  const valid = await verifyPassword(currentPassword, roleHash(user, role));
  if (!valid) throw badRequest("currentRolePasswordIncorrect", "INVALID_CURRENT_PASSWORD", "currentPassword", params);

  const data = { passwordHash: await hashPassword(newPassword), passwordUpdatedAt: new Date() };
  await db.$transaction([
    role === "customer"
      ? db.customerProfile.update({ where: { userId }, data })
      : db.expertProfile.update({ where: { userId }, data }),
    // C3: revoke this role's sessions (legacy tokens with no role included)
    db.refreshToken.updateMany({
      where: { userId, revokedAt: null, OR: [{ role }, { role: null }] },
      data: { revokedAt: new Date() },
    }),
  ]);
  return { changed: true, role, hasOtherRole: Boolean(user[profileKey(otherRoleOf(role))]) };
}

// ─── Change mobile number ─────────────────────────────────────────────────────
//
// Two-step, OTP-verified flow. Phone lives on the shared User row, so this works
// for both customers and experts (any authenticated user).
//
// Step 1 → POST /auth/phone/change/request  { phone }
//   Validates the new number is E.164, not already in use, and different from the
//   current one, then delivers an OTP to the NEW number (purpose=change_phone).
//
// Step 2 → POST /auth/phone/change/verify   { phone, code }
//   Verifies the OTP, updates user.phone, stamps phoneVerifiedAt, and revokes all
//   other sessions as a security measure (mirrors password reset/change).

export async function requestPhoneChange(userId, body) {
  const { phone } = body;
  const db = getDb();

  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user) throw notFound("userNotFound");
  if (user.status !== "active") throw unauthorized("sessionInvalid");

  if (user.phone && user.phone === phone) {
    throw badRequest("samePhoneNumber", "PHONE_UNCHANGED", "phone");
  }

  // Uniqueness — reject if another account already claims this number
  await assertIdentifierAvailable({ phone, excludeUserId: userId });

  // Reuse the verify_phone OTP purpose (the shared OtpPurpose enum). The challenge
  // is stamped with this userId so verifyPhoneChange can bind it to this account.
  return createAndDeliverOtp({
    phone,
    purpose: "verify_phone",
    channel: "phone",
    userId,
  });
}

export async function verifyPhoneChange(userId, body) {
  const { phone, code } = body;
  const db = getDb();

  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user) throw notFound("userNotFound");
  if (user.status !== "active") throw unauthorized("sessionInvalid");

  // Re-check availability at confirm time (guards against a race between step 1 and 2)
  await assertIdentifierAvailable({ phone, excludeUserId: userId });

  const challenge = await findValidOtpChallenge({ phone, purpose: "verify_phone" });

  // Bind the challenge to this user — a change-phone challenge is always stamped
  // with the requesting userId (registration pre-verify challenges have userId=null).
  if (challenge.userId !== userId) {
    throw badRequest("otpExpiredOrNotFound", "OTP_EXPIRED", "phone");
  }

  await verifyOtpCode(challenge, code);

  try {
    await db.$transaction([
      db.otpChallenge.update({
        where: { id: challenge.id },
        data: { consumedAt: new Date() },
      }),
      db.user.update({
        where: { id: userId },
        data: { phone, phoneVerifiedAt: new Date() },
      }),
    ]);
  } catch (err) {
    if (err?.code === "P2002") {
      throw conflict("phoneAlreadyInUse", "PHONE_TAKEN");
    }
    throw err;
  }

  return { changed: true, phone };
}

// ─── Availability check ───────────────────────────────────────────────────────

export async function checkAvailability(query) {
  const db = getDb();
  const result = {};
  if (query.email) {
    const row = await db.user.findFirst({
      where: { email: query.email, ...claimedAvailabilityFilter },
      include: { customerProfile: true, expertProfile: true },
    });
    // If the user exists but doesn't have both profiles, we must return available: true
    // so the frontend allows them to verify OTP and add the missing profile via /register
    result.emailAvailable = !row || (!row.customerProfile || !row.expertProfile);
  }
  if (query.mobile || query.phone) {
    let phone = query.mobile || query.phone;
    // Normalize: URL query strings decode '+' as space — restore the leading '+'
    phone = phone.trim().replace(/^\s/, "+");
    if (!phone.startsWith("+")) phone = `+${phone}`;
    const row = await db.user.findFirst({
      where: { phone, ...claimedAvailabilityFilter },
      include: { customerProfile: true, expertProfile: true },
    });
    // Same logic as email: allow proceeding if they might be adding a missing profile
    result.phoneAvailable = !row || (!row.customerProfile || !row.expertProfile);
  }
  return result;
}

export async function socialLogin(body) {
  const { idToken, role, firstName, lastName } = body;

  if (!isFirebaseConfigured()) {
    throw badRequest("socialLoginNotConfigured", "NOT_IMPLEMENTED");
  }

  let decoded;
  try {
    decoded = await verifyFirebaseIdToken(idToken);
  } catch {
    throw unauthorized("invalidSocialAuthToken");
  }

  const firebaseUid = decoded.uid;
  const email = decoded.email ?? null;
  const db = getDb();
  const include = profileInclude();

  let user = await db.user.findUnique({ where: { firebaseUid }, include });

  if (!user && email && decoded.email_verified) {
    user = await db.user.findFirst({ where: { email, deletedAt: null }, include });
    if (user) {
      if (!user.firebaseUid) {
        throw conflict("emailRegisteredWithPassword", "SOCIAL_LINKING_NOT_ALLOWED");
      }
      user = await db.user.update({
        where: { id: user.id },
        data: { firebaseUid },
        include,
      });
    }
  }

  if (!user) {
    const nameParts = decoded.name?.trim().split(/\s+/) ?? [];
    user = await db.user.create({
      data: {
        email,
        firebaseUid,
        emailVerifiedAt: decoded.email_verified ? new Date() : null,
        status: "pending_verification",
      },
      include,
    });

    if (!user.phone) {
      return {
        needsProfileCompletion: true,
        missing: ["phone"],
        completionToken: signCompletionToken({
          sub: user.id,
          role,
          firstName: firstName ?? nameParts[0] ?? "User",
          lastName: lastName ?? nameParts.slice(1).join(" ") ?? "",
        }),
      };
    }
  }

  if (!user.phone || user.status === "pending_verification") {
    return {
      needsProfileCompletion: true,
      missing: user.phone ? [] : ["phone"],
      completionToken: signCompletionToken({
        sub: user.id,
        role,
        firstName: firstName ?? user.customerProfile?.firstName ?? user.expertProfile?.firstName ?? "User",
        lastName: lastName ?? user.customerProfile?.lastName ?? user.expertProfile?.lastName ?? "",
      }),
    };
  }

  if (user.status === "suspended" || user.status === "deleted") {
    throw forbidden("accountSuspendedContactSupport", "ACCOUNT_SUSPENDED");
  }

  user = await ensureProfileForRole(user, role, firstName, lastName);

  if (user.status === "pending_verification") {
    user = await db.user.update({
      where: { id: user.id },
      data: { status: "active" },
      include,
    });

    // Create default notification preferences for the newly verified user
    const defaults = DEFAULT_NOTIFICATION_PREFERENCES[role] ?? {};
    await db.notificationPreference.create({
      data: { userId: user.id, preferences: defaults },
    }).catch(() => { /* ignore if already exists */ });
  }

  const tokens = await issueTokens(user, role);
  if (!tokens) throw badRequest("noProfileForRole", "PROFILE_MISSING", null, { role });
  return tokens;
}

export async function socialComplete(body) {
  const { completionToken, phone } = body;

  let decoded;
  try {
    decoded = verifyCompletionToken(completionToken);
  } catch {
    throw badRequest("profileCompletionSessionExpired", "COMPLETION_EXPIRED");
  }

  const { sub: userId, role } = decoded;
  const firstName = body.firstName ?? decoded.firstName;
  const lastName = body.lastName ?? decoded.lastName;
  const db = getDb();

  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user) throw notFound("userNotFound");
  if (user.phone && user.status !== "pending_verification") {
    throw badRequest("phoneAlreadyProvided", "PHONE_ALREADY_SET", "phone");
  }

  await assertIdentifierAvailable({ phone, excludeUserId: userId });

  await db.user.update({
    where: { id: userId },
    data: { phone, termsAcceptedAt: new Date() },
  });

  return createAndDeliverOtp({
    phone,
    purpose: "verify_phone",
    channel: "phone",
    userId,
    registrationData: { role, firstName, lastName, isSocialCompletion: true },
  });
}

// ─── Stale-account cleanup ────────────────────────────────────────────────────

/**
 * Deletes pending_verification users created more than `maxAgeMinutes` ago
 * that have no attached profile (i.e. they never completed Step 2).
 *
 * Safe to call from a cron job or the admin "Maintenance" panel.
 * All related rows (refresh_tokens, otp_challenges) are cascade-deleted.
 *
 * @param {number} maxAgeMinutes  Default: 60. Ghost accounts older than this are removed.
 */
export async function cleanupStalePendingUsers({ maxAgeMinutes = 1440 } = {}) {
  const db = getDb();
  const cutoff = new Date(Date.now() - maxAgeMinutes * 60 * 1000);

  // Find candidate users — pending_verification, no profile, created before cutoff
  const candidates = await db.user.findMany({
    where: {
      status: "pending_verification",
      createdAt: { lt: cutoff },
      customerProfile: null,
      expertProfile: null,
    },
    select: { id: true, email: true, phone: true },
    take: 500,
  });

  if (candidates.length === 0) return { deleted: 0 };

  const candidateIds = candidates.map((u) => u.id);

  // Exclude users who still have a live (non-expired, unconsumed) OTP challenge
  // so we don't delete someone who is in the middle of verifying
  const activeOtps = await db.otpChallenge.findMany({
    where: {
      userId: { in: candidateIds },
      consumedAt: null,
      expiresAt: { gt: new Date() },
    },
    select: { userId: true },
  });

  const protectedIds = new Set(activeOtps.map((o) => o.userId));
  const deletableIds = candidateIds.filter((id) => !protectedIds.has(id));

  if (deletableIds.length === 0) return { deleted: 0 };

  const result = await db.user.deleteMany({
    where: { id: { in: deletableIds } },
  });

  return { deleted: result.count };
}

// findValidOtp removed — use @xprtlink/shared/auth/otp.js

// ─── Customer profile & discoveries ──────────────────────────────────────────

export async function getCustomerMe(auth) {
  const user = await loadUserContext(auth.userId);
  if (!user?.customerProfile) throw notFound("customerProfileNotFound");
  return toCustomerMeDto({ profile: user.customerProfile, user });
}

export async function updateCustomerMe(auth, body) {
  const db = getDb();
  const profile = await db.customerProfile.findFirst({ where: { userId: auth.userId } });
  if (!profile) throw notFound("customerProfileNotFound");

  if (body.avatarMediaId) {
    const media = await db.mediaAsset.findFirst({
      where: { id: body.avatarMediaId, ownerUserId: auth.userId, status: "ready" }
    });
    if (!media) throw badRequest("invalidAvatarMediaAsset");
  }

  const updated = await db.customerProfile.update({
    where: { id: profile.id },
    data: {
      ...(body.firstName ? { firstName: body.firstName } : {}),
      ...(body.lastName ? { lastName: body.lastName } : {}),
      ...(body.avatarMediaId !== undefined ? { avatarMediaId: body.avatarMediaId } : {}),
    },
    include: { avatarMedia: true },
  });
  const user = await db.user.findUnique({ where: { id: auth.userId } });
  return toCustomerMeDto({ profile: updated, user });
}

export async function deleteCustomerAccount(auth) {
  await getDb().user.update({
    where: { id: auth.userId },
    data: { status: "deleted", deletedAt: new Date(), firebaseUid: null },
  });
  // One user row can hold an expert profile too: stop its Stripe billing.
  await cancelBillingForDeletedUser(auth.userId);
  return { deleted: true };
}

export async function getRecentlyViewed(auth, query) {
  const { page, limit, skip } = parsePagination(query);
  const db = getDb();
  const [rows, total] = await Promise.all([
    db.customerRecentlyViewed.findMany({
      where: { 
        customerProfileId: auth.customerProfileId,
        expert: { user: { status: "active" } }
      },
      orderBy: { viewedAt: "desc" },
      skip,
      take: limit,
      include: { expert: { include: { categories: true, avatarMedia: true } } },
    }),
    db.customerRecentlyViewed.count({ 
      where: { 
        customerProfileId: auth.customerProfileId,
        expert: { user: { status: "active" } }
      } 
    }),
  ]);
  const items = rows.map((r) => ({
    ...toExpertPublicDto(r.expert, { viewerUserId: auth.userId }),
    viewedAt: r.viewedAt.toISOString(),
  }));
  return paginatedResult(items, { page, limit, total });
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Guard route path params before they reach Prisma. A malformed id would
// otherwise surface as an unhandled Prisma P2023 (invalid UUID) → 500.
function assertUuid(value, field = "expertId") {
  if (!value || !UUID_RE.test(value)) {
    throw badRequest("invalidExpertId", "VALIDATION_ERROR", field);
  }
}

// recordRecentlyViewed removed — recording now happens automatically
// in expert-service's getExpertById (fire-and-forget side effect)

export async function getSavedExperts(auth, query) {
  const { page, limit, skip } = parsePagination(query);
  const db = getDb();
  const [rows, total] = await Promise.all([
    db.customerSavedExpert.findMany({
      where: { 
        customerProfileId: auth.customerProfileId,
        expert: { user: { status: "active" } }
      },
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
      include: { expert: { include: { categories: true, avatarMedia: true } } },
    }),
    db.customerSavedExpert.count({ 
      where: { 
        customerProfileId: auth.customerProfileId,
        expert: { user: { status: "active" } }
      } 
    }),
  ]);
  const items = rows.map((r) => ({
    ...toExpertPublicDto(r.expert, { viewerUserId: auth.userId }),
    savedAt: r.createdAt.toISOString(),
  }));
  return paginatedResult(items, { page, limit, total });
}

export async function saveExpert(auth, expertId) {
  assertUuid(expertId);
  await getDb().customerSavedExpert.upsert({
    where: {
      customerProfileId_expertProfileId: {
        customerProfileId: auth.customerProfileId,
        expertProfileId: expertId,
      },
    },
    create: { customerProfileId: auth.customerProfileId, expertProfileId: expertId },
    update: {},
  });
  return { saved: true };
}

export async function unsaveExpert(auth, expertId) {
  assertUuid(expertId);
  await getDb().customerSavedExpert.deleteMany({
    where: { customerProfileId: auth.customerProfileId, expertProfileId: expertId },
  });
  return { saved: false };
}

export async function getCustomerProfileForExpert(customerId) {
  assertUuid(customerId);
  const db = getDb();
  
  const customer = await db.customerProfile.findUnique({
    where: { id: customerId },
    include: {
      user: {
        select: {
          emailVerifiedAt: true,
          phoneVerifiedAt: true,
          deviceTokens: {
            orderBy: { lastSeenAt: 'desc' },
            take: 1
          }
        }
      },
      avatarMedia: true,
      _count: {
        select: { consultations: true }
      }
    }
  });

  if (!customer) {
    throw notFound("customerNotFound");
  }

  return toCustomerPublicDto(customer);
}
