import crypto from "crypto";
import { getDb } from "../db/getClient.js";
import { hashToken, verifyTokenHash } from "./password.js";
import { deliverOtp, getOtpConfig } from "./otpDelivery.js";
import { AppError, badRequest } from "../utils/errors.js";
import { getMessage } from "../utils/messages.js";
import { logger } from "../lib/logger.js";

const log = logger.child({ module: "otp" });

/**
 * SMS cost guard (Dec 2026 SMS-pumping attack): caps texts per phone per day and
 * across the whole platform per hour, so no caller (web, app, script) can run up the bill.
 * Counts only rows of real Twilio sends; decoy/email challenges never hit Twilio.
 * shortcut: count-then-send can overshoot by a few under concurrent bursts; fine for a cost cap.
 */
export async function assertSmsBudget(phone) {
  const db = getDb();
  const now = Date.now();
  const perPhoneMax = parseInt(process.env.SMS_OTP_PHONE_DAILY_MAX || "5", 10);
  const globalHourlyMax = parseInt(process.env.SMS_OTP_GLOBAL_HOURLY_MAX || "30", 10);

  const [phoneCount, hourCount] = await Promise.all([
    db.otpChallenge.count({
      where: { phone, codeHash: "TWILIO_VERIFY", createdAt: { gt: new Date(now - 24 * 60 * 60 * 1000) } },
    }),
    db.otpChallenge.count({
      where: { codeHash: "TWILIO_VERIFY", createdAt: { gt: new Date(now - 60 * 60 * 1000) } },
    }),
  ]);

  if (hourCount >= globalHourlyMax) {
    log.error({ hourCount, globalHourlyMax }, "[sms-budget] global hourly SMS budget reached; SMS paused");
    throw new AppError(getMessage("smsTemporarilyUnavailable"), { statusCode: 429, code: "SMS_BUDGET_EXCEEDED", field: "phone" });
  }
  if (phoneCount >= perPhoneMax) {
    log.warn({ countryPrefix: phone.slice(0, 4), phoneCount }, "[sms-budget] per-phone daily SMS limit reached");
    throw new AppError(getMessage("smsDailyLimitReached"), { statusCode: 429, code: "SMS_DAILY_LIMIT", field: "phone" });
  }
}

export function generateOtpCode() {
  if (
    process.env.OTP_ENABLE_HARDCODE === "true" &&
    process.env.NODE_ENV !== "production" &&
    process.env.OTP_HARDCODE_CODE
  ) {
    return process.env.OTP_HARDCODE_CODE;
  }
  return String(crypto.randomInt(100000, 999999));
}

/**
 * Revoke unconsumed OTP challenges for the same identifier + purpose.
 */
export async function revokePendingOtpChallenges({ email, phone, purpose, userId }) {
  const db = getDb();
  await db.otpChallenge.updateMany({
    where: {
      purpose,
      consumedAt: null,
      ...(userId ? { userId } : {}),
      ...(email ? { email } : phone ? { phone } : {}),
    },
    data: { consumedAt: new Date() },
  });
}

/**
 * Enforce resend cooldown — throws if a challenge was sent too recently.
 */
export async function assertOtpResendAllowed({ email, phone, purpose }) {
  const { resendCooldownMs } = getOtpConfig();
  const latest = await getDb().otpChallenge.findFirst({
    where: {
      purpose,
      ...(email ? { email } : { phone }),
    },
    orderBy: { createdAt: "desc" },
  });

  if (!latest) return;

  const elapsed = Date.now() - latest.createdAt.getTime();
  if (elapsed < resendCooldownMs) {
    const waitSeconds = Math.ceil((resendCooldownMs - elapsed) / 1000);
    throw badRequest(
      "otpResendCooldown",
      "OTP_RESEND_COOLDOWN",
      email ? "email" : "phone",
      { waitSeconds }
    );
  }
}

export async function findValidOtpChallenge({ email, phone, purpose }) {
  const challenge = await getDb().otpChallenge.findFirst({
    where: {
      purpose,
      consumedAt: null,
      expiresAt: { gt: new Date() },
      ...(email ? { email } : { phone }),
    },
    orderBy: { createdAt: "desc" },
  });

  if (!challenge) {
    throw badRequest("otpExpiredOrNotFound", "OTP_EXPIRED", email ? "email" : "phone");
  }

  if (challenge.blockedUntil) {
    if (challenge.blockedUntil > new Date()) {
      throw badRequest(
        "otpTooManyAttempts",
        "OTP_MAX_ATTEMPTS",
        email ? "email" : "phone"
      );
    } else {
      // Block has expired, reset attempt count to allow new guesses.
      await getDb().otpChallenge.update({
        where: { id: challenge.id },
        data: { attemptCount: 0, blockedUntil: null },
      });
      challenge.attemptCount = 0;
      challenge.blockedUntil = null;
    }
  }

  return challenge;
}

/**
 * Verify OTP code; increments attempt count and may block on repeated failures.
 */
export async function verifyOtpCode(challenge, code) {
  const { maxAttempts, blockDurationMs } = getOtpConfig();
  let valid = false;

  if (challenge.codeHash === "TWILIO_VERIFY" && challenge.phone) {
    if (
      process.env.OTP_ENABLE_HARDCODE === "true" &&
      process.env.NODE_ENV !== "production" &&
      process.env.OTP_HARDCODE_CODE === code
    ) {
      valid = true;
    } else {
      const { verifySmsOtp } = await import("./otpDelivery.js");
      valid = await verifySmsOtp({ phone: challenge.phone, code });
    }
  } else {
    valid = await verifyTokenHash(code, challenge.codeHash);
  }

  if (valid) return true;

  const nextAttempts = challenge.attemptCount + 1;
  const blockedUntil =
    nextAttempts >= maxAttempts ? new Date(Date.now() + blockDurationMs) : null;

  await getDb().otpChallenge.update({
    where: { id: challenge.id },
    data: {
      attemptCount: nextAttempts,
      ...(blockedUntil ? { blockedUntil } : {}),
    },
  });

  if (blockedUntil) {
    throw badRequest(
      "otpTooManyAttempts",
      "OTP_MAX_ATTEMPTS",
      challenge.email ? "email" : "phone"
    );
  }

  throw badRequest("otpIncorrect", "INVALID_OTP", "code");
}

/**
 * Create OTP challenge, deliver code, return metadata for API response.
 */
export async function createAndDeliverOtp({
  email,
  phone,
  purpose,
  channel,
  userId,
  registrationData,
  skipDelivery = false,
}) {
  const { ttlMs } = getOtpConfig();

  await assertOtpResendAllowed({ email, phone, purpose });
  const resolvedChannel = channel ?? (phone ? "phone" : "email");
  // Before revoking: a capped user keeps the code they already have.
  if (resolvedChannel === "phone" && !skipDelivery) await assertSmsBudget(phone);
  await revokePendingOtpChallenges({ email, phone, purpose, userId });

  let code = null;
  let codeHash = "TWILIO_VERIFY";

  if (skipDelivery) {
    codeHash = await hashToken("DUMMY_NEVER_MATCHES");
  } else if (resolvedChannel === "phone") {
    await deliverOtp({ email, phone, code: null, purpose, channel: resolvedChannel });
  } else {
    code = generateOtpCode();
    codeHash = await hashToken(code);
    await deliverOtp({ email, phone, code, purpose, channel: resolvedChannel });
  }

  await getDb().otpChallenge.create({
    data: {
      userId: userId ?? null,
      email: email ?? null,
      phone: phone ?? null,
      codeHash,
      purpose,
      registrationData: registrationData ?? null,
      expiresAt: new Date(Date.now() + ttlMs),
    },
  });

  return {
    sent: true,
    expiresInSeconds: ttlMs / 1000,
    channel: resolvedChannel,
  };
}
