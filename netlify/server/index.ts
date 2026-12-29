import type { Config, Context } from "@netlify/server";
import { getStore } from "@netlify/blobs";
import { and, desc, eq, gt, ilike, inArray, isNotNull, isNull, lte, ne, notExists, or, sql } from "drizzle-orm";
import Stripe from "stripe";
import { addMissingCreatorProfiles, creatorProfileFields } from "../../db/creator-directory.ts";
import { db } from "../../db/index.ts";
import { creatorProfiles, creditPurchases, stripeCreditPurchases, stripeCreditPayments, directMessages, friendships, listings, mediaKitHandles, mediaKits, orders, posts, sellers, vipItems, vipPurchases, watchCampaigns, watchCreditGrants, watchRewards, youtubeConnections, youtubeVideoIndex } from "../../db/schema.ts";
import { PayPalError, captureOrder, createOrder, isPayPalConfigured, type PayPalOrder } from "../../lib/paypal.ts";
import { YouTubeError, createYouTubeAuthorization, decryptRefreshToken, encryptRefreshToken, exchangeYouTubeCode, getYouTubeVideoDetails, getYouTubeVideos, getYouTubeChannel, refreshYouTubeAccess, validateYouTubeState } from "../../lib/youtube.ts";
import { audioResponse } from "./audio-response.ts";

export const config: Config = { path: "/api/*" };

const CATEGORIES = ["Beats", "Mixing & mastering", "Visuals & design", "Video", "Vocals & features", "Lessons", "Service"];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type AuthUser = { id: string; email: string; name?: string; creativeRole?: string; bio?: string; roles: string[] };

// Short-lived cache so each request doesn't round-trip to Identity.
const tokenCache = new Map<string, { user: AuthUser; until: number }>();

function readCookie(req: Request, name: string) {
  const header = req.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

async function getAuthUser(req: Request): Promise<AuthUser | null> {
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  const token = bearer || readCookie(req, "nf_jwt");
  if (!token) return null;

  const hit = tokenCache.get(token);
  if (hit && hit.until > Date.now()) return hit.user;

  const origin = new URL(req.url).origin;
  try {
    const res = await fetch(`${origin}/.netlify/identity/user`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      id: string;
      email: string;
      user_metadata?: { full_name?: string; name?: string; creative_role?: string; bio?: string };
      app_metadata?: { roles?: string[] };
    };
    const user = {
      id: data.id,
      email: data.email,
      name: data.user_metadata?.full_name || data.user_metadata?.name,
      creativeRole: data.user_metadata?.creative_role || "Creator",
      bio: data.user_metadata?.bio || "",
      roles: Array.isArray(data.app_metadata?.roles) ? data.app_metadata.roles : [],
    };
    if (tokenCache.size > 500) tokenCache.clear();
    tokenCache.set(token, { user, until: Date.now() + 60_000 });
    return user;
  } catch (err) {
    console.error("Identity lookup failed", err);
    return null;
  }
}

async function requireUser(req: Request) {
  const user = await getAuthUser(req);
  if (!user) throw new HttpError(401, "Please log in first.");
  return user;
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = await req.json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, "Invalid request body.");
  }
}

function str(v: unknown, max: number) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function parsePriceCents(v: unknown) {
  const n = typeof v === "number" ? v : Number(String(v ?? "").replace(/[$,\s]/g, ""));
  if (!Number.isFinite(n)) return NaN;
  return Math.round(n * 100);
}

function publicListing(row: { listing: typeof listings.$inferSelect; seller: { displayName: string } }) {
  const l = row.listing;
  return {
    id: l.id,
    title: l.title,
    description: l.description,
    imageUrl: l.imageKey ? `/api/listings/${l.id}/image?v=${encodeURIComponent(l.imageKey.slice(l.imageKey.lastIndexOf("/") + 1))}` : null,
    previewUrl: l.previewKey ? `/api/listings/${l.id}/preview/${l.previewKey}` : null,
    category: l.category,
    priceCents: l.priceCents,
    currency: l.currency,
    sellerName: row.seller.displayName,
    sellerId: l.sellerId,
    createdAt: l.createdAt,
  };
}

async function getSeller(userId: string) {
  const [seller] = await db.select().from(sellers).where(eq(sellers.userId, userId));
  return seller ?? null;
}

function centsFromValue(value: string | undefined) {
  return value ? Math.round(Number(value) * 100) : NaN;
}


const postMedia = getStore("nexus-community-media");
const listingPreviews = getStore({ name: "nexus-marketplace-previews", consistency: "strong" });
const mediaKitImages = getStore({ name: "nexus-media-kit-images", consistency: "strong" });
const MAX_POST_UPLOAD = 100 * 1024 * 1024;
const MAX_COVER_IMAGE = 12 * 1024 * 1024;
const MAX_LISTING_PREVIEW = 10 * 1024 * 1024;

function publicPost(p: typeof posts.$inferSelect) {
  return { id: p.id, authorId: p.authorId, authorName: p.authorName, authorRole: p.authorRole,
    caption: p.caption, mediaType: p.mediaType, mediaName: p.mediaName,
    mediaUrl: p.mediaKey ? `/api/posts/${p.id}/media` : null, createdAt: p.createdAt };
}

async function listPosts(req: Request) {
  const user = await getAuthUser(req);
  const mine = new URL(req.url).searchParams.get("mine") === "1";
  if (mine && !user) throw new HttpError(401, "Please log in to view your posts.");
  const rows = mine
    ? await db.select().from(posts).where(eq(posts.authorId, user!.id)).orderBy(desc(posts.createdAt)).limit(100)
    : await db.select().from(posts).orderBy(desc(posts.createdAt)).limit(100);
  return rows.map(publicPost);
}

async function listWatchVideos(req: Request) {
  const params = new URL(req.url).searchParams;
  const seedParam = params.get("seed");
  const after = params.get("after");
  if (seedParam !== null && (!/^\d{1,10}$/.test(seedParam) || Number(seedParam) > 2_147_483_647)) {
    throw new HttpError(400, "Invalid video page.");
  }
  const seed = seedParam === null ? Math.floor(Math.random() * 2_147_483_648) : Number(seedParam);
  const parts = after?.match(/^(-?\d{1,10}),([1-9]\d{0,9})$/);
  if (after !== null && (!parts || seedParam === null || Number(parts[1]) < -2_147_483_648 ||
      Number(parts[1]) > 2_147_483_647 || Number(parts[2]) > 2_147_483_647)) {
    throw new HttpError(400, "Invalid video page.");
  }
  const sortKey = sql<number>`hashtext(${posts.id}::text || ':' || ${seed}::text)`;
  const next = parts ? or(gt(sortKey, Number(parts[1])), and(eq(sortKey, Number(parts[1])), gt(posts.id, Number(parts[2])))) : undefined;
  const rows = await db.select({
    post: posts, sortKey, profileName: creatorProfiles.displayName,
    kitId: mediaKits.userId, kitName: mediaKits.displayName,
  }).from(posts)
    .leftJoin(creatorProfiles, eq(creatorProfiles.userId, posts.authorId))
    .leftJoin(mediaKits, and(eq(mediaKits.userId, posts.authorId), eq(mediaKits.isPublic, true)))
    .where(and(ilike(posts.mediaType, "video/%"), isNotNull(posts.mediaKey), next))
    .orderBy(sortKey, posts.id).limit(25);
  const videos = rows.slice(0, 24);
  const last = videos[videos.length - 1];
  return {
    videos: videos.map((row) => ({
      ...publicPost(row.post),
      authorName: row.kitName || row.profileName || row.post.authorName,
      authorHasPublicKit: !!row.kitId,
      authorHasProfile: true,
    })),
    seed,
    nextCursor: rows.length > 24 ? `${last.sortKey},${last.post.id}` : null,
  };
}

function watchBalanceSql(userId: string) {
  return sql<number>`(SELECT count(*)::int FROM ${watchRewards}
    WHERE ${watchRewards.userId} = ${userId} AND ${watchRewards.completedAt} IS NOT NULL)
    + (SELECT coalesce(sum(${watchCreditGrants.quarters}), 0)::int
    FROM ${watchCreditGrants} WHERE ${watchCreditGrants.userId} = ${userId})
    - (SELECT coalesce(sum(${watchCampaigns.costQuarters} - ${watchCampaigns.refundedQuarters}), 0)::int
    FROM ${watchCampaigns} WHERE ${watchCampaigns.userId} = ${userId})`;
}

async function watchBalance(userId: string) {
  const [result] = await db.select({ quarters: watchBalanceSql(userId) }).from(sql`(select 1) as balance_source`);
  return result.quarters;
}

function stripeCreditsConfig(req: Request) {
  const mode = process.env.STRIPE_CREDITS_MODE;
  const signingSecret = process.env.STRIPE_WEBHOOK_SECRET || "";
  const paymentLinkId = process.env.STRIPE_PAYMENT_LINK_ID || "";
  const url = new URL(req.url);
  const testHost = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const testDatabase = URL.parse(process.env.NETLIFY_DB_URL || "");
  const isolatedTestDatabase = process.env.NETLIFY_DB_DRIVER === "server" && testDatabase &&
    ["localhost", "127.0.0.1", "[::1]"].includes(testDatabase.hostname);
  const validMode = mode === "live" ? url.origin === "https://www.nexushxb.com" : mode === "test" && testHost && isolatedTestDatabase;
  const paymentLink = mode === "live" ? "https://buy.stripe.com/3cI6oH88UgR82rd7acaEE00" : process.env.STRIPE_TEST_PAYMENT_LINK || "";
  const checkoutUrl = URL.parse(paymentLink);
  if (!validMode || !signingSecret.startsWith("whsec_") || !/^plink_[a-zA-Z0-9]+$/.test(paymentLinkId) ||
      !checkoutUrl || checkoutUrl.protocol !== "https:" || checkoutUrl.hostname !== "buy.stripe.com" ||
      checkoutUrl.username || checkoutUrl.password || checkoutUrl.search || checkoutUrl.hash ||
      (mode === "test" && !checkoutUrl.pathname.startsWith("/test_"))) return null;
  return { signingSecret, paymentLinkId, checkoutUrl, live: mode === "live" };
}

async function stripeCreditCheckout(req: Request) {
  const user = await requireUser(req);
  const config = stripeCreditsConfig(req);
  if (!config) throw new HttpError(503, "Card checkout isn't connected yet.");
  const id = crypto.randomUUID();
  await db.insert(stripeCreditPurchases).values({ id, userId: user.id });
  config.checkoutUrl.searchParams.set("client_reference_id", id);
  return { checkoutUrl: config.checkoutUrl.toString() };
}

async function stripeCreditWebhook(req: Request) {
  const config = stripeCreditsConfig(req);
  if (!config) throw new HttpError(503, "Card checkout isn't connected yet.");
  const signature = req.headers.get("stripe-signature");
  if (!signature) throw new HttpError(400, "Missing Stripe signature.");
  const payload = await req.text();
  if (new TextEncoder().encode(payload).length > 65536) throw new HttpError(413, "Webhook payload too large.");
  let event: Stripe.Event;
  try {
    event = await Stripe.webhooks.constructEventAsync(payload, signature, config.signingSecret);
  } catch (error) {
    if (error instanceof Stripe.errors.StripeSignatureVerificationError) throw new HttpError(400, "Invalid Stripe signature.");
    throw error;
  }
  if (event.livemode !== config.live) throw new HttpError(400, "Invalid Stripe mode.");
  if (!["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed", "checkout.session.expired"].includes(event.type)) return { received: true };
  const session = event.data.object as Stripe.Checkout.Session;
  const id = session.client_reference_id;
  if (!id || !/^[a-f0-9-]{36}$/i.test(id) || !/^cs_(test|live)_[a-zA-Z0-9]+$/.test(session.id) ||
      session.payment_link !== config.paymentLinkId || session.livemode !== config.live ||
      session.mode !== "payment" || session.currency !== "usd" || session.amount_total !== 500) {
    throw new HttpError(400, "Invalid Stripe payment details.");
  }
  const paid = session.payment_status === "paid";
  const failed = event.type === "checkout.session.async_payment_failed" || event.type === "checkout.session.expired";
  await db.transaction(async (tx) => {
    const [purchase] = await tx.select().from(stripeCreditPurchases).where(eq(stripeCreditPurchases.id, id));
    if (!purchase) throw new Error("Stripe purchase reference not found.");
    await tx.insert(stripeCreditPayments).values({ sessionId: session.id, purchaseId: id }).onConflictDoNothing();
    const [payment] = await tx.select().from(stripeCreditPayments).where(eq(stripeCreditPayments.sessionId, session.id)).for("update");
    if (payment.purchaseId !== id) throw new Error("Stripe payment reference mismatch.");
    if (payment.status === "completed") return;
    if (paid && !failed) {
      const grantId = `stripe-credit:${session.id}`;
      await tx.insert(watchCreditGrants).values({ id: grantId, userId: purchase.userId, quarters: 120, reason: "Stripe purchase: 30 credits" }).onConflictDoNothing();
      const [grant] = await tx.select().from(watchCreditGrants).where(eq(watchCreditGrants.id, grantId));
      if (grant.userId !== purchase.userId || grant.quarters !== 120) throw new Error("Stripe credit ledger mismatch.");
      await tx.update(stripeCreditPayments).set({ status: "completed", completedAt: new Date() })
        .where(eq(stripeCreditPayments.sessionId, session.id));
    } else if (failed) {
      await tx.update(stripeCreditPayments).set({ status: "failed" }).where(eq(stripeCreditPayments.sessionId, session.id));
    }
  });
  return { received: true };
}

async function listCreditPurchases(req: Request) {
  const user = await requireUser(req);
  return db.select({
    orderId: creditPurchases.paypalOrderId,
    status: creditPurchases.status,
    createdAt: creditPurchases.createdAt,
  }).from(creditPurchases).where(and(eq(creditPurchases.userId, user.id), ne(creditPurchases.status, "completed")))
    .orderBy(desc(creditPurchases.createdAt)).limit(10);
}

async function creditCapture(req: Request) {
  const user = await requireUser(req);
  const body = await readJson(req);
  const orderId = str(body.orderId, 64);
  if (!/^[A-Z0-9-]{5,64}$/i.test(orderId)) throw new HttpError(400, "Missing PayPal order.");
  const [purchase] = await db.select().from(creditPurchases)
    .where(and(eq(creditPurchases.paypalOrderId, orderId), eq(creditPurchases.userId, user.id)));
  if (!purchase) throw new HttpError(404, "This payment was not found for your account.");
  if (purchase.status === "completed") return { status: "completed", quarters: await watchBalance(user.id) };

  const order = await captureOrder(orderId);
  const units = order.purchase_units;
  const captures = units?.length === 1 ? units[0].payments?.captures : undefined;
  const capture = captures?.length === 1 ? captures[0] : undefined;
  if (order.id !== orderId || !capture?.id || capture.amount?.currency_code !== "USD" || capture.amount.value !== "5.00") {
    console.error("Credit purchase capture mismatch", { orderId });
    throw new HttpError(502, "PayPal returned payment details we couldn't verify. Contact support before trying again.");
  }
  if (capture.status === "PENDING") {
    const [updated] = await db.update(creditPurchases).set({ status: "pending" })
      .where(and(eq(creditPurchases.paypalOrderId, orderId), eq(creditPurchases.status, "created"))).returning();
    if (!updated) {
      const [current] = await db.select().from(creditPurchases).where(eq(creditPurchases.paypalOrderId, orderId));
      if (current.status === "completed") return { status: "completed", quarters: await watchBalance(user.id) };
    }
    return { status: "pending", quarters: await watchBalance(user.id) };
  }
  if (capture.status !== "COMPLETED" || order.status !== "COMPLETED") {
    throw new HttpError(409, "PayPal has not completed this payment. Check it again later or contact support.");
  }
  await db.transaction(async (tx) => {
    const [current] = await tx.select().from(creditPurchases)
      .where(and(eq(creditPurchases.paypalOrderId, orderId), eq(creditPurchases.userId, user.id))).for("update");
    if (current.status === "completed") return;
    const grantId = `paypal-credit:${orderId}`;
    await tx.insert(watchCreditGrants).values({
      id: grantId, userId: user.id, quarters: 120, reason: "PayPal purchase: 30 credits",
    }).onConflictDoNothing();
    const [grant] = await tx.select().from(watchCreditGrants).where(eq(watchCreditGrants.id, grantId));
    if (grant.userId !== user.id || grant.quarters !== 120) throw new Error("Credit purchase ledger mismatch.");
    await tx.update(creditPurchases).set({ status: "completed", captureId: capture.id, completedAt: new Date() })
      .where(eq(creditPurchases.paypalOrderId, orderId));
  });
  return { status: "completed", quarters: await watchBalance(user.id) };
}

function presentWatchCampaign(campaign: typeof watchCampaigns.$inferSelect) {
  return {
    id: campaign.id, videoId: campaign.videoId, videoTitle: campaign.videoTitle,
    targetWatches: campaign.targetWatches, deliveredWatches: campaign.deliveredWatches,
    costQuarters: campaign.costQuarters,
    status: campaign.status, createdAt: campaign.createdAt,
    refundedQuarters: campaign.refundedQuarters,
  };
}

async function listWatchCampaigns(req: Request) {
  const user = await requireUser(req);
  const campaigns = await db.select().from(watchCampaigns).where(eq(watchCampaigns.userId, user.id))
    .orderBy(desc(watchCampaigns.id));
  return { quarters: await watchBalance(user.id), campaigns: campaigns.map(presentWatchCampaign) };
}

async function createWatchCampaign(req: Request) {
  const user = await requireUser(req);
  const body = await readJson(req);
  const videoId = typeof body.videoId === "string" ? body.videoId : "";
  const requestId = typeof body.requestId === "string" ? body.requestId : "";
  const costCredits = body.costCredits;
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId) || !/^[a-f0-9-]{36}$/i.test(requestId) ||
      typeof costCredits !== "number" || ![10, 20, 30].includes(costCredits)) {
    throw new HttpError(400, "Choose a valid video and campaign package.");
  }
  const costQuarters = costCredits * 4;
  const targetWatches = costCredits === 30 ? 30 : 20;
  const [existing] = await db.select().from(watchCampaigns)
    .where(and(eq(watchCampaigns.userId, user.id), eq(watchCampaigns.requestId, requestId))).limit(1);
  if (existing) {
    if (existing.videoId !== videoId || existing.costQuarters !== costQuarters) throw new HttpError(409, "This campaign request belongs to another selection.");
    return { campaign: presentWatchCampaign(existing), quarters: await watchBalance(user.id) };
  }
  const [owned] = await db.select({ video: youtubeVideoIndex, connection: youtubeConnections })
    .from(youtubeVideoIndex).innerJoin(youtubeConnections, and(
      eq(youtubeConnections.userId, youtubeVideoIndex.userId),
      eq(youtubeConnections.channelId, youtubeVideoIndex.channelId),
    )).where(and(eq(youtubeVideoIndex.userId, user.id), eq(youtubeVideoIndex.videoId, videoId))).limit(1);
  if (!owned) throw new HttpError(400, "Choose a public video from your connected YouTube channel.");
  const accessToken = await refreshYouTubeAccess(decryptRefreshToken(owned.connection.refreshTokenEncrypted, user.id));
  const [detail] = await getYouTubeVideoDetails(accessToken, [videoId]);
  if (!detail || detail.status?.privacyStatus !== "public" || detail.snippet?.channelId !== owned.video.channelId) {
    throw new HttpError(400, "Choose a public video from your connected YouTube channel.");
  }
  const campaign = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${user.id}, 0))`);
    const [replayed] = await tx.select().from(watchCampaigns)
      .where(and(eq(watchCampaigns.userId, user.id), eq(watchCampaigns.requestId, requestId))).limit(1);
    if (replayed) {
      if (replayed.videoId !== videoId || replayed.costQuarters !== costQuarters) throw new HttpError(409, "This campaign request belongs to another selection.");
      return replayed;
    }
    const [connection] = await tx.select({ channelId: youtubeConnections.channelId }).from(youtubeConnections)
      .where(eq(youtubeConnections.userId, user.id)).limit(1);
    if (!connection || connection.channelId !== owned.video.channelId) {
      throw new HttpError(409, "Your connected channel changed. Please select your video again.");
    }
    const [active] = await tx.select({ id: watchCampaigns.id }).from(watchCampaigns)
      .where(and(eq(watchCampaigns.userId, user.id), eq(watchCampaigns.status, "active"))).limit(1);
    if (active) throw new HttpError(409, "Finish or cancel your active campaign before starting another.");
    const [balance] = await tx.select({ quarters: watchBalanceSql(user.id) }).from(sql`(select 1) as balance_source`);
    if (balance.quarters < costQuarters) throw new HttpError(400, `You need ${costCredits} credits to start this campaign.`);
    const [created] = await tx.insert(watchCampaigns).values({
      userId: user.id, requestId, videoId, videoTitle: detail.snippet?.title || "YouTube video", targetWatches, costQuarters,
    }).returning();
    return created;
  });
  return { campaign: presentWatchCampaign(campaign), quarters: await watchBalance(user.id) };
}

async function cancelWatchCampaign(req: Request, id: number) {
  const user = await requireUser(req);
  const campaign = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${user.id}, 0))`);
    const [current] = await tx.select().from(watchCampaigns)
      .where(and(eq(watchCampaigns.id, id), eq(watchCampaigns.userId, user.id))).limit(1).for("update");
    if (!current) throw new HttpError(404, "Campaign not found.");
    if (current.status === "cancelled") return current;
    if (current.status !== "active") throw new HttpError(409, "This campaign is already complete.");
    const [cancelled] = await tx.update(watchCampaigns).set({
      status: "cancelled",
      refundedQuarters: (current.targetWatches - current.deliveredWatches) * current.costQuarters / current.targetWatches,
      finishedAt: new Date(),
    }).where(eq(watchCampaigns.id, id)).returning();
    return cancelled;
  });
  return { campaign: presentWatchCampaign(campaign), quarters: await watchBalance(user.id) };
}

async function isOwnWatchVideo(userId: string, provider: string, videoId: string) {
  if (provider === "post") {
    const [post] = await db.select({ id: posts.id }).from(posts)
      .where(and(eq(posts.id, Number(videoId)), eq(posts.authorId, userId))).limit(1);
    return !!post;
  }
  const channels = db.select({ channelId: youtubeConnections.channelId }).from(youtubeConnections)
    .where(eq(youtubeConnections.userId, userId));
  const [video] = await db.select({ videoId: youtubeVideoIndex.videoId }).from(youtubeVideoIndex)
    .where(and(eq(youtubeVideoIndex.videoId, videoId),
      or(eq(youtubeVideoIndex.userId, userId), inArray(youtubeVideoIndex.channelId, channels)))).limit(1);
  return !!video;
}

async function startWatchReward(req: Request, provider: string, videoId: string) {
  const user = await requireUser(req);
  if (provider === "post") {
    const [post] = await db.select({ id: posts.id }).from(posts)
      .where(and(eq(posts.id, Number(videoId)), ilike(posts.mediaType, "video/%"), isNotNull(posts.mediaKey)));
    if (!post) throw new HttpError(404, "This video is no longer available.");
  } else {
    const [row] = await db.select({ video: youtubeVideoIndex, connection: youtubeConnections })
      .from(youtubeVideoIndex).innerJoin(youtubeConnections, and(
        eq(youtubeConnections.userId, youtubeVideoIndex.userId),
        eq(youtubeConnections.channelId, youtubeVideoIndex.channelId),
      )).where(eq(youtubeVideoIndex.videoId, videoId)).limit(1);
    if (!row) throw new HttpError(404, "This video is no longer available.");
    const accessToken = await refreshYouTubeAccess(decryptRefreshToken(row.connection.refreshTokenEncrypted, row.video.userId));
    const [detail] = await getYouTubeVideoDetails(accessToken, [videoId]);
    if (!detail || detail.status?.privacyStatus !== "public" || detail.snippet?.channelId !== row.video.channelId) {
      throw new HttpError(404, "This video is no longer available.");
    }
  }
  if (await isOwnWatchVideo(user.id, provider, videoId)) {
    throw new HttpError(403, "You cannot earn points for your own video.");
  }
  const videoKey = `${provider}:${videoId}`;
  await db.insert(watchRewards).values({ userId: user.id, videoKey }).onConflictDoNothing();
  const [reward] = await db.select({
    completedAt: watchRewards.completedAt,
    remainingSeconds: sql<number>`greatest(0, ceil(extract(epoch from (${watchRewards.startedAt} + interval '30 seconds' - now()))))::int`,
  }).from(watchRewards).where(and(eq(watchRewards.userId, user.id), eq(watchRewards.videoKey, videoKey)));
  return { completed: !!reward.completedAt, remainingSeconds: reward.remainingSeconds, quarters: await watchBalance(user.id) };
}

async function completeWatchReward(req: Request, provider: string, videoId: string) {
  const user = await requireUser(req);
  const body = await readJson(req);
  if (typeof body.wantsMore !== "boolean") throw new HttpError(400, "Choose Yes or No.");
  if (await isOwnWatchVideo(user.id, provider, videoId)) {
    throw new HttpError(403, "You cannot earn points for your own video.");
  }
  const videoKey = `${provider}:${videoId}`;
  const wantsMore = body.wantsMore;
  const completed = await db.transaction(async (tx) => {
    const [reward] = await tx.update(watchRewards)
      .set({ completedAt: sql`now()`, wantsMore })
      .where(and(eq(watchRewards.userId, user.id), eq(watchRewards.videoKey, videoKey),
        isNull(watchRewards.completedAt), sql`${watchRewards.startedAt} <= now() - interval '30 seconds'`))
      .returning({ startedAt: watchRewards.startedAt });
    if (!reward) return false;
    if (provider === "youtube") {
      const [campaign] = await tx.select().from(watchCampaigns)
        .where(and(eq(watchCampaigns.videoId, videoId), eq(watchCampaigns.status, "active"),
          ne(watchCampaigns.userId, user.id), lte(watchCampaigns.createdAt, reward.startedAt)))
        .orderBy(watchCampaigns.createdAt, watchCampaigns.id).limit(1).for("update");
      if (campaign) {
        const delivered = campaign.deliveredWatches + 1;
        await tx.update(watchCampaigns).set({
          deliveredWatches: delivered,
          ...(delivered === campaign.targetWatches ? { status: "completed", finishedAt: new Date() } : {}),
        }).where(eq(watchCampaigns.id, campaign.id));
        await tx.update(watchRewards).set({ campaignId: campaign.id })
          .where(and(eq(watchRewards.userId, user.id), eq(watchRewards.videoKey, videoKey)));
      }
    }
    return true;
  });
  if (!completed) {
    const [existing] = await db.select({ completedAt: watchRewards.completedAt }).from(watchRewards)
      .where(and(eq(watchRewards.userId, user.id), eq(watchRewards.videoKey, videoKey)));
    if (!existing) throw new HttpError(400, "Open the video first.");
    if (!existing.completedAt) throw new HttpError(400, "Please wait until the 30 seconds are complete.");
  }
  return { awarded: completed, quarters: await watchBalance(user.id) };
}


async function saveCoverImage(file: File, prefix: string, store = postMedia) {
  if (file.size > MAX_COVER_IMAGE) throw new HttpError(413, "Cover images must be 12 MB or smaller.");
  if (!["image/jpeg","image/png","image/webp","image/gif"].includes(file.type)) throw new HttpError(415, "Use a JPG, PNG, WEBP, or GIF image.");
  const key = `${prefix}/${crypto.randomUUID()}`;
  await store.set(key, file, { metadata: { contentType: file.type } });
  return { key, type: file.type };
}

async function coverImageResponse(key: string | null, type: string | null) {
  if (!key || !type) throw new HttpError(404, "Image not found.");
  const blob = await postMedia.get(key, { type: "blob" });
  if (!blob) throw new HttpError(404, "Image not found.");
  return new Response(blob, { headers: { "Content-Type": type, "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" } });
}
async function listingImage(id: number) {
  const [item] = await db.select().from(listings).where(eq(listings.id, id));
  return coverImageResponse(item?.imageKey ?? null, item?.imageType ?? null);
}

async function saveListingPreview(file: File) {
  if (file.size > MAX_LISTING_PREVIEW) throw new HttpError(413, "Audio previews must be 10 MB or smaller.");
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const signature = new TextDecoder().decode(header);
  const isWav = signature.startsWith("RIFF") && String.fromCharCode(...header.slice(8, 12)) === "WAVE";
  const isMp3 = header.length >= 4 && (signature.startsWith("ID3") || (
    header[0] === 0xff && (header[1] & 0xe6) === 0xe2 && (header[1] & 0x18) !== 0x08 && (header[2] & 0x0c) !== 0x0c
  ));
  if (!isWav && !isMp3) throw new HttpError(415, "Choose an MP3 or WAV file for the audio preview.");
  const previewKey = crypto.randomUUID();
  await listingPreviews.set(previewKey, file);
  return { previewKey, previewType: isWav ? "audio/wav" : "audio/mpeg" };
}

async function discardListingPreview(key?: string | null) {
  if (key) await listingPreviews.delete(key).catch(() => {});
}

async function listingPreviewResponse(req: Request, id: number, key: string) {
  const [item] = await db.select({ type: listings.previewType }).from(listings)
    .where(and(eq(listings.id, id), eq(listings.active, true), eq(listings.previewKey, key)));
  if (!item?.type) throw new HttpError(404, "Audio preview not found.");
  const blob = await listingPreviews.get(key, { type: "blob" });
  if (!blob) throw new HttpError(404, "Audio preview not found.");
  return audioResponse(req, blob, {
    "Content-Type": item.type,
    "Content-Disposition": "inline",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
}

async function vaultImage(id: number) {
  const [item] = await db.select().from(vipItems).where(eq(vipItems.id, id));
  return coverImageResponse(item?.imageKey ?? null, item?.imageType ?? null);
}

async function createPost(req: Request) {
  const user = await requireUser(req);
  const form = await req.formData();
  const caption = str(form.get("caption"), 2000);
  const file = form.get("media");
  if (!caption && !(file instanceof File && file.size)) throw new HttpError(422, "Write something or choose a photo, video, or audio file.");
  let mediaKey: string | null = null;
  let mediaType: string | null = null;
  let mediaName: string | null = null;
  if (file instanceof File && file.size) {
    if (file.size > MAX_POST_UPLOAD) throw new HttpError(413, "Uploads are limited to 100 MB per post.");
    const allowed = /^(image\/|video\/|audio\/)/i;
    if (!allowed.test(file.type)) throw new HttpError(415, "Choose an image, video, or audio file.");
    mediaKey = `posts/${user.id}/${crypto.randomUUID()}`;
    mediaType = file.type;
    mediaName = str(file.name, 180) || "upload";
    await postMedia.set(mediaKey, file, { metadata: { contentType: mediaType, ownerId: user.id } });
  }
  try {
    const [post] = await db.insert(posts).values({
      authorId: user.id, authorName: str(user.name, 60) || user.email.split("@")[0],
      authorRole: "Creator", caption, mediaKey, mediaType, mediaName,
    }).returning();
    return publicPost(post);
  } catch (err) {
    if (mediaKey) await postMedia.delete(mediaKey).catch(() => {});
    throw err;
  }
}

async function postMediaResponse(req: Request, id: number) {
  const [post] = await db.select().from(posts).where(eq(posts.id, id));
  if (!post?.mediaKey || !post.mediaType) throw new HttpError(404, "Media not found.");
  const blob = await postMedia.get(post.mediaKey, { type: "blob" });
  if (!blob) throw new HttpError(404, "Media not found.");
  const headers = {
    "Content-Type": post.mediaType,
    "Content-Disposition": `inline; filename="${(post.mediaName || "upload").replace(/[^ -~]|["\\]/g, "_")}"`,
    "Cache-Control": "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  };
  return /^(audio|video)\//i.test(post.mediaType) ? audioResponse(req, blob, headers) : new Response(blob, { headers });
}


const creatorProfileColumns = {
  userId: creatorProfiles.userId,
  displayName: creatorProfiles.displayName,
  creativeRole: creatorProfiles.creativeRole,
  bio: creatorProfiles.bio,
};

async function updateCreatorProfile(req: Request) {
  const user = await requireUser(req);
  const body = await readJson(req);
  const fields = creatorProfileFields(body.displayName, body.creativeRole, body.bio);
  const [profile] = await db.insert(creatorProfiles).values({ userId: user.id, ...fields })
    .onConflictDoUpdate({ target: creatorProfiles.userId, set: fields }).returning(creatorProfileColumns);
  return profile;
}

function mediaKitUrl(value: unknown, label: string) {
  const input = str(value, 500);
  if (!input) return "";
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new HttpError(422, `${label} must be a valid HTTPS link.`);
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) {
    throw new HttpError(422, `${label} must be a valid HTTPS link.`);
  }
  return url.toString();
}

function mediaKitCount(value: unknown, label: string) {
  if (value === "" || value === null || value === undefined) return 0;
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 0 || count > 1_000_000_000) {
    throw new HttpError(422, `${label} must be a whole number between 0 and 1,000,000,000.`);
  }
  return count;
}

function mediaKitRate(value: unknown) {
  const rate = Number(value ?? 0);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
    throw new HttpError(422, "Engagement rate must be between 0 and 100 percent.");
  }
  return Math.round(rate * 100);
}

function mediaKitSlug(value: unknown) {
  if (typeof value !== "string") throw new HttpError(422, "Choose a link name for your media kit.");
  const slug = value.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{1,28}[a-z0-9]$/.test(slug)) {
    throw new HttpError(422, "Link names must be 3–30 letters or numbers, with hyphens or underscores inside.");
  }
  return slug;
}

function presentMediaKit(kit: typeof mediaKits.$inferSelect, owner = false) {
  const { engagementRateBps, coverImageKey, coverImageType, avatarImageKey, avatarImageType, ...fields } = kit;
  const base = `/api/media-kit/${owner ? "me" : encodeURIComponent(kit.userId)}/image`;
  const version = kit.updatedAt.getTime();
  return {
    ...fields,
    engagementRate: engagementRateBps / 100,
    coverImageUrl: coverImageKey && coverImageType ? `${base}/cover?v=${version}` : null,
    avatarImageUrl: avatarImageKey && avatarImageType ? `${base}/avatar?v=${version}` : null,
  };
}

async function myMediaKit(req: Request) {
  const user = await requireUser(req);
  const [kit] = await db.select().from(mediaKits).where(eq(mediaKits.userId, user.id)).limit(1);
  if (kit) return presentMediaKit(kit, true);
  const profile = creatorProfileFields(user.name, user.creativeRole, user.bio);
  return {
    ...profile,
    headline: "",
    niches: "",
    youtubeUrl: "",
    instagramUrl: "",
    tiktokUrl: "",
    subscribers: 0,
    averageViews: 0,
    engagementRate: 0,
    isPublic: false,
  };
}

async function saveMediaKit(req: Request) {
  const user = await requireUser(req);
  const body = await readJson(req);
  const displayName = str(body.displayName, 60);
  if (displayName.length < 2) throw new HttpError(422, "Add a creator or channel name.");
  const rate = mediaKitRate(body.engagementRate);
  const slug = body.slug === undefined ? undefined : mediaKitSlug(body.slug);
  const fields = {
    displayName,
    creativeRole: str(body.creativeRole, 60) || "Creator",
    headline: str(body.headline, 120),
    bio: str(body.bio, 1000),
    niches: str(body.niches, 240).split(",").map((niche) => niche.trim()).filter(Boolean).slice(0, 10).join(", "),
    youtubeUrl: mediaKitUrl(body.youtubeUrl, "YouTube"),
    instagramUrl: mediaKitUrl(body.instagramUrl, "Instagram"),
    tiktokUrl: mediaKitUrl(body.tiktokUrl, "TikTok"),
    subscribers: mediaKitCount(body.subscribers, "Subscribers"),
    averageViews: mediaKitCount(body.averageViews, "Average views"),
    engagementRateBps: rate,
    isPublic: body.isPublic === true,
  };
  await addMissingCreatorProfiles([{ userId: user.id, ...creatorProfileFields(user.name, user.creativeRole, user.bio) }]);
  const kit = await db.transaction(async (tx) => {
    const [saved] = await tx.insert(mediaKits).values({ userId: user.id, ...fields })
      .onConflictDoUpdate({ target: mediaKits.userId, set: { ...fields, updatedAt: new Date() } })
      .returning();
    if (slug === undefined) return saved;
    await tx.insert(mediaKitHandles).values({ slug, userId: user.id }).onConflictDoNothing();
    const [handle] = await tx.select().from(mediaKitHandles).where(eq(mediaKitHandles.slug, slug));
    if (handle.userId !== user.id) throw new HttpError(409, "That link name is already taken. Choose another.");
    const [updated] = await tx.update(mediaKits).set({ slug }).where(eq(mediaKits.userId, user.id)).returning();
    return updated;
  });
  return presentMediaKit(kit, true);
}

async function publicMediaKit(userId: string) {
  const [kit] = await db.select().from(mediaKits)
    .where(and(eq(mediaKits.userId, userId), eq(mediaKits.isPublic, true))).limit(1);
  if (!kit) throw new HttpError(404, "This media kit is not public or could not be found.");
  return presentMediaKit(kit);
}

async function publicMediaKitBySlug(slug: string) {
  const [result] = await db.select({ kit: mediaKits }).from(mediaKitHandles)
    .innerJoin(mediaKits, eq(mediaKitHandles.userId, mediaKits.userId))
    .where(and(eq(mediaKitHandles.slug, slug.toLowerCase()), eq(mediaKits.isPublic, true))).limit(1);
  if (!result) throw new HttpError(404, "This media kit is not public or could not be found.");
  return presentMediaKit(result.kit);
}

type MediaKitImageKind = "cover" | "avatar";

async function uploadMediaKitImage(req: Request, kind: MediaKitImageKind) {
  const user = await requireUser(req);
  const form = await req.formData();
  const file = form.get("image");
  if (!(file instanceof File) || !file.size) throw new HttpError(400, "Choose an image to upload.");
  const image = await saveCoverImage(file, user.id, mediaKitImages);
  let oldKey: string | null = null;
  let kit: typeof mediaKits.$inferSelect;
  try {
    const profile = creatorProfileFields(user.name, user.creativeRole, user.bio);
    await db.insert(mediaKits).values({ userId: user.id, ...profile }).onConflictDoNothing();
    kit = await db.transaction(async (tx) => {
      const [current] = await tx.select().from(mediaKits).where(eq(mediaKits.userId, user.id)).for("update");
      oldKey = kind === "cover" ? current.coverImageKey : current.avatarImageKey;
      const [updated] = await tx.update(mediaKits).set({
        ...(kind === "cover"
          ? { coverImageKey: image.key, coverImageType: image.type }
          : { avatarImageKey: image.key, avatarImageType: image.type }),
        updatedAt: new Date(),
      }).where(eq(mediaKits.userId, user.id)).returning();
      return updated;
    });
  } catch (err) {
    try { await mediaKitImages.delete(image.key); }
    catch (cleanupError) { console.error("Could not remove failed media kit upload", cleanupError); }
    throw err;
  }
  if (oldKey) {
    try { await mediaKitImages.delete(oldKey); }
    catch (err) { console.error("Could not remove replaced media kit image", err); }
  }
  return presentMediaKit(kit, true);
}

async function mediaKitImage(req: Request, userId: string, kind: MediaKitImageKind) {
  const owner = userId === "me" ? await requireUser(req) : null;
  const [kit] = await db.select().from(mediaKits).where(owner
    ? eq(mediaKits.userId, owner.id)
    : and(eq(mediaKits.userId, userId), eq(mediaKits.isPublic, true))).limit(1);
  const key = kind === "cover" ? kit?.coverImageKey : kit?.avatarImageKey;
  const type = kind === "cover" ? kit?.coverImageType : kit?.avatarImageType;
  if (!key || !type) throw new HttpError(404, "Image not found.");
  const blob = await mediaKitImages.get(key, { type: "blob" });
  if (!blob) throw new HttpError(404, "Image not found.");
  return new Response(blob, { headers: {
    "Content-Type": type, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
  } });
}

const YOUTUBE_STATE_COOKIE = "__Host-nexus_youtube";
const youtubeCookie = (value: string, maxAge: number) =>
  `${YOUTUBE_STATE_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

async function youtubeStatus(req: Request) {
  const user = await requireUser(req);
  const [connection] = await db.select({ channelId: youtubeConnections.channelId }).from(youtubeConnections)
    .where(eq(youtubeConnections.userId, user.id)).limit(1);
  return { connected: !!connection };
}

async function beginYouTubeConnection(req: Request) {
  const user = await requireUser(req);
  const authorization = createYouTubeAuthorization(user.id);
  return Response.json({ url: authorization.url }, {
    headers: { "Cache-Control": "no-store", "Set-Cookie": youtubeCookie(authorization.cookie, 600) },
  });
}

async function youtubeCallback(req: Request) {
  const url = new URL(req.url);
  let result = "failed";
  try {
    const userId = validateYouTubeState(readCookie(req, YOUTUBE_STATE_COOKIE), url.searchParams.get("state"));
    if (url.searchParams.get("error")) {
      result = "denied";
    } else {
      const code = url.searchParams.get("code");
      if (!code || code.length > 4096) throw new YouTubeError(400, "Invalid YouTube authorization.");
      const tokens = await exchangeYouTubeCode(code);
      const channel = await getYouTubeChannel(tokens.accessToken);
      const fields = { channelId: channel.id, refreshTokenEncrypted: encryptRefreshToken(tokens.refreshToken, userId), updatedAt: new Date() };
      await db.insert(youtubeConnections).values({ userId, ...fields })
        .onConflictDoUpdate({ target: youtubeConnections.userId, set: fields });
      await db.delete(youtubeVideoIndex).where(eq(youtubeVideoIndex.userId, userId));
      result = "connected";
    }
  } catch (err) {
    if (err instanceof YouTubeError && err.status === 404) result = "no-channel";
    else console.error("YouTube connection failed", err instanceof YouTubeError ? err.message : "unexpected error");
  }
  return new Response(null, {
    status: 303,
    headers: {
      Location: `/?page=media-kit&youtube=${result}`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Set-Cookie": youtubeCookie("", 0),
    },
  });
}

async function youtubeVideos(req: Request, userId: string, includePrivate: boolean) {
  const [connection] = await db.select().from(youtubeConnections).where(eq(youtubeConnections.userId, userId)).limit(1);
  if (!connection) return { connected: false, videos: [], nextPageToken: null };
  const accessToken = await refreshYouTubeAccess(decryptRefreshToken(connection.refreshTokenEncrypted, userId));
  const channel = await getYouTubeChannel(accessToken);
  if (channel.id !== connection.channelId) throw new YouTubeError(401, "YouTube channel changed. Please reconnect your channel.");
  const pageToken = new URL(req.url).searchParams.get("pageToken") || "";
  const page = await getYouTubeVideos(accessToken, channel.id, channel.uploads, pageToken, includePrivate);
  return { connected: true, channel: { title: channel.title, subscribers: channel.subscribers, videoCount: channel.videoCount }, ...page };
}

async function myYouTubeVideos(req: Request) {
  const user = await requireUser(req);
  return youtubeVideos(req, user.id, true);
}

async function publicYouTubeVideos(req: Request, userId: string) {
  const [kit] = await db.select({ userId: mediaKits.userId }).from(mediaKits)
    .where(and(eq(mediaKits.userId, userId), eq(mediaKits.isPublic, true))).limit(1);
  if (!kit) throw new HttpError(404, "This media kit is not public or could not be found.");
  return youtubeVideos(req, userId, false);
}

async function disconnectYouTube(req: Request) {
  const user = await requireUser(req);
  await db.delete(youtubeConnections).where(eq(youtubeConnections.userId, user.id));
  return { ok: true };
}

async function syncYouTubeLibrary(req: Request) {
  const user = await requireUser(req);
  const body = await readJson(req);
  if (body.pageToken !== undefined && typeof body.pageToken !== "string") throw new HttpError(400, "Invalid YouTube page.");
  const [connection] = await db.select().from(youtubeConnections).where(eq(youtubeConnections.userId, user.id)).limit(1);
  if (!connection) throw new HttpError(404, "Connect YouTube before syncing.");
  const accessToken = await refreshYouTubeAccess(decryptRefreshToken(connection.refreshTokenEncrypted, user.id));
  const channel = await getYouTubeChannel(accessToken);
  if (channel.id !== connection.channelId) throw new YouTubeError(401, "YouTube channel changed. Please reconnect your channel.");
  const page = await getYouTubeVideos(accessToken, channel.id, channel.uploads, body.pageToken || "");
  if (page.videos.length) {
    await db.insert(youtubeVideoIndex).values(page.videos.map((video) => ({
      userId: user.id, videoId: video.id, channelId: channel.id,
    }))).onConflictDoUpdate({
      target: [youtubeVideoIndex.userId, youtubeVideoIndex.videoId],
      set: { channelId: channel.id },
    });
  }
  return { nextPageToken: page.nextPageToken, firstPublicVideo: page.videos[0] || null, publicVideoIds: page.videos.map((video) => video.id) };
}

async function listYouTubeWatchVideos(req: Request, includeAll = false) {
  const user = await requireUser(req);
  const params = new URL(req.url).searchParams;
  const seedValue = params.get("seed");
  if (seedValue !== null && (!/^\d{1,10}$/.test(seedValue) || Number(seedValue) > 2_147_483_647)) {
    throw new HttpError(400, "Invalid video page.");
  }
  const seed = seedValue === null ? Math.floor(Math.random() * 2_147_483_648) : Number(seedValue);
  const after = params.get("after");
  const parts = after?.match(/^([01]),(-?\d{1,10}),([a-zA-Z0-9_-]{11})$/);
  if (after !== null && (!parts || seedValue === null || Number(parts[2]) < -2_147_483_648 || Number(parts[2]) > 2_147_483_647)) {
    throw new HttpError(400, "Invalid video page.");
  }
  const [ownConnection] = includeAll ? [] : await db.select({ channelId: youtubeConnections.channelId }).from(youtubeConnections)
    .where(eq(youtubeConnections.userId, user.id)).limit(1);
  const uniqueVideos = db.selectDistinctOn([youtubeVideoIndex.videoId], {
    userId: youtubeVideoIndex.userId,
    videoId: youtubeVideoIndex.videoId,
    channelId: youtubeVideoIndex.channelId,
  }).from(youtubeVideoIndex)
    .innerJoin(youtubeConnections, and(eq(youtubeConnections.userId, youtubeVideoIndex.userId), eq(youtubeConnections.channelId, youtubeVideoIndex.channelId)))
    .where(includeAll ? undefined : and(
      ne(youtubeVideoIndex.userId, user.id),
      ownConnection ? ne(youtubeVideoIndex.channelId, ownConnection.channelId) : undefined,
      notExists(db.select({ one: sql`1` }).from(watchRewards).where(and(
        eq(watchRewards.userId, user.id),
        eq(watchRewards.videoKey, sql`'youtube:' || ${youtubeVideoIndex.videoId}`),
        isNotNull(watchRewards.completedAt),
      ))),
    ))
    .orderBy(youtubeVideoIndex.videoId, youtubeVideoIndex.userId).as("unique_watch_videos");
  const sortKey = sql<number>`hashtext(${uniqueVideos.videoId} || ':' || ${seed}::text)`;
  const priority = includeAll ? sql<number>`cast(0 as integer)` : sql<number>`case when exists (select 1 from ${watchCampaigns}
    where ${watchCampaigns.videoId} = ${uniqueVideos.videoId} and ${watchCampaigns.status} = 'active')
    then 0 else 1 end`;
  const next = parts ? or(
    gt(priority, Number(parts[1])),
    and(eq(priority, Number(parts[1])), gt(sortKey, Number(parts[2]))),
    and(eq(priority, Number(parts[1])), eq(sortKey, Number(parts[2])), gt(uniqueVideos.videoId, parts[3])),
  ) : undefined;
  const rows = await db.select({
    video: { userId: uniqueVideos.userId, videoId: uniqueVideos.videoId, channelId: uniqueVideos.channelId },
    connection: youtubeConnections,
    authorName: creatorProfiles.displayName,
    profileId: creatorProfiles.userId,
    kitId: mediaKits.userId,
    kitName: mediaKits.displayName,
    sortKey,
    priority,
  }).from(uniqueVideos)
    .innerJoin(youtubeConnections, and(eq(youtubeConnections.userId, uniqueVideos.userId), eq(youtubeConnections.channelId, uniqueVideos.channelId)))
    .leftJoin(creatorProfiles, eq(creatorProfiles.userId, uniqueVideos.userId))
    .leftJoin(mediaKits, and(eq(mediaKits.userId, uniqueVideos.userId), eq(mediaKits.isPublic, true)))
    .where(next).orderBy(priority, sortKey, uniqueVideos.videoId).limit(25);
  const candidates = rows.slice(0, 24);
  if (!candidates.length) return { videos: [], seed, nextCursor: null };
  const ids = candidates.map((row) => row.video.videoId);
  let accessToken = "";
  const tried = new Set<string>();
  for (let pass = 0; pass < 2 && !accessToken; pass++) {
    const connections = pass === 0 ? candidates.map((row) => row.connection) :
      await db.selectDistinct({ userId: youtubeConnections.userId, refreshTokenEncrypted: youtubeConnections.refreshTokenEncrypted })
        .from(youtubeConnections).innerJoin(youtubeVideoIndex, and(
          eq(youtubeConnections.userId, youtubeVideoIndex.userId),
          eq(youtubeConnections.channelId, youtubeVideoIndex.channelId),
        )).where(inArray(youtubeVideoIndex.videoId, ids));
    for (const connection of connections) {
      if (tried.has(connection.userId)) continue;
      tried.add(connection.userId);
      try {
        accessToken = await refreshYouTubeAccess(decryptRefreshToken(connection.refreshTokenEncrypted, connection.userId));
        break;
      } catch (err) {
        if (!(err instanceof YouTubeError) || err.status !== 401) throw err;
        console.warn("A YouTube connection requires reconnection.");
      }
    }
  }
  if (!accessToken) throw new YouTubeError(503, "YouTube videos could not be verified. Please try again later.");
  const details = await getYouTubeVideoDetails(accessToken, ids);
  const publicVideos = new Map(details.filter((video) => video.status?.privacyStatus === "public").map((video) => [video.id, video]));
  const videos = candidates.flatMap(({ video, authorName, profileId, kitId, kitName }) => {
    const detail = publicVideos.get(video.videoId);
    if (!detail || detail.snippet?.channelId !== video.channelId) return [];
    return [{
      provider: "youtube", id: video.videoId, caption: detail.snippet.title || "YouTube video",
      authorId: video.userId, authorName: kitName || authorName || detail.snippet.channelTitle || "YouTube creator",
      authorHasPublicKit: !!kitId, authorHasProfile: !!profileId, channelId: video.channelId,
      channelName: detail.snippet.channelTitle || "YouTube channel",
    }];
  });
  const last = candidates[candidates.length - 1];
  return {
    videos,
    seed,
    nextCursor: rows.length > 24 ? `${last.priority},${last.sortKey},${last.video.videoId}` : null,
  };
}

async function searchCreators(req: Request) {
  const query = str(new URL(req.url).searchParams.get("q"), 120);
  const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
  const matches = query ? or(
    ilike(creatorProfiles.displayName, pattern),
    ilike(creatorProfiles.creativeRole, pattern),
    ilike(creatorProfiles.bio, pattern),
  ) : undefined;
  return db.select(creatorProfileColumns).from(creatorProfiles).where(matches)
    .orderBy(desc(creatorProfiles.updatedAt), creatorProfiles.userId).limit(60);
}

async function creatorProfile(req: Request, id: string) {
  let [profile] = await db.select(creatorProfileColumns).from(creatorProfiles).where(eq(creatorProfiles.userId,id)).limit(1);
  if (!profile) {
    const [post] = await db.select({ authorName: posts.authorName, authorRole: posts.authorRole }).from(posts)
      .where(eq(posts.authorId, id)).orderBy(desc(posts.createdAt)).limit(1);
    if (!post) throw new HttpError(404, "Creator profile not found.");
    profile = { userId: id, ...creatorProfileFields(post.authorName, post.authorRole, "") };
  }
  const rows = await db.select({ listing:listings, seller:{displayName:sellers.displayName} }).from(listings)
    .innerJoin(sellers,eq(listings.sellerId,sellers.userId))
    .where(and(eq(listings.sellerId,id),eq(listings.active,true))).orderBy(desc(listings.createdAt)).limit(50);
  const [publicKit] = await db.select({ userId: mediaKits.userId }).from(mediaKits)
    .where(and(eq(mediaKits.userId, id), eq(mediaKits.isPublic, true))).limit(1);
  const user = await getAuthUser(req);
  let friendship = null;
  if (user && user.id !== id) {
    const [record] = await db.select().from(friendships).where(or(
      and(eq(friendships.requesterId, user.id), eq(friendships.recipientId, id)),
      and(eq(friendships.requesterId, id), eq(friendships.recipientId, user.id)),
    ));
    if (record) friendship = publicFriendship(record, user.id);
  }
  return { profile, listings: rows.map(publicListing), friendship, hasPublicMediaKit: !!publicKit };
}

function publicFriendship(record: typeof friendships.$inferSelect, userId: string) {
  return { id: record.id, status: record.acceptedAt ? "accepted" : record.requesterId === userId ? "outgoing" : "incoming" };
}

function friendshipMembers(userId: string) {
  return or(eq(friendships.requesterId, userId), eq(friendships.recipientId, userId));
}

async function listFriends(req: Request) {
  const user = await requireUser(req);
  const rows = await db.select({ record: friendships, profile: creatorProfileColumns }).from(friendships)
    .innerJoin(creatorProfiles, eq(creatorProfiles.userId, sql`case when ${friendships.requesterId} = ${user.id} then ${friendships.recipientId} else ${friendships.requesterId} end`))
    .where(friendshipMembers(user.id)).orderBy(desc(friendships.requestedAt), desc(friendships.id));
  return rows.map(({ record, profile }) => ({ ...publicFriendship(record, user.id), profile }));
}

async function sendFriendRequest(req: Request) {
  const user = await requireUser(req);
  const body = await readJson(req);
  const recipientId = str(body.recipientId, 200);
  if (!recipientId || recipientId === user.id) throw new HttpError(422, "Choose another member to add as a friend.");
  const [recipient] = await db.select({ id: creatorProfiles.userId }).from(creatorProfiles).where(eq(creatorProfiles.userId, recipientId));
  if (!recipient) {
    const [kit] = await db.select().from(mediaKits)
      .where(and(eq(mediaKits.userId, recipientId), eq(mediaKits.isPublic, true))).limit(1);
    const [post] = kit ? [] : await db.select({ authorName: posts.authorName, authorRole: posts.authorRole }).from(posts)
      .where(eq(posts.authorId, recipientId)).orderBy(desc(posts.createdAt)).limit(1);
    let fields;
    if (kit) fields = creatorProfileFields(kit.displayName, kit.creativeRole, kit.bio);
    else if (post) fields = creatorProfileFields(post.authorName, post.authorRole, "");
    else throw new HttpError(404, "Member not found.");
    await addMissingCreatorProfiles([{ userId: recipientId, ...fields }]);
  }
  await addMissingCreatorProfiles([{ userId: user.id, ...creatorProfileFields(user.name, user.creativeRole, user.bio) }]);
  const [record] = await db.insert(friendships).values({ requesterId: user.id, recipientId }).onConflictDoNothing().returning();
  if (!record) throw new HttpError(409, "There’s already a request or friendship with this member. Check your Friends tab.");
  return publicFriendship(record, user.id);
}

async function acceptFriendRequest(req: Request, id: number) {
  const user = await requireUser(req);
  const [record] = await db.update(friendships).set({ acceptedAt: new Date() })
    .where(and(eq(friendships.id, id), eq(friendships.recipientId, user.id), isNull(friendships.acceptedAt))).returning();
  if (!record) throw new HttpError(404, "This friend request is no longer available to accept.");
  return publicFriendship(record, user.id);
}

async function removeFriendship(req: Request, id: number) {
  const user = await requireUser(req);
  const [record] = await db.delete(friendships).where(and(eq(friendships.id, id), friendshipMembers(user.id)))
    .returning({ id: friendships.id });
  if (!record) throw new HttpError(404, "This friendship or request is no longer available.");
  return { ok: true };
}

async function listDirectMessages(req: Request) {
  const user = await requireUser(req);
  const other = new URL(req.url).searchParams.get("with");
  const where = other
    ? and(or(and(eq(directMessages.senderId,user.id),eq(directMessages.recipientId,other)),and(eq(directMessages.senderId,other),eq(directMessages.recipientId,user.id))))
    : or(eq(directMessages.senderId,user.id),eq(directMessages.recipientId,user.id));
  return db.select().from(directMessages).where(where!).orderBy(desc(directMessages.createdAt)).limit(300);
}

async function sendDirectMessage(req: Request) {
  const user = await requireUser(req);
  const body = await readJson(req);
  const recipientId = str(body.recipientId, 200);
  const message = str(body.body, 2000);
  if (!recipientId || recipientId === user.id) throw new HttpError(422, "Choose another creator to message.");
  if (message.length < 1) throw new HttpError(422, "Write a message first.");
  const [recipient] = await db.select({ userId:creatorProfiles.userId }).from(creatorProfiles).where(eq(creatorProfiles.userId,recipientId)).limit(1);
  if (!recipient) throw new HttpError(404, "Creator not found.");
  const [saved] = await db.insert(directMessages).values({ senderId:user.id, recipientId, body:message }).returning();
  return saved;
}

// ---------- route handlers ----------


async function me(req: Request) {
  const user = await getAuthUser(req);
  if (!user) return { user: null, seller: null, paypalReady: isPayPalConfigured(), stripeCreditsReady: !!stripeCreditsConfig(req) };
  const seller = await getSeller(user.id);
  await addMissingCreatorProfiles([{ userId: user.id, ...creatorProfileFields(user.name, user.creativeRole, user.bio) }]);
  return { user, seller, paypalReady: isPayPalConfigured(), stripeCreditsReady: !!stripeCreditsConfig(req) };
}

async function saveSeller(req: Request) {
  const user = await requireUser(req);
  const body = await readJson(req);
  const displayName = str(body.displayName, 60);
  const paypalEmail = str(body.paypalEmail, 254).toLowerCase();
  if (displayName.length < 2) throw new HttpError(422, "Add the name buyers should see.");
  if (!EMAIL_RE.test(paypalEmail)) throw new HttpError(422, "Enter the email address of your PayPal account.");

  const [seller] = await db
    .insert(sellers)
    .values({ userId: user.id, displayName, paypalEmail })
    .onConflictDoUpdate({ target: sellers.userId, set: { displayName, paypalEmail, updatedAt: new Date() } })
    .returning();
  return seller;
}

async function listListings(req: Request) {
  const mine = new URL(req.url).searchParams.get("mine") === "1" ? await requireUser(req) : null;
  const query = db
    .select({ listing: listings, seller: { displayName: sellers.displayName } })
    .from(listings)
    .innerJoin(sellers, eq(listings.sellerId, sellers.userId))
    .where(and(eq(listings.active, true), mine ? eq(listings.sellerId, mine.id) : undefined))
    .orderBy(desc(listings.createdAt), desc(listings.id));
  const rows = mine ? await query : await query.limit(100);
  return rows.map(publicListing);
}

async function createListing(req: Request) {
  const user = await requireUser(req);

  const isMultipart = (req.headers.get("content-type") || "").includes("multipart/form-data");
  const form = isMultipart ? await req.formData() : null;
  const body = form ? Object.fromEntries(form.entries()) : await readJson(req);
  // Every member can sell: the first listing also sets up their PayPal payout details.
  let seller = await getSeller(user.id);
  if (!seller) {
    const displayName = str(body.shopName, 60) || str(user.name, 60) || user.email.split("@")[0];
    const paypalEmail = str(body.paypalEmail, 254).toLowerCase() || user.email.toLowerCase();
    if (displayName.length < 2) throw new HttpError(422, "Add the shop name buyers will see.");
    if (!EMAIL_RE.test(paypalEmail)) throw new HttpError(422, "Add the email address of your PayPal account so buyers can pay you.");
    [seller] = await db
      .insert(sellers)
      .values({ userId: user.id, displayName, paypalEmail })
      .onConflictDoUpdate({ target: sellers.userId, set: { displayName, paypalEmail, updatedAt: new Date() } })
      .returning();
  }
  const title = str(body.title, 100);
  const description = str(body.description, 1000);
  const category = CATEGORIES.includes(str(body.category, 40)) ? str(body.category, 40) : "Service";
  const priceCents = parsePriceCents(body.price);
  if (title.length < 3) throw new HttpError(422, "Give your listing a title.");
  if (!Number.isInteger(priceCents) || priceCents < 100 || priceCents > 1_000_000) {
    throw new HttpError(422, "Set a price between $1 and $10,000.");
  }
  const image = form?.get("image");
  const preview = form?.get("preview");
  const previewData = preview instanceof File && preview.size ? await saveListingPreview(preview) : null;
  try {
    const imageData = image instanceof File && image.size ? await saveCoverImage(image, `listings/${user.id}`) : null;
    const [listing] = await db
      .insert(listings)
      .values({ sellerId: user.id, title, description, category, priceCents, currency: "USD", imageKey: imageData?.key ?? null, imageType: imageData?.type ?? null, ...previewData })
      .returning();
    return publicListing({ listing, seller });
  } catch (err) {
    await discardListingPreview(previewData?.previewKey);
    throw err;
  }
}

async function updateListing(req: Request, id: number) {
  const user = await requireUser(req);
  const ownedListing = and(eq(listings.id, id), eq(listings.sellerId, user.id), eq(listings.active, true));
  const [current] = await db.select({ previewKey: listings.previewKey }).from(listings).where(ownedListing);
  const seller = current && await getSeller(user.id);
  if (!current || !seller) throw new HttpError(404, "Listing not found.");
  const isMultipart = (req.headers.get("content-type") || "").includes("multipart/form-data");
  const form = isMultipart ? await req.formData() : null;
  const body = form ? Object.fromEntries(form.entries()) : await readJson(req);
  const title = str(body.title, 100);
  const description = str(body.description, 1000);
  const category = CATEGORIES.includes(str(body.category, 40)) ? str(body.category, 40) : "Service";
  const priceCents = parsePriceCents(body.price);
  if (title.length < 3) throw new HttpError(422, "Give your listing a title.");
  if (!Number.isInteger(priceCents) || priceCents < 100 || priceCents > 1_000_000) throw new HttpError(422, "Set a price between $1 and $10,000.");
  const image = form?.get("image");
  const preview = form?.get("preview");
  const previewData = preview instanceof File && preview.size ? await saveListingPreview(preview) : null;
  const previewUpdate = previewData ?? (body.removePreview === "on" ? { previewKey: null, previewType: null } : null);
  try {
    const imageData = image instanceof File && image.size ? await saveCoverImage(image, `listings/${user.id}`) : null;
    const [updated] = await db.update(listings).set({
      title, description, category, priceCents,
      ...(imageData ? { imageKey: imageData.key, imageType: imageData.type } : {}),
      ...previewUpdate,
    }).where(ownedListing).returning();
    if (!updated) throw new HttpError(404, "Listing not found.");
    if (previewUpdate) await discardListingPreview(current.previewKey);
    return publicListing({ listing: updated, seller });
  } catch (err) {
    await discardListingPreview(previewData?.previewKey);
    throw err;
  }
}

async function removeListing(req: Request, id: number) {
  const user = await requireUser(req);
  const [updated] = await db
    .update(listings)
    .set({ active: false })
    .where(and(eq(listings.id, id), eq(listings.sellerId, user.id)))
    .returning({ previewKey: listings.previewKey });
  if (!updated) throw new HttpError(404, "Listing not found.");
  await discardListingPreview(updated.previewKey);
  return { ok: true };
}

async function myShop(req: Request) {
  const user = await requireUser(req);
  const seller = await getSeller(user.id);
  const mine = await db
    .select()
    .from(listings)
    .where(and(eq(listings.sellerId, user.id), eq(listings.active, true)))
    .orderBy(desc(listings.createdAt));
  const sales = await db
    .select({
      id: orders.id,
      status: orders.status,
      amountCents: orders.amountCents,
      currency: orders.currency,
      buyerName: orders.buyerName,
      buyerEmail: orders.buyerEmail,
      completedAt: orders.completedAt,
      title: listings.title,
    })
    .from(orders)
    .innerJoin(listings, eq(orders.listingId, listings.id))
    .where(and(eq(orders.sellerId, user.id), eq(orders.status, "completed")))
    .orderBy(desc(orders.completedAt))
    .limit(50);
  const pending = await db
    .select({ id: orders.id, amountCents: orders.amountCents, title: listings.title, buyerName: orders.buyerName })
    .from(orders)
    .innerJoin(listings, eq(orders.listingId, listings.id))
    .where(and(eq(orders.sellerId, user.id), eq(orders.status, "pending")))
    .limit(50);
  return { seller, listings: seller ? mine.map((listing) => publicListing({ listing, seller })) : [], sales, pending };
}

async function startCheckout(req: Request) {
  if (!isPayPalConfigured()) throw new HttpError(503, "Checkout isn't connected to PayPal yet.");
  const body = await readJson(req);
  const listingId = Number(body.listingId);
  if (!Number.isInteger(listingId)) throw new HttpError(400, "Choose a listing to buy.");

  const [row] = await db
    .select({ listing: listings, seller: sellers })
    .from(listings)
    .innerJoin(sellers, eq(listings.sellerId, sellers.userId))
    .where(and(eq(listings.id, listingId), eq(listings.active, true)));
  if (!row) throw new HttpError(404, "This listing is no longer available.");

  const buyer = await getAuthUser(req);
  if (buyer && buyer.id === row.seller.userId) throw new HttpError(409, "You can't buy your own listing.");

  const origin = new URL(req.url).origin;
  const order = await createOrder({
    reference: `listing-${listingId}`,
    title: row.listing.title,
    amountCents: row.listing.priceCents,
    currency: row.listing.currency,
    payeeEmail: row.seller.paypalEmail,
    returnUrl: `${origin}/?checkout=return&listing=${listingId}`,
    cancelUrl: `${origin}/?checkout=cancel&listing=${listingId}`,
  });

  await db.insert(orders).values({
    listingId,
    sellerId: row.seller.userId,
    paypalOrderId: order.id,
    payeeEmail: row.seller.paypalEmail,
    amountCents: row.listing.priceCents,
    currency: row.listing.currency,
  });

  return { approveUrl: order.approveUrl };
}

async function completeCheckout(req: Request) {
  const body = await readJson(req);
  const paypalOrderId = str(body.orderId, 64);
  if (!/^[A-Z0-9-]{5,64}$/i.test(paypalOrderId)) throw new HttpError(400, "Missing PayPal order.");

  const [order] = await db.select().from(orders).where(eq(orders.paypalOrderId, paypalOrderId));
  if (!order) throw new HttpError(404, "We couldn't find this order.");

  const [listing] = await db.select({ title: listings.title }).from(listings).where(eq(listings.id, order.listingId));
  const [seller] = await db.select({ displayName: sellers.displayName }).from(sellers).where(eq(sellers.userId, order.sellerId));
  const summary = (status: string) => ({
    status,
    title: listing?.title ?? "Marketplace order",
    sellerName: seller?.displayName ?? "the creator",
    amountCents: order.amountCents,
    currency: order.currency,
  });

  if (order.status === "completed") return summary("completed");

  let result: PayPalOrder;
  try {
    result = await captureOrder(paypalOrderId);
  } catch (err) {
    if (err instanceof PayPalError && err.status === 409) {
      // Not approved yet — let the buyer know rather than marking it failed.
      throw new HttpError(409, err.message);
    }
    throw err;
  }

  const unit = result.purchase_units?.[0];
  const capture = unit?.payments?.captures?.[0];
  const paidCents = centsFromValue(capture?.amount.value);
  const payee = unit?.payee?.email_address?.toLowerCase();

  const amountOk = paidCents === order.amountCents && capture?.amount.currency_code === order.currency;
  const payeeOk = !payee || payee === order.payeeEmail.toLowerCase();
  let status = "failed";
  if (capture && amountOk && payeeOk) {
    status = capture.status === "COMPLETED" ? "completed" : capture.status === "PENDING" ? "pending" : "failed";
  } else {
    console.error("Capture mismatch", { paypalOrderId, paidCents, expected: order.amountCents, payeeOk });
  }

  const name = [result.payer?.name?.given_name, result.payer?.name?.surname].filter(Boolean).join(" ") || null;
  await db
    .update(orders)
    .set({
      status,
      captureId: capture?.id ?? null,
      buyerEmail: result.payer?.email_address ?? null,
      buyerName: name,
      completedAt: status === "completed" ? new Date() : null,
    })
    .where(eq(orders.id, order.id));

  if (status === "failed") throw new HttpError(502, "PayPal didn't complete this payment. You haven't been charged.");
  return summary(status);
}

// ---------- VIP vault ----------

const VIP_PRICE_CENTS = 5000;
const VIP_CURRENCY = "USD";
const VIP_KINDS = ["Beat", "Plugin"];

// The vault owner is anyone with the Identity "admin" role, or whose email is listed in VIP_OWNER_EMAIL.
function isVipOwner(user: AuthUser | null) {
  if (!user) return false;
  if (user.roles.includes("admin")) return true;
  const owners = (process.env.VIP_OWNER_EMAIL || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return owners.includes(user.email.toLowerCase());
}

async function vipStatus(userId: string) {
  const rows = await db
    .select({ status: vipPurchases.status, completedAt: vipPurchases.completedAt })
    .from(vipPurchases)
    .where(and(eq(vipPurchases.userId, userId), inArray(vipPurchases.status, ["completed", "pending"])));
  const done = rows.find((r) => r.status === "completed");
  if (done) return { isVip: true, pending: false, since: done.completedAt };
  return { isVip: false, pending: rows.length > 0, since: null };
}

async function requireVipAccess(req: Request) {
  const user = await requireUser(req);
  if (isVipOwner(user)) return user;
  if (!(await vipStatus(user.id)).isVip) throw new HttpError(403, "Unlock VIP to download this.");
  return user;
}

async function requireOwner(req: Request) {
  const user = await requireUser(req);
  if (!isVipOwner(user)) throw new HttpError(403, "Only the vault owner can do this.");
  return user;
}

// Turn a Google Drive "share" link into a direct download link where possible.
function directDownloadUrl(url: string) {
  try {
    const u = new URL(url);
    if (u.hostname === "drive.google.com") {
      const id = u.pathname.match(/\/file\/d\/([\w-]+)/)?.[1] || (u.pathname === "/open" ? u.searchParams.get("id") : null);
      if (id) return `https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}`;
    }
  } catch {
    /* fall through */
  }
  return url;
}

function publicVipItem(i: typeof vipItems.$inferSelect) {
  return { id: i.id, kind: i.kind, title: i.title, description: i.description, imageUrl: i.imageKey ? `/api/vip/items/${i.id}/image` : null, createdAt: i.createdAt };
}

async function vipOverview(req: Request) {
  const user = await getAuthUser(req);
  const items = await db.select().from(vipItems).where(eq(vipItems.active, true)).orderBy(desc(vipItems.createdAt));
  const owner = isVipOwner(user);
  const status = user && !owner ? await vipStatus(user.id) : { isVip: owner, pending: false, since: null };
  return {
    priceCents: VIP_PRICE_CENTS,
    currency: VIP_CURRENCY,
    paypalReady: isPayPalConfigured(),
    loggedIn: !!user,
    isOwner: owner,
    isVip: owner || status.isVip,
    pending: status.pending,
    vipSince: status.since,
    items: items.map(publicVipItem),
  };
}

async function vipDownload(req: Request, id: number) {
  await requireVipAccess(req);
  const [item] = await db.select().from(vipItems).where(and(eq(vipItems.id, id), eq(vipItems.active, true)));
  if (!item) throw new HttpError(404, "This item is no longer in the vault.");
  return { url: directDownloadUrl(item.downloadUrl), title: item.title };
}

async function vipCheckout(req: Request) {
  if (!isPayPalConfigured()) throw new HttpError(503, "Checkout isn't connected to PayPal yet.");
  const user = await requireUser(req);
  if (isVipOwner(user)) throw new HttpError(409, "You own the vault, so you already have access.");
  const status = await vipStatus(user.id);
  if (status.isVip) throw new HttpError(409, "You're already a VIP member.");
  if (status.pending) throw new HttpError(409, "Your VIP payment is still processing with PayPal.");

  const origin = new URL(req.url).origin;
  const order = await createOrder({
    reference: "vip-membership",
    title: "NEXUS VIP membership (lifetime access)",
    amountCents: VIP_PRICE_CENTS,
    currency: VIP_CURRENCY,
    returnUrl: `${origin}/?vip=return`,
    cancelUrl: `${origin}/?vip=cancel`,
  });
  await db.insert(vipPurchases).values({
    userId: user.id,
    userEmail: user.email,
    paypalOrderId: order.id,
    amountCents: VIP_PRICE_CENTS,
    currency: VIP_CURRENCY,
  });
  return { approveUrl: order.approveUrl };
}

async function vipCapture(req: Request) {
  const body = await readJson(req);
  const paypalOrderId = str(body.orderId, 64);
  if (!/^[A-Z0-9-]{5,64}$/i.test(paypalOrderId)) throw new HttpError(400, "Missing PayPal order.");
  const [purchase] = await db.select().from(vipPurchases).where(eq(vipPurchases.paypalOrderId, paypalOrderId));
  if (!purchase) throw new HttpError(404, "We couldn't find this payment.");
  if (purchase.status === "completed") return { status: "completed" };

  let result: PayPalOrder;
  try {
    result = await captureOrder(paypalOrderId);
  } catch (err) {
    if (err instanceof PayPalError && err.status === 409) throw new HttpError(409, err.message);
    throw err;
  }
  const capture = result.purchase_units?.[0]?.payments?.captures?.[0];
  const amountOk =
    centsFromValue(capture?.amount.value) === purchase.amountCents && capture?.amount.currency_code === purchase.currency;
  let status = "failed";
  if (capture && amountOk) {
    status = capture.status === "COMPLETED" ? "completed" : capture.status === "PENDING" ? "pending" : "failed";
  } else {
    console.error("VIP capture mismatch", { paypalOrderId, expected: purchase.amountCents });
  }
  await db
    .update(vipPurchases)
    .set({ status, captureId: capture?.id ?? null, completedAt: status === "completed" ? new Date() : null })
    .where(eq(vipPurchases.id, purchase.id));
  if (status === "failed") throw new HttpError(502, "PayPal didn't complete this payment. You haven't been charged.");
  return { status };
}

async function vipManage(req: Request) {
  await requireOwner(req);
  const members = await db
    .select({ email: vipPurchases.userEmail, amountCents: vipPurchases.amountCents, completedAt: vipPurchases.completedAt })
    .from(vipPurchases)
    .where(eq(vipPurchases.status, "completed"))
    .orderBy(desc(vipPurchases.completedAt))
    .limit(200);
  const [{ total, count }] = await db
    .select({ total: sql<number>`coalesce(sum(${vipPurchases.amountCents}), 0)::int`, count: sql<number>`count(*)::int` })
    .from(vipPurchases)
    .where(eq(vipPurchases.status, "completed"));
  return { members, memberCount: count, revenueCents: total, currency: VIP_CURRENCY };
}

async function saveVipItem(req: Request, id?: number) {
  await requireOwner(req);
  if (!(req.headers.get("content-type") || "").includes("multipart/form-data")) throw new HttpError(400, "Submit the VIP item form again.");
  const existing = id !== undefined;
  const activeItem = existing ? and(eq(vipItems.id, id), eq(vipItems.active, true)) : undefined;
  if (existing) {
    const [current] = await db.select({ id: vipItems.id }).from(vipItems).where(activeItem);
    if (!current) throw new HttpError(404, "Item not found.");
  }
  const form = await req.formData();
  const body = Object.fromEntries(form.entries());
  const kind = VIP_KINDS.includes(str(body.kind, 20)) ? str(body.kind, 20) : "Beat";
  const title = str(body.title, 100);
  const description = str(body.description, 1000);
  const downloadUrl = str(body.downloadUrl, 2000);
  if (title.length < 2) throw new HttpError(422, "Give this item a name.");
  if (!existing || downloadUrl) {
    const parsed = URL.parse(downloadUrl);
    if (parsed?.protocol !== "https:") throw new HttpError(422, "Paste the Google Drive share link (starting with https://).");
  }
  const image = form.get("image");
  const imageData = image instanceof File && image.size ? await saveCoverImage(image, `vault/${kind.toLowerCase()}`) : null;
  const fields = { kind, title, description, ...(imageData ? { imageKey: imageData.key, imageType: imageData.type } : {}) };
  const [item] = existing
    ? await db.update(vipItems).set({ ...fields, ...(downloadUrl ? { downloadUrl } : {}) }).where(activeItem).returning()
    : await db.insert(vipItems).values({ ...fields, downloadUrl }).returning();
  if (!item) throw new HttpError(404, "Item not found.");
  return publicVipItem(item);
}

async function vipRemoveItem(req: Request, id: number) {
  await requireOwner(req);
  const [updated] = await db.update(vipItems).set({ active: false }).where(eq(vipItems.id, id)).returning({ id: vipItems.id });
  if (!updated) throw new HttpError(404, "Item not found.");
  return { ok: true };
}

// ---------- router ----------

function sameOrigin(req: Request) {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  return origin === new URL(req.url).origin;
}

async function route(req: Request): Promise<unknown> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "");
  const method = req.method.toUpperCase();

  if (method !== "GET" && path !== "/api/stripe-credit-webhook" && !sameOrigin(req)) throw new HttpError(403, "Cross-site request blocked.");

  if (path === "/api/posts" && method === "GET") return listPosts(req);
  if (path === "/api/posts" && method === "POST") return createPost(req);
  if (path === "/api/watch-videos" && method === "GET") return listWatchVideos(req);
  if (path === "/api/watch-rewards" && method === "GET") return { quarters: await watchBalance((await requireUser(req)).id) };
  if (path === "/api/credit-purchases" && method === "GET") return listCreditPurchases(req);
  if (path === "/api/credit-purchases/capture" && method === "POST") return creditCapture(req);
  if (path === "/api/stripe-credit-purchases/checkout" && method === "POST") return stripeCreditCheckout(req);
  if (path === "/api/stripe-credit-webhook" && method === "POST") return stripeCreditWebhook(req);
  if (path === "/api/watch-campaigns" && method === "GET") return listWatchCampaigns(req);
  if (path === "/api/watch-campaigns" && method === "POST") return createWatchCampaign(req);
  const cancelCampaignMatch = path.match(/^\/api\/watch-campaigns\/([1-9]\d{0,9})\/cancel$/);
  if (cancelCampaignMatch && method === "POST") {
    const id = Number(cancelCampaignMatch[1]);
    if (id > 2_147_483_647) throw new HttpError(400, "Invalid campaign.");
    return cancelWatchCampaign(req, id);
  }
  const watchRewardMatch = path.match(/^\/api\/watch-rewards\/(post|youtube)\/([a-zA-Z0-9_-]+)\/(start|complete)$/);
  if (watchRewardMatch && method === "POST") {
    const [, provider, videoId, action] = watchRewardMatch;
    if ((provider === "post" && (!/^[1-9]\d{0,9}$/.test(videoId) || Number(videoId) > 2_147_483_647)) ||
        (provider === "youtube" && !/^[a-zA-Z0-9_-]{11}$/.test(videoId))) {
      throw new HttpError(400, "Invalid video.");
    }
    return action === "start"
      ? startWatchReward(req, provider, videoId)
      : completeWatchReward(req, provider, videoId);
  }
  const postMediaMatch = path.match(/^\/api\/posts\/(\d+)\/media$/);
  if (postMediaMatch && method === "GET") return postMediaResponse(req, Number(postMediaMatch[1]));

  if (path === "/api/me" && method === "GET") return me(req);
  if (path === "/api/profile" && method === "PUT") return updateCreatorProfile(req);
  if (path === "/api/youtube/status" && method === "GET") return youtubeStatus(req);
  if (path === "/api/youtube/connect" && method === "POST") return beginYouTubeConnection(req);
  if (path === "/api/youtube/callback" && method === "GET") return youtubeCallback(req);
  if (path === "/api/youtube/me/videos" && method === "GET") return myYouTubeVideos(req);
  if (path === "/api/youtube/sync" && method === "POST") return syncYouTubeLibrary(req);
  if (path === "/api/youtube/watch-videos" && method === "GET") return listYouTubeWatchVideos(req);
  if (path === "/api/youtube/library" && method === "GET") return listYouTubeWatchVideos(req, true);
  if (path === "/api/youtube/connection" && method === "DELETE") return disconnectYouTube(req);
  const publicYouTubeMatch = path.match(/^\/api\/youtube\/public\/([^/]+)\/videos$/);
  if (publicYouTubeMatch && method === "GET") {
    let userId: string;
    try { userId = decodeURIComponent(publicYouTubeMatch[1]); }
    catch { throw new HttpError(400, "Invalid media kit link."); }
    return publicYouTubeVideos(req, userId);
  }
  if (path === "/api/media-kit/me" && method === "GET") return myMediaKit(req);
  if (path === "/api/media-kit/me" && method === "PUT") return saveMediaKit(req);
  const mediaKitHandleMatch = path.match(/^\/api\/media-kit\/by-handle\/([a-zA-Z0-9_-]{3,30})$/);
  if (mediaKitHandleMatch && method === "GET") return publicMediaKitBySlug(mediaKitHandleMatch[1]);
  const mediaKitImageMatch = path.match(/^\/api\/media-kit\/([^/]+)\/image\/(cover|avatar)$/);
  if (mediaKitImageMatch) {
    const kind = mediaKitImageMatch[2] as MediaKitImageKind;
    if (mediaKitImageMatch[1] === "me" && method === "POST") return uploadMediaKitImage(req, kind);
    if (method === "GET") {
      let userId: string;
      try { userId = decodeURIComponent(mediaKitImageMatch[1]); }
      catch { throw new HttpError(400, "Invalid media kit link."); }
      return mediaKitImage(req, userId, kind);
    }
  }
  const mediaKitMatch = path.match(/^\/api\/media-kit\/([^/]+)$/);
  if (mediaKitMatch && mediaKitMatch[1] !== "me" && method === "GET") {
    let userId: string;
    try {
      userId = decodeURIComponent(mediaKitMatch[1]);
    } catch {
      throw new HttpError(400, "Invalid media kit link.");
    }
    return publicMediaKit(userId);
  }
  if (path === "/api/creators" && method === "GET") return searchCreators(req);
  const creatorMatch = path.match(/^\/api\/creators\/([^/]+)$/);
  if (creatorMatch && method === "GET") return creatorProfile(req, decodeURIComponent(creatorMatch[1]));
  if (path === "/api/friends" && method === "GET") return listFriends(req);
  if (path === "/api/friends" && method === "POST") return sendFriendRequest(req);
  const friendshipMatch = path.match(/^\/api\/friends\/([1-9]\d{0,9})$/);
  if (friendshipMatch && Number(friendshipMatch[1]) <= 2_147_483_647) {
    const id = Number(friendshipMatch[1]);
    if (method === "PUT") return acceptFriendRequest(req, id);
    if (method === "DELETE") return removeFriendship(req, id);
  }
  if (path === "/api/messages" && method === "GET") return listDirectMessages(req);
  if (path === "/api/messages" && method === "POST") return sendDirectMessage(req);
  if (path === "/api/seller" && method === "PUT") return saveSeller(req);
  const listingImageMatch = path.match(/^\/api\/listings\/(\d+)\/image$/);
  if (listingImageMatch && method === "GET") return listingImage(Number(listingImageMatch[1]));
  const listingPreviewMatch = path.match(/^\/api\/listings\/([1-9]\d{0,9})\/preview\/([\da-f-]{36})$/);
  if (listingPreviewMatch && method === "GET" && Number(listingPreviewMatch[1]) <= 2_147_483_647) {
    return listingPreviewResponse(req, Number(listingPreviewMatch[1]), listingPreviewMatch[2]);
  }
  if (path === "/api/listings" && method === "GET") return listListings(req);
  if (path === "/api/listings" && method === "POST") return createListing(req);
  const listingEditMatch = path.match(/^\/api\/listings\/(\d+)$/);
  if (listingEditMatch && method === "PUT") return updateListing(req, Number(listingEditMatch[1]));
  if (path === "/api/shop" && method === "GET") return myShop(req);
  if (path === "/api/checkout" && method === "POST") return startCheckout(req);
  if (path === "/api/checkout/capture" && method === "POST") return completeCheckout(req);

  if (path === "/api/vip" && method === "GET") return vipOverview(req);
  if (path === "/api/vip/checkout" && method === "POST") return vipCheckout(req);
  if (path === "/api/vip/capture" && method === "POST") return vipCapture(req);
  if (path === "/api/vip/manage" && method === "GET") return vipManage(req);
  if (path === "/api/vip/items" && method === "POST") return saveVipItem(req);
  const vaultImageMatch = path.match(/^\/api\/vip\/items\/(\d+)\/image$/);
  if (vaultImageMatch && method === "GET") return vaultImage(Number(vaultImageMatch[1]));
  const vipMatch = path.match(/^\/api\/vip\/items\/(\d+)(\/download)?$/);
  if (vipMatch && vipMatch[2] && method === "GET") return vipDownload(req, Number(vipMatch[1]));
  if (vipMatch && !vipMatch[2] && method === "PUT") return saveVipItem(req, Number(vipMatch[1]));
  if (vipMatch && !vipMatch[2] && method === "DELETE") return vipRemoveItem(req, Number(vipMatch[1]));

  const listingMatch = path.match(/^\/api\/listings\/(\d+)$/);
  if (listingMatch && method === "DELETE") return removeListing(req, Number(listingMatch[1]));

  throw new HttpError(404, "Not found.");
}

export default async (req: Request, _context: Context) => {
  try {
    const data = await route(req);
    if (data instanceof Response) return data;
    return Response.json(data, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof HttpError) return Response.json({ error: err.message }, { status: err.status });
    if (err instanceof PayPalError) return Response.json({ error: err.message }, { status: err.status });
    if (err instanceof YouTubeError) return Response.json({ error: err.message }, { status: err.status, headers: { "Cache-Control": "no-store" } });
    console.error(err);
    return Response.json({ error: "Something went wrong. Please try again." }, { status: 500 });
  }
};
