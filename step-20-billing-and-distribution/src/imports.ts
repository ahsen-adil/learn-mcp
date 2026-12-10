import { currentCallPlan } from "./billing/gate.js";
import { planEndedReason, planStillCovers } from "./billing/store.js";
import { PLAN_IDS } from "./billing/plans.js";
import { withSpan } from "./observability.js";
/**
 * Bulk order imports (step 12): CSV parsing, the queue message shape, the
 * idempotent consumer and the status queries.
 *
 * Flow:
 *   bulk_import_orders (producer)  ->  order-imports queue  ->  queue() consumer
 *                                                    \-> after max_retries: order-imports-dlq -> DLQ consumer
 *
 * Why it is safe to run a message more than once (Queues deliver at least once):
 * every row's outcome is written to `import_rows`, keyed by (org_id, import_id,
 * row_number), in the SAME transaction as the order it creates. A retried message
 * finds its rows already in the ledger and skips them, so it never creates a
 * duplicate order.
 */
import { z } from "zod";
import { getTenantDb, type TenantTxn } from "./db.js";
import {
  resolveTenantMembership,
  resolveTenantRecord,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant.js";

// ---------------------------------------------------------------------------
// Limits. The CSV travels inside the tool call (and so through the model's
// context), so it has to stay small. See NOTES.md for the File Uploads plan.
// ---------------------------------------------------------------------------
export const MAX_CSV_CHARS = 200_000;
export const MAX_IMPORT_ROWS = 2_000;
export const ROWS_PER_MESSAGE = 50;
export const MAX_LINES_PER_ORDER = 50;
export const MAX_QUANTITY = 10_000;
/** Messages per sendBatch call: keeps each call well under the 256 KB batch limit. */
const MESSAGES_PER_SEND = 20;

// Step 15 gets its own queues: queue names are account-wide and a queue has one consumer Worker.
// Step 18: the local (dev) names. Staging and production use their own queues
// (order-imports-step-20-staging, ...-production); the consumer tells the dead-letter
// queue apart by its "-dlq" suffix, so it works in every environment.
export const ORDER_IMPORTS_QUEUE = "order-imports-step-20";
export const ORDER_IMPORTS_DLQ = "order-imports-step-20-dlq";

export const CSV_COLUMNS = ["order_id", "customer_id", "order_date", "product_id", "quantity"] as const;
type CsvColumn = (typeof CSV_COLUMNS)[number];

/** Admins may run bulk imports: it loads many permanent orders at once. */
export const IMPORT_ROLES: ReadonlyArray<TenantContext["role"]> = ["admin"];

// ---------------------------------------------------------------------------
// Message shape
// ---------------------------------------------------------------------------
const importRowSchema = z.object({
  row_number: z.number().int().positive(),
  order_id: z.string().max(200),
  customer_id: z.string().max(200),
  order_date: z.string().max(200),
  product_id: z.string().max(200),
  quantity: z.string().max(200),
  /** Set by the producer when the CSV line itself was malformed (wrong column count). */
  parse_error: z.string().max(200).optional(),
});
export type ImportRow = z.infer<typeof importRowSchema>;

export const importBatchMessageSchema = z.object({
  kind: z.literal("order-import-batch"),
  version: z.literal(1),
  // The step 7 tenant envelope. The consumer trusts nothing else about who sent it.
  envelope: z.object({
    orgId: z.string().min(1).max(64),
    userId: z.string().min(1).max(128),
    requestId: z.string().min(1).max(128),
  }),
  importId: z.string().min(1).max(64),
  batchNumber: z.number().int().positive(),
  totalBatches: z.number().int().positive(),
  rows: z.array(importRowSchema).min(1).max(MAX_LINES_PER_ORDER * 2),
  // Step 20: the plan the import was started on. If the company no longer has it (or a
  // higher one) when a batch runs, the rest of the import stops.
  startedOnPlan: z.enum(PLAN_IDS).optional(),
});
export type ImportBatchMessage = z.infer<typeof importBatchMessageSchema>;

// ---------------------------------------------------------------------------
// CSV parsing (producer side): checks the header and splits the text into rows.
// Field-level validation happens in the consumer, which records bad rows.
// ---------------------------------------------------------------------------
export class CsvImportError extends Error {
  constructor(
    public readonly code: "CSV_TOO_LARGE" | "CSV_EMPTY" | "CSV_BAD_HEADER" | "CSV_TOO_MANY_ROWS" | "CSV_MALFORMED",
    message: string
  ) {
    super(message);
    this.name = "CsvImportError";
  }
}

/** Minimal RFC 4180 parser: commas, double quotes, "" escapes, CRLF or LF. */
export function parseCsvRecords(text: string): string[][] {
  const records: string[][] = [];
  let field = "";
  let record: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === ",") {
      record.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      record.push(field);
      records.push(record);
      record = [];
      field = "";
    } else field += ch;
  }
  if (inQuotes) {
    throw new CsvImportError("CSV_MALFORMED", "The CSV has an opening double quote that is never closed. Check quoted fields and try again.");
  }
  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  // Drop blank lines (a record with one empty field).
  return records.filter((r) => !(r.length === 1 && r[0].trim() === ""));
}

export function parseOrdersCsv(csv: string): ImportRow[] {
  if (csv.length > MAX_CSV_CHARS) {
    throw new CsvImportError(
      "CSV_TOO_LARGE",
      `The CSV is ${csv.length.toLocaleString("en-US")} characters; the limit is ${MAX_CSV_CHARS.toLocaleString("en-US")}. Split it into smaller files and import each one.`
    );
  }
  const records = parseCsvRecords(csv.replace(/^﻿/, ""));
  if (records.length === 0) {
    throw new CsvImportError("CSV_EMPTY", `The CSV is empty. The first line must be the header: ${CSV_COLUMNS.join(",")}`);
  }

  const header = records[0].map((h) => h.trim().toLowerCase());
  const missing = CSV_COLUMNS.filter((c) => !header.includes(c));
  const unknown = header.filter((h) => !(CSV_COLUMNS as readonly string[]).includes(h));
  const duplicated = header.filter((h, i) => header.indexOf(h) !== i);
  if (missing.length || unknown.length || duplicated.length) {
    const problems = [
      missing.length ? `missing column(s): ${missing.join(", ")}` : "",
      unknown.length ? `unknown column(s): ${unknown.join(", ")}` : "",
      duplicated.length ? `repeated column(s): ${duplicated.join(", ")}` : "",
    ].filter(Boolean);
    throw new CsvImportError(
      "CSV_BAD_HEADER",
      `The header is not valid (${problems.join("; ")}). The first line must contain exactly these columns, in any order: ${CSV_COLUMNS.join(",")}. One line per order line; rows with the same order_id become one order.`
    );
  }

  const dataRecords = records.slice(1);
  if (dataRecords.length === 0) {
    throw new CsvImportError("CSV_EMPTY", "The CSV has a header but no data rows.");
  }
  if (dataRecords.length > MAX_IMPORT_ROWS) {
    throw new CsvImportError(
      "CSV_TOO_MANY_ROWS",
      `The CSV has ${dataRecords.length} data rows; the limit per import is ${MAX_IMPORT_ROWS}. Split it into several imports.`
    );
  }

  const index = Object.fromEntries(CSV_COLUMNS.map((c) => [c, header.indexOf(c)])) as Record<CsvColumn, number>;
  return dataRecords.map((rec, i) => {
    const get = (c: CsvColumn) => (rec[index[c]] ?? "").trim().slice(0, 200);
    const row: ImportRow = {
      row_number: i + 1,
      order_id: get("order_id"),
      customer_id: get("customer_id"),
      order_date: get("order_date"),
      product_id: get("product_id"),
      quantity: get("quantity"),
    };
    if (rec.length !== header.length) {
      row.parse_error = `Expected ${header.length} columns but found ${rec.length}.`;
    }
    return row;
  });
}

/**
 * Splits rows into messages of about ROWS_PER_MESSAGE rows. All rows of one order
 * stay in the same message, so an order is always written in one transaction.
 */
export function splitIntoBatches(rows: ImportRow[], size = ROWS_PER_MESSAGE): ImportRow[][] {
  const groups = new Map<string, ImportRow[]>();
  for (const row of rows) {
    // Rows without an order_id can't be grouped: each one stands alone (and will fail).
    const key = row.order_id ? `o:${row.order_id}` : `r:${row.row_number}`;
    const g = groups.get(key);
    if (g) g.push(row);
    else groups.set(key, [row]);
  }
  const batches: ImportRow[][] = [];
  let current: ImportRow[] = [];
  for (const group of groups.values()) {
    if (current.length > 0 && current.length + group.length > size) {
      batches.push(current);
      current = [];
    }
    // An order with more lines than MAX_LINES_PER_ORDER fails in the consumer. Only its
    // first MAX_LINES_PER_ORDER + 1 lines are carried (enough to report it, and it keeps
    // messages small); startImport records the rest as failed.
    current.push(...group.slice(0, MAX_LINES_PER_ORDER + 1));
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

// ---------------------------------------------------------------------------
// Producer: record the import, then enqueue its batches.
// ---------------------------------------------------------------------------
export interface StartImportResult {
  import_id: string;
  total_rows: number;
  total_batches: number;
  status: "queued";
}

export class ImportQueueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportQueueError";
  }
}

export async function startImport(
  env: Env,
  tenant: TenantContext,
  envelope: TenantEnvelope,
  rows: ImportRow[],
  sourceName: string | null
): Promise<StartImportResult> {
  // Orders with too many lines are cut down in splitIntoBatches; their extra rows are
  // never sent, so they are recorded as failed right here to keep the counts honest.
  const batches = splitIntoBatches(rows);
  const carried = new Set(batches.flat().map((r) => r.row_number));
  const dropped = rows.filter((r) => !carried.has(r.row_number));

  const importId = `imp_${crypto.randomUUID().replace(/-/g, "")}`;
  const db = await getTenantDb(env, tenant);
  await db.transaction(async (sql) => {
    await sql`
      INSERT INTO imports (org_id, import_id, created_by, source_name, status, total_rows, total_batches)
      VALUES (${tenant.orgId}, ${importId}, ${tenant.userId}, ${sourceName}, 'queued', ${rows.length}, ${batches.length})
    `;
    for (const r of dropped) {
      await sql`
        INSERT INTO import_rows (org_id, import_id, row_number, order_id, status, error_code, error_message)
        VALUES (${tenant.orgId}, ${importId}, ${r.row_number}, ${r.order_id || null}, 'failed', 'TOO_MANY_LINES',
                ${`Order ${r.order_id} has more than ${MAX_LINES_PER_ORDER} lines. Split it into several orders.`})
        ON CONFLICT DO NOTHING
      `;
    }
  });

  const startedOnPlan = currentCallPlan();
  const messages: MessageSendRequest<ImportBatchMessage>[] = batches.map((batchRows, i) => ({
    body: {
      kind: "order-import-batch",
      version: 1,
      envelope,
      importId,
      batchNumber: i + 1,
      totalBatches: batches.length,
      rows: batchRows,
      ...(startedOnPlan ? { startedOnPlan } : {}),
    },
    contentType: "json",
  }));

  try {
    for (let i = 0; i < messages.length; i += MESSAGES_PER_SEND) {
      await withSpan("queue.send", { "queue.name": ORDER_IMPORTS_QUEUE, "queue.batch_size": Math.min(MESSAGES_PER_SEND, messages.length - i) }, () => env.ORDER_IMPORTS.sendBatch(messages.slice(i, i + MESSAGES_PER_SEND)));
    }
  } catch (err) {
    // Mark it failed so the consumer ignores any batches that did get through, and so
    // get_import_status tells the user to start again rather than waiting forever.
    await db.transaction(async (sql) => {
      await sql`
        UPDATE imports SET status = 'failed', status_reason = 'The import could not be queued. Start it again.',
               finished_at = NOW(), updated_at = NOW()
        WHERE org_id = ${tenant.orgId} AND import_id = ${importId}
      `;
    });
    throw new ImportQueueError(err instanceof Error ? err.message : String(err));
  }

  return { import_id: importId, total_rows: rows.length, total_batches: batches.length, status: "queued" };
}

// ---------------------------------------------------------------------------
// Consumer
// ---------------------------------------------------------------------------
export type ConsumeOutcome =
  | { kind: "processed"; imported: number; failed: number; skipped: number; status: string }
  | { kind: "refused"; reason: string }
  | { kind: "ignored"; reason: string };

interface RowFailure {
  code: string;
  message: string;
}

const ORDER_ID_RE = /^[A-Za-z0-9-]{1,32}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

function isValidDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Field checks for one row, without touching the database. */
export function validateRowFields(row: ImportRow): RowFailure | null {
  if (row.parse_error) return { code: "BAD_COLUMN_COUNT", message: row.parse_error };
  for (const field of CSV_COLUMNS) {
    if (!row[field]) return { code: "MISSING_FIELD", message: `${field} is empty.` };
  }
  if (!ORDER_ID_RE.test(row.order_id)) {
    return { code: "INVALID_ORDER_ID", message: `order_id '${row.order_id}' must be 1-32 letters, digits or hyphens.` };
  }
  if (!ID_RE.test(row.customer_id)) return { code: "INVALID_CUSTOMER_ID", message: `customer_id '${row.customer_id}' is not a valid ID.` };
  if (!ID_RE.test(row.product_id)) return { code: "INVALID_PRODUCT_ID", message: `product_id '${row.product_id}' is not a valid ID.` };
  if (!isValidDate(row.order_date)) {
    return { code: "INVALID_DATE", message: `order_date '${row.order_date}' must be a real date in YYYY-MM-DD form.` };
  }
  if (!/^\d+$/.test(row.quantity) || Number(row.quantity) < 1 || Number(row.quantity) > MAX_QUANTITY) {
    return { code: "INVALID_QUANTITY", message: `quantity '${row.quantity}' must be a whole number from 1 to ${MAX_QUANTITY}.` };
  }
  return null;
}

async function recordRow(
  sql: TenantTxn,
  orgId: string,
  importId: string,
  row: ImportRow,
  status: "imported" | "failed",
  failure?: RowFailure
): Promise<void> {
  await sql`
    INSERT INTO import_rows (org_id, import_id, row_number, order_id, status, error_code, error_message)
    VALUES (${orgId}, ${importId}, ${row.row_number}, ${row.order_id || null}, ${status},
            ${failure?.code ?? null}, ${failure ? failure.message.slice(0, 300) : null})
    ON CONFLICT (org_id, import_id, row_number) DO NOTHING
  `;
}

/** Recomputes the import's counters from the ledger, and finishes it when every row is accounted for. */
async function refreshImportCounts(sql: TenantTxn, orgId: string, importId: string): Promise<string> {
  const rows = await sql<{ status: string }>`
    UPDATE imports i SET
      rows_imported = c.ok,
      rows_failed = c.bad,
      status = CASE
        WHEN i.status IN ('refused', 'failed') THEN i.status
        WHEN c.ok + c.bad >= i.total_rows THEN CASE WHEN c.bad > 0 THEN 'completed_with_errors' ELSE 'completed' END
        ELSE 'processing' END,
      finished_at = CASE
        WHEN i.finished_at IS NOT NULL THEN i.finished_at
        WHEN c.ok + c.bad >= i.total_rows THEN NOW()
        ELSE NULL END,
      updated_at = NOW()
    FROM (
      SELECT COUNT(*) FILTER (WHERE status = 'imported')::int AS ok,
             COUNT(*) FILTER (WHERE status = 'failed')::int AS bad
      FROM import_rows WHERE org_id = ${orgId} AND import_id = ${importId}
    ) c
    WHERE i.org_id = ${orgId} AND i.import_id = ${importId}
    RETURNING i.status
  `;
  return rows[0]?.status ?? "unknown";
}

/**
 * Processes one queue message. Returns an outcome for messages that are done with
 * (processed, refused, or ignored), and THROWS for transient problems (database or
 * D1 unreachable, a write conflict) so the queue retries the message.
 */
export async function processImportBatch(env: Env, message: ImportBatchMessage): Promise<ConsumeOutcome> {
  const { orgId, userId } = message.envelope;

  // The company's database tier and the user's CURRENT membership, both read fresh
  // from D1 now, not trusted from when the import started.
  const record = await resolveTenantRecord(env.DB, orgId);
  const membership = await resolveTenantMembership(env.DB, userId, orgId);
  // Step 20: the plan check at run time (billing lives in the platform database).
  const planCheck = await planStillCovers(env, orgId, message.startedOnPlan);
  const db = await getTenantDb(env, { orgId, tier: record.tier });

  return await db.transaction(async (sql) => {
    // 1. The import must exist in THIS company (row-level security limits the lookup
    //    to app.tenant_id = orgId) and belong to the user in the envelope.
    //    FOR UPDATE serializes batches of the same import, so the counters stay exact.
    const found = await sql<{ status: string; created_by: string }>`
      SELECT status, created_by FROM imports
      WHERE org_id = ${orgId} AND import_id = ${message.importId}
      FOR UPDATE
    `;
    const imp = found[0];
    if (!imp) return { kind: "ignored", reason: "IMPORT_NOT_FOUND_IN_COMPANY" } as const;
    if (imp.created_by !== userId) return { kind: "ignored", reason: "ENVELOPE_USER_MISMATCH" } as const;
    if (imp.status === "refused" || imp.status === "failed") {
      return { kind: "ignored", reason: `IMPORT_${imp.status.toUpperCase()}` } as const;
    }

    // 2. Authority at run time: re-check right before writing orders.
    let refusal: string | null = null;
    if (!membership) {
      refusal = "The user who started this import is no longer a member of the company, so the remaining rows were not imported.";
    } else if (!IMPORT_ROLES.includes(membership.role)) {
      refusal = `The user who started this import no longer has a role that may import orders (now '${membership.role}'), so the remaining rows were not imported.`;
    } else if (!planCheck.ok && message.startedOnPlan) {
      refusal = planEndedReason(message.startedOnPlan, planCheck.current);
    }
    if (refusal) {
      await sql`
        UPDATE imports SET status = 'refused', status_reason = ${refusal}, finished_at = NOW(), updated_at = NOW()
        WHERE org_id = ${orgId} AND import_id = ${message.importId}
      `;
      return { kind: "refused", reason: refusal } as const;
    }

    // 3. Skip rows already in the ledger (a retried or duplicated message).
    const rowNumbers = message.rows.map((r) => r.row_number);
    const done = await sql<{ row_number: number }>`
      SELECT row_number FROM import_rows
      WHERE org_id = ${orgId} AND import_id = ${message.importId} AND row_number = ANY(${rowNumbers}::int[])
    `;
    const doneSet = new Set(done.map((d) => Number(d.row_number)));
    const pending = message.rows.filter((r) => !doneSet.has(r.row_number));
    let imported = 0;
    let failed = 0;

    if (pending.length > 0) {
      // 4. Look up what the rows refer to, in a few queries rather than one per row.
      const customerIds = [...new Set(pending.map((r) => r.customer_id).filter(Boolean))];
      const productIds = [...new Set(pending.map((r) => r.product_id).filter(Boolean))];
      const orderIds = [...new Set(pending.map((r) => r.order_id).filter(Boolean))];
      const customers = new Set(
        (await sql<{ customer_id: string }>`
          SELECT customer_id FROM customers WHERE org_id = ${orgId} AND customer_id = ANY(${customerIds}::text[])
        `).map((c) => c.customer_id)
      );
      const prices = new Map(
        (await sql<{ product_id: string; list_price: string }>`
          SELECT product_id, list_price FROM products WHERE org_id = ${orgId} AND product_id = ANY(${productIds}::text[])
        `).map((p) => [p.product_id, Number(p.list_price)])
      );
      const existingOrders = new Set(
        (await sql<{ order_id: string }>`
          SELECT order_id FROM orders WHERE org_id = ${orgId} AND order_id = ANY(${orderIds}::text[])
        `).map((o) => o.order_id)
      );

      // 5. Group rows into orders and write each valid order with its ledger rows.
      const groups = new Map<string, ImportRow[]>();
      for (const row of pending) {
        const key = row.order_id ? `o:${row.order_id}` : `r:${row.row_number}`;
        const g = groups.get(key);
        if (g) g.push(row);
        else groups.set(key, [row]);
      }

      for (const group of groups.values()) {
        const failures = new Map<number, RowFailure>();
        for (const row of group) {
          const f = validateRowFields(row);
          if (f) failures.set(row.row_number, f);
        }
        const first = group[0];
        if (failures.size === 0) {
          // Order-level checks.
          let orderFailure: RowFailure | null = null;
          if (group.length > MAX_LINES_PER_ORDER) {
            orderFailure = { code: "TOO_MANY_LINES", message: `Order ${first.order_id} has more than ${MAX_LINES_PER_ORDER} lines.` };
          } else if (group.some((r) => r.customer_id !== first.customer_id || r.order_date !== first.order_date)) {
            orderFailure = {
              code: "INCONSISTENT_ORDER",
              message: `Rows of order ${first.order_id} disagree on customer_id or order_date. Every row of one order must have the same customer and date.`,
            };
          } else if (existingOrders.has(first.order_id)) {
            orderFailure = { code: "DUPLICATE_ORDER_ID", message: `Order ${first.order_id} already exists, so it was not imported again.` };
          } else if (!customers.has(first.customer_id)) {
            orderFailure = { code: "CUSTOMER_NOT_FOUND", message: `Customer ${first.customer_id} does not exist in this company.` };
          }
          if (orderFailure) {
            for (const row of group) failures.set(row.row_number, orderFailure);
          } else {
            const seen = new Set<string>();
            for (const row of group) {
              if (!prices.has(row.product_id)) {
                failures.set(row.row_number, { code: "PRODUCT_NOT_FOUND", message: `Product ${row.product_id} does not exist in this company.` });
              } else if (seen.has(row.product_id)) {
                failures.set(row.row_number, {
                  code: "DUPLICATE_PRODUCT_LINE",
                  message: `Product ${row.product_id} appears twice in order ${row.order_id}. Merge the lines into one.`,
                });
              }
              seen.add(row.product_id);
            }
          }
        }

        if (failures.size > 0) {
          // One bad line fails the whole order: a half-imported order is worse than none.
          const firstBad = [...failures.keys()].sort((a, b) => a - b)[0];
          for (const row of group) {
            const own = failures.get(row.row_number) ?? {
              code: "ORDER_HAS_INVALID_ROWS",
              message: `Not imported because another row of order ${row.order_id} (row ${firstBad}) failed.`,
            };
            await recordRow(sql, orgId, message.importId, row, "failed", own);
            failed++;
          }
          continue;
        }

        // Valid order: header, lines (price snapshotted from the catalog) and ledger rows,
        // all in this transaction. Row-level security checks org_id on every insert.
        await sql`
          INSERT INTO orders (org_id, order_id, customer_id, order_date)
          VALUES (${orgId}, ${first.order_id}, ${first.customer_id}, ${first.order_date}::date)
        `;
        let lineNumber = 0;
        for (const row of group) {
          lineNumber++;
          const price = prices.get(row.product_id)!;
          const qty = Number(row.quantity);
          const lineTotal = Math.round(price * qty * 100) / 100;
          await sql`
            INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total)
            VALUES (${orgId}, ${row.order_id}, ${lineNumber}, ${row.product_id}, ${price}, ${qty}, ${lineTotal})
          `;
          await recordRow(sql, orgId, message.importId, row, "imported");
          imported++;
        }
        existingOrders.add(first.order_id);
      }
    }

    const status = await refreshImportCounts(sql, orgId, message.importId);
    return { kind: "processed", imported, failed, skipped: doneSet.size, status } as const;
  });
}

/**
 * Dead-letter handler: a batch that failed every retry. Its unrecorded rows are marked
 * failed (no orders are written here), so the import still finishes and the user sees why.
 */
export async function recordDeadLetteredBatch(env: Env, message: ImportBatchMessage): Promise<ConsumeOutcome> {
  const { orgId } = message.envelope;
  const record = await resolveTenantRecord(env.DB, orgId);
  const db = await getTenantDb(env, { orgId, tier: record.tier });
  return await db.transaction(async (sql) => {
    const found = await sql<{ created_by: string }>`
      SELECT created_by FROM imports WHERE org_id = ${orgId} AND import_id = ${message.importId} FOR UPDATE
    `;
    if (!found[0] || found[0].created_by !== message.envelope.userId) {
      return { kind: "ignored", reason: "IMPORT_NOT_FOUND_IN_COMPANY" } as const;
    }
    let failed = 0;
    for (const row of message.rows) {
      await recordRow(sql, orgId, message.importId, row, "failed", {
        code: "BATCH_FAILED_AFTER_RETRIES",
        message: `Batch ${message.batchNumber} could not be written after several retries (the database was unavailable). Re-import these rows.`,
      });
      failed++;
    }
    const status = await refreshImportCounts(sql, orgId, message.importId);
    return { kind: "processed", imported: 0, failed, skipped: 0, status } as const;
  });
}

/** Seconds to wait before retry N (1-based): 10s, 20s, 40s, 80s, then 5 minutes max. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(10 * 2 ** Math.max(0, attempts - 1), 300);
}

/**
 * The Worker's queue() entry point. Handles both the main queue and its dead-letter queue.
 * Each message is acked or retried on its own, so one bad message doesn't redo the batch.
 */
export async function handleQueueBatch(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  const isDlq = batch.queue === ORDER_IMPORTS_DLQ || batch.queue.endsWith("-dlq");
  for (const msg of batch.messages) {
    const parsed = importBatchMessageSchema.safeParse(msg.body);
    if (!parsed.success) {
      // Retrying a malformed message can never fix it: log and drop.
      console.error(JSON.stringify({ event: "import.malformed_message", queue: batch.queue, messageId: msg.id }));
      msg.ack();
      continue;
    }
    const body = parsed.data;
    const logBase = {
      queue: batch.queue,
      messageId: msg.id,
      attempts: msg.attempts,
      orgId: body.envelope.orgId,
      requestId: body.envelope.requestId,
      importId: body.importId,
      batch: `${body.batchNumber}/${body.totalBatches}`,
    };
    try {
      const outcome = isDlq ? await recordDeadLetteredBatch(env, body) : await processImportBatch(env, body);
      console.log(JSON.stringify({ event: `import.${isDlq ? "dead_lettered" : outcome.kind}`, ...logBase, outcome }));
      msg.ack();
    } catch (err) {
      // Transient (database asleep or unreachable, D1 hiccup, a write conflict with a
      // concurrent copy of this message): retry later. After max_retries the queue
      // moves the message to the dead-letter queue.
      const error = (err instanceof Error ? err.message : String(err)).replace(/:\/\/[^:]+:[^@]+@/, "://[REDACTED]@");
      console.error(JSON.stringify({ event: "import.retry", ...logBase, error }));
      msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
    }
  }
}

// ---------------------------------------------------------------------------
// Status (get_import_status)
// ---------------------------------------------------------------------------
export interface ImportSummary {
  import_id: string;
  source_name: string | null;
  status: string;
  status_reason: string | null;
  total_rows: number;
  rows_imported: number;
  rows_failed: number;
  rows_pending: number;
  finished: boolean;
  created_at: string;
  finished_at: string | null;
}

interface ImportDbRow {
  import_id: string;
  source_name: string | null;
  status: string;
  status_reason: string | null;
  total_rows: number;
  rows_imported: number;
  rows_failed: number;
  created_at: string;
  finished_at: string | null;
}

function toSummary(r: ImportDbRow): ImportSummary {
  const total = Number(r.total_rows);
  const ok = Number(r.rows_imported);
  const bad = Number(r.rows_failed);
  const finished = ["completed", "completed_with_errors", "refused", "failed"].includes(r.status);
  return {
    import_id: r.import_id,
    source_name: r.source_name,
    status: r.status,
    status_reason: r.status_reason,
    total_rows: total,
    rows_imported: ok,
    rows_failed: bad,
    rows_pending: Math.max(0, total - ok - bad),
    finished,
    created_at: new Date(r.created_at).toISOString(),
    finished_at: r.finished_at ? new Date(r.finished_at).toISOString() : null,
  };
}

export const MAX_FAILURES_LISTED = 20;

export async function getImportStatus(env: Env, tenant: TenantContext, importId: string) {
  const db = await getTenantDb(env, tenant);
  return await db.transaction(async (sql) => {
    // Only the signed-in user's own imports, in their own company.
    const rows = await sql<ImportDbRow>`
      SELECT import_id, source_name, status, status_reason, total_rows, rows_imported, rows_failed,
             created_at, finished_at
      FROM imports
      WHERE org_id = ${tenant.orgId} AND import_id = ${importId} AND created_by = ${tenant.userId}
    `;
    if (!rows[0]) return null;
    const failures = await sql<{ row_number: number; order_id: string | null; error_code: string; error_message: string }>`
      SELECT row_number, order_id, error_code, error_message FROM import_rows
      WHERE org_id = ${tenant.orgId} AND import_id = ${importId} AND status = 'failed'
      ORDER BY row_number LIMIT ${MAX_FAILURES_LISTED}
    `;
    const byCode = await sql<{ error_code: string; n: number }>`
      SELECT error_code, COUNT(*)::int AS n FROM import_rows
      WHERE org_id = ${tenant.orgId} AND import_id = ${importId} AND status = 'failed'
      GROUP BY error_code ORDER BY n DESC, error_code
    `;
    return {
      import: toSummary(rows[0]),
      failures: failures.map((f) => ({
        row_number: Number(f.row_number),
        order_id: f.order_id,
        code: f.error_code,
        message: f.error_message,
      })),
      failures_by_code: byCode.map((b) => ({ code: b.error_code, count: Number(b.n) })),
    };
  });
}

export async function listRecentImports(env: Env, tenant: TenantContext, limit = 5): Promise<ImportSummary[]> {
  const db = await getTenantDb(env, tenant);
  return await db.transaction(async (sql) => {
    const rows = await sql<ImportDbRow>`
      SELECT import_id, source_name, status, status_reason, total_rows, rows_imported, rows_failed,
             created_at, finished_at
      FROM imports
      WHERE org_id = ${tenant.orgId} AND created_by = ${tenant.userId}
      ORDER BY created_at DESC LIMIT ${limit}
    `;
    return rows.map(toSummary);
  });
}
