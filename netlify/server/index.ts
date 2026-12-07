import type { Config, Context } from "@netlify/server";
import { getStore } from "@netlify/blobs";
import { and, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { addMissingCreatorProfiles, creatorProfileFields } from "../../db/creator-directory.js";
import { db } from "../../db/index.js";
import { creatorProfiles, directMessages, friendships, listings, orders, posts, sellers, vipItems, vipPurchases } from "../../db/schema.js";
import { PayPalError, captureOrder, createOrder, isPayPalConfigured, type PayPalOrder } from "../../lib/paypal.js";
import { audioResponse } from "./audio-response.js";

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


async function saveCoverImage(file: File, prefix: string) {
  if (file.size > MAX_COVER_IMAGE) throw new HttpError(413, "Cover images must be 12 MB or smaller.");
  if (!["image/jpeg","image/png","image/webp","image/gif"].includes(file.type)) throw new HttpError(415, "Use a JPG, PNG, WEBP, or GIF image.");
  const key = `${prefix}/${crypto.randomUUID()}`;
  await postMedia.set(key, file, { metadata: { contentType: file.type } });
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
  return post.mediaType.startsWith("audio/") ? audioResponse(req, blob, headers) : new Response(blob, { headers });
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
  const [profile] = await db.select(creatorProfileColumns).from(creatorProfiles).where(eq(creatorProfiles.userId,id)).limit(1);
  if (!profile) throw new HttpError(404, "Creator profile not found.");
  const rows = await db.select({ listing:listings, seller:{displayName:sellers.displayName} }).from(listings)
    .innerJoin(sellers,eq(listings.sellerId,sellers.userId))
    .where(and(eq(listings.sellerId,id),eq(listings.active,true))).orderBy(desc(listings.createdAt)).limit(50);
  const user = await getAuthUser(req);
  let friendship = null;
  if (user && user.id !== id) {
    const [record] = await db.select().from(friendships).where(or(
      and(eq(friendships.requesterId, user.id), eq(friendships.recipientId, id)),
      and(eq(friendships.requesterId, id), eq(friendships.recipientId, user.id)),
    ));
    if (record) friendship = publicFriendship(record, user.id);
  }
  return { profile, listings: rows.map(publicListing), friendship };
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
  if (!recipient) throw new HttpError(404, "Member not found.");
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
  if (!user) return { user: null, seller: null, paypalReady: isPayPalConfigured() };
  const seller = await getSeller(user.id);
  await addMissingCreatorProfiles([{ userId: user.id, ...creatorProfileFields(user.name, user.creativeRole, user.bio) }]);
  return { user, seller, paypalReady: isPayPalConfigured() };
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

  if (method !== "GET" && !sameOrigin(req)) throw new HttpError(403, "Cross-site request blocked.");

  if (path === "/api/posts" && method === "GET") return listPosts(req);
  if (path === "/api/posts" && method === "POST") return createPost(req);
  const postMediaMatch = path.match(/^\/api\/posts\/(\d+)\/media$/);
  if (postMediaMatch && method === "GET") return postMediaResponse(req, Number(postMediaMatch[1]));

  if (path === "/api/me" && method === "GET") return me(req);
  if (path === "/api/profile" && method === "PUT") return updateCreatorProfile(req);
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
    console.error(err);
    return Response.json({ error: "Something went wrong. Please try again." }, { status: 500 });
  }
};
