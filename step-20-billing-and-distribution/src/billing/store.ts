/**
 * Step 20: billing records in Neon (the source of truth for a company's plan).
 *
 * Billing always lives in the shared (platform) database, for every company, so the
 * Stripe webhook has one place to look a company up. Every query still runs in a
 * tenant transaction (forTenant: SET LOCAL ROLE stockroom_app + app.tenant_id), so
 * row-level security limits it to one company.
 */
import { Client } from "pg";
import { forTenant, type TenantTxn } from "../db.js";
import { isPlanId, PLAN_RANK, type PaidPlanId, type PlanId } from "./plans.js";

export interface CompanyPlanRow {
  plan: PlanId;
  status: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  current_period_end: string | null;
  last_event_created: number;
}

/** The platform database: the shared one, whatever the company's tier. */
function platformDatabaseUrl(env: Env): string {
  const url = env.HYPERDRIVE?.connectionString || env.DATABASE_URL;
  if (!url) throw new Error("The platform database is not configured (HYPERDRIVE or DATABASE_URL).");
  return url;
}

export function billingTransaction<T>(env: Env, orgId: string, fn: (sql: TenantTxn) => Promise<T>): Promise<T> {
  return forTenant({ orgId, databaseUrl: platformDatabaseUrl(env) }, fn);
}

/**
 * The plan a company has when it has no company_plans row: free. Only in local
 * development (ENVIRONMENT=development) may TEST_DEFAULT_PLAN change it, so the earlier
 * steps' tests, which create many fresh companies, are not stopped by the free limit.
 * Staging and production never read it.
 */
export function defaultPlan(env: Env): PlanId {
  const e = env as unknown as { ENVIRONMENT?: string; TEST_DEFAULT_PLAN?: string };
  if (e.ENVIRONMENT === "development" && isPlanId(e.TEST_DEFAULT_PLAN)) return e.TEST_DEFAULT_PLAN;
  return "free";
}

export async function readCompanyPlan(env: Env, orgId: string): Promise<CompanyPlanRow> {
  const rows = await billingTransaction(env, orgId, (sql) =>
    sql<CompanyPlanRow>`
      SELECT plan, status, stripe_customer_id, stripe_subscription_id,
             current_period_end::text AS current_period_end, last_event_created
      FROM company_plans WHERE org_id = ${orgId}
    `
  );
  const row = rows[0];
  if (!row) {
    return {
      plan: defaultPlan(env),
      status: "active",
      stripe_customer_id: null,
      stripe_subscription_id: null,
      current_period_end: null,
      last_event_created: 0,
    };
  }
  return { ...row, plan: isPlanId(row.plan) ? row.plan : "free", last_event_created: Number(row.last_event_created) };
}

/**
 * Authority at run time for background work: a report or import started on a paid plan
 * stops at its next check if the company no longer has that plan (or a higher one).
 * Work started on the free plan is never stopped by billing.
 */
export async function planStillCovers(env: Env, orgId: string, startedOnPlan: PlanId | undefined): Promise<{ ok: boolean; current: PlanId }> {
  const current = (await readCompanyPlan(env, orgId)).plan;
  if (!startedOnPlan) return { ok: true, current };
  return { ok: PLAN_RANK[current] >= PLAN_RANK[startedOnPlan], current };
}

export function planEndedReason(startedOnPlan: PlanId, current: PlanId): string {
  return `The company's ${startedOnPlan} plan ended (it is now on ${current}) before this job finished, so the remaining work was stopped. Upgrade again with upgrade_plan, then start it again.`;
}

/**
 * Records a Checkout session against the company that asked for it, and registers the
 * session ID as a route so the webhook can find this company later.
 */
export async function recordCheckoutSession(
  env: Env,
  orgId: string,
  sessionId: string,
  plan: PaidPlanId,
  requestedBy: string
): Promise<void> {
  await billingTransaction(env, orgId, async (sql) => {
    await sql`
      INSERT INTO billing_checkout_sessions (org_id, session_id, plan, requested_by)
      VALUES (${orgId}, ${sessionId}, ${plan}, ${requestedBy})
      ON CONFLICT (org_id, session_id) DO NOTHING
    `;
    await registerRoute(sql, orgId, "checkout", sessionId);
  });
}

export type RouteKind = "checkout" | "subscription" | "customer";

/**
 * Records "this Stripe ID belongs to this company", inside the company's own tenant
 * transaction (row-level security's WITH CHECK only allows its own org_id). A route that
 * already exists for another company is invisible here and is never moved: that is an error.
 */
export async function registerRoute(sql: TenantTxn, orgId: string, kind: RouteKind, externalId: string): Promise<void> {
  await sql`
    INSERT INTO billing_routes (kind, external_id, org_id) VALUES (${kind}, ${externalId}, ${orgId})
    ON CONFLICT (kind, external_id) DO NOTHING
  `;
  const mine = await sql`SELECT 1 FROM billing_routes WHERE kind = ${kind} AND external_id = ${externalId}`;
  if (mine.length === 0) throw new Error(`This Stripe ${kind} ID is already recorded for another company.`);
}

/**
 * The webhook's lookup: which company does this Stripe ID belong to? It runs as the
 * stockroom_billing role, which can read billing_routes and nothing else (no business
 * table, no BYPASSRLS), because a webhook has no tenant yet.
 */
export async function lookupRouteOrg(env: Env, kind: RouteKind, externalId: string): Promise<string | null> {
  const client = new Client({ connectionString: platformDatabaseUrl(env) });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE stockroom_billing");
    const res = await client.query<{ org_id: string }>("SELECT org_id FROM billing_routes WHERE kind = $1 AND external_id = $2", [kind, externalId]);
    await client.query("COMMIT");
    return res.rows[0]?.org_id ?? null;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.on("error", () => {});
    await client.end().catch(() => {});
  }
}

export interface RecentCheckout {
  session_id: string;
  plan: string;
  status: string;
  created_at: string;
}

export async function listRecentCheckouts(env: Env, orgId: string, limit = 3): Promise<RecentCheckout[]> {
  return billingTransaction(env, orgId, (sql) =>
    sql<RecentCheckout>`
      SELECT session_id, plan, status, created_at::text AS created_at
      FROM billing_checkout_sessions WHERE org_id = ${orgId}
      ORDER BY created_at DESC LIMIT ${limit}
    `
  );
}
