/**
 * Self-hosted bot check for website requests that send an SMS (no third-party CAPTCHA).
 *
 * The website fetches a signed token on page load (GET /auth/human-check) and sends it back,
 * with interaction counts and a honeypot value, as `humanCheck` in the body of any SMS-sending
 * call. A request fails the check when the token is missing, forged, reused, used too soon
 * after page load, too old, the honeypot is filled, or there was no keyboard/pointer input.
 *
 * Only browser calls (Origin header present) are checked: the mobile app can't send a token
 * yet, so app/script traffic is logged and left to the SMS budget caps in otp.js.
 * HUMAN_CHECK_MODE: "log" (default; record would-block only), "enforce" (reject), "off".
 */
import crypto from "crypto";
import { getSecretSync } from "../config/secrets.js";
import { AppError } from "../utils/errors.js";
import { getMessage } from "../utils/messages.js";
import { logger } from "../lib/logger.js";

const log = logger.child({ module: "humanCheck" });

const MIN_AGE_MS = 3 * 1000; // nobody fills the form and taps "Send Code" in under 3s
const MAX_AGE_MS = 6 * 60 * 60 * 1000;

// shortcut: used-token store is in memory (single PM2 fork process per service); a restart forgets it, tokens still expire in 6h.
const usedNonces = new Map();

function key() {
  const secret = getSecretSync("JWT_SECRET");
  if (!secret) throw new Error("JWT_SECRET is not configured");
  return crypto.createHmac("sha256", secret).update("human-check-v1").digest();
}

function sign(payload) {
  return crypto.createHmac("sha256", key()).update(payload).digest("base64url");
}

export function issueHumanCheckToken(now = Date.now()) {
  const payload = `${now}.${crypto.randomBytes(12).toString("base64url")}`;
  return `${payload}.${sign(payload)}`;
}

/** Returns the list of failed checks; empty means it looks human. Marks the token used. */
export function evaluateHumanCheck(hc, now = Date.now()) {
  if (!hc || typeof hc.token !== "string") return ["missing"];
  const reasons = [];

  const [iat, nonce, sig] = hc.token.split(".");
  const expected = Buffer.from(iat && nonce ? sign(`${iat}.${nonce}`) : "");
  const given = Buffer.from(typeof sig === "string" ? sig : "");
  // compare byte lengths: timingSafeEqual throws on a mismatch (e.g. non-ASCII junk), which would be a 500
  const valid = expected.length > 0 && given.length === expected.length && crypto.timingSafeEqual(given, expected);
  if (!valid) return ["invalid"];

  const age = now - Number(iat);
  if (age < MIN_AGE_MS) reasons.push("too_fast");
  if (age > MAX_AGE_MS) reasons.push("expired");

  if (usedNonces.has(nonce)) reasons.push("reused");
  else usedNonces.set(nonce, Number(iat) + MAX_AGE_MS);
  if (usedNonces.size > 5000) for (const [n, exp] of usedNonces) if (exp < now) usedNonces.delete(n);

  if (hc.hp) reasons.push("honeypot");
  if ((Number(hc.k) || 0) + (Number(hc.p) || 0) === 0) reasons.push("no_interaction");
  return reasons;
}

/** True when this auth request would text a phone (email-only flows are not SMS cost). */
export function requestSendsSms(body = {}) {
  return Boolean(body.phone) && body.otpChannel !== "email" && body.channel !== "email";
}

/** Express middleware for the unauthenticated SMS-sending auth routes. */
export function humanCheckForSms(req, _res, next) {
  const mode = process.env.HUMAN_CHECK_MODE || "log";
  if (mode === "off" || !requestSendsSms(req.body)) return next();

  const ctx = {
    path: req.originalUrl,
    ip: req.headers["x-real-ip"] || req.ip,
    ua: String(req.headers["user-agent"] || "").slice(0, 120),
    countryPrefix: String(req.body.phone).slice(0, 4),
  };

  if (!req.headers.origin) {
    log.info(ctx, "[human-check] non-browser SMS request (app or script); covered by SMS budget only");
    return next();
  }

  const reasons = evaluateHumanCheck(req.body.humanCheck);
  if (reasons.length === 0) return next();

  if (mode === "enforce") {
    log.warn({ ...ctx, reasons }, "[human-check] blocked");
    return next(new AppError(getMessage("humanCheckFailed"), { statusCode: 403, code: "HUMAN_CHECK_FAILED" }));
  }
  log.warn({ ...ctx, reasons }, "[human-check] would block (log mode)");
  return next();
}
