CREATE TABLE "youtube_video_index" (
  "user_id" text NOT NULL REFERENCES "youtube_connections" ("user_id") ON DELETE CASCADE,
  "video_id" text NOT NULL,
  "channel_id" text NOT NULL,
  PRIMARY KEY ("user_id", "video_id")
);
