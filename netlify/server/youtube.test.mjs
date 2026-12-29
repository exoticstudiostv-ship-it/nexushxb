import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

test("YouTube consent, member isolation and public video privacy", async () => {
  const dbUrl = process.env.YOUTUBE_TEST_DB_URL;
  assert.ok(dbUrl, "Set YOUTUBE_TEST_DB_URL to an isolated local database");
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(dbUrl).hostname), "Refusing to test against a non-local database");
  process.env.NETLIFY_DB_URL = dbUrl;
  process.env.NETLIFY_DB_DRIVER = "server";
  process.env.GOOGLE_CLIENT_ID = "test-client";
  process.env.GOOGLE_CLIENT_SECRET = "test-secret";
  process.env.GOOGLE_YOUTUBE_REDIRECT_URI = "https://example.com/api/youtube/callback";
  process.env.TOKEN_ENCRYPTION_KEY = "local-test-only-encryption-key-1234567890";
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ siteID: "test", token: "test" })).toString("base64");

  const a = `youtube-test-${randomUUID()}`;
  const b = `youtube-test-${randomUUID()}`;
  const c = `youtube-test-${randomUUID()}`;
  let publicVideoIsPrivate = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.pathname === "/.netlify/identity/user") {
      const bearer = options?.headers?.Authorization;
      if (bearer !== `Bearer ${a}` && bearer !== `Bearer ${b}`) return Response.json({}, { status: 401 });
      return Response.json({ id: bearer.slice(7), email: "test@example.com", user_metadata: { name: "Test Creator" } });
    }
    if (url.hostname === "oauth2.googleapis.com") {
      const refreshToken = new URLSearchParams(options.body).get("refresh_token");
      if (refreshToken === "expired") return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({ access_token: refreshToken === "refresh-b" ? "access-b" : "access", refresh_token: "refresh", scope: "https://www.googleapis.com/auth/youtube.readonly" });
    }
    if (url.pathname.endsWith("/channels")) {
      const isB = options?.headers?.Authorization === "Bearer access-b";
      return Response.json({ items: [{ id: isB ? "channel-b" : "channel-a", snippet: { title: isB ? "Channel B" : "Test Channel" }, contentDetails: { relatedPlaylists: { uploads: isB ? "uploads-b" : "uploads-a" } }, statistics: { videoCount: isB ? "1" : "2" } }] });
    }
    if (url.pathname.endsWith("/playlistItems")) {
      if (url.searchParams.get("playlistId") === "uploads-b") return Response.json({ items: [{ contentDetails: { videoId: "otherVid001" } }] });
      if (url.searchParams.get("pageToken")) return Response.json({ items: [{ contentDetails: { videoId: "secondVid01" } }] });
      return Response.json({ nextPageToken: "next_page", items: [{ contentDetails: { videoId: "publicVid01" } }, { contentDetails: { videoId: "privateVd01" } }] });
    }
    if (url.pathname.endsWith("/videos")) {
      const extra = (url.searchParams.get("id") || "").split(",")
        .filter((id) => /^watch\d{6}$/.test(id))
        .map((id) => ({ id, snippet: { title: id, channelId: "channel-a" }, status: { privacyStatus: "public" } }));
      return Response.json({ items: [
        { id: "publicVid01", snippet: { title: "Public", channelId: "channel-a", channelTitle: "Channel A" }, status: { privacyStatus: publicVideoIsPrivate ? "private" : "public" } },
        { id: "privateVd01", snippet: { title: "Private", channelId: "channel-a" }, status: { privacyStatus: "private" } },
        { id: "secondVid01", snippet: { title: "Second", channelId: "channel-a", channelTitle: "Channel A" }, status: { privacyStatus: "public" } },
        { id: "otherVid001", snippet: { title: "Other", channelId: "channel-b", channelTitle: "Other Channel" }, status: { privacyStatus: "public" } },
        ...extra,
      ] });
    }
    throw new Error(`Unexpected test request: ${url.hostname}${url.pathname}`);
  };

  const { default: handler } = await import("./index.ts");
  const { db } = await import("../../db/index.ts");
  const { creatorProfiles, mediaKits, watchRewards, youtubeConnections, youtubeVideoIndex } = await import("../../db/schema.ts");
  const { encryptRefreshToken } = await import("../../lib/youtube.ts");
  const { and, eq, inArray, ne } = await import("drizzle-orm");
  const request = (path, options = {}) => handler(new Request(`http://test.local${path}`, options), {});
  const auth = (id) => ({ Authorization: `Bearer ${id}` });
  try {
    assert.equal((await request("/api/youtube/status")).status, 401);
    const started = await request("/api/youtube/connect", { method: "POST", headers: auth(a) });
    assert.equal(started.status, 200);
    const state = new URL((await started.json()).url).searchParams.get("state");
    const cookie = started.headers.get("set-cookie").split(";")[0];
    const badCallback = await request(`/api/youtube/callback?state=wrong&code=test`, { headers: { Cookie: cookie } });
    assert.match(badCallback.headers.get("location"), /youtube=failed/);
    const callback = await request(`/api/youtube/callback?state=${state}&code=test`, { headers: { Cookie: cookie } });
    assert.match(callback.headers.get("location"), /youtube=connected/);
    assert.equal((await (await request("/api/youtube/status", { headers: auth(a) })).json()).connected, true);
    assert.equal((await (await request("/api/youtube/status", { headers: auth(b) })).json()).connected, false);
    const own = await (await request("/api/youtube/me/videos", { headers: auth(a) })).json();
    assert.deepEqual(own.videos.map((video) => video.title), ["Public", "Private"]);
    assert.equal((await request("/api/youtube/watch-videos")).status, 401);
    const sync = await request("/api/youtube/sync", { method: "POST", headers: { ...auth(a), "Content-Type": "application/json" }, body: "{}" });
    assert.equal(sync.status, 200);
    const firstPage = await sync.json();
    assert.equal(firstPage.nextPageToken, "next_page");
    assert.equal(firstPage.firstPublicVideo.id, "publicVid01");
    assert.deepEqual(firstPage.publicVideoIds, ["publicVid01"]);
    const syncNext = await request("/api/youtube/sync", { method: "POST", headers: { ...auth(a), "Content-Type": "application/json" }, body: JSON.stringify({ pageToken: "next_page" }) });
    const secondPage = await syncNext.json();
    assert.equal(secondPage.nextPageToken, null);
    assert.deepEqual(secondPage.publicVideoIds, ["secondVid01"]);
    const indexed = await db.select().from(youtubeVideoIndex).where(inArray(youtubeVideoIndex.userId, [a, b]));
    assert.deepEqual(indexed.map((video) => video.videoId).sort(), ["publicVid01", "secondVid01"]);
    assert.deepEqual((await (await request("/api/youtube/watch-videos?seed=1", { headers: auth(b) })).json()).videos.map((video) => video.id).sort(), ["publicVid01", "secondVid01"]);
    await db.insert(youtubeConnections).values({ userId: b, channelId: "channel-b", refreshTokenEncrypted: encryptRefreshToken("refresh-b", b) });
    const ownB = await (await request("/api/youtube/me/videos", { headers: auth(b) })).json();
    assert.equal(ownB.channel.title, "Channel B");
    assert.deepEqual(ownB.videos.map((video) => video.id), ["otherVid001"]);
    assert.deepEqual((await (await request("/api/youtube/sync", { method: "POST", headers: { ...auth(b), "Content-Type": "application/json" }, body: "{}" })).json()).publicVideoIds, ["otherVid001"]);
    assert.deepEqual((await (await request("/api/youtube/me/videos", { headers: auth(a) })).json()).videos.map((video) => video.id), ["publicVid01", "privateVd01"]);
    assert.equal((await request("/api/youtube/library")).status, 401);
    assert.equal((await request("/api/youtube/library?after=invalid", { headers: auth(b) })).status, 400);
    await db.insert(watchRewards).values({
      userId: b, videoKey: "youtube:publicVid01",
      startedAt: new Date(Date.now() - 60_000), completedAt: new Date(), wantsMore: true,
    });
    const library = await (await request("/api/youtube/library?seed=1", { headers: auth(b) })).json();
    assert.deepEqual(library.videos.map((video) => video.id).sort(), ["otherVid001", "publicVid01", "secondVid01"]);
    await db.delete(watchRewards).where(and(eq(watchRewards.userId, b), eq(watchRewards.videoKey, "youtube:publicVid01")));
    await db.insert(creatorProfiles).values({ userId: a, displayName: "Account A" });
    const watch = await (await request("/api/youtube/watch-videos?seed=1", { headers: auth(b) })).json();
    assert.deepEqual(watch.videos.map((video) => video.caption).sort(), ["Public", "Second"]);
    assert.deepEqual(
      Object.fromEntries(watch.videos.filter((video) => ["publicVid01", "otherVid001"].includes(video.id))
        .map((video) => [video.id, [video.authorId, video.authorName, video.authorHasProfile, video.authorHasPublicKit]])),
      { publicVid01: [a, "Account A", true, false] },
    );
    assert.deepEqual(
      Object.fromEntries(watch.videos.map((video) => [video.id, video.channelName])),
      { publicVid01: "Channel A", secondVid01: "Channel A" },
    );
    publicVideoIsPrivate = true;
    const changed = await (await request("/api/youtube/watch-videos?seed=1", { headers: auth(b) })).json();
    assert.deepEqual(changed.videos.map((video) => video.caption).sort(), ["Second"]);
    const changedLibrary = await (await request("/api/youtube/library?seed=1", { headers: auth(b) })).json();
    assert.deepEqual(changedLibrary.videos.map((video) => video.id).sort(), ["otherVid001", "secondVid01"]);
    publicVideoIsPrivate = false;
    await db.insert(youtubeVideoIndex).values(Array.from({ length: 30 }, (_, i) => ({
      userId: a, channelId: "channel-a", videoId: `watch${String(i).padStart(6, "0")}`,
    })));
    let cursor = "";
    const seen = new Set();
    let pages = 0;
    do {
      const result = await (await request(`/api/youtube/watch-videos?seed=1${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}`, { headers: auth(b) })).json();
      result.videos.forEach((video) => seen.add(video.id));
      cursor = result.nextCursor || "";
      pages++;
      assert.ok(pages <= 3);
    } while (cursor);
    assert.equal(pages, 2);
    assert.equal(seen.size, 32);
    let libraryCursor = "";
    const librarySeen = new Set();
    do {
      const page = await (await request(`/api/youtube/library?seed=1${libraryCursor ? `&after=${encodeURIComponent(libraryCursor)}` : ""}`, { headers: auth(b) })).json();
      page.videos.forEach((video) => {
        assert.ok(!librarySeen.has(video.id));
        librarySeen.add(video.id);
      });
      libraryCursor = page.nextCursor || "";
    } while (libraryCursor);
    assert.equal(librarySeen.size, 33);
    assert.equal((await request(`/api/youtube/public/${a}/videos`)).status, 404);
    const save = await request("/api/media-kit/me", { method: "PUT", headers: { ...auth(a), "Content-Type": "application/json" }, body: JSON.stringify({ displayName: "Test Creator", isPublic: true }) });
    assert.equal(save.status, 200);
    let updatedCursor = "";
    let ownerVideo;
    do {
      const updatedWatch = await (await request(`/api/youtube/watch-videos?seed=1${updatedCursor ? `&after=${encodeURIComponent(updatedCursor)}` : ""}`, { headers: auth(b) })).json();
      ownerVideo = updatedWatch.videos.find((video) => video.id === "publicVid01");
      updatedCursor = updatedWatch.nextCursor || "";
    } while (!ownerVideo && updatedCursor);
    assert.ok(ownerVideo);
    assert.equal(ownerVideo.authorId, a);
    assert.equal(ownerVideo.authorName, "Test Creator");
    assert.equal(ownerVideo.channelName, "Channel A");
    assert.equal(ownerVideo.authorHasPublicKit, true);
    assert.equal((await (await request(`/api/creators/${a}`, { headers: auth(b) })).json()).hasPublicMediaKit, true);
    const shared = await (await request(`/api/youtube/public/${a}/videos`)).json();
    assert.deepEqual(shared.videos.map((video) => video.title), ["Public"]);
    const friendRequest = await request("/api/friends", { method: "POST", headers: { ...auth(b), "Content-Type": "application/json" }, body: JSON.stringify({ recipientId: a }) });
    assert.equal(friendRequest.status, 200);
    const friend = await friendRequest.json();
    assert.equal(friend.status, "outgoing");
    assert.equal((await (await request("/api/friends", { headers: auth(a) })).json())[0].status, "incoming");
    assert.equal((await request(`/api/friends/${friend.id}`, { method: "PUT", headers: auth(a) })).status, 200);
    assert.equal((await (await request("/api/friends", { headers: auth(b) })).json())[0].status, "accepted");
    assert.equal((await request(`/api/friends/${friend.id}`, { method: "DELETE", headers: auth(b) })).status, 200);
    await db.insert(mediaKits).values({ userId: c, displayName: "Legacy Creator", isPublic: false });
    const legacyRequest = () => request("/api/friends", { method: "POST", headers: { ...auth(b), "Content-Type": "application/json" }, body: JSON.stringify({ recipientId: c }) });
    assert.equal((await legacyRequest()).status, 404);
    await db.update(mediaKits).set({ isPublic: true }).where(inArray(mediaKits.userId, [c]));
    assert.equal((await legacyRequest()).status, 200);
    await db.insert(youtubeConnections).values({ userId: c, channelId: "channel-a", refreshTokenEncrypted: encryptRefreshToken("refresh", c) });
    await db.insert(youtubeVideoIndex).values({ userId: c, channelId: "channel-a", videoId: "publicVid01" });
    let duplicateCursor = "";
    const sharedVideo = [];
    do {
      const page = await (await request(`/api/youtube/watch-videos?seed=1${duplicateCursor ? `&after=${encodeURIComponent(duplicateCursor)}` : ""}`, { headers: auth(b) })).json();
      sharedVideo.push(...page.videos.filter((video) => video.id === "publicVid01"));
      duplicateCursor = page.nextCursor || "";
    } while (duplicateCursor);
    assert.equal(sharedVideo.length, 1);
    assert.equal(sharedVideo[0].channelName, "Channel A");
    let duplicateLibraryCursor = "";
    let libraryCopies = 0;
    do {
      const page = await (await request(`/api/youtube/library?seed=1${duplicateLibraryCursor ? `&after=${encodeURIComponent(duplicateLibraryCursor)}` : ""}`, { headers: auth(b) })).json();
      libraryCopies += page.videos.filter((video) => video.id === "publicVid01").length;
      duplicateLibraryCursor = page.nextCursor || "";
    } while (duplicateLibraryCursor);
    assert.equal(libraryCopies, 1);
    const watchA = await (await request("/api/youtube/watch-videos?seed=1", { headers: auth(a) })).json();
    assert.deepEqual(watchA.videos.map((video) => video.id), ["otherVid001"]);
    await db.delete(youtubeVideoIndex).where(and(eq(youtubeVideoIndex.userId, a), ne(youtubeVideoIndex.videoId, "publicVid01")));
    const representative = sharedVideo[0].authorId;
    await db.update(youtubeConnections).set({ refreshTokenEncrypted: encryptRefreshToken("expired", representative) })
      .where(eq(youtubeConnections.userId, representative));
    const fallbackWatch = await request("/api/youtube/watch-videos?seed=1", { headers: auth(b) });
    assert.equal(fallbackWatch.status, 200);
    assert.deepEqual((await fallbackWatch.json()).videos.map((video) => video.id), ["publicVid01"]);
    await request("/api/youtube/connection", { method: "DELETE", headers: auth(b) });
    assert.equal((await (await request("/api/youtube/status", { headers: auth(a) })).json()).connected, true);
    await request("/api/youtube/connection", { method: "DELETE", headers: auth(a) });
    assert.equal((await (await request("/api/youtube/status", { headers: auth(a) })).json()).connected, false);
    assert.equal((await db.select().from(youtubeVideoIndex).where(inArray(youtubeVideoIndex.userId, [a]))).length, 0);
  } finally {
    await db.delete(watchRewards).where(eq(watchRewards.userId, b));
    await db.delete(youtubeConnections).where(inArray(youtubeConnections.userId, [a, b, c]));
    await db.delete(mediaKits).where(inArray(mediaKits.userId, [a, b, c]));
    await db.delete(creatorProfiles).where(inArray(creatorProfiles.userId, [a, b, c]));
    globalThis.fetch = originalFetch;
  }
});
