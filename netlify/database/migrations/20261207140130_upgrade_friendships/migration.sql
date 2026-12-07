ALTER TABLE "friendships" RENAME COLUMN "addressee_id" TO "recipient_id";--> statement-breakpoint
ALTER TABLE "friendships" RENAME COLUMN "created_at" TO "requested_at";--> statement-breakpoint
ALTER TABLE "friendships" RENAME COLUMN "responded_at" TO "accepted_at";--> statement-breakpoint
ALTER INDEX "friendships_addressee_idx" RENAME TO "friendships_recipient_idx";--> statement-breakpoint
UPDATE "friendships"
SET "accepted_at" = CASE WHEN "status" = 'accepted' THEN COALESCE("accepted_at", "requested_at") END
WHERE ("status" = 'accepted' AND "accepted_at" IS NULL)
   OR ("status" <> 'accepted' AND "accepted_at" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "friendships" DROP COLUMN "status";--> statement-breakpoint
WITH ranked AS (
  SELECT "id", row_number() OVER (
    PARTITION BY least("requester_id", "recipient_id"), greatest("requester_id", "recipient_id")
    ORDER BY "accepted_at" IS NULL, "requested_at", "id"
  ) AS pair_rank
  FROM "friendships"
)
DELETE FROM "friendships" USING ranked
WHERE "friendships"."id" = ranked."id" AND ranked.pair_rank > 1;--> statement-breakpoint
DROP INDEX "friendships_pair_idx";--> statement-breakpoint
CREATE UNIQUE INDEX "friendships_pair_idx" ON "friendships" (least("requester_id", "recipient_id"),greatest("requester_id", "recipient_id"));--> statement-breakpoint
ALTER TABLE "friendships" ADD CONSTRAINT "friendships_requester_id_creator_profiles_user_id_fkey" FOREIGN KEY ("requester_id") REFERENCES "creator_profiles"("user_id") ON DELETE CASCADE NOT VALID;--> statement-breakpoint
ALTER TABLE "friendships" ADD CONSTRAINT "friendships_recipient_id_creator_profiles_user_id_fkey" FOREIGN KEY ("recipient_id") REFERENCES "creator_profiles"("user_id") ON DELETE CASCADE NOT VALID;--> statement-breakpoint
ALTER TABLE "friendships" ADD CONSTRAINT "friendships_distinct_members" CHECK ("requester_id" <> "recipient_id");
