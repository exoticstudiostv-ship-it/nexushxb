ALTER TABLE "posts"
  ADD COLUMN IF NOT EXISTS "video_category" text DEFAULT 'Community Videos' NOT NULL;

CREATE TABLE IF NOT EXISTS "video_likes" (
  "post_id" integer NOT NULL REFERENCES "posts"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "video_likes_post_user_idx" UNIQUE ("post_id", "user_id")
);
CREATE INDEX IF NOT EXISTS "video_likes_post_idx" ON "video_likes" ("post_id");

CREATE TABLE IF NOT EXISTS "video_comments" (
  "id" serial PRIMARY KEY NOT NULL,
  "post_id" integer NOT NULL REFERENCES "posts"("id") ON DELETE CASCADE,
  "author_id" text NOT NULL,
  "author_name" text NOT NULL,
  "body" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "video_comments_post_created_idx" ON "video_comments" ("post_id", "created_at");

CREATE TABLE IF NOT EXISTS "saved_videos" (
  "post_id" integer NOT NULL REFERENCES "posts"("id") ON DELETE CASCADE,
  "user_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "saved_videos_post_user_idx" UNIQUE ("post_id", "user_id")
);
CREATE INDEX IF NOT EXISTS "saved_videos_user_idx" ON "saved_videos" ("user_id");
