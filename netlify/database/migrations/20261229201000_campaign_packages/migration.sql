ALTER TABLE "watch_campaigns" DROP CONSTRAINT "watch_campaigns_target_valid";
ALTER TABLE "watch_campaigns" DROP CONSTRAINT "watch_campaigns_cost_valid";
ALTER TABLE "watch_campaigns" ADD CONSTRAINT "watch_campaigns_package_valid"
  CHECK (("target_watches" = 20 AND "cost_quarters" IN (40, 80))
      OR ("target_watches" = 30 AND "cost_quarters" = 120));
ALTER TABLE "watch_campaigns" ADD CONSTRAINT "watch_campaigns_refund_valid"
  CHECK ("refunded_quarters" BETWEEN 0 AND "cost_quarters");
