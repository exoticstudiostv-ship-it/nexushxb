CREATE TABLE IF NOT EXISTS "posts" (
  "id" serial PRIMARY KEY NOT NULL,
  "author_id" text NOT NULL,
  "author_name" text NOT NULL,
  "author_role" text DEFAULT 'Creator' NOT NULL,
  "caption" text DEFAULT '' NOT NULL,
  "media_key" text,
  "media_type" text,
  "media_name" text,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "posts_author_idx" ON "posts" ("author_id");
CREATE INDEX IF NOT EXISTS "posts_created_idx" ON "posts" ("created_at");
