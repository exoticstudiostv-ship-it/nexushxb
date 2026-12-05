CREATE TABLE "vip_items" (
	"id" serial PRIMARY KEY,
	"kind" text DEFAULT 'Beat' NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"download_url" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "vip_purchases" (
	"id" serial PRIMARY KEY,
	"user_id" text NOT NULL,
	"user_email" text NOT NULL,
	"paypal_order_id" text NOT NULL UNIQUE,
	"amount_cents" integer NOT NULL,
	"currency" text NOT NULL,
	"status" text DEFAULT 'created' NOT NULL,
	"capture_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"completed_at" timestamp
);
--> statement-breakpoint
CREATE INDEX "vip_items_active_idx" ON "vip_items" ("active");--> statement-breakpoint
CREATE INDEX "vip_purchases_user_idx" ON "vip_purchases" ("user_id");