CREATE TABLE "listings" (
	"id" serial PRIMARY KEY,
	"seller_id" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"category" text DEFAULT 'Service' NOT NULL,
	"price_cents" integer NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" serial PRIMARY KEY,
	"listing_id" integer NOT NULL,
	"seller_id" text NOT NULL,
	"paypal_order_id" text NOT NULL UNIQUE,
	"payee_email" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"currency" text NOT NULL,
	"status" text DEFAULT 'created' NOT NULL,
	"capture_id" text,
	"buyer_email" text,
	"buyer_name" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"completed_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "sellers" (
	"user_id" text PRIMARY KEY,
	"display_name" text NOT NULL,
	"paypal_email" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "listings_seller_idx" ON "listings" ("seller_id");--> statement-breakpoint
CREATE INDEX "listings_active_idx" ON "listings" ("active");--> statement-breakpoint
CREATE INDEX "orders_seller_idx" ON "orders" ("seller_id");--> statement-breakpoint
ALTER TABLE "listings" ADD CONSTRAINT "listings_seller_id_sellers_user_id_fkey" FOREIGN KEY ("seller_id") REFERENCES "sellers"("user_id");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_listing_id_listings_id_fkey" FOREIGN KEY ("listing_id") REFERENCES "listings"("id");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_seller_id_sellers_user_id_fkey" FOREIGN KEY ("seller_id") REFERENCES "sellers"("user_id");