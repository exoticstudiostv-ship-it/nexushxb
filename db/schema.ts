import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, serial, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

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
