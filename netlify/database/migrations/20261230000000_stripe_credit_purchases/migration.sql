CREATE TABLE "stripe_credit_purchases" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX "stripe_credit_purchases_user_idx" ON "stripe_credit_purchases" ("user_id", "created_at");
CREATE TABLE "stripe_credit_payments" (
  "session_id" text PRIMARY KEY NOT NULL,
  "purchase_id" text NOT NULL REFERENCES "stripe_credit_purchases" ("id"),
  "status" text NOT NULL DEFAULT 'pending',
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "completed_at" timestamp with time zone,
  CONSTRAINT "stripe_credit_payments_status_check" CHECK ("status" IN ('pending', 'completed', 'failed'))
);
