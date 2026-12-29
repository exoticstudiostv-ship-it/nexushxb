import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import Stripe from "stripe";

test("Stripe credits require a verified paid webhook and are granted only once", async () => {
  const dbUrl = process.env.CAMPAIGN_TEST_DB_URL;
  assert.ok(dbUrl, "Set CAMPAIGN_TEST_DB_URL to an isolated local database");
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(dbUrl).hostname));
  process.env.NETLIFY_DB_URL = dbUrl;
  process.env.NETLIFY_DB_DRIVER = "server";
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ siteID: "test", token: "test" })).toString("base64");
  process.env.STRIPE_CREDITS_MODE = "test";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_mock";
  process.env.STRIPE_PAYMENT_LINK_ID = "plink_mock";
  process.env.STRIPE_TEST_PAYMENT_LINK = "https://buy.stripe.com/test_mock";
  const user = randomUUID();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(input);
    if (url.pathname === "/.netlify/identity/user") {
      return options.headers?.Authorization === `Bearer ${user}`
        ? Response.json({ id: user, email: "test@example.com" })
        : Response.json({}, { status: 401 });
    }
    throw new Error(`Unexpected request: ${url.hostname}`);
  };
  const { default: handler } = await import("./index.ts");
  const { db } = await import("../../db/index.ts");
  const { stripeCreditPurchases, stripeCreditPayments, watchCreditGrants } = await import("../../db/schema.ts");
  const { eq } = await import("drizzle-orm");
  const request = (path, method, body, headers = {}, origin = "http://localhost") => handler(new Request(`${origin}${path}`, {
    method, headers, ...(body ? { body } : {}),
  }), {});
  const checkout = (authorization) => request("/api/stripe-credit-purchases/checkout", "POST", "{}", {
    ...(authorization ? { Authorization: `Bearer ${authorization}` } : {}), "Content-Type": "application/json",
  });
  const balance = async () => (await (await request("/api/watch-rewards", "GET", null, { Authorization: `Bearer ${user}` })).json()).quarters;
  const webhook = (session, type, valid = true) => {
    const payload = JSON.stringify({ id: `evt_${randomUUID()}`, object: "event", type, livemode: false, data: { object: session } });
    const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: valid ? "whsec_mock" : "whsec_wrong" });
    return request("/api/stripe-credit-webhook", "POST", payload, { "stripe-signature": signature });
  };
  try {
    assert.equal((await checkout(null)).status, 401);
    const result = await checkout(user);
    assert.equal(result.status, 200);
    const checkoutUrl = new URL((await result.json()).checkoutUrl);
    assert.equal(checkoutUrl.origin + checkoutUrl.pathname, "https://buy.stripe.com/test_mock");
    const reference = checkoutUrl.searchParams.get("client_reference_id");
    assert.ok(reference);
    const session = {
      id: `cs_test_${randomUUID().replaceAll("-", "")}`, object: "checkout.session", livemode: false,
      mode: "payment", client_reference_id: reference, payment_link: "plink_mock", currency: "usd",
      amount_total: 500, payment_status: "unpaid",
    };
    assert.equal((await webhook(session, "checkout.session.completed", false)).status, 400);
    assert.equal((await webhook(session, "checkout.session.completed")).status, 200);
    assert.equal(await balance(), 0);
    assert.equal((await webhook({ ...session, payment_status: "paid", amount_total: 400 }, "checkout.session.async_payment_succeeded")).status, 400);
    assert.equal((await webhook({ ...session, payment_status: "paid", payment_link: "plink_other" }, "checkout.session.completed")).status, 400);
    assert.equal(await balance(), 0);
    session.payment_status = "paid";
    const results = await Promise.all([webhook(session, "checkout.session.async_payment_succeeded"), webhook(session, "checkout.session.completed")]);
    assert.deepEqual(results.map((response) => response.status), [200, 200]);
    assert.equal(await balance(), 120);
    assert.equal((await webhook(session, "checkout.session.completed")).status, 200);
    assert.equal(await balance(), 120);
    const anotherSession = { ...session, id: `cs_test_${randomUUID().replaceAll("-", "")}` };
    assert.equal((await webhook(anotherSession, "checkout.session.completed")).status, 200);
    assert.equal(await balance(), 240);
    assert.equal((await request("/api/stripe-credit-purchases/checkout", "POST", "{}", { Authorization: `Bearer ${user}` }, "https://www.nexushxb.com")).status, 503);
    const savedDbUrl = process.env.NETLIFY_DB_URL;
    process.env.NETLIFY_DB_URL = "postgresql://test:fake@remote.example/db";
    assert.equal((await checkout(user)).status, 503);
    process.env.NETLIFY_DB_URL = savedDbUrl;
  } finally {
    await db.delete(watchCreditGrants).where(eq(watchCreditGrants.userId, user));
    const { inArray } = await import("drizzle-orm");
    const purchases = await db.select({ id: stripeCreditPurchases.id }).from(stripeCreditPurchases).where(eq(stripeCreditPurchases.userId, user));
    if (purchases.length) await db.delete(stripeCreditPayments).where(inArray(stripeCreditPayments.purchaseId, purchases.map((purchase) => purchase.id)));
    await db.delete(stripeCreditPurchases).where(eq(stripeCreditPurchases.userId, user));
    globalThis.fetch = originalFetch;
  }
});
