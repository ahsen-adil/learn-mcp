/**
 * Step 20: starting a Stripe Checkout for a company, shared by the upgrade_plan tool and
 * the /billing/upgrade link.
 *
 * - Only an owner or admin may start one (the role is read fresh from D1 by the caller).
 * - The session is created on the server, for the signed-in company only, and recorded
 *   against that company in Neon BEFORE its URL is shown to anyone.
 */
import { PLAN_RANK, type PaidPlanId } from "./plans.js";
import { readCompanyPlan, recordCheckoutSession } from "./store.js";
import { createCheckoutSession } from "./stripe.js";
import type { TenantContext } from "../tenant.js";

export class CheckoutRefused extends Error {
  constructor(
    public readonly code: "FORBIDDEN" | "ALREADY_ON_PLAN",
    message: string
  ) {
    super(message);
    this.name = "CheckoutRefused";
  }
}

export interface StartedCheckout {
  sessionId: string;
  url: string;
  expiresAt: string;
  plan: PaidPlanId;
}

export async function startCheckout(env: Env, tenant: TenantContext, plan: PaidPlanId): Promise<StartedCheckout> {
  if (tenant.role !== "admin") {
    throw new CheckoutRefused("FORBIDDEN", "Only an owner or admin of the company can change its plan. Ask one of them to upgrade.");
  }
  const current = await readCompanyPlan(env, tenant.orgId);
  if (PLAN_RANK[current.plan] >= PLAN_RANK[plan]) {
    throw new CheckoutRefused("ALREADY_ON_PLAN", `The company is already on the ${current.plan} plan, which includes everything in ${plan}.`);
  }
  const email = await env.DB.prepare(`SELECT email FROM "user" WHERE id = ?`).bind(tenant.userId).first<{ email: string }>();
  const session = await createCheckoutSession(env, {
    plan,
    orgId: tenant.orgId,
    customerId: current.stripe_customer_id,
    customerEmail: email?.email ?? null,
    baseUrl: (env.BETTER_AUTH_URL || "http://localhost:8787").replace(/\/$/, ""),
    requestId: crypto.randomUUID(),
  });
  await recordCheckoutSession(env, tenant.orgId, session.id, plan, tenant.userId);
  console.log(JSON.stringify({ event: "billing.checkout.created", orgId: tenant.orgId, userId: tenant.userId, plan, sessionId: session.id }));
  return { sessionId: session.id, url: session.url, expiresAt: new Date(session.expires_at * 1000).toISOString(), plan };
}
