/**
 * Step 20: POST /billing/webhook, Stripe's webhook.
 *
 * Rules (each one has a test in test/billing.spec.ts):
 * 1. The Stripe-Signature header must verify against STRIPE_WEBHOOK_SECRET, or nothing
 *    is read (400).
 * 2. The company is found from OUR record of the Checkout session or subscription
 *    (billing_routes, read as the stockroom_billing role), never from metadata, client_reference_id or anything else in the
 *    event. A session recorded for company A can only ever change company A's plan.
 * 3. Each event ID is processed once (billing_events has a unique event ID). A
 *    redelivered event changes nothing.
 * 4. An event older than the last change applied (event.created <
 *    company_plans.last_event_created) is recorded and ignored, so a late "active"
 *    never undoes a newer cancellation.
 * 5. The company's row is locked (FOR UPDATE) while an event is applied, so two events
 *    for one company are applied one after the other.
 *
 * After Neon commits, the new plan is pushed to the company's usage Durable Object, so
 * the next tool call sees it at once.
 */
import { billingTransaction, lookupRouteOrg, registerRoute } from "./store.js";
import { isPlanId, type PlanId } from "./plans.js";
import { planForPriceId, verifyStripeSignature, webhookSecret } from "./stripe.js";
import { getCompanyUsage } from "./usage.js";

interface StripeEvent {
  id: string;
  type: string;
  created: number;
  livemode?: boolean;
  data: { object: Record<string, unknown> };
}

export type WebhookOutcome =
  | "applied"
  | "duplicate"
  | "stale"
  | "ignored"
  | "unknown_company"
  | "retry_later";

export interface WebhookResult {
  status: number;
  outcome: WebhookOutcome;
  orgId?: string;
  plan?: PlanId;
  detail?: string;
}

const HANDLED = new Set([
  "checkout.session.completed",
  "checkout.session.expired",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
]);

/** Subscription statuses that keep the paid plan. past_due keeps it while Stripe retries the card. */
const PAID_STATUSES = new Set(["active", "trialing", "past_due"]);

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : typeof v === "object" && v && typeof (v as { id?: unknown }).id === "string" ? (v as { id: string }).id : null;
}

function subscriptionPrice(sub: Record<string, unknown>): string | null {
  const items = sub.items as { data?: Array<{ price?: { id?: string } }> } | undefined;
  return items?.data?.[0]?.price?.id ?? null;
}

function subscriptionPeriodEnd(sub: Record<string, unknown>): number | null {
  if (typeof sub.current_period_end === "number") return sub.current_period_end;
  const items = sub.items as { data?: Array<{ current_period_end?: number }> } | undefined;
  return items?.data?.[0]?.current_period_end ?? null;
}

const lookupOrg = lookupRouteOrg;

function json(result: WebhookResult): Response {
  return new Response(JSON.stringify({ received: true, ...result }), {
    status: result.status,
    headers: { "content-type": "application/json" },
  });
}

export async function handleStripeWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
  // The raw body exactly as sent: the signature covers these bytes.
  const raw = await request.text();
  const check = await verifyStripeSignature(webhookSecret(env), raw, request.headers.get("stripe-signature"));
  if (!check.ok) {
    console.log(JSON.stringify({ event: "billing.webhook.rejected", reason: check.reason }));
    return new Response(JSON.stringify({ error: "invalid_signature", reason: check.reason }), {
      status: check.reason === "not_configured" ? 503 : 400,
      headers: { "content-type": "application/json" },
    });
  }

  let event: StripeEvent;
  try {
    event = JSON.parse(raw) as StripeEvent;
  } catch {
    return new Response(JSON.stringify({ error: "malformed_json" }), { status: 400 });
  }
  if (!event?.id || typeof event.created !== "number" || !event.data?.object) {
    return new Response(JSON.stringify({ error: "malformed_event" }), { status: 400 });
  }
  if (event.livemode === true) {
    // Test mode only: a live event is acknowledged and ignored.
    return json({ status: 200, outcome: "ignored", detail: "live-mode events are ignored" });
  }

  const result = await processStripeEvent(env, event);
  console.log(JSON.stringify({ event: "billing.webhook", type: event.type, eventId: event.id, outcome: result.outcome, orgId: result.orgId ?? null, plan: result.plan ?? null }));
  return json(result);
}

/** Applies one verified event. Exported for tests. */
export async function processStripeEvent(env: Env, event: StripeEvent): Promise<WebhookResult> {
  if (!HANDLED.has(event.type)) return { status: 200, outcome: "ignored", detail: `unhandled type ${event.type}` };
  const obj = event.data.object;

  // ---- 1. Which company? Only from our own records.
  let orgId: string | null;
  if (event.type.startsWith("checkout.session.")) {
    const sessionId = str(obj.id);
    if (!sessionId) return { status: 400, outcome: "ignored", detail: "no session id" };
    orgId = await lookupOrg(env, "checkout", sessionId);
    // We record a session before its URL is ever shown, so an unknown one isn't ours.
    if (!orgId) return { status: 200, outcome: "unknown_company", detail: "session not created by this server" };
  } else {
    const subId = str(obj.id);
    if (!subId) return { status: 400, outcome: "ignored", detail: "no subscription id" };
    orgId = await lookupOrg(env, "subscription", subId);
    if (!orgId) {
      // Ours (one of our prices) but not linked yet: checkout.session.completed has not
      // arrived. Ask Stripe to retry later. Anything else on the account is ignored.
      if (planForPriceId(env, subscriptionPrice(obj))) {
        return { status: 503, outcome: "retry_later", detail: "subscription not linked to a company yet" };
      }
      return { status: 200, outcome: "unknown_company", detail: "subscription not created by this server" };
    }
  }
  const org = orgId;

  // ---- 2. Apply inside one tenant transaction for that company.
  const applied = await billingTransaction(env, org, async (sql) => {
    // Once per event ID, across all companies.
    const inserted = await sql<{ event_id: string }>`
      INSERT INTO billing_events (org_id, event_id, type, event_created, outcome)
      VALUES (${org}, ${event.id}, ${event.type}, ${event.created}, 'processing')
      ON CONFLICT DO NOTHING
      RETURNING event_id
    `;
    if (inserted.length === 0) return { outcome: "duplicate" as const };

    // Lock this company's plan row so its events apply one at a time.
    await sql`INSERT INTO company_plans (org_id) VALUES (${org}) ON CONFLICT (org_id) DO NOTHING`;
    const current = (
      await sql<{ plan: string; last_event_created: string; stripe_subscription_id: string | null }>`
        SELECT plan, last_event_created, stripe_subscription_id FROM company_plans WHERE org_id = ${org} FOR UPDATE
      `
    )[0]!;
    const setOutcome = (o: string) => sql`UPDATE billing_events SET outcome = ${o} WHERE org_id = ${org} AND event_id = ${event.id}`;

    if (event.created < Number(current.last_event_created)) {
      await setOutcome("stale");
      return { outcome: "stale" as const, plan: (isPlanId(current.plan) ? current.plan : "free") as PlanId };
    }

    // ---- checkout.session.expired: just close our record.
    if (event.type === "checkout.session.expired") {
      await sql`UPDATE billing_checkout_sessions SET status = 'expired' WHERE org_id = ${org} AND session_id = ${str(obj.id)} AND status = 'open'`;
      await setOutcome("ignored");
      return { outcome: "ignored" as const };
    }

    // ---- checkout.session.completed: the plan comes from OUR session record.
    if (event.type === "checkout.session.completed") {
      const sessionId = str(obj.id)!;
      const session = (
        await sql<{ plan: string }>`SELECT plan FROM billing_checkout_sessions WHERE org_id = ${org} AND session_id = ${sessionId}`
      )[0];
      const paid = obj.payment_status === "paid" || obj.payment_status === "no_payment_required";
      if (!session || !isPlanId(session.plan) || !paid) {
        await setOutcome("ignored");
        return { outcome: "ignored" as const };
      }
      const subId = str(obj.subscription);
      const customerId = str(obj.customer);
      if (subId) await registerRoute(sql, org, "subscription", subId);
      if (customerId) await registerRoute(sql, org, "customer", customerId);
      await sql`
        UPDATE company_plans SET plan = ${session.plan}, status = 'active',
          stripe_subscription_id = COALESCE(${subId}, stripe_subscription_id),
          stripe_customer_id = COALESCE(${customerId}, stripe_customer_id),
          last_event_created = ${event.created}, last_event_id = ${event.id}, updated_at = NOW()
        WHERE org_id = ${org}
      `;
      await sql`UPDATE billing_checkout_sessions SET status = 'completed', completed_at = NOW() WHERE org_id = ${org} AND session_id = ${sessionId}`;
      await setOutcome("applied");
      return { outcome: "applied" as const, plan: session.plan as PlanId };
    }

    // ---- customer.subscription.*
    const subId = str(obj.id)!;
    if (current.stripe_subscription_id && current.stripe_subscription_id !== subId) {
      // An older subscription of this company (e.g. replaced by an upgrade): it must not
      // change the plan the current subscription pays for.
      await setOutcome("ignored");
      return { outcome: "ignored" as const };
    }
    const status = typeof obj.status === "string" ? obj.status : "canceled";
    const pricePlan = planForPriceId(env, subscriptionPrice(obj));
    const plan: PlanId = event.type === "customer.subscription.deleted" || !PAID_STATUSES.has(status) || !pricePlan ? "free" : pricePlan;
    const periodEnd = subscriptionPeriodEnd(obj);
    await sql`
      UPDATE company_plans SET plan = ${plan},
        status = ${event.type === "customer.subscription.deleted" ? "canceled" : status},
        stripe_subscription_id = ${subId},
        current_period_end = ${periodEnd ? new Date(periodEnd * 1000).toISOString() : null},
        last_event_created = ${event.created}, last_event_id = ${event.id}, updated_at = NOW()
      WHERE org_id = ${org}
    `;
    await setOutcome("applied");
    return { outcome: "applied" as const, plan };
  });

  // ---- 3. Tell the company's usage object at once (a stale cache would keep the old limit).
  if (applied.outcome === "applied" && applied.plan) {
    try {
      await getCompanyUsage(env, { orgId: org }).setPlan(applied.plan, event.created);
    } catch {
      // The cache expires on its own within PLAN_CACHE_TTL_MS; Neon already has the truth.
    }
  }
  return { status: 200, outcome: applied.outcome, orgId: org, ...(applied.plan ? { plan: applied.plan } : {}) };
}
