CREATE TABLE "credit_purchases" (
  "paypal_order_id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "status" text NOT NULL DEFAULT 'created',
  "capture_id" text UNIQUE,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "completed_at" timestamp with time zone,
  CONSTRAINT "credit_purchases_status_check" CHECK ("status" IN ('created', 'pending', 'completed'))
);
CREATE INDEX "credit_purchases_user_idx" ON "credit_purchases" ("user_id", "created_at");
