ALTER TABLE "media_kits" ADD COLUMN "slug" text;
CREATE UNIQUE INDEX "media_kits_slug_idx" ON "media_kits" ("slug");

CREATE TABLE "media_kit_handles" (
  "slug" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "media_kits"("user_id") ON DELETE CASCADE
);
CREATE INDEX "media_kit_handles_user_idx" ON "media_kit_handles" ("user_id");
