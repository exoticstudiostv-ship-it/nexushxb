import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

test("video rewards require a timer and answer and cannot be claimed twice", async () => {
  const dbUrl = process.env.WATCH_TEST_DB_URL;
  assert.ok(dbUrl, "Set WATCH_TEST_DB_URL to an isolated local database");
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(dbUrl).hostname));
  process.env.NETLIFY_DB_URL = dbUrl;
  process.env.NETLIFY_DB_DRIVER = "server";
  process.env.GOOGLE_CLIENT_ID = "test-client";
  process.env.GOOGLE_CLIENT_SECRET = "test-secret";
  process.env.GOOGLE_YOUTUBE_REDIRECT_URI = "https://example.com/api/youtube/callback";
  process.env.TOKEN_ENCRYPTION_KEY = "local-test-only-encryption-key-1234567890";
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ siteID: "test", token: "test" })).toString("base64");
  const a = `watch-test-${randomUUID()}`;
  const b = `watch-test-${randomUUID()}`;
  const c = `watch-test-${randomUUID()}`;
  let youtubeIsPrivate = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    if (new URL(input).pathname === "/.netlify/identity/user") {
      const token = options?.headers?.Authorization?.replace("Bearer ", "");
      if (token !== a && token !== b && token !== c) return Response.json({}, { status: 401 });
      return Response.json({ id: token, email: "test@example.com" });
    }
    if (new URL(input).hostname === "oauth2.googleapis.com") return Response.json({ access_token: "access" });
    if (new URL(input).pathname.endsWith("/videos")) {
      return Response.json({ items: [{ id: "watchTest01", snippet: { channelId: "test-channel" },
        status: { privacyStatus: youtubeIsPrivate ? "private" : "public" } }] });
    }
    throw new Error("Unexpected request");
  };
  const { default: handler } = await import("./index.ts");
  const { db } = await import("../../db/index.ts");
  const { creatorProfiles, mediaKits, posts, watchRewards, youtubeConnections, youtubeVideoIndex } = await import("../../db/schema.ts");
  const { encryptRefreshToken } = await import("../../lib/youtube.ts");
  const { eq, inArray, sql } = await import("drizzle-orm");
  const request = (path, user, body) => handler(new Request(`http://test.local${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(user ? { Authorization: `Bearer ${user}` } : {}), "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), {});
  const [video] = await db.insert(posts).values({
    authorId: a, authorName: "Test", mediaKey: `watch-test-${randomUUID()}`, mediaType: "video/mp4",
  }).returning({ id: posts.id });
  const base = `/api/watch-rewards/post/${video.id}`;
  const youtube = "/api/watch-rewards/youtube/watchTest01";
  const listedVideo = async () => {
    let cursor = "";
    do {
      const page = await (await request(`/api/watch-videos?seed=1${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}`)).json();
      const found = page.videos.find((item) => item.id === video.id);
      if (found) return found;
      cursor = page.nextCursor || "";
    } while (cursor);
    throw new Error("Test video not found in watch list.");
  };
  try {
    await db.insert(creatorProfiles).values({ userId: a, displayName: "Member A" });
    await db.insert(mediaKits).values({ userId: a, displayName: "Media Kit A", isPublic: true });
    const listed = await listedVideo();
    assert.deepEqual([listed.authorId, listed.authorName, listed.authorHasPublicKit, listed.authorHasProfile], [a, "Media Kit A", true, true]);
    await db.update(mediaKits).set({ isPublic: false }).where(eq(mediaKits.userId, a));
    const privateKit = await listedVideo();
    assert.equal(privateKit.authorName, "Member A");
    assert.equal(privateKit.authorHasPublicKit, false);
    assert.equal((await (await request(`/api/creators/${a}`, b)).json()).hasPublicMediaKit, false);
    assert.equal((await request("/api/watch-rewards")).status, 401);
    assert.equal((await request(`${base}/start`, null, {})).status, 401);
    assert.equal((await request("/api/watch-rewards/post/999999999/start", a, {})).status, 404);
    assert.equal((await request(`${youtube}/start`, a, {})).status, 404);
    await db.insert(youtubeConnections).values({ userId: b, channelId: "test-channel", refreshTokenEncrypted: encryptRefreshToken("refresh", b) });
    await db.insert(youtubeVideoIndex).values({ userId: b, channelId: "test-channel", videoId: "watchTest01" });
    youtubeIsPrivate = true;
    assert.equal((await request(`${youtube}/start`, c, {})).status, 404);
    youtubeIsPrivate = false;
    assert.equal((await request(`${youtube}/start`, b, {})).status, 403);
    assert.equal((await request(`${base}/start`, a, {})).status, 403);
    assert.equal((await (await request(`${youtube}/start`, c, {})).json()).completed, false);
    assert.equal((await (await request(`${youtube}/start`, a, {})).json()).completed, false);
    await db.insert(youtubeConnections).values({ userId: a, channelId: "test-channel", refreshTokenEncrypted: encryptRefreshToken("refresh", a) });
    await db.update(watchRewards).set({ startedAt: sql`now() - interval '31 seconds'` }).where(eq(watchRewards.userId, a));
    assert.equal((await request(`${youtube}/complete`, a, { wantsMore: true })).status, 403);
    assert.equal((await request(`${youtube}/start`, a, {})).status, 403);
    assert.equal((await request(`${base}/complete`, c, { wantsMore: true })).status, 400);
    const started = await (await request(`${base}/start`, c, {})).json();
    assert.equal(started.completed, false);
    assert.ok(started.remainingSeconds > 0 && started.remainingSeconds <= 30);
    assert.equal((await request(`${base}/complete`, c, { wantsMore: "yes" })).status, 400);
    assert.equal((await request(`${base}/complete`, c, { wantsMore: true })).status, 400);
    assert.equal((await (await request("/api/watch-rewards", c)).json()).quarters, 0);
    await db.update(watchRewards).set({ startedAt: sql`now() - interval '31 seconds'` })
      .where(eq(watchRewards.userId, c));
    const results = await Promise.all([
      request(`${base}/complete`, c, { wantsMore: true }),
      request(`${base}/complete`, c, { wantsMore: false }),
    ]);
    const claims = await Promise.all(results.map((result) => result.json()));
    assert.equal(claims.filter((result) => result.awarded).length, 1);
    const [savedReward] = await db.select().from(watchRewards)
      .where(eq(watchRewards.videoKey, `post:${video.id}`));
    assert.ok(savedReward.completedAt);
    assert.equal(typeof savedReward.wantsMore, "boolean");
    assert.equal((await (await request("/api/watch-rewards", c)).json()).quarters, 1);
    assert.equal((await (await request("/api/watch-rewards", b)).json()).quarters, 0);
    assert.equal((await (await request(`${base}/start`, c, {})).json()).completed, true);
    assert.equal((await (await request(`${base}/complete`, c, { wantsMore: false })).json()).awarded, false);
    assert.equal((await (await request(`${base}/start`, b, {})).json()).completed, false);
    assert.equal((await (await request(`${youtube}/complete`, c, { wantsMore: false })).json()).awarded, true);
    assert.equal((await (await request("/api/watch-rewards", c)).json()).quarters, 2);
    await db.delete(creatorProfiles).where(eq(creatorProfiles.userId, a));
    const legacy = await listedVideo();
    assert.equal(legacy.authorHasProfile, true);
    assert.equal((await (await request(`/api/creators/${a}`, b)).json()).profile.displayName, "Test");
    const friend = await request("/api/friends", b, { recipientId: a });
    assert.equal(friend.status, 200);
    assert.equal((await (await request("/api/friends", b)).json())[0].profile.userId, a);
  } finally {
    await db.delete(watchRewards).where(inArray(watchRewards.userId, [a, b, c]));
    await db.delete(youtubeConnections).where(inArray(youtubeConnections.userId, [a, b]));
    await db.delete(posts).where(eq(posts.id, video.id));
    await db.delete(mediaKits).where(eq(mediaKits.userId, a));
    await db.delete(creatorProfiles).where(inArray(creatorProfiles.userId, [a, b]));
    globalThis.fetch = originalFetch;
  }
});
