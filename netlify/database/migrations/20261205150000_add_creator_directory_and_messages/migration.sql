CREATE TABLE IF NOT EXISTS "creator_profiles" (
  "user_id" text PRIMARY KEY NOT NULL,
  "display_name" text NOT NULL,
  "creative_role" text NOT NULL DEFAULT 'Creator',
  "bio" text NOT NULL DEFAULT '',
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "creator_profiles_name_idx" ON "creator_profiles" ("display_name");
CREATE INDEX IF NOT EXISTS "creator_profiles_role_idx" ON "creator_profiles" ("creative_role");
CREATE TABLE IF NOT EXISTS "direct_messages" (
  "id" serial PRIMARY KEY NOT NULL,
  "sender_id" text NOT NULL,
  "recipient_id" text NOT NULL,
  "body" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "direct_messages_sender_idx" ON "direct_messages" ("sender_id");
CREATE INDEX IF NOT EXISTS "direct_messages_recipient_idx" ON "direct_messages" ("recipient_id");
CREATE INDEX IF NOT EXISTS "direct_messages_created_idx" ON "direct_messages" ("created_at");
