CREATE TABLE "watch_campaigns" (
  "id" serial PRIMARY KEY,
  "user_id" text NOT NULL,
  "request_id" text NOT NULL,
  "video_id" text NOT NULL,
  "video_title" text NOT NULL,
  "target_watches" integer NOT NULL DEFAULT 20,
  "delivered_watches" integer NOT NULL DEFAULT 0,
  "cost_quarters" integer NOT NULL DEFAULT 80,
  "refunded_quarters" integer NOT NULL DEFAULT 0,
  "status" text NOT NULL DEFAULT 'active',
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "finished_at" timestamp with time zone,
  CONSTRAINT "watch_campaigns_request_unique" UNIQUE ("user_id", "request_id"),
  CONSTRAINT "watch_campaigns_target_valid" CHECK ("target_watches" = 20),
  CONSTRAINT "watch_campaigns_delivery_valid" CHECK ("delivered_watches" BETWEEN 0 AND "target_watches"),
  CONSTRAINT "watch_campaigns_cost_valid" CHECK ("cost_quarters" = 80 AND "refunded_quarters" BETWEEN 0 AND "cost_quarters"),
  CONSTRAINT "watch_campaigns_status_valid" CHECK ("status" IN ('active', 'completed', 'cancelled'))
);
CREATE UNIQUE INDEX "watch_campaigns_active_video_idx" ON "watch_campaigns" ("user_id", "video_id") WHERE "status" = 'active';
CREATE INDEX "watch_campaigns_delivery_idx" ON "watch_campaigns" ("video_id", "status", "created_at", "id");
ALTER TABLE "watch_rewards" ADD COLUMN "campaign_id" integer REFERENCES "watch_campaigns" ("id");
