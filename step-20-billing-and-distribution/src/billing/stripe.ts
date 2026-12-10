/**
 * Step 20: the small part of Stripe's API this server uses, with fetch (no SDK).
 *
 * - createCheckoutSession: a subscription Checkout session on Stripe's own page.
 * - verifyStripeSignature: checks the Stripe-Signature header of a webhook
 *   (HMAC-SHA256 over "<timestamp>.<raw body>", with a tolerance on the timestamp).
 *
 * Test mode only: a live key (sk_live_...) is refused, so the bootcamp server can never
 * take real money.
 */
import type { PaidPlanId } from "./plans.js";

const STRIPE_API = "https://api.stripe.com/v1";
/** Stripe's own default tolerance for webhook timestamps. */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export class BillingConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BillingConfigError";
  }
}

interface StripeEnv {
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_PRO?: string;
  STRIPE_PRICE_TEAM?: string;
}

function stripeEnv(env: Env): StripeEnv {
  return env as unknown as StripeEnv;
}

export function stripeSecretKey(env: Env): string {
  const key = stripeEnv(env).STRIPE_SECRET_KEY;
  if (!key) throw new BillingConfigError("Payments are not configured on this server (STRIPE_SECRET_KEY is missing).");
  if (!key.startsWith("sk_test_") && !key.startsWith("rk_test_")) {
    throw new BillingConfigError("This server only runs Stripe in test mode, and the configured key is not a test key.");
  }
  return key;
}

export function priceIdForPlan(env: Env, plan: PaidPlanId): string {
  const e = stripeEnv(env);
  const price = plan === "pro" ? e.STRIPE_PRICE_PRO : e.STRIPE_PRICE_TEAM;
  if (!price) throw new BillingConfigError(`No Stripe price is configured for the ${plan} plan.`);
  return price;
}

/** The plan a Stripe price ID stands for, or null if it is not one of ours. */
export function planForPriceId(env: Env, priceId: string | null | undefined): PaidPlanId | null {
  if (!priceId) return null;
  const e = stripeEnv(env);
  if (e.STRIPE_PRICE_PRO && priceId === e.STRIPE_PRICE_PRO) return "pro";
  if (e.STRIPE_PRICE_TEAM && priceId === e.STRIPE_PRICE_TEAM) return "team";
  return null;
}

async function stripeRequest<T>(env: Env, path: string, form: Record<string, string>, idempotencyKey?: string): Promise<T> {
  const res = await fetch(`${STRIPE_API}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${stripeSecretKey(env)}`,
      "content-type": "application/x-www-form-urlencoded",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body: new URLSearchParams(form).toString(),
  });
  const body = (await res.json()) as T & { error?: { message?: string } };
  if (!res.ok) {
    // Stripe's error message never contains the key; keep only the message.
    throw new Error(`Stripe returned ${res.status}: ${body.error?.message ?? "unknown error"}`);
  }
  return body;
}

export interface CheckoutSession {
  id: string;
  url: string;
  expires_at: number;
}

/**
 * Creates a subscription Checkout session. The company is NOT put in metadata for the
 * webhook to trust: the server records the session ID against the company in Neon, and
 * the webhook looks it up there. client_reference_id is set only to help a human find
 * the session in the Stripe dashboard.
 */
export async function createCheckoutSession(
  env: Env,
  input: { plan: PaidPlanId; orgId: string; customerId: string | null; customerEmail: string | null; baseUrl: string; requestId: string }
): Promise<CheckoutSession> {
  const form: Record<string, string> = {
    mode: "subscription",
    "line_items[0][price]": priceIdForPlan(env, input.plan),
    "line_items[0][quantity]": "1",
    success_url: `${input.baseUrl}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${input.baseUrl}/billing/cancel`,
    client_reference_id: input.orgId,
    allow_promotion_codes: "false",
  };
  if (input.customerId) form.customer = input.customerId;
  else if (input.customerEmail) form.customer_email = input.customerEmail;
  return stripeRequest<CheckoutSession>(env, "/checkout/sessions", form, `checkout-${input.requestId}`);
}

// -----------------------------------------------------------------------------
// Webhook signatures
// -----------------------------------------------------------------------------
const encoder = new TextEncoder();

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export type SignatureCheck = { ok: true } | { ok: false; reason: "missing" | "malformed" | "too_old" | "bad_signature" | "not_configured" };

/**
 * Verifies a Stripe-Signature header: `t=<unix seconds>,v1=<hex hmac>[,v1=...]`.
 * crypto.subtle.verify compares in constant time.
 */
export async function verifyStripeSignature(
  secret: string | undefined,
  rawBody: string,
  header: string | null,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): Promise<SignatureCheck> {
  if (!secret || secret.length < 16) return { ok: false, reason: "not_configured" };
  if (!header) return { ok: false, reason: "missing" };
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [k, v] = part.split("=", 2).map((s) => s?.trim());
    if (k === "t" && v && /^\d+$/.test(v)) timestamp = Number(v);
    if (k === "v1" && v) signatures.push(v);
  }
  if (timestamp === null || signatures.length === 0) return { ok: false, reason: "malformed" };
  if (Math.abs(nowSeconds - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return { ok: false, reason: "too_old" };

  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signed = encoder.encode(`${timestamp}.${rawBody}`);
  for (const sig of signatures) {
    const bytes = hexToBytes(sig);
    if (bytes && (await crypto.subtle.verify("HMAC", key, bytes, signed))) return { ok: true };
  }
  return { ok: false, reason: "bad_signature" };
}

/** Builds a valid Stripe-Signature header (used by tests and the local webhook script). */
export async function signStripePayload(secret: string, rawBody: string, timestamp: number = Math.floor(Date.now() / 1000)): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${rawBody}`)));
  const hex = [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${timestamp},v1=${hex}`;
}

export function webhookSecret(env: Env): string | undefined {
  return stripeEnv(env).STRIPE_WEBHOOK_SECRET;
}
