CREATE TABLE "vip_beat_purchases" (
  "id" serial PRIMARY KEY,
  "item_id" integer NOT NULL REFERENCES "vip_items"("id"),
  "user_id" text,
  "user_email" text,
  "paypal_order_id" text NOT NULL UNIQUE,
  "download_url" text NOT NULL,
  "amount_cents" integer NOT NULL,
  "currency" text NOT NULL,
  "status" text DEFAULT 'created' NOT NULL,
  "capture_id" text,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "completed_at" timestamp
);
--> statement-breakpoint
CREATE INDEX "vip_beat_purchases_user_item_idx" ON "vip_beat_purchases" ("user_id", "item_id");
--> statement-breakpoint
CREATE INDEX "vip_beat_purchases_item_idx" ON "vip_beat_purchases" ("item_id");
--> statement-breakpoint
CREATE INDEX "vip_beat_purchases_download_idx" ON "vip_beat_purchases" ("download_url", "status");
