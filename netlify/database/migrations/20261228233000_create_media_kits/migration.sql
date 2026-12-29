CREATE TABLE "media_kits" (
  "user_id" text PRIMARY KEY NOT NULL,
  "display_name" text NOT NULL,
  "creative_role" text NOT NULL DEFAULT 'Creator',
  "headline" text NOT NULL DEFAULT '',
  "bio" text NOT NULL DEFAULT '',
  "niches" text NOT NULL DEFAULT '',
  "youtube_url" text NOT NULL DEFAULT '',
  "instagram_url" text NOT NULL DEFAULT '',
  "tiktok_url" text NOT NULL DEFAULT '',
  "subscribers" integer NOT NULL DEFAULT 0,
  "average_views" integer NOT NULL DEFAULT 0,
  "engagement_rate_bps" integer NOT NULL DEFAULT 0,
  "is_public" boolean NOT NULL DEFAULT false,
  "updated_at" timestamp without time zone NOT NULL DEFAULT now(),
  CONSTRAINT "media_kits_subscribers_nonnegative" CHECK ("subscribers" >= 0),
  CONSTRAINT "media_kits_views_nonnegative" CHECK ("average_views" >= 0),
  CONSTRAINT "media_kits_engagement_range" CHECK ("engagement_rate_bps" >= 0 AND "engagement_rate_bps" <= 10000)
);

CREATE INDEX "media_kits_public_idx" ON "media_kits" ("is_public");
