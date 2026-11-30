import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Google switches base plans at once, but a downgrade must wait for the paid period to end:
 * the plan only follows what Google billed at RENEWED/RECOVERED, never at PURCHASED.
 */
const live = {};
vi.mock("googleapis", () => ({
  google: {
    auth: { GoogleAuth: class {} },
    androidpublisher: () => ({ purchases: { subscriptionsv2: { get: async ({ token }) => ({ data: live[token] ?? null }) } } }),
  },
}));
const db = {};
vi.mock("@xprtlink/shared/db/index.js", () => ({ getDb: () => db }));
vi.mock("../services/subscriptionStore.js", () => ({ notifyAutoRenewDisabled: vi.fn() }));
vi.mock("../services/subscriptionLog.js", () => ({ logSubscriptionEvent: vi.fn() }));

const { handleNotification } = await import("./googlePlayWebhookController.js");

const PLANS = [
  { id: "p-core", code: "core", isActive: true },
  { id: "p-pro", code: "professional", isActive: true },
  { id: "p-elite", code: "elite", isActive: true },
];
const DAY = 86400000;
let rows;
const line = (basePlanId) => ({ lineItems: [{ expiryTime: new Date(Date.now() + 30 * DAY).toISOString(), offerDetails: { basePlanId } }] });

beforeEach(() => {
  process.env.SERVICE_ACCOUNT_JSON = "{}";
  delete process.env.GOOGLE_PUBSUB_AUDIENCE;
  Object.keys(live).forEach((k) => delete live[k]);
  rows = [{
    id: "s1", expertProfileId: "e1", store: "google", externalSubscriptionId: "T2", planId: "p-elite",
    status: "active", currentPeriodEnd: new Date(Date.now() + 10 * DAY), cancelAtPeriodEnd: false,
    pendingPlanId: "p-core", pendingEffectiveAt: new Date(Date.now() + 10 * DAY), expert: { userId: "u1" },
  }];
  const find = (where) => rows.find((r) => r.store === where.store && r.externalSubscriptionId === where.externalSubscriptionId
    && (!where.status || where.status.in.includes(r.status)));
  const withPlan = (r) => r && { ...r, plan: PLANS.find((p) => p.id === r.planId) };
  db.expertSubscription = {
    findFirst: vi.fn(async ({ where }) => withPlan(find(where))),
    update: vi.fn(async ({ where, data }) => withPlan(Object.assign(rows.find((r) => r.id === where.id), data))),
  };
  db.subscriptionPlan = { findFirst: vi.fn(async ({ where }) => PLANS.find((p) => p.code === where.code) ?? null) };
  db.expertProfile = { update: vi.fn(), updateMany: vi.fn() };
});

const fire = async (notificationType, purchaseToken = "T2") => {
  const data = Buffer.from(JSON.stringify({ subscriptionNotification: { notificationType, purchaseToken } })).toString("base64");
  const res = { status: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis() };
  await handleNotification({ body: { message: { data } }, headers: {} }, res, vi.fn());
  return res;
};

describe("Google RTDN — pending downgrade", () => {
  it("PURCHASED right after the downgrade keeps the paid plan and the pending change", async () => {
    live.T2 = line("core");
    await fire(4);
    expect(rows[0]).toMatchObject({ planId: "p-elite", pendingPlanId: "p-core" });
  });

  it("RENEWED applies the plan Google billed and clears the pending change", async () => {
    live.T2 = line("core");
    const res = await fire(2);
    expect(rows[0]).toMatchObject({ planId: "p-core", pendingPlanId: null, pendingEffectiveAt: null, status: "active" });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("RENEWED with an unknown base plan keeps the current plan", async () => {
    live.T2 = line("retired_plan");
    await fire(2);
    expect(rows[0]).toMatchObject({ planId: "p-elite", pendingPlanId: "p-core" });
  });

  it("a token the app never verified is followed through linkedPurchaseToken", async () => {
    rows[0].externalSubscriptionId = "T1";
    live.T9 = { ...line("core"), linkedPurchaseToken: "T1" };
    await fire(2, "T9");
    expect(rows[0]).toMatchObject({ externalSubscriptionId: "T9", planId: "p-core", pendingPlanId: null });
  });

  it.each([[3, "CANCELED"], [13, "EXPIRED"]])("%s (%s) for a token replaced by a plan switch leaves the row alone", async (type) => {
    rows[0].pendingPlanId = null;
    live.T2 = { ...line("elite"), canceledStateContext: { replacementCancellation: {} } };
    const res = await fire(type);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(rows[0]).toMatchObject({ status: "active", cancelAtPeriodEnd: false, planId: "p-elite" });
  });

  it("a real cancel still flags the row as cancelling", async () => {
    live.T2 = { ...line("elite"), canceledStateContext: { userInitiatedCancellation: {} } };
    await fire(3);
    expect(rows[0].cancelAtPeriodEnd).toBe(true);
  });

  it("an unknown token with no live link is acknowledged and ignored", async () => {
    const res = await fire(2, "nobody");
    expect(res.status).toHaveBeenCalledWith(200);
    expect(rows[0]).toMatchObject({ externalSubscriptionId: "T2", planId: "p-elite" });
  });
});
