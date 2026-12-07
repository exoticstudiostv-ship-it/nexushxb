CREATE TABLE "friendships" (
	"id" serial PRIMARY KEY,
	"requester_id" text NOT NULL,
	"addressee_id" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"responded_at" timestamp
);
--> statement-breakpoint
CREATE INDEX "friendships_requester_idx" ON "friendships" ("requester_id");--> statement-breakpoint
CREATE INDEX "friendships_addressee_idx" ON "friendships" ("addressee_id");--> statement-breakpoint
CREATE INDEX "friendships_pair_idx" ON "friendships" ("requester_id","addressee_id");