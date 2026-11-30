import { beforeEach, describe, expect, it, vi } from "vitest";

const db = {};
vi.mock("@xprtlink/shared/db", () => ({ getDb: () => db }));
vi.mock("@xprtlink/shared/lib/internalFetch.js", () => ({ internalPost: vi.fn(() => Promise.resolve({})) }));
vi.mock("@xprtlink/shared/lib/email.js", () => ({ sendEmail: vi.fn(), renderEmailTemplate: vi.fn(async () => "") }));

const { listSubscriptionPlans } = await import("./billingService.js");

const mk = (id, code, cents) => ({ id, code, name: code, tagline: "", priceMonthlyCents: cents, currency: "USD", keyFeatures: [], isMostPopular: false, isActive: true });
const PLANS = [mk("p1", "core", 999), mk("p2", "professional", 2999), mk("p3", "elite", 4999)];
const auth = { expertProfileId: "e1" };
const sub = (store, planCode) => ({ planId: PLANS.find((p) => p.code === planCode).id, store, plan: PLANS.find((p) => p.code === planCode) });

beforeEach(() => {
  Object.keys(db).forEach((k) => delete db[k]);
  Object.assign(db, {
    subscriptionPlan: { findMany: vi.fn(async () => PLANS) },
    expertSubscription: { findFirst: vi.fn(async () => null) },
  });
});
const byCode = (list, code) => list.find((p) => p.code === code);

describe("listSubscriptionPlans — where the subscription is managed", () => {
  it("Stripe subscriber: no purchase/upgrade/restore anywhere, only 'manage on the website'", async () => {
    db.expertSubscription.findFirst.mockResolvedValue(sub("stripe", "core"));
    const list = await listSubscriptionPlans(auth);
    for (const p of list) {
      expect(p).toMatchObject({ managedOnWeb: true, restoreEligible: false, planPurchaseEligible: false, purchaseEligible: false, activeSubscriptionStore: "stripe" });
      expect(p.managementUrl).toContain("xprtlink.com");
    }
    expect(byCode(list, "core").planChangeAction).toBe("current");
    expect(byCode(list, "elite").planChangeAction).toBe("manage_on_web");
  });

  it("in-app (Google) subscriber: upgrade still offered, downgrade still blocked, restore allowed", async () => {
    db.expertSubscription.findFirst.mockResolvedValue(sub("google", "professional"));
    const list = await listSubscriptionPlans(auth);
    expect(byCode(list, "elite")).toMatchObject({ planChangeAction: "upgrade", planPurchaseEligible: true, managedOnWeb: false, restoreEligible: true, managementUrl: null });
    expect(byCode(list, "core")).toMatchObject({ planChangeAction: "downgrade_blocked", planPurchaseEligible: false });
  });

  it("downgrade-capable app (Google/Apple): lower plans become 'downgrade' and purchasable", async () => {
    for (const store of ["google", "apple"]) {
      db.expertSubscription.findFirst.mockResolvedValue(sub(store, "professional"));
      const list = await listSubscriptionPlans(auth, { supportsDowngrade: true });
      expect(byCode(list, "core")).toMatchObject({ planChangeAction: "downgrade", planPurchaseEligible: true, pendingPlanChange: null });
      expect(byCode(list, "professional")).toMatchObject({ planChangeAction: "current", planPurchaseEligible: false });
      expect(byCode(list, "elite")).toMatchObject({ planChangeAction: "upgrade", planPurchaseEligible: true });
    }
  });

  it("downgrade pending: target is 'scheduled', current is 'keep_current', and every card carries pendingPlanChange", async () => {
    const effectiveAt = new Date("2026-12-30T00:00:00Z");
    db.expertSubscription.findFirst.mockResolvedValue({ ...sub("google", "elite"), pendingPlanId: "p2", pendingPlan: PLANS[1], pendingEffectiveAt: effectiveAt });
    const list = await listSubscriptionPlans(auth, { supportsDowngrade: true });
    expect(byCode(list, "professional")).toMatchObject({ planChangeAction: "scheduled", planPurchaseEligible: false });
    expect(byCode(list, "elite")).toMatchObject({ planChangeAction: "keep_current", planPurchaseEligible: true });
    expect(byCode(list, "core")).toMatchObject({ planChangeAction: "downgrade", planPurchaseEligible: true });
    for (const p of list) expect(p.pendingPlanChange).toEqual({ planCode: "professional", planName: "professional", effectiveAt: effectiveAt.toISOString() });
  });

  it("Stripe subscriber is unaffected by the downgrade capability", async () => {
    db.expertSubscription.findFirst.mockResolvedValue(sub("stripe", "elite"));
    const list = await listSubscriptionPlans(auth, { supportsDowngrade: true });
    expect(byCode(list, "core")).toMatchObject({ planChangeAction: "manage_on_web", planPurchaseEligible: false });
  });

  it("no subscription: everything is purchasable and restore is allowed", async () => {
    const list = await listSubscriptionPlans(auth);
    for (const p of list) expect(p).toMatchObject({ planChangeAction: "purchase", planPurchaseEligible: true, purchaseEligible: true, managedOnWeb: false, restoreEligible: true });
  });
});
