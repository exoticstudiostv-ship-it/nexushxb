import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

test("previous PayPal credit purchases credit only the owner once after a verified $5 capture", async () => {
  const dbUrl = process.env.CAMPAIGN_TEST_DB_URL;
  assert.ok(dbUrl, "Set CAMPAIGN_TEST_DB_URL to an isolated local database");
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(dbUrl).hostname));
  process.env.NETLIFY_DB_URL = dbUrl;
  process.env.NETLIFY_DB_DRIVER = "server";
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ siteID: "test", token: "test" })).toString("base64");
  process.env.PAYPAL_CLIENT_ID = "test-client";
  process.env.PAYPAL_CLIENT_SECRET = "test-secret";
  process.env.PAYPAL_ENVIRONMENT = "sandbox";
  const users = [randomUUID(), randomUUID()];
  const orders = new Map();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === "/.netlify/identity/user") {
      const id = options.headers?.Authorization?.replace("Bearer ", "");
      return users.includes(id) ? Response.json({ id, email: "test@example.com" }) : Response.json({}, { status: 401 });
    }
    if (url.hostname !== "api-m.sandbox.paypal.com") throw new Error(`Unexpected request: ${url.hostname}`);
    if (url.pathname === "/v1/oauth2/token") return Response.json({ access_token: "test", expires_in: 3600 });
    if (url.pathname === "/v2/checkout/orders" && options.method === "POST") {
      const request = JSON.parse(options.body);
      assert.deepEqual(request.purchase_units[0].amount, { currency_code: "USD", value: "5.00" });
      assert.equal(request.purchase_units[0].payee, undefined);
      const id = `T${randomUUID().replaceAll("-", "").slice(0, 20).toUpperCase()}`;
      orders.set(id, { status: "unapproved", value: "5.00", currency: "USD", captureId: `C${id}` });
      return Response.json({ id, links: [{ rel: "payer-action", href: `https://www.sandbox.paypal.com/checkoutnow?token=${id}` }] });
    }
    const match = url.pathname.match(/^\/v2\/checkout\/orders\/([^/]+)(\/capture)?$/);
    if (!match || !orders.has(match[1])) throw new Error(`Unexpected PayPal path: ${url.pathname}`);
    const order = orders.get(match[1]);
    if (order.status === "unapproved") {
      return Response.json({ details: [{ issue: "ORDER_NOT_APPROVED" }] }, { status: 422 });
    }
    if (match[2] && order.captured) {
      return Response.json({ details: [{ issue: "ORDER_ALREADY_CAPTURED" }] }, { status: 422 });
    }
    order.captured = true;
    return Response.json({
      id: match[1], status: "COMPLETED",
      purchase_units: [{ payments: { captures: [{
        id: order.captureId, status: order.status === "pending" ? "PENDING" : "COMPLETED",
        amount: { currency_code: order.currency, value: order.value },
      }] } }],
    });
  };
  const { default: handler } = await import("./index.ts");
  const { db } = await import("../../db/index.ts");
  const { creditPurchases, watchCreditGrants } = await import("../../db/schema.ts");
  const { inArray } = await import("drizzle-orm");
  const request = (path, user, method = "GET", data) => handler(new Request(`http://test.local${path}`, {
    method,
    headers: {
      ...(user ? { Authorization: `Bearer ${user}` } : {}),
      ...(data ? { "Content-Type": "application/json" } : {}),
    },
    ...(data ? { body: JSON.stringify(data) } : {}),
  }), {});
  const previousOrder = async (user) => {
    const id = `T${randomUUID().replaceAll("-", "").slice(0, 20).toUpperCase()}`;
    orders.set(id, { status: "unapproved", value: "5.00", currency: "USD", captureId: `C${id}` });
    await db.insert(creditPurchases).values({ paypalOrderId: id, userId: user });
    return id;
  };
  const capture = (user, orderId) => request("/api/credit-purchases/capture", user, "POST", { orderId });
  const balance = async (user) => (await (await request("/api/watch-rewards", user)).json()).quarters;
  try {
    assert.equal((await request("/api/credit-purchases/checkout", users[0], "POST", {})).status, 404);
    const id = await previousOrder(users[0]);
    assert.ok(orders.has(id));
    assert.equal((await capture(users[1], id)).status, 404);
    assert.equal((await capture(users[0], id)).status, 409);
    assert.equal(await balance(users[0]), 0);
    assert.equal((await (await request("/api/credit-purchases", users[0])).json()).length, 1);
    assert.equal((await (await request("/api/credit-purchases", users[1])).json()).length, 0);

    orders.get(id).status = "pending";
    assert.equal((await (await capture(users[0], id)).json()).status, "pending");
    assert.equal(await balance(users[0]), 0);
    orders.get(id).status = "completed";
    const results = await Promise.all([capture(users[0], id), capture(users[0], id)]);
    assert.deepEqual(results.map((result) => result.status), [200, 200]);
    assert.equal(await balance(users[0]), 120);
    assert.equal(await balance(users[1]), 0);
    assert.equal((await (await capture(users[0], id)).json()).quarters, 120);
    assert.equal((await (await request("/api/credit-purchases", users[0])).json()).length, 0);

    const otherId = await previousOrder(users[0]);
    const bad = orders.get(otherId);
    bad.status = "completed";
    bad.value = "4.00";
    assert.equal((await capture(users[0], otherId)).status, 502);
    bad.value = "5.00";
    bad.currency = "EUR";
    assert.equal((await capture(users[0], otherId)).status, 502);
    assert.equal(await balance(users[0]), 120);
    bad.currency = "USD";
    bad.captureId = orders.get(id).captureId;
    assert.equal((await capture(users[0], otherId)).status, 500);
    assert.equal(await balance(users[0]), 120);
  } finally {
    await db.delete(watchCreditGrants).where(inArray(watchCreditGrants.userId, users));
    await db.delete(creditPurchases).where(inArray(creditPurchases.userId, users));
    globalThis.fetch = originalFetch;
  }
});
