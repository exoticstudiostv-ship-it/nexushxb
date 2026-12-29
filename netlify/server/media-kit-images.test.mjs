import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

test("media kit images stay account-specific, private, and survive kit edits", async () => {
  const dbUrl = process.env.CAMPAIGN_TEST_DB_URL;
  assert.ok(dbUrl, "Set CAMPAIGN_TEST_DB_URL to an isolated local database");
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(dbUrl).hostname));
  process.env.NETLIFY_DB_URL = dbUrl;
  process.env.NETLIFY_DB_DRIVER = "server";
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({
    siteID: "test", token: "test", edgeURL: "https://blobs.test", uncachedEdgeURL: "https://blobs.test",
  })).toString("base64");

  const users = [randomUUID(), randomUUID()];
  const blobs = new Map();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === "/.netlify/identity/user") {
      const id = options.headers?.Authorization?.replace("Bearer ", "");
      return users.includes(id) ? Response.json({ id, email: "test@example.com", user_metadata: { name: "Test Creator" } })
        : Response.json({}, { status: 401 });
    }
    if (url.hostname === "blobs.test") {
      const method = options.method?.toUpperCase() || "GET";
      if (method === "PUT") {
        blobs.set(url.pathname, await new Response(options.body).arrayBuffer());
        return new Response(null, { status: 200 });
      }
      if (method === "DELETE") {
        blobs.delete(url.pathname);
        return new Response(null, { status: 204 });
      }
      if (method === "GET") return blobs.has(url.pathname)
        ? new Response(blobs.get(url.pathname))
        : new Response(null, { status: 404 });
    }
    throw new Error(`Unexpected request: ${url.hostname}${url.pathname}`);
  };
  const { default: handler } = await import("./index.ts");
  const { db } = await import("../../db/index.ts");
  const { creatorProfiles, mediaKits } = await import("../../db/schema.ts");
  const { inArray } = await import("drizzle-orm");
  const request = (path, user, method = "GET", body) => handler(new Request(`http://test.local${path}`, {
    method,
    headers: {
      ...(user ? { Authorization: `Bearer ${user}` } : {}),
      ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}),
    },
    body,
  }), {});
  const image = (contents, type = "image/png") => {
    const form = new FormData();
    form.append("image", new File([contents], "image.png", { type }));
    return form;
  };
  const upload = (user, kind, contents, type) => request(`/api/media-kit/me/image/${kind}`, user, "POST", image(contents, type));
  const save = (user, isPublic, displayName = "Edited Creator") => request("/api/media-kit/me", user, "PUT", JSON.stringify({
    displayName, bio: "Saved details", isPublic,
  }));
  try {
    assert.equal((await upload(null, "cover", "cover")).status, 401);
    assert.equal((await upload(users[0], "cover", "bad", "text/html")).status, 415);
    assert.equal((await upload(users[0], "cover", new Uint8Array(12 * 1024 * 1024 + 1))).status, 413);
    assert.equal((await request("/api/media-kit/me/image/avatar", users[0], "POST", new FormData())).status, 400);

    const [cover, avatar] = await Promise.all([
      upload(users[0], "cover", "first cover"), upload(users[0], "avatar", "first avatar"),
    ]);
    assert.deepEqual([cover.status, avatar.status], [200, 200]);
    let kit = await (await request("/api/media-kit/me", users[0])).json();
    assert.ok(kit.coverImageUrl && kit.avatarImageUrl);
    assert.equal(kit.coverImageKey, undefined);
    assert.equal(kit.avatarImageKey, undefined);
    assert.equal(await (await request(kit.coverImageUrl, users[0])).text(), "first cover");
    assert.equal(await (await request(kit.avatarImageUrl, users[0])).text(), "first avatar");
    assert.equal((await request(kit.coverImageUrl)).status, 401);
    assert.equal((await request(`/api/media-kit/${users[0]}/image/cover`, users[1])).status, 404);
    assert.equal((await request(kit.coverImageUrl, users[1])).status, 404);

    assert.equal((await save(users[0], true)).status, 200);
    const publicKit = await (await request(`/api/media-kit/${users[0]}`)).json();
    assert.ok(publicKit.coverImageUrl && publicKit.avatarImageUrl);
    const publicImage = await request(publicKit.coverImageUrl);
    assert.equal(await publicImage.text(), "first cover");
    assert.equal(publicImage.headers.get("cache-control"), "private, no-store");
    assert.equal(await (await request(publicKit.avatarImageUrl)).text(), "first avatar");
    assert.equal((await save(users[1], true, "Second Creator")).status, 200);
    const secondKit = await (await request(`/api/media-kit/${users[1]}`)).json();
    assert.equal(publicKit.userId, users[0]);
    assert.equal(secondKit.userId, users[1]);
    assert.equal(secondKit.displayName, "Second Creator");

    assert.equal((await upload(users[0], "cover", "new cover")).status, 200);
    kit = await (await request("/api/media-kit/me", users[0])).json();
    assert.equal(kit.displayName, "Edited Creator");
    assert.equal(kit.bio, "Saved details");
    assert.equal(await (await request(kit.coverImageUrl, users[0])).text(), "new cover");
    assert.equal(await (await request(kit.avatarImageUrl, users[0])).text(), "first avatar");
    assert.equal(blobs.size, 2);
    assert.equal((await save(users[0], false)).status, 200);
    assert.equal((await request(publicKit.coverImageUrl)).status, 404);
    assert.equal((await request(publicKit.avatarImageUrl)).status, 404);
    assert.equal((await request(`/api/media-kit/${users[1]}`)).status, 200);
    assert.equal(await (await request(kit.coverImageUrl, users[0])).text(), "new cover");
  } finally {
    await db.delete(mediaKits).where(inArray(mediaKits.userId, users));
    await db.delete(creatorProfiles).where(inArray(creatorProfiles.userId, users));
    globalThis.fetch = originalFetch;
  }
});
