/**
 * Shared parameterized query helpers for the Stockroom sales server.
 *
 * Rules:
 * - Every helper scopes results to `orgId` (tenant isolation).
 * - SQL is built from safe string templates with $N positional params.
 *   No value from the model is ever interpolated directly into the SQL string.
 * - `sql.query(text, params)` is the Neon serverless driver's parameterized API.
 * - Helpers are reused by answer_business_question, list_orders, and
 *   get_sales_summary to avoid duplicating query logic.
 */

import { type TenantDbClient, type TenantTxn, type QueryExecutor } from "./db.js";

// ---------------------------------------------------------------------------
// Shared row shapes
// ---------------------------------------------------------------------------

export interface MonthlyRevenueRow {
  period: string;
  order_count: number;
  units_sold: number;
  total_revenue: string;
}

export interface TopProductRow {
  product_id: string;
  product_name: string;
  category_name: string;
  units_sold: number;
  order_count: number;
  total_revenue: string;
}

export interface TopCustomerRow {
  customer_id: string;
  customer_name: string;
  customer_email: string;
  customer_city: string;
  order_count: number;
  total_items: number;
  total_spent: string;
}

export interface OrderSummaryRow {
  order_id: string;
  order_date: string;
  customer_id: string;
  customer_name: string;
  customer_city: string;
  item_count: number;
  order_total: string;
}

// ---------------------------------------------------------------------------
// Monthly revenue summary
// Reused by: answer_business_question("monthly_revenue"), get_sales_summary("month")
// ---------------------------------------------------------------------------

export async function queryMonthlyRevenue(
  sql: QueryExecutor,
  orgId: string,
  opts: { startDate?: string; endDate?: string } = {}
): Promise<MonthlyRevenueRow[]> {
  const params: unknown[] = [orgId];

  let query = `
    SELECT
      TO_CHAR(o.order_date, 'YYYY-MM') AS period,
      COUNT(DISTINCT o.order_id)::int   AS order_count,
      COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
      COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS total_revenue
    FROM orders o
    JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id = oi.order_id
    WHERE o.org_id = $1
  `;

  if (opts.startDate) {
    params.push(opts.startDate);
    query += ` AND o.order_date >= $${params.length}`;
  }
  if (opts.endDate) {
    params.push(opts.endDate);
    query += ` AND o.order_date <= $${params.length}`;
  }

  query += `
    GROUP BY TO_CHAR(o.order_date, 'YYYY-MM')
    ORDER BY period ASC;
  `;

  return sql.query(query, params) as unknown as Promise<MonthlyRevenueRow[]>;
}

// ---------------------------------------------------------------------------
// Top products by revenue
// Reused by: answer_business_question("top_products"), get_sales_summary("product")
// ---------------------------------------------------------------------------

export async function queryTopProducts(
  sql: QueryExecutor,
  orgId: string,
  opts: { startDate?: string; endDate?: string; limit?: number } = {}
): Promise<TopProductRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
  const params: unknown[] = [orgId];

  let query = `
    SELECT
      p.product_id,
      p.name       AS product_name,
      c.name       AS category_name,
      COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
      COUNT(DISTINCT o.order_id)::int    AS order_count,
      COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS total_revenue
    FROM products p
    JOIN categories c   ON p.org_id = c.org_id  AND p.category_id = c.category_id
    JOIN order_items oi ON p.org_id = oi.org_id AND p.product_id  = oi.product_id
    JOIN orders o       ON oi.org_id = o.org_id AND oi.order_id   = o.order_id
    WHERE p.org_id = $1
  `;

  if (opts.startDate) {
    params.push(opts.startDate);
    query += ` AND o.order_date >= $${params.length}`;
  }
  if (opts.endDate) {
    params.push(opts.endDate);
    query += ` AND o.order_date <= $${params.length}`;
  }

  params.push(limit);
  query += `
    GROUP BY p.product_id, p.name, c.name
    ORDER BY total_revenue DESC
    LIMIT $${params.length};
  `;

  return sql.query(query, params) as unknown as Promise<TopProductRow[]>;
}

// ---------------------------------------------------------------------------
// Top customers by spend
// Reused by: answer_business_question("best_customers"), get_sales_summary("customer")
// ---------------------------------------------------------------------------

export async function queryTopCustomers(
  sql: QueryExecutor,
  orgId: string,
  opts: { startDate?: string; endDate?: string; limit?: number } = {}
): Promise<TopCustomerRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
  const params: unknown[] = [orgId];

  let query = `
    SELECT
      cust.customer_id,
      cust.name   AS customer_name,
      cust.email  AS customer_email,
      cust.city   AS customer_city,
      COUNT(DISTINCT o.order_id)::int    AS order_count,
      COALESCE(SUM(oi.quantity), 0)::int AS total_items,
      COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS total_spent
    FROM customers cust
    JOIN orders o     ON cust.org_id = o.org_id AND cust.customer_id = o.customer_id
    JOIN order_items oi ON o.org_id = oi.org_id AND o.order_id       = oi.order_id
    WHERE cust.org_id = $1
  `;

  if (opts.startDate) {
    params.push(opts.startDate);
    query += ` AND o.order_date >= $${params.length}`;
  }
  if (opts.endDate) {
    params.push(opts.endDate);
    query += ` AND o.order_date <= $${params.length}`;
  }

  params.push(limit);
  query += `
    GROUP BY cust.customer_id, cust.name, cust.email, cust.city
    ORDER BY total_spent DESC
    LIMIT $${params.length};
  `;

  return sql.query(query, params) as unknown as Promise<TopCustomerRow[]>;
}

// ---------------------------------------------------------------------------
// Paginated order list (cursor-based, keyset on order_date DESC, order_id DESC)
// Reused by: list_orders
// ---------------------------------------------------------------------------

export interface ListOrdersOpts {
  startDate?: string;
  endDate?: string;
  customerId?: string;
  productId?: string;
  /** Opaque cursor produced by a previous list_orders call. */
  cursor?: string;
  /** Number of rows to return (1–100; default 20). */
  limit?: number;
}

export interface ListOrdersResult {
  orders: Array<{
    order_id: string;
    order_date: string;
    customer_id: string;
    customer_name: string;
    customer_city: string;
    item_count: number;
    order_total: number;
  }>;
  next_cursor: string | null;
  has_more: boolean;
  total_returned: number;
}

export async function queryListOrders(
  sql: QueryExecutor,
  orgId: string,
  opts: ListOrdersOpts = {}
): Promise<ListOrdersResult> {
  const limitVal = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  const params: unknown[] = [orgId];

  let query = `
    SELECT
      o.order_id,
      o.order_date::text AS order_date,
      cust.customer_id,
      cust.name AS customer_name,
      cust.city AS customer_city,
      COUNT(oi.line_number)::int AS item_count,
      COALESCE(SUM(oi.line_total), 0)::numeric(12,2) AS order_total
    FROM orders o
    JOIN customers cust ON o.org_id = cust.org_id AND o.customer_id = cust.customer_id
    JOIN order_items oi ON o.org_id = oi.org_id  AND o.order_id    = oi.order_id
    WHERE o.org_id = $1
  `;

  if (opts.startDate) {
    params.push(opts.startDate);
    query += ` AND o.order_date >= $${params.length}`;
  }
  if (opts.endDate) {
    params.push(opts.endDate);
    query += ` AND o.order_date <= $${params.length}`;
  }
  if (opts.customerId) {
    params.push(opts.customerId);
    query += ` AND o.customer_id = $${params.length}`;
  }
  if (opts.productId) {
    // EXISTS sub-select: checks that at least one line in the order matches the product.
    // Uses a separate alias (oi2) so it doesn't conflict with the outer JOIN.
    params.push(opts.productId);
    query += ` AND EXISTS (
      SELECT 1 FROM order_items oi2
      WHERE oi2.org_id = o.org_id AND oi2.order_id = o.order_id AND oi2.product_id = $${params.length}
    )`;
  }

  // Keyset pagination: continue after the last row's (order_date, order_id) pair.
  if (opts.cursor) {
    try {
      const raw = Buffer.from(opts.cursor, "base64").toString("utf-8");
      const parsed = JSON.parse(raw) as { date: string; id: string };
      if (parsed && typeof parsed.date === "string" && typeof parsed.id === "string") {
        params.push(parsed.date);
        const dateIdx = params.length;
        params.push(parsed.id);
        const idIdx = params.length;
        // "Less than" because we ORDER BY DESC
        query += ` AND (o.order_date < $${dateIdx}::date OR (o.order_date = $${dateIdx}::date AND o.order_id < $${idIdx}))`;
      }
    } catch {
      // Invalid cursor — start from the beginning rather than failing the call.
    }
  }

  // Fetch one extra row to detect whether there is another page.
  params.push(limitVal + 1);
  query += `
    GROUP BY o.order_id, o.order_date, cust.customer_id, cust.name, cust.city
    ORDER BY o.order_date DESC, o.order_id DESC
    LIMIT $${params.length}
  `;

  const rawRows = (await sql.query(query, params)) as Array<{
    order_id: string;
    order_date: string;
    customer_id: string;
    customer_name: string;
    customer_city: string;
    item_count: number;
    order_total: string | number;
  }>;

  const hasMore = rawRows.length > limitVal;
  const pageRows = hasMore ? rawRows.slice(0, limitVal) : rawRows;

  const nextCursor =
    hasMore && pageRows.length > 0
      ? Buffer.from(
          JSON.stringify({
            date: pageRows[pageRows.length - 1].order_date,
            id: pageRows[pageRows.length - 1].order_id,
          })
        ).toString("base64")
      : null;

  const orders = pageRows.map((r) => ({
    order_id: r.order_id,
    order_date: r.order_date,
    customer_id: r.customer_id,
    customer_name: r.customer_name,
    customer_city: r.customer_city,
    item_count: Number(r.item_count),
    order_total: Number(r.order_total),
  }));

  return { orders, next_cursor: nextCursor, has_more: hasMore, total_returned: orders.length };
}


// ---------------------------------------------------------------------------
// create_order — transactional insert of one order header + N line items
//
// Design decisions (matching the schema defined in migration 0002):
//
// 1. Price snapshot: unit_price is copied from products.list_price at the
//    moment of insert, not passed in by the caller. This matches the
//    intentional audit-ledger pattern explained in step 5: a price change
//    tomorrow must not retroactively alter yesterday's order.
//
// 2. line_total is computed server-side (quantity * unit_price) rather than
//    trusted from the caller, so it always matches the DB CHECK constraint
//    `line_total = (quantity * unit_price)`.
//
// 3. The order header and all line items are inserted in a single atomic
//    transaction via sql.transaction([...]). If any line fails (e.g. unknown
//    product_id), the whole order rolls back — no orphaned headers.
//
// 4. Duplicate order_id: the caller supplies the order_id as an idempotency
//    key (e.g. ORD-2026-9999). The function returns a structured
//    ValidationError if the ID is already taken so the caller can retry with
//    a different ID or surface the conflict clearly.
// ---------------------------------------------------------------------------

export interface OrderLineInput {
  product_id: string;
  quantity: number;
}

export interface CreateOrderInput {
  order_id: string;   // caller-supplied idempotency key, e.g. "ORD-2026-9999"
  customer_id: string;
  order_date: string; // YYYY-MM-DD
  lines: OrderLineInput[];
}

export interface CreatedLine {
  line_number: number;
  product_id: string;
  product_name: string;
  unit_price: number;  // snapshot copied from products.list_price
  quantity: number;
  line_total: number;
}

export interface CreateOrderResult {
  order_id: string;
  customer_id: string;
  order_date: string;
  lines: CreatedLine[];
  order_total: number;
  line_count: number;
}

/**
 * Current list prices for a set of products (step 11: view_draft's estimate).
 * Read-only; create_order still snapshots the price at insert time.
 */
export async function queryProductPrices(
  sql: TenantTxn,
  orgId: string,
  productIds: string[]
): Promise<Map<string, { name: string; list_price: number }>> {
  if (productIds.length === 0) return new Map();
  const rows = (await sql`
    SELECT product_id, name, list_price
    FROM products
    WHERE org_id = ${orgId} AND product_id = ANY(${productIds}::text[])
  `) as { product_id: string; name: string; list_price: string }[];
  return new Map(rows.map((r) => [r.product_id, { name: r.name, list_price: Number(r.list_price) }]));
}

/** Structured validation / domain error (not a 500 — caller can fix and retry). */
export class OrderValidationError extends Error {
  constructor(
    public readonly code:
      | "DUPLICATE_ORDER_ID"
      | "CUSTOMER_NOT_FOUND"
      | "PRODUCT_NOT_FOUND"
      | "DUPLICATE_PRODUCT_LINE",
    message: string
  ) {
    super(message);
    this.name = "OrderValidationError";
  }
}

export async function createOrder(
  db: TenantDbClient,
  orgId: string,
  input: CreateOrderInput
): Promise<CreateOrderResult> {
  return await db.transaction(async (txn) => {
    // ── Pre-flight checks (scoped to tenant under RLS) ─────────────

    // 1. Order ID uniqueness
    const existing = await txn`
      SELECT 1 FROM orders WHERE org_id = ${orgId} AND order_id = ${input.order_id} LIMIT 1
    `;
    if (existing.length > 0) {
      throw new OrderValidationError(
        "DUPLICATE_ORDER_ID",
        `Order ID '${input.order_id}' already exists. Choose a different order ID.`
      );
    }

    // 2. Customer exists
    const customerRows = await txn`
      SELECT customer_id FROM customers
      WHERE org_id = ${orgId} AND customer_id = ${input.customer_id}
      LIMIT 1
    `;
    if (customerRows.length === 0) {
      throw new OrderValidationError(
        "CUSTOMER_NOT_FOUND",
        `Customer '${input.customer_id}' not found. Use list_orders or describe_schema to see valid customer IDs.`
      );
    }

    // 3. No duplicate product IDs within the line list
    const seen = new Set<string>();
    for (const line of input.lines) {
      if (seen.has(line.product_id)) {
        throw new OrderValidationError(
          "DUPLICATE_PRODUCT_LINE",
          `Product '${line.product_id}' appears more than once in the order. Merge duplicate lines into a single line with the combined quantity.`
        );
      }
      seen.add(line.product_id);
    }

    // 4. Fetch current list prices for every product in the order (one query).
    const productIds = input.lines.map((l) => l.product_id);
    const productRows = (await txn`
      SELECT product_id, name, list_price
      FROM products
      WHERE org_id = ${orgId} AND product_id = ANY(${productIds}::text[])
    `) as { product_id: string; name: string; list_price: string }[];

    const priceMap = new Map(
      productRows.map((p) => [p.product_id, { name: p.name, listPrice: Number(p.list_price) }])
    );

    for (const line of input.lines) {
      if (!priceMap.has(line.product_id)) {
        throw new OrderValidationError(
          "PRODUCT_NOT_FOUND",
          `Product '${line.product_id}' not found. Use describe_schema or answer_business_question('product_price_list') to see valid product IDs.`
        );
      }
    }

    // ── Build the transaction payload ─────────────────────────────────────────
    const orderInsert = txn.raw`
      INSERT INTO orders (org_id, order_id, customer_id, order_date)
      VALUES (${orgId}, ${input.order_id}, ${input.customer_id}, ${input.order_date}::date)
      RETURNING order_id, customer_id, order_date::text
    `;

    const lineInserts = input.lines.map((line, idx) => {
      const lineNumber = idx + 1;
      const { listPrice } = priceMap.get(line.product_id)!;
      const lineTotal = Math.round(line.quantity * listPrice * 100) / 100;

      return txn.raw`
        INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total)
        VALUES (
          ${orgId},
          ${input.order_id},
          ${lineNumber},
          ${line.product_id},
          ${listPrice},
          ${line.quantity},
          ${lineTotal}
        )
        RETURNING line_number, product_id, unit_price::float8, quantity, line_total::float8
      `;
    });

    // Execute as a single atomic transaction under RLS
    const [orderRows, ...lineRowGroups] = await txn.batch([orderInsert, ...lineInserts]);

    const orderRow = (orderRows as { order_id: string; customer_id: string; order_date: string }[])[0];

    const createdLines: CreatedLine[] = lineRowGroups.map((rows) => {
      const r = (rows as { line_number: number; product_id: string; unit_price: number; quantity: number; line_total: number }[])[0];
      const { name } = priceMap.get(r.product_id)!;
      return {
        line_number: r.line_number,
        product_id: r.product_id,
        product_name: name,
        unit_price: Number(r.unit_price),
        quantity: Number(r.quantity),
        line_total: Number(r.line_total),
      };
    });

    const orderTotal = Math.round(createdLines.reduce((s, l) => s + l.line_total, 0) * 100) / 100;

    return {
      order_id: orderRow.order_id,
      customer_id: orderRow.customer_id,
      order_date: orderRow.order_date,
      lines: createdLines,
      order_total: orderTotal,
      line_count: createdLines.length,
    };
  });
}

// ---------------------------------------------------------------------------
// Order form options (customers + products) — scoped to orgId
// ---------------------------------------------------------------------------

export interface OrderFormOptions {
  customers: Array<{
    customer_id: string;
    name: string;
    city: string;
  }>;
  products: Array<{
    product_id: string;
    name: string;
    category_name: string;
    list_price: number;
  }>;
}

export async function queryOrderFormOptions(
  sql: QueryExecutor,
  orgId: string
): Promise<OrderFormOptions> {
  const customers = (await sql.query(
    `SELECT customer_id, name, city
     FROM customers
     WHERE org_id = $1
     ORDER BY name ASC
     LIMIT 100;`,
    [orgId]
  )) as Array<{ customer_id: string; name: string; city: string }>;

  const productsRaw = (await sql.query(
    `SELECT p.product_id, p.name, c.name AS category_name, p.list_price::float8 AS list_price
     FROM products p
     JOIN categories c ON p.org_id = c.org_id AND p.category_id = c.category_id
     WHERE p.org_id = $1
     ORDER BY p.name ASC
     LIMIT 100;`,
    [orgId]
  )) as Array<{ product_id: string; name: string; category_name: string; list_price: number | string }>;

  const products = productsRaw.map((p) => ({
    product_id: p.product_id,
    name: p.name,
    category_name: p.category_name,
    list_price: Number(p.list_price),
  }));

  return { customers, products };
}
