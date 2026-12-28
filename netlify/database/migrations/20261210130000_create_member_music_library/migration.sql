CREATE TABLE "member_music" (
  "id" serial PRIMARY KEY,
  "owner_id" text NOT NULL,
  "media_key" text NOT NULL,
  "media_type" text NOT NULL,
  "file_name" text NOT NULL,
  "file_size" integer NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "member_music_owner_created_idx" ON "member_music" ("owner_id", "created_at");
