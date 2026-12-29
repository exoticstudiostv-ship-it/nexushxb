ALTER TABLE "watch_rewards" RENAME COLUMN "post_id" TO "video_key";
ALTER TABLE "watch_rewards" ALTER COLUMN "video_key" TYPE text USING 'post:' || "video_key"::text;
