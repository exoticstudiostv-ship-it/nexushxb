CREATE TABLE "watch_rewards" (
  "user_id" text NOT NULL,
  "post_id" integer NOT NULL,
  "started_at" timestamp with time zone NOT NULL DEFAULT now(),
  "completed_at" timestamp with time zone,
  "wants_more" boolean,
  PRIMARY KEY ("user_id", "post_id"),
  CHECK (("completed_at" IS NULL AND "wants_more" IS NULL) OR
         ("completed_at" IS NOT NULL AND "wants_more" IS NOT NULL))
);
