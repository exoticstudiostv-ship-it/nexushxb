CREATE TABLE "friendships" (
	"id" serial PRIMARY KEY,
	"requester_id" text NOT NULL,
	"recipient_id" text NOT NULL,
	"requested_at" timestamp DEFAULT now() NOT NULL,
	"accepted_at" timestamp,
	CONSTRAINT "friendships_distinct_members" CHECK ("requester_id" <> "recipient_id")
);
--> statement-breakpoint
CREATE INDEX "friendships_requester_idx" ON "friendships" ("requester_id");--> statement-breakpoint
CREATE INDEX "friendships_recipient_idx" ON "friendships" ("recipient_id");--> statement-breakpoint
CREATE UNIQUE INDEX "friendships_pair_idx" ON "friendships" (least("requester_id", "recipient_id"),greatest("requester_id", "recipient_id"));--> statement-breakpoint
ALTER TABLE "friendships" ADD CONSTRAINT "friendships_requester_id_creator_profiles_user_id_fkey" FOREIGN KEY ("requester_id") REFERENCES "creator_profiles"("user_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "friendships" ADD CONSTRAINT "friendships_recipient_id_creator_profiles_user_id_fkey" FOREIGN KEY ("recipient_id") REFERENCES "creator_profiles"("user_id") ON DELETE CASCADE;