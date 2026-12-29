import assert from "node:assert/strict";
import { after, test } from "node:test";
import {
  createYouTubeAuthorization, decryptRefreshToken, encryptRefreshToken,
  exchangeYouTubeCode, getYouTubeChannel, getYouTubeVideos, validateYouTubeState,
} from "./youtube.ts";

process.env.GOOGLE_CLIENT_ID = "test-client";
process.env.GOOGLE_CLIENT_SECRET = "test-secret";
process.env.GOOGLE_YOUTUBE_REDIRECT_URI = "https://example.com/api/youtube/callback";
process.env.TOKEN_ENCRYPTION_KEY = "test-key-not-for-production-1234567890";
const originalFetch = globalThis.fetch;
after(() => { globalThis.fetch = originalFetch; });

test("authorization state is bound to the initiating member and cannot be changed", () => {
  const { url, cookie } = createYouTubeAuthorization("member-a");
  assert.equal(new URL(url).searchParams.get("prompt"), "select_account consent");
  const state = new URL(url).searchParams.get("state");
  assert.equal(validateYouTubeState(cookie, state), "member-a");
  assert.throws(() => validateYouTubeState(cookie, "wrong"));
  assert.throws(() => validateYouTubeState(`${cookie}x`, state));
  assert.throws(() => validateYouTubeState(null, state));
});

test("encrypted refresh tokens cannot be read as another member", () => {
  const encrypted = encryptRefreshToken("refresh-token", "member-a");
  assert.notEqual(encrypted, "refresh-token");
  assert.equal(decryptRefreshToken(encrypted, "member-a"), "refresh-token");
  assert.throws(() => decryptRefreshToken(encrypted, "member-b"));
  assert.throws(() => decryptRefreshToken(`${encrypted}x`, "member-a"));
});

test("connection requires offline access and the YouTube permission", async () => {
  globalThis.fetch = async () => Response.json({ access_token: "access", scope: "openid" });
  await assert.rejects(() => exchangeYouTubeCode("code"), /not granted/);
  globalThis.fetch = async () => Response.json({
    access_token: "access", refresh_token: "refresh",
    scope: "https://www.googleapis.com/auth/youtube.readonly",
  });
  assert.deepEqual(await exchangeYouTubeCode("code"), { accessToken: "access", refreshToken: "refresh" });
});

test("video pages recheck privacy and channel ownership, and preserve pagination", async () => {
  const calls = [];
  globalThis.fetch = async (input) => {
    const url = new URL(input);
    calls.push(url);
    if (url.pathname.endsWith("/playlistItems")) {
      return Response.json({
        nextPageToken: "next_page",
        items: ["publicVid01", "privateVd01", "unlisted001", "otherVid001"].map((id) => ({ contentDetails: { videoId: id } })),
      });
    }
    return Response.json({ items: [
      { id: "publicVid01", snippet: { title: "Public", channelId: "channel-a" }, status: { privacyStatus: "public" } },
      { id: "privateVd01", snippet: { title: "Private", channelId: "channel-a" }, status: { privacyStatus: "private" } },
      { id: "unlisted001", snippet: { title: "Unlisted", channelId: "channel-a" }, status: { privacyStatus: "unlisted" } },
      { id: "otherVid001", snippet: { title: "Other", channelId: "channel-b" }, status: { privacyStatus: "public" } },
    ] });
  };
  const shared = await getYouTubeVideos("access", "channel-a", "uploads", "page_1");
  assert.deepEqual(shared.videos.map((video) => video.title), ["Public"]);
  assert.equal(shared.nextPageToken, "next_page");
  assert.equal(calls[0].searchParams.get("pageToken"), "page_1");
  const own = await getYouTubeVideos("access", "channel-a", "uploads", "", true);
  assert.deepEqual(own.videos.map((video) => video.title), ["Public", "Private", "Unlisted"]);
  await assert.rejects(() => getYouTubeVideos("access", "channel-a", "uploads", "../bad"), /Invalid YouTube page/);
});

test("a missing channel and YouTube failures are surfaced", async () => {
  globalThis.fetch = async () => Response.json({ items: [] });
  await assert.rejects(() => getYouTubeChannel("access"), /No YouTube channel/);
  globalThis.fetch = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
  await assert.rejects(() => exchangeYouTubeCode("code"), /expired/);
});
