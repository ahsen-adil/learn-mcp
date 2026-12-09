/**
 * Year-end sales reports (step 13): the data side of the generate_sales_report Workflow.
 *
 *   start_sales_report ──> sales_reports row (queued) + Workflow instance (same ID)
 *        Workflow:  verify-starter ─> read-orders-page-1..N ─> compute-totals ─> save-report
 *                   ─> wait-for-approval (step.waitForEvent) ─> publish-report
 *   get_report_status ──> sales_reports row + instance.status()
 *   approve_report    ──> instance.sendEvent("report-approval")
 *
 * Every function here runs inside one tenant transaction from the step 7 router
 * (getTenantDb), so row-level security limits it to the envelope's company. The
 * Workflow never trusts the role captured when it started: each consequential step
 * re-reads membership and role from D1 (resolveTenantMembership).
 *
 * Each step is written to be idempotent, because Workflows retries a failed step and
 * may replay a step whose result was not saved yet:
 * - reads are pure (same cursor in, same page out);
 * - writes set absolute values (never "+= 1") and only move a report forward
 *   (`WHERE status IN (...)`), so running one twice leaves the same row.
 */
import { z } from "zod";
import { getTenantDb } from "./db.js";
import { resolveTenantMembership, resolveTenantTier, type TenantContext, type TenantEnvelope } from "./tenant.js";

export const REPORT_APPROVAL_EVENT = "report-approval";
/** How long a finished report waits for an admin before it expires. */
export const APPROVAL_TIMEOUT = "3 days";
/** Orders read per page step. Each page is one saved Workflow step. */
export const ORDERS_PER_PAGE = 200;
/** 200 pages x 200 orders = 40,000 orders a year, well inside the step limit per instance. */
export const MAX_PAGES = 200;
/** How many products / customers are kept in the saved report (the rest are counted). */
export const MAX_RANKED_ROWS = 100;

export const REPORT_ID_PATTERN = /^rpt_[a-f0-9]{32}$/;

export type ReportStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "published"
  | "rejected"
  | "refused"
  | "expired"
  | "failed";

export const FINAL_STATUSES: ReadonlyArray<ReportStatus> = ["published", "rejected", "refused", "expired", "failed"];

// -----------------------------------------------------------------------------
// Params and events (validated, because they cross a durable boundary)
// -----------------------------------------------------------------------------

export const salesReportParamsSchema = z.object({
  kind: z.literal("sales-report"),
  version: z.literal(1),
  envelope: z.object({
    orgId: z.string().min(1).max(64),
    userId: z.string().min(1).max(128),
    requestId: z.string().min(1).max(64),
  }),
  reportId: z.string().regex(REPORT_ID_PATTERN),
  year: z.number().int().min(2000).max(2100),
});
export type SalesReportParams = z.infer<typeof salesReportParamsSchema>;

export const approvalPayloadSchema = z.object({
  orgId: z.string().min(1),
  reportId: z.string().regex(REPORT_ID_PATTERN),
  approverId: z.string().min(1),
  decision: z.enum(["approve", "reject"]),
  note: z.string().max(500).nullable(),
  requestId: z.string().min(1),
});
export type ApprovalPayload = z.infer<typeof approvalPayloadSchema>;

// -----------------------------------------------------------------------------
// Totals
// -----------------------------------------------------------------------------

export interface Bucket {
  orders: number;
  units: number;
  revenue_cents: number;
}

/** Totals for one page of orders. Small and JSON-safe, because it is saved as a step result. */
export interface PageTotals {
  orders: number;
  units: number;
  revenue_cents: number;
  by_month: Record<string, Bucket>; // "01".."12"
  by_product: Record<string, Bucket & { name: string }>;
  by_customer: Record<string, Bucket & { name: string }>;
}

export interface PageResult {
  page: number;
  totals: PageTotals;
  /** Keyset cursor for the next page, or null when the year is done. */
  next_cursor: { order_date: string; order_id: string } | null;
}

export interface ReportSummary {
  year: number;
  currency_note: string;
  orders: number;
  units: number;
  revenue: number;
  average_order_value: number;
  months: Array<{ month: string; orders: number; units: number; revenue: number }>;
  products: Array<{ product_id: string; name: string; orders: number; units: number; revenue: number }>;
  customers: Array<{ customer_id: string; name: string; orders: number; units: number; revenue: number }>;
  product_count: number;
  customer_count: number;
  best_month: string | null;
}

export function emptyTotals(): PageTotals {
  return { orders: 0, units: 0, revenue_cents: 0, by_month: {}, by_product: {}, by_customer: {} };
}

function addTo(map: Record<string, Bucket & { name?: string }>, key: string, b: Bucket, name?: string): void {
  const cur = map[key] ?? { orders: 0, units: 0, revenue_cents: 0, ...(name !== undefined ? { name } : {}) };
  cur.orders += b.orders;
  cur.units += b.units;
  cur.revenue_cents += b.revenue_cents;
  map[key] = cur;
}

/** Adds page totals together. Pure, so the compute step gives the same answer every time. */
export function mergeTotals(pages: PageTotals[]): PageTotals {
  const out = emptyTotals();
  for (const p of pages) {
    out.orders += p.orders;
    out.units += p.units;
    out.revenue_cents += p.revenue_cents;
    for (const [k, b] of Object.entries(p.by_month)) addTo(out.by_month, k, b);
    for (const [k, b] of Object.entries(p.by_product)) addTo(out.by_product, k, b, b.name);
    for (const [k, b] of Object.entries(p.by_customer)) addTo(out.by_customer, k, b, b.name);
  }
  return out;
}

const money = (cents: number) => Math.round(cents) / 100;

function ranked<T extends Bucket & { name: string }>(map: Record<string, T>, idKey: "product_id" | "customer_id") {
  return Object.entries(map)
    .sort(([ka, a], [kb, b]) => b.revenue_cents - a.revenue_cents || ka.localeCompare(kb))
    .slice(0, MAX_RANKED_ROWS)
    .map(([id, b]) => ({ [idKey]: id, name: b.name, orders: b.orders, units: b.units, revenue: money(b.revenue_cents) }));
}

/** Turns merged totals into the report that is saved and shown. */
export function buildSummary(year: number, t: PageTotals): ReportSummary {
  const months = Array.from({ length: 12 }, (_, i) => {
    const m = String(i + 1).padStart(2, "0");
    const b = t.by_month[m] ?? { orders: 0, units: 0, revenue_cents: 0 };
    return { month: `${year}-${m}`, orders: b.orders, units: b.units, revenue: money(b.revenue_cents) };
  });
  const best = months.reduce<(typeof months)[number] | null>((acc, m) => (m.revenue > 0 && (!acc || m.revenue > acc.revenue) ? m : acc), null);
  return {
    year,
    currency_note: "Amounts are in the catalog currency, from order line totals.",
    orders: t.orders,
    units: t.units,
    revenue: money(t.revenue_cents),
    average_order_value: t.orders ? money(t.revenue_cents / t.orders) : 0,
    months,
    products: ranked(t.by_product, "product_id") as ReportSummary["products"],
    customers: ranked(t.by_customer, "customer_id") as ReportSummary["customers"],
    product_count: Object.keys(t.by_product).length,
    customer_count: Object.keys(t.by_customer).length,
    best_month: best?.month ?? null,
  };
}

// -----------------------------------------------------------------------------
// Authority at run time
// -----------------------------------------------------------------------------

/**
 * Re-reads the envelope's user in D1 right now. Returns their current tenant context,
 * or null if they are no longer a member of the company.
 */
export async function currentMember(env: Env, envelope: TenantEnvelope): Promise<TenantContext | null> {
  return await resolveTenantMembership(env.DB, envelope.userId, envelope.orgId);
}

// -----------------------------------------------------------------------------
// Database operations (one tenant transaction each)
// -----------------------------------------------------------------------------

export interface ReportRow {
  report_id: string;
  created_by: string;
  report_year: number;
  status: ReportStatus;
  current_step: string;
  pages_read: number;
  orders_read: number;
  summary: ReportSummary | null;
  decided_by: string | null;
  decided_at: string | null;
  published_at: string | null;
  status_reason: string | null;
  created_at: string;
  finished_at: string | null;
}

const REPORT_COLUMNS = `report_id, created_by, report_year, status, current_step, pages_read, orders_read, summary,
  decided_by, decided_at::text AS decided_at, published_at::text AS published_at, status_reason,
  created_at::text AS created_at, finished_at::text AS finished_at`;

export function newReportId(): string {
  return `rpt_${crypto.randomUUID().replace(/-/g, "")}`;
}

/** Records a new report for the signed-in user (called by start_sales_report). */
export async function insertReport(env: Env, tenant: TenantContext, envelope: TenantEnvelope, reportId: string, year: number): Promise<void> {
  const db = await getTenantDb(env, tenant);
  await db.transaction(async (sql) => {
    await sql`
      INSERT INTO sales_reports (org_id, report_id, created_by, request_id, report_year)
      VALUES (${envelope.orgId}, ${reportId}, ${envelope.userId}, ${envelope.requestId}, ${year})
    `;
  });
}

/** Reads one report of the caller's company. RLS returns nothing for another company's ID. */
export async function getReport(env: Env, tenant: Pick<TenantContext, "orgId" | "tier">, reportId: string): Promise<ReportRow | null> {
  const db = await getTenantDb(env, tenant);
  return await db.transaction(async (sql) => {
    const rows = await sql.query<ReportRow>(
      `SELECT ${REPORT_COLUMNS} FROM sales_reports WHERE org_id = $1 AND report_id = $2`,
      [tenant.orgId, reportId]
    );
    return rows[0] ?? null;
  });
}

export async function listRecentReports(env: Env, tenant: TenantContext, limit = 5): Promise<ReportRow[]> {
  const db = await getTenantDb(env, tenant);
  return await db.transaction(async (sql) =>
    sql.query<ReportRow>(
      `SELECT ${REPORT_COLUMNS} FROM sales_reports WHERE org_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [tenant.orgId, limit]
    )
  );
}

/**
 * Moves a report that is not finished yet to a new status. Absolute values only, and
 * never out of a final status, so running it twice is the same as running it once.
 */
export async function setReportState(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "tier">,
  reportId: string,
  update: {
    status?: ReportStatus;
    current_step: string;
    reason?: string | null;
    pages_read?: number;
    orders_read?: number;
    decided_by?: string | null;
  },
  allowedFrom: ReadonlyArray<ReportStatus> = ["queued", "running", "awaiting_approval"]
): Promise<boolean> {
  const db = await getTenantDb(env, tenant);
  return await db.transaction(async (sql) => {
    const finished = update.status && FINAL_STATUSES.includes(update.status);
    const rows = await sql.query<{ report_id: string }>(
      `UPDATE sales_reports SET
         status = COALESCE($3::text, status),
         current_step = $4::text,
         status_reason = COALESCE($5::text, status_reason),
         pages_read = COALESCE($6::int, pages_read),
         orders_read = COALESCE($7::int, orders_read),
         decided_by = COALESCE($8::text, decided_by),
         decided_at = CASE WHEN $8::text IS NOT NULL THEN COALESCE(decided_at, NOW()) ELSE decided_at END,
         finished_at = CASE WHEN $9::boolean THEN COALESCE(finished_at, NOW()) ELSE finished_at END,
         updated_at = NOW()
       WHERE org_id = $1 AND report_id = $2 AND status = ANY($10::text[])
       RETURNING report_id`,
      [
        tenant.orgId,
        reportId,
        update.status ?? null,
        update.current_step,
        update.reason ?? null,
        update.pages_read ?? null,
        update.orders_read ?? null,
        update.decided_by ?? null,
        Boolean(finished),
        allowedFrom as string[],
      ]
    );
    return rows.length > 0;
  });
}

/**
 * Reads one page of the year's orders (keyset pagination on order_date, order_id) and
 * returns that page's totals. Pure read plus an absolute progress update, so a retry
 * with the same cursor gives the same page.
 */
export async function readOrdersPage(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "tier">,
  reportId: string,
  year: number,
  page: number,
  cursor: PageResult["next_cursor"],
  ordersBefore: number
): Promise<PageResult> {
  const db = await getTenantDb(env, tenant);
  return await db.transaction(async (sql) => {
    const from = `${year}-01-01`;
    const to = `${year + 1}-01-01`;
    const orders = await sql.query<{ order_id: string; order_date: string; customer_id: string; customer_name: string }>(
      `SELECT o.order_id, o.order_date::text AS order_date, o.customer_id, c.name AS customer_name
         FROM orders o
         JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
        WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date
          AND ($4::date IS NULL OR (o.order_date, o.order_id) > ($4::date, $5::text))
        ORDER BY o.order_date, o.order_id
        LIMIT $6`,
      [tenant.orgId, from, to, cursor?.order_date ?? null, cursor?.order_id ?? "", ORDERS_PER_PAGE]
    );

    const totals = emptyTotals();
    if (orders.length > 0) {
      const lines = await sql.query<{ order_id: string; product_id: string; product_name: string; quantity: number; cents: string }>(
        `SELECT oi.order_id, oi.product_id, p.name AS product_name, oi.quantity,
                ROUND(oi.line_total * 100)::bigint::text AS cents
           FROM order_items oi
           JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
          WHERE oi.org_id = $1 AND oi.order_id = ANY($2::text[])`,
        [tenant.orgId, orders.map((o) => o.order_id)]
      );
      const byOrder = new Map<string, typeof lines>();
      for (const l of lines) {
        const list = byOrder.get(l.order_id) ?? [];
        list.push(l);
        byOrder.set(l.order_id, list);
      }
      for (const o of orders) {
        const ol = byOrder.get(o.order_id) ?? [];
        const units = ol.reduce((s, l) => s + Number(l.quantity), 0);
        const cents = ol.reduce((s, l) => s + Number(l.cents), 0);
        const b = { orders: 1, units, revenue_cents: cents };
        totals.orders += 1;
        totals.units += units;
        totals.revenue_cents += cents;
        addTo(totals.by_month, o.order_date.slice(5, 7), b);
        addTo(totals.by_customer, o.customer_id, b, o.customer_name);
        // A product counts an order once, however many lines of it the order has.
        const perProduct = new Map<string, { name: string; units: number; cents: number }>();
        for (const l of ol) {
          const cur = perProduct.get(l.product_id) ?? { name: l.product_name, units: 0, cents: 0 };
          cur.units += Number(l.quantity);
          cur.cents += Number(l.cents);
          perProduct.set(l.product_id, cur);
        }
        for (const [pid, v] of perProduct) {
          addTo(totals.by_product, pid, { orders: 1, units: v.units, revenue_cents: v.cents }, v.name);
        }
      }
    }

    // Progress for get_report_status: absolute values, so a retried page writes the same numbers.
    await sql.query(
      `UPDATE sales_reports SET current_step = $3, pages_read = $4, orders_read = $5, updated_at = NOW()
        WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
      [tenant.orgId, reportId, `read-orders-page-${page}`, page, ordersBefore + orders.length]
    );

    const last = orders[orders.length - 1];
    return {
      page,
      totals,
      next_cursor: orders.length === ORDERS_PER_PAGE && last ? { order_date: last.order_date, order_id: last.order_id } : null,
    };
  });
}

/** Saves the finished summary and moves the report to awaiting_approval. Upsert-style, so a retry is safe. */
export async function saveReport(env: Env, tenant: Pick<TenantContext, "orgId" | "tier">, reportId: string, summary: ReportSummary): Promise<boolean> {
  const db = await getTenantDb(env, tenant);
  return await db.transaction(async (sql) => {
    const rows = await sql.query<{ report_id: string }>(
      `UPDATE sales_reports
          SET summary = $3::jsonb, status = 'awaiting_approval', current_step = 'wait-for-approval',
              orders_read = $4, updated_at = NOW()
        WHERE org_id = $1 AND report_id = $2 AND status IN ('running', 'awaiting_approval')
        RETURNING report_id`,
      [tenant.orgId, reportId, JSON.stringify(summary), summary.orders]
    );
    return rows.length > 0;
  });
}

export type PublishOutcome =
  | { status: "published"; approver: string }
  | { status: "rejected"; approver: string }
  | { status: "refused"; reason: string };

/**
 * The publish step. Right before publishing it re-checks, in D1, that the approver is
 * still an admin of the company and that the report's starter is still a member. If
 * either right is gone the report is refused with a clear reason and nothing is published.
 */
export async function publishReport(env: Env, params: SalesReportParams, approval: ApprovalPayload): Promise<PublishOutcome> {
  const { envelope, reportId } = params;

  // The event must be for this company's run. approve_report only sends events for
  // reports it found under the caller's company, so this is defence in depth.
  if (approval.orgId !== envelope.orgId || approval.reportId !== reportId) {
    return await refuse(env, params, "The approval was for a different company or report, so it was ignored and the report was not published.");
  }

  const approver = await resolveTenantMembership(env.DB, approval.approverId, envelope.orgId);
  if (!approver || approver.role !== "admin") {
    return await refuse(
      env,
      params,
      `The approver (${approval.approverId}) is no longer an admin of this company, so the report was not published. An admin can start a new report.`
    );
  }
  const starter = await currentMember(env, envelope);
  if (!starter) {
    return await refuse(
      env,
      params,
      `The user who started this report (${envelope.userId}) is no longer a member of this company, so the report was not published.`
    );
  }

  if (approval.decision === "reject") {
    await setReportState(env, approver, reportId, {
      status: "rejected",
      current_step: "done",
      decided_by: approval.approverId,
      reason: approval.note ? `Rejected by an admin: ${approval.note}` : "Rejected by an admin.",
    }, ["awaiting_approval"]);
    return { status: "rejected", approver: approval.approverId };
  }

  const db = await getTenantDb(env, approver);
  await db.transaction(async (sql) => {
    await sql.query(
      `UPDATE sales_reports
          SET status = 'published', current_step = 'done', decided_by = $3,
              decided_at = COALESCE(decided_at, NOW()), published_at = COALESCE(published_at, NOW()),
              finished_at = COALESCE(finished_at, NOW()), status_reason = $4, updated_at = NOW()
        WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`,
      [envelope.orgId, reportId, approval.approverId, approval.note ? `Approved: ${approval.note}` : null]
    );
  });
  return { status: "published", approver: approval.approverId };
}

async function refuse(env: Env, params: SalesReportParams, reason: string): Promise<PublishOutcome> {
  // Use the company's tier for routing even if the users involved are gone.
  const tier = await resolveTenantTier(env.DB, params.envelope.orgId);
  await setReportState(env, { orgId: params.envelope.orgId, tier }, params.reportId, {
    status: "refused",
    current_step: "done",
    reason,
  });
  return { status: "refused", reason };
}

/** Marks a report refused/expired/failed from the Workflow when no user context is available. */
export async function finishReportForOrg(
  env: Env,
  params: SalesReportParams,
  status: Extract<ReportStatus, "refused" | "expired" | "failed">,
  reason: string
): Promise<void> {
  const tier = await resolveTenantTier(env.DB, params.envelope.orgId);
  await setReportState(env, { orgId: params.envelope.orgId, tier }, params.reportId, { status, current_step: "done", reason });
}
