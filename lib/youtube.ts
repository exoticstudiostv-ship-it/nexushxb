import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const SCOPE = "https://www.googleapis.com/auth/youtube.readonly";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const YOUTUBE_API_URL = "https://www.googleapis.com/youtube/v3";

export class YouTubeError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function config() {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_YOUTUBE_REDIRECT_URI, TOKEN_ENCRYPTION_KEY } = process.env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_YOUTUBE_REDIRECT_URI || !TOKEN_ENCRYPTION_KEY || TOKEN_ENCRYPTION_KEY.length < 32) {
    throw new YouTubeError(503, "YouTube connection is not configured. Please contact support.");
  }
  const redirect = new URL(GOOGLE_YOUTUBE_REDIRECT_URI);
  if (redirect.protocol !== "https:" || redirect.pathname !== "/api/youtube/callback" || redirect.search || redirect.hash) {
    throw new YouTubeError(503, "YouTube connection is not configured. Please contact support.");
  }
  return { clientId: GOOGLE_CLIENT_ID, clientSecret: GOOGLE_CLIENT_SECRET, redirectUri: redirect.href, secret: TOKEN_ENCRYPTION_KEY };
}

function key(purpose: string) {
  return createHash("sha256").update(purpose).update("\0").update(config().secret).digest();
}

export function encryptRefreshToken(token: string, userId: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key("youtube-token-v1"), iv);
  cipher.setAAD(Buffer.from(userId));
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString("base64url")).join(".");
}

export function decryptRefreshToken(value: string, userId: string) {
  try {
    const parts = value.split(".");
    if (parts.length !== 3) throw new Error("Invalid encrypted token");
    const [iv, tag, encrypted] = parts.map((part) => Buffer.from(part, "base64url"));
    const decipher = createDecipheriv("aes-256-gcm", key("youtube-token-v1"), iv);
    decipher.setAAD(Buffer.from(userId));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
  } catch {
    throw new YouTubeError(503, "YouTube connection could not be unlocked. Please contact support.");
  }
}

export function createYouTubeAuthorization(userId: string) {
  const settings = config();
  const state = randomBytes(32).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ userId, state, expires: Date.now() + 10 * 60_000 })).toString("base64url");
  const signature = createHmac("sha256", key("youtube-state-v1")).update(payload).digest("base64url");
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: settings.clientId,
    redirect_uri: settings.redirectUri,
    response_type: "code",
    scope: SCOPE,
    access_type: "offline",
    prompt: "select_account consent",
    state,
  }).toString();
  return { url: url.href, cookie: `${payload}.${signature}` };
}

export function validateYouTubeState(cookie: string | null, state: string | null) {
  if (!cookie || !state) throw new YouTubeError(400, "YouTube connection expired. Please try again.");
  const parts = cookie.split(".");
  if (parts.length !== 2) throw new YouTubeError(400, "YouTube connection expired. Please try again.");
  const expected = createHmac("sha256", key("youtube-state-v1")).update(parts[0]).digest();
  const received = Buffer.from(parts[1], "base64url");
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    throw new YouTubeError(400, "YouTube connection expired. Please try again.");
  }
  let payload: { userId?: unknown; state?: unknown; expires?: unknown };
  try {
    payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch {
    throw new YouTubeError(400, "YouTube connection expired. Please try again.");
  }
  if (typeof payload.userId !== "string" || !payload.userId || payload.state !== state ||
      typeof payload.expires !== "number" || payload.expires <= Date.now()) {
    throw new YouTubeError(400, "YouTube connection expired. Please try again.");
  }
  return payload.userId;
}

type TokenResponse = { access_token?: string; refresh_token?: string; scope?: string; error?: string };

async function tokenRequest(params: Record<string, string>) {
  const settings = config();
  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: settings.clientId, client_secret: settings.clientSecret, ...params }),
  });
  const data = await response.json() as TokenResponse;
  if (!response.ok || !data.access_token) {
    if (data.error === "invalid_grant") throw new YouTubeError(401, "YouTube access expired. Please reconnect your channel.");
    throw new YouTubeError(502, "Google could not connect YouTube. Please try again.");
  }
  return data;
}

export async function exchangeYouTubeCode(code: string) {
  const settings = config();
  const data = await tokenRequest({ code, redirect_uri: settings.redirectUri, grant_type: "authorization_code" });
  if (!data.refresh_token || !data.scope?.split(" ").includes(SCOPE)) {
    throw new YouTubeError(400, "YouTube read access was not granted. Please connect again and approve access.");
  }
  return { accessToken: data.access_token!, refreshToken: data.refresh_token };
}

export async function refreshYouTubeAccess(refreshToken: string) {
  const data = await tokenRequest({ refresh_token: refreshToken, grant_type: "refresh_token" });
  return data.access_token!;
}

async function youtubeRequest<T>(accessToken: string, resource: string, params: Record<string, string>): Promise<T> {
  const url = new URL(`${YOUTUBE_API_URL}/${resource}`);
  url.search = new URLSearchParams(params).toString();
  const response = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!response.ok) {
    if (response.status === 401) throw new YouTubeError(401, "YouTube access expired. Please reconnect your channel.");
    throw new YouTubeError(502, "YouTube videos could not be loaded. Please try again.");
  }
  return response.json() as Promise<T>;
}

type Channel = {
  id: string;
  snippet?: { title?: string };
  contentDetails?: { relatedPlaylists?: { uploads?: string } };
  statistics?: { subscriberCount?: string; hiddenSubscriberCount?: boolean; videoCount?: string };
};
type Video = {
  id: string;
  snippet?: { title?: string; channelId?: string; channelTitle?: string; publishedAt?: string };
  status?: { privacyStatus?: string };
};

export async function getYouTubeVideoDetails(accessToken: string, ids: string[]) {
  if (!ids.length) return [];
  if (ids.length > 50 || ids.some((id) => !/^[a-zA-Z0-9_-]{11}$/.test(id))) {
    throw new YouTubeError(400, "Invalid YouTube videos.");
  }
  const details = await youtubeRequest<{ items?: Video[] }>(accessToken, "videos", {
    part: "snippet,status", id: ids.join(","),
  });
  return details.items || [];
}

export async function getYouTubeChannel(accessToken: string) {
  const data = await youtubeRequest<{ items?: Channel[] }>(accessToken, "channels", {
    part: "snippet,contentDetails,statistics", mine: "true",
  });
  const channel = data.items?.[0];
  if (!channel?.id || !channel.contentDetails?.relatedPlaylists?.uploads) {
    throw new YouTubeError(404, "No YouTube channel was found for this Google account.");
  }
  return {
    id: channel.id,
    title: channel.snippet?.title || "YouTube channel",
    uploads: channel.contentDetails.relatedPlaylists.uploads,
    subscribers: channel.statistics?.hiddenSubscriberCount ? null : channel.statistics?.subscriberCount ?? null,
    videoCount: channel.statistics?.videoCount ?? null,
  };
}

export async function getYouTubeVideos(accessToken: string, channelId: string, uploads: string, pageToken = "", includePrivate = false) {
  if (pageToken && (pageToken.length > 1024 || !/^[a-zA-Z0-9_=-]+$/.test(pageToken))) {
    throw new YouTubeError(400, "Invalid YouTube page.");
  }
  const data = await youtubeRequest<{
    nextPageToken?: string;
    items?: { contentDetails?: { videoId?: string } }[];
  }>(accessToken, "playlistItems", {
    part: "contentDetails", playlistId: uploads, maxResults: "50", ...(pageToken ? { pageToken } : {}),
  });
  const ids = (data.items || []).map((item) => item.contentDetails?.videoId)
    .filter((id): id is string => !!id && /^[a-zA-Z0-9_-]{11}$/.test(id));
  if (!ids.length) return { videos: [], nextPageToken: data.nextPageToken || null };
  const details = await getYouTubeVideoDetails(accessToken, ids);
  const allowedVideos = new Map(details
    .filter((video) => (video.status?.privacyStatus === "public" || (includePrivate && ["private", "unlisted"].includes(video.status?.privacyStatus || ""))) &&
      video.snippet?.channelId === channelId && ids.includes(video.id))
    .map((video) => [video.id, { id: video.id, title: video.snippet?.title || "Untitled video", publishedAt: video.snippet?.publishedAt || null, privacy: video.status!.privacyStatus }]));
  return { videos: ids.flatMap((id) => allowedVideos.has(id) ? [allowedVideos.get(id)!] : []), nextPageToken: data.nextPageToken || null };
}
