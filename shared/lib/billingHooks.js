import { internalPost } from "./internalFetch.js";
import { logger } from "./logger.js";

const log = logger.child({ module: "billing-hooks" });

/**
 * Stop Stripe billing for an account that was just deleted. Best effort: billing's daily
 * expire job sweeps deleted accounts, so a failure here is retried, not lost. Never throws.
 */
export async function cancelBillingForDeletedUser(userId) {
  try {
    await internalPost(process.env.BILLING_SERVICE_URL ?? "http://localhost:4006", "/api/v1/billing/subscriptions/cancel-for-user", { userId });
    return true;
  } catch (err) {
    log.error({ userId, err: err.message }, "cancel Stripe subscriptions failed; the daily sweep will retry");
    return false;
  }
}
