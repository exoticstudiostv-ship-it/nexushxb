CREATE TABLE "youtube_connections" (
  "user_id" text PRIMARY KEY NOT NULL,
  "channel_id" text NOT NULL,
  "refresh_token_encrypted" text NOT NULL,
  "updated_at" timestamp without time zone NOT NULL DEFAULT now()
);
