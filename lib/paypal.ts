// Minimal PayPal Orders v2 client. Credentials come from PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET.
// The environment (live or sandbox) is detected from the credentials unless PAYPAL_ENVIRONMENT is set.

const BASES = {
  live: "https://api-m.paypal.com",
  sandbox: "https://api-m.sandbox.paypal.com",
} as const;

type PayPalEnv = keyof typeof BASES;

export class PayPalError extends Error {
  status: number;
  details?: unknown;
  constructor(message: string, status = 502, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

let cached: { token: string; expiresAt: number; env: PayPalEnv } | null = null;

export function isPayPalConfigured() {
  return Boolean(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET);
}

async function getAccessToken(): Promise<{ token: string; base: string }> {
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return { token: cached.token, base: BASES[cached.env] };
  }
  const id = process.env.PAYPAL_CLIENT_ID;
  const secret = process.env.PAYPAL_CLIENT_SECRET;
  if (!id || !secret) throw new PayPalError("PayPal is not connected yet.", 503);

  const pref = (process.env.PAYPAL_ENVIRONMENT || "").trim().toLowerCase();
  const candidates: PayPalEnv[] = pref === "sandbox" ? ["sandbox"] : pref === "live" ? ["live"] : ["live", "sandbox"];
  const auth = Buffer.from(`${id}:${secret}`).toString("base64");

  for (const env of candidates) {
    const res = await fetch(`${BASES[env]}/v1/oauth2/token`, {
      method: "POST",
      headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: "grant_type=client_credentials",
    });
    if (res.ok) {
      const data = (await res.json()) as { access_token: string; expires_in: number };
      cached = { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000, env };
      return { token: data.access_token, base: BASES[env] };
    }
    if (res.status !== 401) {
      throw new PayPalError(`PayPal authentication failed (${res.status}).`);
    }
  }
  throw new PayPalError("PayPal rejected the configured credentials.", 503);
}

async function call<T>(path: string, init: RequestInit & { requestId?: string } = {}): Promise<{ status: number; data: T }> {
  const { token, base } = await getAccessToken();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Prefer: "return=representation",
  };
  if (init.requestId) headers["PayPal-Request-Id"] = init.requestId;
  const res = await fetch(`${base}${path}`, { ...init, headers });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  return { status: res.status, data: data as T };
}

export type PayPalOrder = {
  id: string;
  status: string;
  links?: { href: string; rel: string }[];
  payer?: { email_address?: string; name?: { given_name?: string; surname?: string } };
  purchase_units?: {
    payee?: { email_address?: string };
    amount?: { currency_code: string; value: string };
    payments?: {
      captures?: { id: string; status: string; amount: { currency_code: string; value: string } }[];
    };
  }[];
};

export async function createOrder(input: {
  reference: string;
  title: string;
  amountCents: number;
  currency: string;
  // Omit to pay the PayPal account that owns the API credentials (the site owner).
  payeeEmail?: string;
  returnUrl: string;
  cancelUrl: string;
}) {
  const { status, data } = await call<PayPalOrder & { message?: string; details?: unknown }>("/v2/checkout/orders", {
    method: "POST",
    body: JSON.stringify({
      intent: "CAPTURE",
      purchase_units: [
        {
          reference_id: input.reference,
          custom_id: input.reference,
          description: input.title.slice(0, 127),
          amount: { currency_code: input.currency, value: (input.amountCents / 100).toFixed(2) },
          ...(input.payeeEmail ? { payee: { email_address: input.payeeEmail } } : {}),
        },
      ],
      payment_source: {
        paypal: {
          experience_context: {
            brand_name: "NEXUS",
            user_action: "PAY_NOW",
            shipping_preference: "NO_SHIPPING",
            return_url: input.returnUrl,
            cancel_url: input.cancelUrl,
          },
        },
      },
    }),
  });
  if (status >= 300) {
    console.error("PayPal create order failed", status, JSON.stringify(data));
    throw new PayPalError("PayPal could not start this checkout.", 502, data);
  }
  const approve = data.links?.find((l) => l.rel === "payer-action" || l.rel === "approve");
  if (!approve) throw new PayPalError("PayPal did not return an approval link.");
  return { id: data.id, approveUrl: approve.href };
}

export async function getOrder(orderId: string) {
  const { status, data } = await call<PayPalOrder>(`/v2/checkout/orders/${encodeURIComponent(orderId)}`, { method: "GET" });
  if (status >= 300) throw new PayPalError("Could not load the PayPal order.", status === 404 ? 404 : 502, data);
  return data;
}

export async function captureOrder(orderId: string): Promise<PayPalOrder> {
  const { status, data } = await call<PayPalOrder & { details?: { issue?: string }[] }>(
    `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
    { method: "POST", body: "{}", requestId: `capture-${orderId}` },
  );
  if (status < 300) return data;
  // Already captured (for example a page refresh) — read the order instead.
  if (data.details?.some((d) => d.issue === "ORDER_ALREADY_CAPTURED")) return getOrder(orderId);
  console.error("PayPal capture failed", status, JSON.stringify(data));
  const notApproved = data.details?.some((d) => d.issue === "ORDER_NOT_APPROVED");
  throw new PayPalError(
    notApproved ? "This payment hasn't been approved in PayPal yet." : "PayPal could not complete this payment.",
    notApproved ? 409 : 502,
    data,
  );
}
