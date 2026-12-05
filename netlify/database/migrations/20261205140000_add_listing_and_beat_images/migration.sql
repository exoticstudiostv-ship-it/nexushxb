ALTER TABLE "listings" ADD COLUMN IF NOT EXISTS "image_key" text;
ALTER TABLE "listings" ADD COLUMN IF NOT EXISTS "image_type" text;
ALTER TABLE "vip_items" ADD COLUMN IF NOT EXISTS "image_key" text;
ALTER TABLE "vip_items" ADD COLUMN IF NOT EXISTS "image_type" text;
