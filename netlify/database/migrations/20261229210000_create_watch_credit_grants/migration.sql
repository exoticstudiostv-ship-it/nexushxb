CREATE TABLE "watch_credit_grants" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "quarters" integer NOT NULL CHECK ("quarters" > 0),
  "reason" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX "watch_credit_grants_user_idx" ON "watch_credit_grants" ("user_id");
