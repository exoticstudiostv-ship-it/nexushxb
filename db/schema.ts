import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, primaryKey, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

// A creator who sells on the marketplace. Keyed by their Netlify Identity user id.
export const sellers = pgTable("sellers", {
  userId: text("user_id").primaryKey(),
  displayName: text("display_name").notNull(),
  paypalEmail: text("paypal_email").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const listings = pgTable(
  "listings",
  {
    id: serial().primaryKey(),
    sellerId: text("seller_id")
      .notNull()
      .references(() => sellers.userId),
    title: text().notNull(),
    description: text().notNull().default(""),
    imageKey: text("image_key"),
    imageType: text("image_type"),
    previewKey: text("preview_key"),
    previewType: text("preview_type"),
    category: text().notNull().default("Service"),
    priceCents: integer("price_cents").notNull(),
    currency: text().notNull().default("USD"),
    active: boolean().notNull().default(true),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("listings_seller_idx").on(t.sellerId), index("listings_active_idx").on(t.active)],
);

export const orders = pgTable(
  "orders",
  {
    id: serial().primaryKey(),
    listingId: integer("listing_id")
      .notNull()
      .references(() => listings.id),
    sellerId: text("seller_id")
      .notNull()
      .references(() => sellers.userId),
    paypalOrderId: text("paypal_order_id").notNull().unique(),
    payeeEmail: text("payee_email").notNull(),
    amountCents: integer("amount_cents").notNull(),
    currency: text().notNull(),
    // created -> completed | failed
    status: text().notNull().default("created"),
    captureId: text("capture_id"),
    buyerEmail: text("buyer_email"),
    buyerName: text("buyer_name"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    completedAt: timestamp("completed_at"),
  },
  (t) => [index("orders_seller_idx").on(t.sellerId)],
);

 
// Persistent community posts; media bytes live in Netlify Blobs.
export const posts = pgTable("posts", {
  id: serial().primaryKey(),
  authorId: text("author_id").notNull(),
  authorName: text("author_name").notNull(),
  authorRole: text("author_role").notNull().default("Creator"),
  caption: text().notNull().default(""),
  mediaKey: text("media_key"),
  mediaType: text("media_type"),
  mediaName: text("media_name"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("posts_author_idx").on(t.authorId), index("posts_created_idx").on(t.createdAt)]);

export const watchCampaigns = pgTable("watch_campaigns", {
  id: serial().primaryKey(),
  userId: text("user_id").notNull(),
  requestId: text("request_id").notNull(),
  videoId: text("video_id").notNull(),
  videoTitle: text("video_title").notNull(),
  targetWatches: integer("target_watches").notNull().default(20),
  deliveredWatches: integer("delivered_watches").notNull().default(0),
  costQuarters: integer("cost_quarters").notNull().default(80),
  refundedQuarters: integer("refunded_quarters").notNull().default(0),
  status: text().notNull().default("active"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
}, (t) => [
  uniqueIndex("watch_campaigns_request_unique").on(t.userId, t.requestId),
  uniqueIndex("watch_campaigns_active_video_idx").on(t.userId, t.videoId).where(sql`${t.status} = 'active'`),
  uniqueIndex("watch_campaigns_active_user_idx").on(t.userId).where(sql`${t.status} = 'active'`),
  index("watch_campaigns_delivery_idx").on(t.videoId, t.status, t.createdAt, t.id),
  check("watch_campaigns_delivery_valid", sql`${t.deliveredWatches} BETWEEN 0 AND ${t.targetWatches}`),
  check("watch_campaigns_package_valid", sql`(${t.targetWatches} = 20 AND ${t.costQuarters} IN (40, 80)) OR (${t.targetWatches} = 30 AND ${t.costQuarters} = 120)`),
  check("watch_campaigns_refund_valid", sql`${t.refundedQuarters} BETWEEN 0 AND ${t.costQuarters}`),
  check("watch_campaigns_status_valid", sql`${t.status} IN ('active', 'completed', 'cancelled')`),
]);

export const watchRewards = pgTable("watch_rewards", {
  userId: text("user_id").notNull(),
  videoKey: text("video_key").notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  wantsMore: boolean("wants_more"),
  campaignId: integer("campaign_id").references(() => watchCampaigns.id),
}, (t) => [primaryKey({ columns: [t.userId, t.videoKey] })]);

export const watchCreditGrants = pgTable("watch_credit_grants", {
  id: text().primaryKey(),
  userId: text("user_id").notNull(),
  quarters: integer().notNull(),
  reason: text().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index("watch_credit_grants_user_idx").on(t.userId),
  check("watch_credit_grants_quarters_check", sql`${t.quarters} > 0`),
]);

export const creditPurchases = pgTable("credit_purchases", {
  paypalOrderId: text("paypal_order_id").primaryKey(),
  userId: text("user_id").notNull(),
  status: text("status").notNull().default("created"),
  captureId: text("capture_id").unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
}, (t) => [
  index("credit_purchases_user_idx").on(t.userId, t.createdAt),
  check("credit_purchases_status_check", sql`${t.status} IN ('created', 'pending', 'completed')`),
]);

export const stripeCreditPurchases = pgTable("stripe_credit_purchases", {
  id: text().primaryKey(),
  userId: text("user_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index("stripe_credit_purchases_user_idx").on(t.userId, t.createdAt),
]);

export const stripeCreditPayments = pgTable("stripe_credit_payments", {
  sessionId: text("session_id").primaryKey(),
  purchaseId: text("purchase_id").notNull().references(() => stripeCreditPurchases.id),
  status: text().notNull().default("pending"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
}, (t) => [
  check("stripe_credit_payments_status_check", sql`${t.status} IN ('pending', 'completed', 'failed')`),
]);

// ---------- VIP vault ----------
// Plugins and beats the site owner shares with paying VIP members.
// downloadUrl is only ever returned to VIP members (and the owner).
export const vipItems = pgTable(
  "vip_items",
  {
    id: serial().primaryKey(),
    kind: text().notNull().default("Beat"), // "Beat" | "Plugin"
    title: text().notNull(),
    description: text().notNull().default(""),
    imageKey: text("image_key"),
    imageType: text("image_type"),
    downloadUrl: text("download_url").notNull(),
    active: boolean().notNull().default(true),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("vip_items_active_idx").on(t.active)],
);

// One-time VIP membership payments. A member is VIP once they have a completed row.
export const vipPurchases = pgTable(
  "vip_purchases",
  {
    id: serial().primaryKey(),
    userId: text("user_id").notNull(),
    userEmail: text("user_email").notNull(),
    paypalOrderId: text("paypal_order_id").notNull().unique(),
    amountCents: integer("amount_cents").notNull(),
    currency: text().notNull(),
    // created -> completed | pending | failed
    status: text().notNull().default("created"),
    captureId: text("capture_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    completedAt: timestamp("completed_at"),
  },
  (t) => [index("vip_purchases_user_idx").on(t.userId)],
);


// Public creator directory profiles and direct messages.
export const creatorProfiles = pgTable("creator_profiles", {
  userId: text("user_id").primaryKey(),
  displayName: text("display_name").notNull(),
  creativeRole: text("creative_role").notNull().default("Creator"),
  bio: text().notNull().default(""),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [index("creator_profiles_name_idx").on(t.displayName), index("creator_profiles_role_idx").on(t.creativeRole)]);

export const mediaKits = pgTable(
  "media_kits",
  {
    userId: text("user_id").primaryKey(),
    displayName: text("display_name").notNull(),
    creativeRole: text("creative_role").notNull().default("Creator"),
    headline: text().notNull().default(""),
    bio: text().notNull().default(""),
    niches: text().notNull().default(""),
    youtubeUrl: text("youtube_url").notNull().default(""),
    instagramUrl: text("instagram_url").notNull().default(""),
    tiktokUrl: text("tiktok_url").notNull().default(""),
    subscribers: integer().notNull().default(0),
    averageViews: integer("average_views").notNull().default(0),
    engagementRateBps: integer("engagement_rate_bps").notNull().default(0),
    isPublic: boolean("is_public").notNull().default(false),
    slug: text("slug"),
    coverImageKey: text("cover_image_key"),
    coverImageType: text("cover_image_type"),
    avatarImageKey: text("avatar_image_key"),
    avatarImageType: text("avatar_image_type"),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("media_kits_public_idx").on(t.isPublic),
    uniqueIndex("media_kits_slug_idx").on(t.slug),
    check("media_kits_subscribers_nonnegative", sql`${t.subscribers} >= 0`),
    check("media_kits_views_nonnegative", sql`${t.averageViews} >= 0`),
    check("media_kits_engagement_range", sql`${t.engagementRateBps} >= 0 AND ${t.engagementRateBps} <= 10000`),
  ],
);

export const mediaKitHandles = pgTable("media_kit_handles", {
  slug: text("slug").primaryKey(),
  userId: text("user_id").notNull().references(() => mediaKits.userId, { onDelete: "cascade" }),
}, (t) => [index("media_kit_handles_user_idx").on(t.userId)]);

export const youtubeConnections = pgTable("youtube_connections", {
  userId: text("user_id").primaryKey(),
  channelId: text("channel_id").notNull(),
  refreshTokenEncrypted: text("refresh_token_encrypted").notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const youtubeVideoIndex = pgTable("youtube_video_index", {
  userId: text("user_id").notNull().references(() => youtubeConnections.userId, { onDelete: "cascade" }),
  videoId: text("video_id").notNull(),
  channelId: text("channel_id").notNull(),
}, (t) => [primaryKey({ columns: [t.userId, t.videoId] })]);

export const directMessages = pgTable("direct_messages", {
  id: serial().primaryKey(),
  senderId: text("sender_id").notNull(),
  recipientId: text("recipient_id").notNull(),
  body: text().notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [index("direct_messages_sender_idx").on(t.senderId), index("direct_messages_recipient_idx").on(t.recipientId), index("direct_messages_created_idx").on(t.createdAt)]);

export const friendships = pgTable("friendships", {
  id: serial().primaryKey(),
  requesterId: text("requester_id").notNull().references(() => creatorProfiles.userId, { onDelete: "cascade" }),
  recipientId: text("recipient_id").notNull().references(() => creatorProfiles.userId, { onDelete: "cascade" }),
  requestedAt: timestamp("requested_at").defaultNow().notNull(),
  acceptedAt: timestamp("accepted_at"),
}, (table) => [
  index("friendships_requester_idx").on(table.requesterId),
  index("friendships_recipient_idx").on(table.recipientId),
  uniqueIndex("friendships_pair_idx").on(sql`least(${table.requesterId}, ${table.recipientId})`, sql`greatest(${table.requesterId}, ${table.recipientId})`),
  check("friendships_distinct_members", sql`${table.requesterId} <> ${table.recipientId}`),
]);
