-- In-app (Apple/Google) downgrade waiting for the paid period to end.
ALTER TABLE "expert_subscriptions" ADD COLUMN "pending_plan_id" UUID,
ADD COLUMN "pending_effective_at" TIMESTAMPTZ(6);

-- AddForeignKey
ALTER TABLE "expert_subscriptions" ADD CONSTRAINT "expert_subscriptions_pending_plan_id_fkey" FOREIGN KEY ("pending_plan_id") REFERENCES "subscription_plans"("id") ON DELETE SET NULL ON UPDATE CASCADE;
