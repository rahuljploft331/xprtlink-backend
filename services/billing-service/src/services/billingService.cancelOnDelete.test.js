import { beforeEach, describe, expect, it, vi } from "vitest";

const db = { expertSubscription: { findMany: vi.fn(), update: vi.fn() } };
vi.mock("@xprtlink/shared/db", () => ({ getDb: () => db }));
vi.mock("@xprtlink/shared/lib/internalFetch.js", () => ({ internalPost: vi.fn(() => Promise.resolve({})) }));
vi.mock("@xprtlink/shared/lib/email.js", () => ({ sendEmail: vi.fn(), renderEmailTemplate: vi.fn(async () => "") }));
const stripeCancel = vi.fn();
vi.mock("./stripeService.js", () => ({ cancelStripeSubscriptionNow: (...a) => stripeCancel(...a) }));
vi.mock("./subscriptionStore.js", async (orig) => ({ ...(await orig()), reconcileSubscription: async (_d, s) => s }));

const { cancelStripeSubscriptionsForUser, cancelStripeSubscriptionsForDeletedUsers } = await import("./billingService.js");

const row = (id) => ({ id, externalSubscriptionId: `sub_${id}` });

beforeEach(() => {
  vi.clearAllMocks();
  stripeCancel.mockResolvedValue({});
  db.expertSubscription.update.mockResolvedValue({});
});

describe("cancelStripeSubscriptionsForUser", () => {
  it("cancels at Stripe first, then marks the row canceled", async () => {
    db.expertSubscription.findMany.mockResolvedValue([row("a")]);
    const r = await cancelStripeSubscriptionsForUser("user-1");
    expect(r).toEqual({ canceled: 1, failed: 0 });
    expect(stripeCancel).toHaveBeenCalledWith("sub_a");
    const data = db.expertSubscription.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: "canceled", cancelAtPeriodEnd: false });
    expect(data.canceledAt).toBeInstanceOf(Date);
  });

  it("only looks at live Stripe rows of that user, never Apple or Google", async () => {
    db.expertSubscription.findMany.mockResolvedValue([]);
    await cancelStripeSubscriptionsForUser("user-1");
    const where = db.expertSubscription.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ store: "stripe", status: { in: ["active", "grace_period", "on_hold"] }, expert: { userId: "user-1" } });
  });

  it("leaves the row live when Stripe fails, so the sweep retries it", async () => {
    db.expertSubscription.findMany.mockResolvedValue([row("a"), row("b")]);
    stripeCancel.mockRejectedValueOnce(new Error("Stripe SDK not initialized")).mockResolvedValueOnce({});
    const r = await cancelStripeSubscriptionsForUser("user-1");
    expect(r).toEqual({ canceled: 1, failed: 1 });
    expect(db.expertSubscription.update).toHaveBeenCalledTimes(1);
    expect(db.expertSubscription.update.mock.calls[0][0].where).toEqual({ id: "b" });
  });
});

describe("cancelStripeSubscriptionsForDeletedUsers (daily sweep)", () => {
  it("selects live Stripe rows whose user is deleted", async () => {
    db.expertSubscription.findMany.mockResolvedValue([row("c")]);
    const r = await cancelStripeSubscriptionsForDeletedUsers();
    expect(r.canceled).toBe(1);
    expect(db.expertSubscription.findMany.mock.calls[0][0].where.expert).toEqual({ user: { status: "deleted" } });
  });
});
