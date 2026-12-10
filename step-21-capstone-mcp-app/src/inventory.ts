/**
 * Stockroom Inventory: the business logic and SQL, one function per job.
 *
 * Every function takes a tenant-scoped transaction (`sql` from getTenantDb), so
 * row-level security limits it to the caller's company. Queries still say
 * `org_id = current_setting('app.tenant_id', true)` nowhere: they rely on the policy,
 * and the cross-tenant tests prove it. Inserts pass the verified org_id, and the
 * policy's WITH CHECK refuses any other value.
 */
import type { TenantTxn } from "./db.js";
import type { TenantContext } from "./tenant.js";
import type { CompanySettings } from "./settings.js";
import { InventoryError } from "./results.js";

export type StockStatus = "ok" | "low" | "out";

export interface StockRow {
  sku: string;
  name: string;
  category: string;
  unit: string;
  unit_cost: number;
  on_hand: number;
  on_order: number;
  reorder_point: number;
  reorder_qty: number;
  supplier_id: string | null;
  supplier_name: string | null;
  status: StockStatus;
  stock_value: number;
}

export interface PoLine {
  line_no: number;
  sku: string;
  name: string;
  quantity: number;
  unit_cost: number;
  line_total: number;
}

export interface PurchaseOrder {
  po_id: string;
  supplier_id: string;
  supplier_name: string;
  supplier_email: string | null;
  payment_terms: string;
  lead_time_days: number;
  status: "pending_approval" | "approved" | "received" | "cancelled";
  note: string;
  created_by: string;
  created_at: string;
  approved_by: string | null;
  approved_at: string | null;
  received_at: string | null;
  cancelled_at: string | null;
  expected_by: string | null;
  total: number;
  lines: PoLine[];
}

export const MOVEMENT_REASONS = ["receipt", "sale", "adjustment", "count", "return", "damage"] as const;
export type MovementReason = (typeof MOVEMENT_REASONS)[number];

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const iso = (v: unknown): string | null => (v === null || v === undefined ? null : new Date(v as string).toISOString());

export function statusOf(onHand: number, reorderPoint: number): StockStatus {
  if (onHand <= 0) return "out";
  if (onHand <= reorderPoint) return "low";
  return "ok";
}

/** Quantity already ordered (pending approval or approved, not yet received), per SKU. */
const ON_ORDER_CTE = `
  on_order AS (
    SELECT l.sku, sum(l.quantity)::int AS qty
    FROM purchase_order_lines l
    JOIN purchase_orders po ON po.org_id = l.org_id AND po.po_id = l.po_id
    WHERE po.status IN ('pending_approval', 'approved')
    GROUP BY l.sku
  )`;

function toStockRow(r: Record<string, unknown>): StockRow {
  const onHand = num(r.on_hand);
  const reorderPoint = num(r.reorder_point);
  const unitCost = num(r.unit_cost);
  return {
    sku: String(r.sku),
    name: String(r.name),
    category: String(r.category),
    unit: String(r.unit),
    unit_cost: unitCost,
    on_hand: onHand,
    on_order: num(r.on_order),
    reorder_point: reorderPoint,
    reorder_qty: num(r.reorder_qty),
    supplier_id: r.supplier_id === null ? null : String(r.supplier_id),
    supplier_name: r.supplier_name === null || r.supplier_name === undefined ? null : String(r.supplier_name),
    status: statusOf(onHand, reorderPoint),
    stock_value: Math.round(Math.max(onHand, 0) * unitCost * 100) / 100,
  };
}

export interface StockQuery {
  search?: string;
  category?: string;
  supplier_id?: string;
  status?: "all" | "low" | "out" | "needs_reorder";
  limit: number;
  offset: number;
}

export async function listStock(
  sql: TenantTxn,
  q: StockQuery
): Promise<{ rows: StockRow[]; total: number; counts: { all: number; low: number; out: number }; categories: string[] }> {
  const params: unknown[] = [];
  const where: string[] = ["s.active"];
  if (q.search) {
    params.push(`%${q.search.replace(/[%_\\]/g, "\\$&")}%`);
    where.push(`(s.name ILIKE $${params.length} OR s.sku ILIKE $${params.length})`);
  }
  if (q.category) {
    params.push(q.category);
    where.push(`s.category = $${params.length}`);
  }
  if (q.supplier_id) {
    params.push(q.supplier_id);
    where.push(`s.supplier_id = $${params.length}`);
  }
  if (q.status === "out") where.push("s.on_hand <= 0");
  if (q.status === "low") where.push("s.on_hand <= s.reorder_point");
  if (q.status === "needs_reorder") where.push("s.on_hand + COALESCE(o.qty, 0) <= s.reorder_point");

  const base = `
    WITH ${ON_ORDER_CTE}
    SELECT s.*, COALESCE(o.qty, 0) AS on_order, sup.name AS supplier_name
    FROM stock_levels s
    LEFT JOIN on_order o ON o.sku = s.sku
    LEFT JOIN suppliers sup ON sup.org_id = s.org_id AND sup.supplier_id = s.supplier_id
    WHERE ${where.join(" AND ")}`;

  const rows = await sql.query(
    `${base} ORDER BY (s.on_hand <= s.reorder_point) DESC, s.on_hand - s.reorder_point ASC, s.name
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, q.limit, q.offset]
  );
  const totalRows = await sql.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${base}) t`, params);
  const countRows = await sql.query<{ all: number; low: number; out: number }>(
    `SELECT count(*)::int AS all,
            count(*) FILTER (WHERE on_hand <= reorder_point AND on_hand > 0)::int AS low,
            count(*) FILTER (WHERE on_hand <= 0)::int AS out
     FROM stock_levels WHERE active`
  );
  const cats = await sql.query<{ category: string }>(
    `SELECT DISTINCT category FROM products WHERE active ORDER BY category`
  );
  return {
    rows: rows.map(toStockRow),
    total: totalRows[0]?.n ?? 0,
    counts: countRows[0] ?? { all: 0, low: 0, out: 0 },
    categories: cats.map((c) => c.category),
  };
}

export async function getProduct(
  sql: TenantTxn,
  sku: string
): Promise<{ product: StockRow; movements: Record<string, unknown>[] } | null> {
  const rows = await sql.query(
    `WITH ${ON_ORDER_CTE}
     SELECT s.*, COALESCE(o.qty, 0) AS on_order, sup.name AS supplier_name
     FROM stock_levels s
     LEFT JOIN on_order o ON o.sku = s.sku
     LEFT JOIN suppliers sup ON sup.org_id = s.org_id AND sup.supplier_id = s.supplier_id
     WHERE s.sku = $1`,
    [sku]
  );
  if (!rows[0]) return null;
  const movements = await sql`
    SELECT movement_id::text AS movement_id, quantity_change, reason, po_id, note, created_at
    FROM stock_movements WHERE sku = ${sku} ORDER BY created_at DESC, movement_id DESC LIMIT 10`;
  return {
    product: toStockRow(rows[0]),
    movements: movements.map((m) => ({ ...m, created_at: iso(m.created_at) })),
  };
}

export interface ReorderSuggestion {
  supplier_id: string;
  supplier_name: string;
  lead_time_days: number;
  min_order_value: number;
  lines: { sku: string; name: string; on_hand: number; on_order: number; reorder_point: number; suggested_qty: number; unit_cost: number; line_total: number }[];
  total: number;
  below_minimum: boolean;
}

/**
 * Products at or below their reorder point (counting what is already on order), with a
 * suggested quantity: the reorder quantity, raised if needed so stock ends above the point.
 */
export async function suggestReorders(sql: TenantTxn, supplierId?: string): Promise<ReorderSuggestion[]> {
  const rows = await sql.query(
    `WITH ${ON_ORDER_CTE}
     SELECT s.sku, s.name, s.on_hand, COALESCE(o.qty, 0) AS on_order, s.reorder_point, s.reorder_qty, s.unit_cost,
            s.supplier_id, sup.name AS supplier_name, sup.lead_time_days, sup.min_order_value
     FROM stock_levels s
     LEFT JOIN on_order o ON o.sku = s.sku
     JOIN suppliers sup ON sup.org_id = s.org_id AND sup.supplier_id = s.supplier_id
     WHERE s.active AND s.on_hand + COALESCE(o.qty, 0) <= s.reorder_point
       AND ($1::text IS NULL OR s.supplier_id = $1)
     ORDER BY sup.name, s.on_hand - s.reorder_point, s.name`,
    [supplierId ?? null]
  );
  const bySupplier = new Map<string, ReorderSuggestion>();
  for (const r of rows) {
    const supplier = String(r.supplier_id);
    let group = bySupplier.get(supplier);
    if (!group) {
      group = {
        supplier_id: supplier,
        supplier_name: String(r.supplier_name),
        lead_time_days: num(r.lead_time_days),
        min_order_value: num(r.min_order_value),
        lines: [],
        total: 0,
        below_minimum: false,
      };
      bySupplier.set(supplier, group);
    }
    const available = num(r.on_hand) + num(r.on_order);
    const suggested = Math.max(num(r.reorder_qty), num(r.reorder_point) + 1 - available);
    const unitCost = num(r.unit_cost);
    const lineTotal = Math.round(suggested * unitCost * 100) / 100;
    group.lines.push({
      sku: String(r.sku),
      name: String(r.name),
      on_hand: num(r.on_hand),
      on_order: num(r.on_order),
      reorder_point: num(r.reorder_point),
      suggested_qty: suggested,
      unit_cost: unitCost,
      line_total: lineTotal,
    });
    group.total = Math.round((group.total + lineTotal) * 100) / 100;
  }
  for (const g of bySupplier.values()) g.below_minimum = g.total < g.min_order_value;
  return [...bySupplier.values()];
}

// -----------------------------------------------------------------------------
// Stock movements
// -----------------------------------------------------------------------------

export interface MovementInput {
  sku: string;
  reason: MovementReason;
  /** receipt, sale, return, damage: a positive amount. adjustment: signed. count: the counted total. */
  quantity: number;
  note?: string;
}

export async function recordMovement(
  sql: TenantTxn,
  tenant: TenantContext,
  input: MovementInput
): Promise<{ sku: string; name: string; before: number; change: number; after: number; reorder_point: number; status: StockStatus }> {
  // Lock the product row, so two parallel sales of the last unit can't both succeed.
  const product = (
    await sql<{ name: string; reorder_point: number; active: boolean }>`
      SELECT name, reorder_point, active FROM products WHERE sku = ${input.sku} FOR UPDATE`
  )[0];
  if (!product) {
    throw new InventoryError("PRODUCT_NOT_FOUND", 404, `No product with SKU ${input.sku} in your company. Use show_stock_levels to find the SKU.`);
  }
  const before = num(
    (await sql<{ on_hand: number }>`SELECT on_hand FROM stock_levels WHERE sku = ${input.sku}`)[0]?.on_hand
  );

  let change: number;
  switch (input.reason) {
    case "receipt":
    case "return":
      change = Math.abs(input.quantity);
      break;
    case "sale":
    case "damage":
      change = -Math.abs(input.quantity);
      break;
    case "adjustment":
      change = input.quantity;
      break;
    case "count":
      if (input.quantity < 0) throw new InventoryError("INVALID_COUNT", 400, "A stock count can't be negative.");
      change = input.quantity - before;
      break;
  }
  if (change === 0 && input.reason !== "count") {
    throw new InventoryError("INVALID_QUANTITY", 400, "The quantity must not be zero.");
  }
  if (before + change < 0 && (input.reason === "sale" || input.reason === "damage" || input.reason === "adjustment")) {
    throw new InventoryError(
      "INSUFFICIENT_STOCK",
      409,
      `Only ${before} of ${input.sku} on hand, so ${Math.abs(change)} can't be taken out. Record a stock count first if the shelf has more.`,
      { on_hand: before }
    );
  }
  const note = input.reason === "count" ? `Counted ${input.quantity}${input.note ? `. ${input.note}` : ""}` : (input.note ?? "");
  await sql`
    INSERT INTO stock_movements (org_id, sku, quantity_change, reason, note, created_by)
    VALUES (${tenant.orgId}, ${input.sku}, ${change}, ${input.reason}, ${note.slice(0, 500)}, ${tenant.userId})`;
  const after = before + change;
  return { sku: input.sku, name: product.name, before, change, after, reorder_point: num(product.reorder_point), status: statusOf(after, num(product.reorder_point)) };
}

// -----------------------------------------------------------------------------
// Purchase orders
// -----------------------------------------------------------------------------

const PO_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function newPoId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `PO-${Array.from(bytes, (b) => PO_ALPHABET[b % PO_ALPHABET.length]).join("")}`;
}

export async function getPurchaseOrder(sql: TenantTxn, poId: string): Promise<PurchaseOrder | null> {
  const head = (
    await sql`
      SELECT po.*, s.name AS supplier_name, s.email AS supplier_email, s.payment_terms, s.lead_time_days
      FROM purchase_orders po
      JOIN suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
      WHERE po.po_id = ${poId}`
  )[0];
  if (!head) return null;
  const lines = await sql`
    SELECT l.line_no, l.sku, p.name, l.quantity, l.unit_cost
    FROM purchase_order_lines l
    JOIN products p ON p.org_id = l.org_id AND p.sku = l.sku
    WHERE l.po_id = ${poId} ORDER BY l.line_no`;
  const poLines: PoLine[] = lines.map((l) => ({
    line_no: num(l.line_no),
    sku: String(l.sku),
    name: String(l.name),
    quantity: num(l.quantity),
    unit_cost: num(l.unit_cost),
    line_total: Math.round(num(l.quantity) * num(l.unit_cost) * 100) / 100,
  }));
  const approvedAt = iso(head.approved_at);
  const leadDays = num(head.lead_time_days);
  return {
    po_id: String(head.po_id),
    supplier_id: String(head.supplier_id),
    supplier_name: String(head.supplier_name),
    supplier_email: head.supplier_email === null ? null : String(head.supplier_email),
    payment_terms: String(head.payment_terms),
    lead_time_days: leadDays,
    status: head.status as PurchaseOrder["status"],
    note: String(head.note ?? ""),
    created_by: String(head.created_by),
    created_at: iso(head.created_at)!,
    approved_by: head.approved_by === null ? null : String(head.approved_by),
    approved_at: approvedAt,
    received_at: iso(head.received_at),
    cancelled_at: iso(head.cancelled_at),
    expected_by:
      approvedAt && head.status === "approved"
        ? new Date(new Date(approvedAt).getTime() + leadDays * 86_400_000).toISOString().slice(0, 10)
        : null,
    total: Math.round(poLines.reduce((s, l) => s + l.line_total, 0) * 100) / 100,
    lines: poLines,
  };
}

export async function listPurchaseOrders(
  sql: TenantTxn,
  q: { status?: PurchaseOrder["status"] | "open"; supplier_id?: string; limit: number; offset: number }
): Promise<{ orders: Omit<PurchaseOrder, "lines">[]; total: number }> {
  const statusFilter = q.status === "open" ? null : (q.status ?? null);
  const openOnly = q.status === "open";
  const rows = await sql.query(
    `SELECT po.po_id, po.supplier_id, s.name AS supplier_name, po.status, po.created_at, po.approved_at, po.received_at,
            COALESCE(sum(l.quantity * l.unit_cost), 0)::float8 AS total, count(l.line_no)::int AS line_count,
            count(*) OVER ()::int AS total_count
     FROM purchase_orders po
     JOIN suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
     LEFT JOIN purchase_order_lines l ON l.org_id = po.org_id AND l.po_id = po.po_id
     WHERE ($1::text IS NULL OR po.status = $1)
       AND (NOT $2::boolean OR po.status IN ('pending_approval', 'approved'))
       AND ($3::text IS NULL OR po.supplier_id = $3)
     GROUP BY po.org_id, po.po_id, s.name
     ORDER BY po.created_at DESC
     LIMIT $4 OFFSET $5`,
    [statusFilter, openOnly, q.supplier_id ?? null, q.limit, q.offset]
  );
  return {
    total: num(rows[0]?.total_count),
    orders: rows.map((r) => ({
      po_id: String(r.po_id),
      supplier_id: String(r.supplier_id),
      supplier_name: String(r.supplier_name),
      status: r.status as PurchaseOrder["status"],
      created_at: iso(r.created_at)!,
      approved_at: iso(r.approved_at),
      received_at: iso(r.received_at),
      total: Math.round(num(r.total) * 100) / 100,
      line_count: num(r.line_count),
    })) as unknown as Omit<PurchaseOrder, "lines">[],
  };
}

export interface CreatePoInput {
  supplier_id: string;
  lines: { sku: string; quantity: number }[];
  note?: string;
}

/**
 * Creates a purchase order at the products' current unit costs. Orders at or under the
 * company's approval threshold are approved at once; larger ones wait for a manager.
 */
export async function createPurchaseOrder(
  sql: TenantTxn,
  tenant: TenantContext,
  settings: CompanySettings,
  input: CreatePoInput
): Promise<PurchaseOrder> {
  const supplier = (await sql`SELECT supplier_id FROM suppliers WHERE supplier_id = ${input.supplier_id}`)[0];
  if (!supplier) {
    throw new InventoryError("SUPPLIER_NOT_FOUND", 404, `No supplier ${input.supplier_id} in your company. Call list_suppliers for the IDs.`);
  }
  const skus = input.lines.map((l) => l.sku);
  if (new Set(skus).size !== skus.length) {
    throw new InventoryError("DUPLICATE_LINES", 400, "Each SKU may appear once; combine the quantities into one line.");
  }
  const products = await sql.query<{ sku: string; unit_cost: string; supplier_id: string | null; active: boolean }>(
    `SELECT sku, unit_cost, supplier_id, active FROM products WHERE sku = ANY($1::text[])`,
    [skus]
  );
  const bySku = new Map(products.map((p) => [p.sku, p]));
  const missing = skus.filter((s) => !bySku.has(s));
  if (missing.length) {
    throw new InventoryError("PRODUCT_NOT_FOUND", 404, `Unknown SKU(s): ${missing.join(", ")}. Nothing was ordered.`, { missing });
  }
  const wrongSupplier = products.filter((p) => p.supplier_id !== input.supplier_id).map((p) => p.sku);
  if (wrongSupplier.length) {
    throw new InventoryError(
      "WRONG_SUPPLIER",
      400,
      `These SKUs are not supplied by ${input.supplier_id}: ${wrongSupplier.join(", ")}. Put them on an order to their own supplier.`,
      { skus: wrongSupplier }
    );
  }
  const inactive = products.filter((p) => !p.active).map((p) => p.sku);
  if (inactive.length) {
    throw new InventoryError("PRODUCT_INACTIVE", 400, `These SKUs are discontinued: ${inactive.join(", ")}.`, { skus: inactive });
  }

  const total = input.lines.reduce((s, l) => s + l.quantity * Number(bySku.get(l.sku)!.unit_cost), 0);
  const autoApprove = total <= settings.approval_threshold;
  const poId = newPoId();
  await sql`
    INSERT INTO purchase_orders (org_id, po_id, supplier_id, status, note, created_by, approved_by, approved_at)
    VALUES (${tenant.orgId}, ${poId}, ${input.supplier_id}, ${autoApprove ? "approved" : "pending_approval"},
            ${(input.note ?? "").slice(0, 1000)}, ${tenant.userId},
            ${autoApprove ? "auto: within approval threshold" : null}, ${autoApprove ? new Date().toISOString() : null})`;
  let lineNo = 0;
  for (const line of input.lines) {
    lineNo += 1;
    await sql`
      INSERT INTO purchase_order_lines (org_id, po_id, line_no, sku, quantity, unit_cost)
      VALUES (${tenant.orgId}, ${poId}, ${lineNo}, ${line.sku}, ${line.quantity}, ${bySku.get(line.sku)!.unit_cost})`;
  }
  return (await getPurchaseOrder(sql, poId))!;
}

async function lockPo(sql: TenantTxn, poId: string): Promise<{ status: string }> {
  const row = (await sql<{ status: string }>`SELECT status FROM purchase_orders WHERE po_id = ${poId} FOR UPDATE`)[0];
  if (!row) throw new InventoryError("PO_NOT_FOUND", 404, `No purchase order ${poId} in your company. Use list_purchase_orders.`);
  return row;
}

export async function approvePurchaseOrder(sql: TenantTxn, tenant: TenantContext, poId: string): Promise<PurchaseOrder> {
  const { status } = await lockPo(sql, poId);
  if (status !== "pending_approval") {
    throw new InventoryError("INVALID_STATUS", 409, `${poId} is ${status}, so it can't be approved. Only orders pending approval can be.`, { status });
  }
  await sql`UPDATE purchase_orders SET status = 'approved', approved_by = ${tenant.userId}, approved_at = now() WHERE po_id = ${poId}`;
  return (await getPurchaseOrder(sql, poId))!;
}

/**
 * Marks an approved order received and adds one receipt movement per line. The partial
 * unique index on stock_movements makes a repeated receipt impossible.
 */
export async function receivePurchaseOrder(sql: TenantTxn, tenant: TenantContext, poId: string): Promise<PurchaseOrder> {
  const { status } = await lockPo(sql, poId);
  if (status !== "approved") {
    const hint = status === "pending_approval" ? " A manager must approve it first." : "";
    throw new InventoryError("INVALID_STATUS", 409, `${poId} is ${status}, so it can't be received.${hint}`, { status });
  }
  await sql`
    INSERT INTO stock_movements (org_id, sku, quantity_change, reason, po_id, note, created_by)
    SELECT org_id, sku, quantity, 'receipt', po_id, 'Received on ' || po_id, ${tenant.userId}
    FROM purchase_order_lines WHERE po_id = ${poId}`;
  await sql`UPDATE purchase_orders SET status = 'received', received_at = now() WHERE po_id = ${poId}`;
  return (await getPurchaseOrder(sql, poId))!;
}

export async function cancelPurchaseOrder(sql: TenantTxn, poId: string): Promise<PurchaseOrder> {
  const { status } = await lockPo(sql, poId);
  if (status !== "pending_approval" && status !== "approved") {
    throw new InventoryError("INVALID_STATUS", 409, `${poId} is ${status}, so it can't be cancelled.`, { status });
  }
  await sql`UPDATE purchase_orders SET status = 'cancelled', cancelled_at = now() WHERE po_id = ${poId}`;
  return (await getPurchaseOrder(sql, poId))!;
}

// -----------------------------------------------------------------------------
// Dashboard
// -----------------------------------------------------------------------------

export interface DashboardData {
  kpis: {
    stock_value: number;
    active_skus: number;
    low_stock: number;
    out_of_stock: number;
    open_pos: number;
    open_po_value: number;
    pending_approval: number;
  };
  weekly: { week: string; stock_in: number; stock_out: number }[];
  low_items: { sku: string; name: string; on_hand: number; reorder_point: number; on_order: number; supplier_name: string | null }[];
  by_category: { category: string; stock_value: number }[];
  recent_pos: { po_id: string; supplier_name: string; status: string; total: number; created_at: string }[];
}

export async function dashboardData(sql: TenantTxn, weeks: number): Promise<DashboardData> {
  const k = (
    await sql`
      SELECT COALESCE(sum(GREATEST(on_hand, 0) * unit_cost), 0)::float8 AS stock_value,
             count(*)::int AS active_skus,
             count(*) FILTER (WHERE on_hand > 0 AND on_hand <= reorder_point)::int AS low_stock,
             count(*) FILTER (WHERE on_hand <= 0)::int AS out_of_stock
      FROM stock_levels WHERE active`
  )[0]!;
  const po = (
    await sql`
      SELECT count(DISTINCT po.po_id)::int AS open_pos,
             COALESCE(sum(l.quantity * l.unit_cost), 0)::float8 AS open_po_value,
             count(DISTINCT po.po_id) FILTER (WHERE po.status = 'pending_approval')::int AS pending_approval
      FROM purchase_orders po
      LEFT JOIN purchase_order_lines l ON l.org_id = po.org_id AND l.po_id = po.po_id
      WHERE po.status IN ('pending_approval', 'approved')`
  )[0]!;
  const weekly = await sql`
    WITH w AS (
      SELECT generate_series(date_trunc('week', now()) - (${weeks - 1}::int * interval '1 week'), date_trunc('week', now()), interval '1 week') AS week
    )
    SELECT to_char(w.week, 'YYYY-MM-DD') AS week,
           COALESCE(sum(m.quantity_change) FILTER (WHERE m.quantity_change > 0), 0)::int AS stock_in,
           COALESCE(-sum(m.quantity_change) FILTER (WHERE m.quantity_change < 0), 0)::int AS stock_out
    FROM w LEFT JOIN stock_movements m ON date_trunc('week', m.created_at) = w.week
    GROUP BY w.week ORDER BY w.week`;
  const low = await sql.query(
    `WITH ${ON_ORDER_CTE}
     SELECT s.sku, s.name, s.on_hand, s.reorder_point, COALESCE(o.qty, 0) AS on_order, sup.name AS supplier_name
     FROM stock_levels s LEFT JOIN on_order o ON o.sku = s.sku
     LEFT JOIN suppliers sup ON sup.org_id = s.org_id AND sup.supplier_id = s.supplier_id
     WHERE s.active AND s.on_hand <= s.reorder_point
     ORDER BY s.on_hand - s.reorder_point, s.name LIMIT 8`
  );
  const cats = await sql`
    SELECT category, COALESCE(sum(GREATEST(on_hand, 0) * unit_cost), 0)::float8 AS stock_value
    FROM stock_levels WHERE active GROUP BY category ORDER BY stock_value DESC LIMIT 8`;
  const recent = await sql`
    SELECT po.po_id, s.name AS supplier_name, po.status, po.created_at,
           COALESCE(sum(l.quantity * l.unit_cost), 0)::float8 AS total
    FROM purchase_orders po
    JOIN suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
    LEFT JOIN purchase_order_lines l ON l.org_id = po.org_id AND l.po_id = po.po_id
    GROUP BY po.org_id, po.po_id, s.name ORDER BY po.created_at DESC LIMIT 5`;
  return {
    kpis: {
      stock_value: Math.round(num(k.stock_value) * 100) / 100,
      active_skus: num(k.active_skus),
      low_stock: num(k.low_stock),
      out_of_stock: num(k.out_of_stock),
      open_pos: num(po.open_pos),
      open_po_value: Math.round(num(po.open_po_value) * 100) / 100,
      pending_approval: num(po.pending_approval),
    },
    weekly: weekly.map((w) => ({ week: String(w.week), stock_in: num(w.stock_in), stock_out: num(w.stock_out) })),
    low_items: low.map((r) => ({
      sku: String(r.sku),
      name: String(r.name),
      on_hand: num(r.on_hand),
      reorder_point: num(r.reorder_point),
      on_order: num(r.on_order),
      supplier_name: r.supplier_name === null ? null : String(r.supplier_name),
    })),
    by_category: cats.map((c) => ({ category: String(c.category), stock_value: Math.round(num(c.stock_value) * 100) / 100 })),
    recent_pos: recent.map((r) => ({
      po_id: String(r.po_id),
      supplier_name: String(r.supplier_name),
      status: String(r.status),
      total: Math.round(num(r.total) * 100) / 100,
      created_at: iso(r.created_at)!,
    })),
  };
}
