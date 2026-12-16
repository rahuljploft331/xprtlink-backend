import { getSecretSync } from "../config/secrets.js";
import { badRequest } from "../utils/errors.js";
import { sendEmail, renderEmailTemplate } from "../lib/email.js";
import { logger } from "../lib/logger.js";
const log = logger.child({ module: "otpDelivery" });

const OTP_PURPOSE_LABELS = {
  register: "account verification",
  reset_password: "password reset",
  verify_email: "email verification",
  verify_phone: "phone verification",
};

function isDevFallbackEnabled() {
  return process.env.NODE_ENV !== "production";
}

function logDevOtp(channel, destination, code, purpose) {
  if (isDevFallbackEnabled()) {
    log.info(`[otp] ${purpose} code via ${channel} to ${destination}: ${code}`);
  }
}

async function sendEmailOtp({ email, code, purpose }) {
  const useHardcode = process.env.OTP_ENABLE_HARDCODE === "true" && isDevFallbackEnabled();

  if (!getSecretSync("SENDGRID_API_KEY") || useHardcode) {
    logDevOtp("email", email, code, purpose);
    if (isDevFallbackEnabled()) return;
    throw badRequest(
      "Unable to send verification code. Please try again.",
      "OTP_DELIVERY_FAILED",
      "email"
    );
  }

  const label = OTP_PURPOSE_LABELS[purpose] ?? "verification";

  const html = await renderEmailTemplate({
    title: `Your ${label} code`,
    bodyHtml: `<p>Your verification code is <strong style="font-size:22px;letter-spacing:2px;">${code}</strong></p><p>It expires in 10 minutes.</p>`,
    bottomNoteHtml: "If you didn't request this code, you can safely ignore this email.",
  });

  await sendEmail({
    to: email,
    subject: `Your XprtLink ${label} code`,
    text: `Your verification code is ${code}. It expires in 10 minutes.`,
    html,
    category: "otp",
    sensitive: true,
  });
}

// SMS OTP goes to U.S./Canada (+1) numbers only: blocks SMS-pumping to premium foreign routes (Dec 2026 attack).
const SMS_OTP_ALLOWED_PHONE = /^\+1\d{10}$/;

async function sendSmsOtp({ phone, purpose }) {
  if (!SMS_OTP_ALLOWED_PHONE.test(phone)) {
    log.warn({ countryPrefix: String(phone).slice(0, 4), purpose }, "[otp] blocked SMS to non-+1 number");
    throw badRequest("smsOtpUsOnly", "SMS_COUNTRY_NOT_SUPPORTED", "phone");
  }

  const accountSid = getSecretSync("TWILIO_ACCOUNT_SID");
  const authToken = getSecretSync("TWILIO_AUTH_TOKEN");
  const verifyServiceSid = getSecretSync("TWILIO_VERIFY_SERVICE_SID");

  const useHardcode = process.env.OTP_ENABLE_HARDCODE === "true" && isDevFallbackEnabled();

  if (!accountSid || !authToken || !verifyServiceSid || useHardcode) {
    if (isDevFallbackEnabled()) {
      const devCode = useHardcode ? process.env.OTP_HARDCODE_CODE : "<twilio-verify-simulated>";
      log.info(`[otp] ${purpose} verify SMS via Twilio to ${phone}: ${devCode}`);
      return;
    }
    throw badRequest(
      "Unable to send verification code. Please try again.",
      "OTP_DELIVERY_FAILED",
      "phone"
    );
  }

  const twilio = await import("twilio");
  const client = twilio.default(accountSid, authToken);

  await client.verify.v2.services(verifyServiceSid).verifications.create({
    to: phone,
    channel: "sms",
  });
}

export async function verifySmsOtp({ phone, code }) {
  const accountSid = getSecretSync("TWILIO_ACCOUNT_SID");
  const authToken = getSecretSync("TWILIO_AUTH_TOKEN");
  const verifyServiceSid = getSecretSync("TWILIO_VERIFY_SERVICE_SID");

  if (!accountSid || !authToken || !verifyServiceSid) {
    throw badRequest("twilioConfigMissing", "OTP_CONFIG_ERROR");
  }

  const twilio = await import("twilio");
  const client = twilio.default(accountSid, authToken);

  try {
    const verificationCheck = await client.verify.v2.services(verifyServiceSid).verificationChecks.create({
      to: phone,
      code,
    });
    return verificationCheck.status === "approved";
  } catch (err) {
    return false;
  }
}

/**
 * Deliver a 6-digit OTP via email or SMS.
 * Falls back to console logging in non-production when providers are not configured.
 */
export async function deliverOtp({ email, phone, code, purpose, channel }) {
  const resolvedChannel = channel ?? (phone ? "phone" : "email");

  if (resolvedChannel === "phone") {
    if (!phone) throw badRequest("phoneRequiredForSmsOtp", "VALIDATION_ERROR", "phone");
    await sendSmsOtp({ phone, purpose });
    return "phone";
  }

  if (!email) throw badRequest("emailRequiredForEmailOtp", "VALIDATION_ERROR", "email");
  await sendEmailOtp({ email, code, purpose });
  return "email";
}

export function getOtpConfig() {
  return {
    ttlMs: parseInt(getSecretSync("OTP_TTL_MS", String(10 * 60 * 1000)), 10),
    maxAttempts: parseInt(getSecretSync("OTP_MAX_ATTEMPTS", "5"), 10),
    resendCooldownMs: parseInt(getSecretSync("OTP_RESEND_COOLDOWN_SECONDS", "60"), 10) * 1000,
    blockDurationMs:
      parseInt(getSecretSync("OTP_BLOCK_DURATION_SECONDS", "900"), 10) * 1000,
  };
}
