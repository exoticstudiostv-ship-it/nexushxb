import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

test("personal media kit links are unique, private until published, and keep old names", async () => {
  const dbUrl = process.env.CAMPAIGN_TEST_DB_URL;
  assert.ok(dbUrl, "Set CAMPAIGN_TEST_DB_URL to an isolated local database");
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(dbUrl).hostname));
  process.env.NETLIFY_DB_URL = dbUrl;
  process.env.NETLIFY_DB_DRIVER = "server";
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ siteID: "test", token: "test" })).toString("base64");
  const users = [randomUUID(), randomUUID(), randomUUID()];
  const prefix = randomUUID().replaceAll("-", "").slice(0, 10);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options) => {
    if (new URL(input).pathname === "/.netlify/identity/user") {
      const id = options?.headers?.Authorization?.replace("Bearer ", "");
      return users.includes(id) ? Response.json({ id, email: "test@example.com" }) : Response.json({}, { status: 401 });
    }
    throw new Error("Unexpected request");
  };
  const { default: handler } = await import("./index.ts");
  const { db } = await import("../../db/index.ts");
  const { creatorProfiles, mediaKits } = await import("../../db/schema.ts");
  const { inArray } = await import("drizzle-orm");
  const request = (path, user, method = "GET", data) => handler(new Request(`http://test.local${path}`, {
    method,
    headers: {
      ...(user ? { Authorization: `Bearer ${user}` } : {}),
      ...(data ? { "Content-Type": "application/json" } : {}),
    },
    ...(data ? { body: JSON.stringify(data) } : {}),
  }), {});
  const save = (user, fields) => request("/api/media-kit/me", user, "PUT", { displayName: "Creator", ...fields });
  const bySlug = (slug) => request(`/api/media-kit/by-handle/${slug}`);
  const slug = `${prefix}-creator`;
  const next = `${prefix}-renamed`;
  const race = `${prefix}-race`;
  try {
    assert.equal((await save(null, { slug })).status, 401);
    for (const invalid of ["ab", "-invalid", "invalid-", "bad name", "x".repeat(31)]) {
      assert.equal((await save(users[0], { slug: invalid })).status, 422);
    }
    let response = await save(users[0], { slug: slug.toUpperCase(), isPublic: false });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).slug, slug);
    assert.equal((await bySlug(slug)).status, 404);
    assert.equal((await save(users[1], { slug, isPublic: true, displayName: "Other" })).status, 409);
    assert.equal((await (await request("/api/media-kit/me", users[1])).json()).displayName, "Nexus member");
    response = await save(users[0], { isPublic: true });
    assert.equal((await response.json()).slug, slug);
    assert.equal((await (await bySlug(slug.toUpperCase())).json()).userId, users[0]);
    assert.equal((await (await request(`/api/media-kit/${users[0]}`)).json()).userId, users[0]);

    assert.equal((await save(users[0], { slug: next, isPublic: true })).status, 200);
    assert.equal((await (await bySlug(slug)).json()).userId, users[0]);
    assert.equal((await (await bySlug(next)).json()).userId, users[0]);
    assert.equal((await save(users[1], { slug, isPublic: true })).status, 409);
    const results = await Promise.all([
      save(users[1], { slug: race, isPublic: true }),
      save(users[2], { slug: race, isPublic: true }),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
    const winner = (await (await bySlug(race)).json()).userId;
    assert.ok(users.slice(1).includes(winner));
    assert.equal((await save(users[0], { isPublic: false })).status, 200);
    assert.equal((await bySlug(slug)).status, 404);
    assert.equal((await bySlug(next)).status, 404);
    assert.equal((await request(`/api/media-kit/${users[0]}`)).status, 404);
    assert.equal((await (await bySlug(race)).json()).userId, winner);
  } finally {
    await db.delete(mediaKits).where(inArray(mediaKits.userId, users));
    await db.delete(creatorProfiles).where(inArray(creatorProfiles.userId, users));
    globalThis.fetch = originalFetch;
  }
});
