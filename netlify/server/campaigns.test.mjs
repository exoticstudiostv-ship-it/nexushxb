import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

test("campaign packages debit credits once, prioritize videos, deliver and refund safely", async () => {
  const dbUrl = process.env.CAMPAIGN_TEST_DB_URL;
  assert.ok(dbUrl, "Set CAMPAIGN_TEST_DB_URL to an isolated local database");
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(dbUrl).hostname));
  process.env.NETLIFY_DB_URL = dbUrl;
  process.env.NETLIFY_DB_DRIVER = "server";
  process.env.GOOGLE_CLIENT_ID = "test-client";
  process.env.GOOGLE_CLIENT_SECRET = "test-secret";
  process.env.GOOGLE_YOUTUBE_REDIRECT_URI = "https://example.com/api/youtube/callback";
  process.env.TOKEN_ENCRYPTION_KEY = "local-test-only-encryption-key-1234567890";
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ siteID: "test", token: "test" })).toString("base64");

  const prefix = `campaign-test-${randomUUID()}`;
  const owners = [0, 1, 2].map((n) => `${prefix}-owner-${n}`);
  const viewers = Array.from({ length: 35 }, (_, n) => `${prefix}-viewer-${n}`);
  const users = [...owners, ...viewers];
  const videos = ["campVid0001", "campVid0002", "campVid0003", "normalVid01"];
  const channels = ["channel-a", "channel-b", "channel-c", "channel-c"];
  let privateVideo = null;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.pathname === "/.netlify/identity/user") {
      const id = options?.headers?.Authorization?.replace("Bearer ", "");
      return users.includes(id) ? Response.json({ id, email: "test@example.com" }) : Response.json({}, { status: 401 });
    }
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "access" });
    if (url.pathname.endsWith("/videos")) {
      const ids = (url.searchParams.get("id") || "").split(",");
      return Response.json({ items: ids.flatMap((id) => {
        const index = videos.indexOf(id);
        return index < 0 ? [] : [{
          id, snippet: { title: `Video ${index}`, channelId: channels[index], channelTitle: `Channel ${index}` },
          status: { privacyStatus: id === privateVideo ? "private" : "public" },
        }];
      }) });
    }
    throw new Error(`Unexpected request: ${url.hostname}${url.pathname}`);
  };
  const { default: handler } = await import("./index.ts");
  const { db } = await import("../../db/index.ts");
  const { watchCampaigns, watchCreditGrants, watchRewards, youtubeConnections, youtubeVideoIndex } = await import("../../db/schema.ts");
  const { encryptRefreshToken } = await import("../../lib/youtube.ts");
  const { and, eq, inArray, sql } = await import("drizzle-orm");
  const request = (path, user, body) => handler(new Request(`http://test.local${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(user ? { Authorization: `Bearer ${user}` } : {}), "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), {});
  const balance = async (user) => (await (await request("/api/watch-rewards", user)).json()).quarters;
  const create = (user, videoId, costCredits, requestId = randomUUID()) =>
    request("/api/watch-campaigns", user, { videoId, costCredits, requestId });
  try {
    await db.insert(youtubeConnections).values(owners.map((userId, index) => ({
      userId, channelId: channels[index], refreshTokenEncrypted: encryptRefreshToken("refresh", userId),
    })));
    await db.insert(youtubeVideoIndex).values(videos.map((videoId, index) => ({
      userId: owners[Math.min(index, 2)], videoId, channelId: channels[index],
    })));
    await db.insert(watchRewards).values(owners.flatMap((userId, index) =>
      Array.from({ length: [40, 80, 120][index] }, (_, n) => ({
        userId, videoKey: `seed:${n}`, completedAt: new Date(), wantsMore: true,
      })),
    ));
    assert.equal((await request("/api/watch-campaigns")).status, 401);
    assert.equal((await create(owners[0], videos[1], 10)).status, 400);
    assert.equal((await create(owners[0], videos[0], 20)).status, 400);
    privateVideo = videos[0];
    assert.equal((await create(owners[0], videos[0], 10)).status, 400);
    privateVideo = null;
    assert.equal(await balance(owners[0]), 40);
    await db.insert(watchCreditGrants).values({
      id: `${prefix}-grant`, userId: owners[0], quarters: 240, reason: "test grant",
    });
    assert.equal(await balance(owners[0]), 280);
    assert.equal(await balance(owners[1]), 80);
    const funded = await (await create(owners[0], videos[0], 30)).json();
    assert.equal(funded.quarters, 160);
    assert.equal((await (await request(`/api/watch-campaigns/${funded.campaign.id}/cancel`, owners[0], {})).json()).quarters, 280);
    await db.delete(watchCreditGrants).where(eq(watchCreditGrants.id, `${prefix}-grant`));
    assert.equal(await balance(owners[0]), 40);

    const requestId = randomUUID();
    const simultaneous = await Promise.all([create(owners[0], videos[0], 10, requestId), create(owners[0], videos[0], 10, requestId)]);
    const same = await Promise.all(simultaneous.map((res) => res.json()));
    const stored = await db.select().from(watchCampaigns).where(eq(watchCampaigns.userId, owners[0]));
    assert.deepEqual(simultaneous.map((res) => res.status), [200, 200], JSON.stringify({ same, requestId, stored }));
    assert.equal(same[0].campaign.id, same[1].campaign.id);
    assert.equal(same[0].campaign.targetWatches, 20);
    assert.equal((await create(owners[0], videos[0], 20, requestId)).status, 409);
    assert.equal(await balance(owners[0]), 0);
    assert.equal((await create(owners[0], videos[0], 10)).status, 409);

    const second = await (await create(owners[1], videos[1], 20)).json();
    const third = await (await create(owners[2], videos[2], 30)).json();
    assert.equal(second.campaign.targetWatches, 20);
    assert.equal(third.campaign.targetWatches, 30);
    assert.equal(await balance(owners[1]), 0);
    assert.equal(await balance(owners[2]), 0);
    assert.equal((await create(owners[2], videos[3], 10)).status, 409);
    assert.equal((await request(`/api/watch-campaigns/${second.campaign.id}/cancel`, owners[0], {})).status, 404);
    const page = await (await request("/api/youtube/watch-videos?seed=1", viewers[0])).json();
    assert.deepEqual(new Set(page.videos.slice(0, 3).map((video) => video.id)), new Set(videos.slice(0, 3)));
    assert.equal(page.videos[3].id, videos[3]);

    await db.update(watchCampaigns).set({ createdAt: sql`now() - interval '2 minutes'` })
      .where(inArray(watchCampaigns.id, [same[0].campaign.id, second.campaign.id, third.campaign.id]));
    const completeVideo = async (user, videoId) => {
      const base = `/api/watch-rewards/youtube/${videoId}`;
      assert.equal((await request(`${base}/start`, user, {})).status, 200);
      await db.update(watchRewards).set({ startedAt: sql`now() - interval '31 seconds'` })
        .where(and(eq(watchRewards.userId, user), eq(watchRewards.videoKey, `youtube:${videoId}`)));
      const result = await request(`${base}/complete`, user, { wantsMore: true });
      assert.equal(result.status, 200);
      assert.equal((await result.json()).awarded, true);
    };
    await Promise.all(viewers.slice(0, 21).map((user) => completeVideo(user, videos[0])));
    const [delivered] = await db.select().from(watchCampaigns).where(eq(watchCampaigns.id, same[0].campaign.id));
    assert.equal(delivered.deliveredWatches, 20);
    assert.equal(delivered.status, "completed");
    const deliveries = await db.select().from(watchRewards).where(eq(watchRewards.campaignId, delivered.id));
    assert.equal(deliveries.length, 20);
    assert.equal((await request(`/api/watch-campaigns/${delivered.id}/cancel`, owners[0], {})).status, 409);
    assert.equal((await (await request(`/api/watch-rewards/youtube/${videos[0]}/complete`, viewers[0], { wantsMore: false })).json()).awarded, false);

    await Promise.all(viewers.slice(0, 2).map((user) => completeVideo(user, videos[1])));
    const cancelled = await (await request(`/api/watch-campaigns/${second.campaign.id}/cancel`, owners[1], {})).json();
    assert.equal(cancelled.campaign.deliveredWatches, 2);
    assert.equal(cancelled.campaign.refundedQuarters, 72);
    assert.equal(cancelled.quarters, 72);
    assert.equal((await (await request(`/api/watch-campaigns/${second.campaign.id}/cancel`, owners[1], {})).json()).quarters, 72);
    assert.equal((await (await request(`/api/watch-campaigns/${third.campaign.id}/cancel`, owners[2], {})).json()).quarters, 120);
    const competing = await Promise.all([
      create(owners[2], videos[2], 30),
      create(owners[2], videos[3], 30),
    ]);
    assert.deepEqual(competing.map((res) => res.status).sort(), [200, 409]);
    assert.equal(await balance(owners[2]), 0);
    const winner = await competing.find((res) => res.status === 200).json();
    assert.equal((await (await request(`/api/watch-campaigns/${winner.campaign.id}/cancel`, owners[2], {})).json()).quarters, 120);
    const race = await (await create(owners[2], videos[2], 10)).json();
    await db.update(watchCampaigns).set({ createdAt: sql`now() - interval '2 minutes'` })
      .where(eq(watchCampaigns.id, race.campaign.id));
    const raceBase = `/api/watch-rewards/youtube/${videos[2]}`;
    assert.equal((await request(`${raceBase}/start`, viewers[22], {})).status, 200);
    await db.update(watchRewards).set({ startedAt: sql`now() - interval '31 seconds'` })
      .where(and(eq(watchRewards.userId, viewers[22]), eq(watchRewards.videoKey, `youtube:${videos[2]}`)));
    const [raceCompletion, raceCancellation] = await Promise.all([
      request(`${raceBase}/complete`, viewers[22], { wantsMore: true }),
      request(`/api/watch-campaigns/${race.campaign.id}/cancel`, owners[2], {}),
    ]);
    assert.equal(raceCompletion.status, 200);
    assert.equal(raceCancellation.status, 200);
    const [raceRecord] = await db.select().from(watchCampaigns).where(eq(watchCampaigns.id, race.campaign.id));
    assert.ok([0, 1].includes(raceRecord.deliveredWatches));
    assert.equal(raceRecord.refundedQuarters, 40 - raceRecord.deliveredWatches * 2);

    await db.insert(watchCreditGrants).values({
      id: `${prefix}-thirty`, userId: owners[2], quarters: 120, reason: "test completion",
    });
    const thirty = await (await create(owners[2], videos[2], 30)).json();
    await db.update(watchCampaigns).set({ createdAt: sql`now() - interval '2 minutes'` })
      .where(eq(watchCampaigns.id, thirty.campaign.id));
    const eligibleViewers = viewers.filter((user) => user !== viewers[22]).slice(0, 30);
    await Promise.all(eligibleViewers.slice(0, 29).map((user) => completeVideo(user, videos[2])));
    assert.equal((await create(owners[2], videos[3], 10)).status, 409);
    await completeVideo(eligibleViewers[29], videos[2]);
    const [finished] = await db.select().from(watchCampaigns).where(eq(watchCampaigns.id, thirty.campaign.id));
    assert.equal(finished.deliveredWatches, 30);
    assert.equal(finished.status, "completed");
    const next = await create(owners[2], videos[3], 10);
    assert.equal(next.status, 200);
  } finally {
    await db.delete(watchCreditGrants).where(inArray(watchCreditGrants.userId, users));
    await db.delete(watchRewards).where(inArray(watchRewards.userId, users));
    await db.delete(watchCampaigns).where(inArray(watchCampaigns.userId, owners));
    await db.delete(youtubeConnections).where(inArray(youtubeConnections.userId, owners));
    globalThis.fetch = originalFetch;
  }
});
