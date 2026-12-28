CREATE TABLE "member_photos" (
  "id" serial PRIMARY KEY,
  "owner_id" text NOT NULL,
  "media_key" text NOT NULL,
  "media_type" text NOT NULL,
  "file_name" text NOT NULL,
  "is_public" boolean DEFAULT false NOT NULL,
  "source_type" text,
  "source_id" integer,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "member_photos_owner_created_idx" ON "member_photos" ("owner_id", "created_at");
--> statement-breakpoint
CREATE INDEX "member_photos_public_owner_idx" ON "member_photos" ("is_public", "owner_id", "created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "member_photos_owner_source_idx" ON "member_photos" ("owner_id", "source_type", "source_id");
