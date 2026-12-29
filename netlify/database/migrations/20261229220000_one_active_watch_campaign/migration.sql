CREATE UNIQUE INDEX "watch_campaigns_active_user_idx"
  ON "watch_campaigns" ("user_id")
  WHERE "status" = 'active';
