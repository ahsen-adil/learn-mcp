/**
 * Bulk import tools (step 12): bulk_import_orders (producer) and get_import_status.
 *
 * Neither tool takes a company or user ID. The company and user come from the
 * verified token, and travel to the queue consumer inside the tenant envelope.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createTenantEnvelope, type TenantContext } from "./tenant.js";
import { enforceWriteRateLimit } from "./rate-limit.js";
import {
  CSV_COLUMNS,
  CsvImportError,
  IMPORT_ROLES,
  ImportQueueError,
  MAX_CSV_CHARS,
  MAX_FAILURES_LISTED,
  MAX_IMPORT_ROWS,
  ROWS_PER_MESSAGE,
  getImportStatus,
  listRecentImports,
  parseOrdersCsv,
  startImport,
  type ImportSummary,
} from "./imports.js";

function toolError(code: string, message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: `### ❌ ${code}\n\n${message}` }],
    structuredContent: { success: false, error: { code, message } },
  };
}

function sanitize(err: unknown): string {
  return (err instanceof Error ? err.message : String(err))
    .replace(/:\/\/[^:]+:[^@]+@/, "://[REDACTED]@")
    .replace(/\n+/g, " ")
    .slice(0, 300);
}

const importSummaryOutput = z.object({
  import_id: z.string(),
  source_name: z.string().nullable(),
  status: z.string(),
  status_reason: z.string().nullable(),
  total_rows: z.number(),
  rows_imported: z.number(),
  rows_failed: z.number(),
  rows_pending: z.number(),
  finished: z.boolean(),
  created_at: z.string(),
  finished_at: z.string().nullable(),
});

const STATUS_ICON: Record<string, string> = {
  queued: "🕒",
  processing: "⏳",
  completed: "✅",
  completed_with_errors: "⚠️",
  refused: "⛔",
  failed: "❌",
};

function summaryLine(s: ImportSummary): string {
  return (
    `${STATUS_ICON[s.status] ?? "•"} **${s.import_id}**${s.source_name ? ` (${s.source_name})` : ""}: ${s.status}, ` +
    `${s.rows_imported} imported, ${s.rows_failed} failed, ${s.rows_pending} pending of ${s.total_rows}`
  );
}

export function registerImportTools(server: McpServer, env: Env, tenant: TenantContext): void {
  // ---------------------------------------------------------------------------
  // bulk_import_orders: producer. Records the import and enqueues it; returns at once.
  // ---------------------------------------------------------------------------
  server.registerTool(
    "bulk_import_orders",
    {
      description:
        "Start a background import of past sales orders from CSV text, for the signed-in user's company (admins only). " +
        `The first line must be the header ${CSV_COLUMNS.join(",")} (any column order). Each row is one order line; ` +
        "rows with the same order_id become one order, and they must share customer_id and order_date (YYYY-MM-DD). " +
        "Unit prices are taken from the current catalog. " +
        `Limits: ${MAX_IMPORT_ROWS} rows and ${MAX_CSV_CHARS.toLocaleString("en-US")} characters per import. ` +
        "The tool only checks the header and size, queues the rows and returns an import_id straight away; rows are validated and written in the background. " +
        "Then call get_import_status with that import_id to follow progress and see which rows failed and why. " +
        "Existing order IDs are never overwritten: they are reported as failed rows.",
      annotations: {
        title: "Bulk Import Orders (CSV)",
        readOnlyHint: false,
        destructiveHint: false, // adds orders; never changes or deletes existing ones
        idempotentHint: false, // each call starts a new import
        openWorldHint: false,
      },
      inputSchema: {
        csv: z
          .string()
          .min(1)
          .max(MAX_CSV_CHARS)
          .describe(`The CSV text, header first: ${CSV_COLUMNS.join(",")}. Example row: ORD-2025-0001,CUST-101,2025-03-14,PROD-101,2`),
        source_name: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Optional label to recognise this import later, e.g. the file name 'orders-2025.csv'."),
      },
      outputSchema: {
        success: z.boolean(),
        import: z
          .object({
            import_id: z.string(),
            status: z.string(),
            total_rows: z.number(),
            total_batches: z.number(),
            rows_per_batch: z.number(),
          })
          .optional(),
        error: z.object({ code: z.string(), message: z.string() }).optional(),
      },
    },
    async ({ csv, source_name }) => {
      const limited = await enforceWriteRateLimit(env, tenant, "bulk_import_orders");
      if (limited) return limited;

      if (!IMPORT_ROLES.includes(tenant.role)) {
        return toolError(
          "FORBIDDEN",
          "Only company admins can run bulk imports. Ask an admin of your company to run it, or to change your role."
        );
      }

      let rows;
      try {
        rows = parseOrdersCsv(csv);
      } catch (err) {
        if (err instanceof CsvImportError) return toolError(err.code, err.message);
        throw err;
      }

      try {
        const result = await startImport(env, tenant, createTenantEnvelope(tenant), rows, source_name ?? null);
        return {
          content: [
            {
              type: "text" as const,
              text:
                `### 🕒 Import queued: ${result.import_id}\n\n` +
                `${result.total_rows} rows in ${result.total_batches} batch(es) are being imported in the background. ` +
                `Call get_import_status with import_id "${result.import_id}" to see progress and any failed rows.`,
            },
          ],
          structuredContent: {
            success: true,
            import: {
              import_id: result.import_id,
              status: result.status,
              total_rows: result.total_rows,
              total_batches: result.total_batches,
              rows_per_batch: ROWS_PER_MESSAGE,
            },
          },
        };
      } catch (err) {
        if (err instanceof ImportQueueError) {
          return toolError("QUEUE_UNAVAILABLE", "The import could not be queued, so it was marked failed and nothing will be written. Try again in a minute.");
        }
        return toolError("INTERNAL_ERROR", `The import was not started: ${sanitize(err)}. Try again in a minute.`);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // get_import_status: read-only. The caller's own imports only.
  // ---------------------------------------------------------------------------
  server.registerTool(
    "get_import_status",
    {
      description:
        "Check a bulk order import started by the signed-in user: rows imported, rows failed (with reasons) and rows still pending, and whether it has finished. " +
        "Pass the import_id returned by bulk_import_orders. Without import_id it lists the user's 5 most recent imports. " +
        `At most ${MAX_FAILURES_LISTED} failed rows are listed, plus a count of failures by reason. ` +
        "While the import is 'queued' or 'processing', wait a few seconds and check again.",
      annotations: {
        title: "Get Import Status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        import_id: z
          .string()
          .regex(/^imp_[a-f0-9]{32}$/, "Must be an import_id returned by bulk_import_orders, e.g. imp_0123…")
          .optional()
          .describe("The import_id returned by bulk_import_orders. Omit to list recent imports."),
      },
      outputSchema: {
        success: z.boolean(),
        import: importSummaryOutput.nullable().optional(),
        failures: z
          .array(z.object({ row_number: z.number(), order_id: z.string().nullable(), code: z.string(), message: z.string() }))
          .optional(),
        failures_by_code: z.array(z.object({ code: z.string(), count: z.number() })).optional(),
        more_failures_not_listed: z.number().optional(),
        recent_imports: z.array(importSummaryOutput).optional(),
        error: z.object({ code: z.string(), message: z.string() }).optional(),
      },
    },
    async ({ import_id }) => {
      try {
        if (!import_id) {
          const recent = await listRecentImports(env, tenant);
          return {
            content: [
              {
                type: "text" as const,
                text: recent.length
                  ? `### Your recent imports\n\n${recent.map((s) => `- ${summaryLine(s)}`).join("\n")}`
                  : "You have not started any imports yet. Use bulk_import_orders to start one.",
              },
            ],
            structuredContent: { success: true, recent_imports: recent },
          };
        }

        const result = await getImportStatus(env, tenant, import_id);
        if (!result) {
          return toolError(
            "IMPORT_NOT_FOUND",
            `No import ${import_id} was started by you in this company. Call get_import_status without import_id to list your recent imports.`
          );
        }
        const s = result.import;
        const more = Math.max(0, s.rows_failed - result.failures.length);
        const failureText = result.failures.length
          ? `\n\n**Failed rows** (row 1 is the first line after the header):\n` +
            result.failures.map((f) => `- Row ${f.row_number}${f.order_id ? ` (${f.order_id})` : ""}: ${f.code}: ${f.message}`).join("\n") +
            (more ? `\n- …and ${more} more. By reason: ${result.failures_by_code.map((b) => `${b.code} ${b.count}`).join(", ")}` : "")
          : "";
        const next = s.finished
          ? s.rows_failed > 0
            ? "\n\nFix the failed rows and import just those rows again; rows already imported will be reported as DUPLICATE_ORDER_ID if re-sent."
            : ""
          : "\n\nStill running: check again in a few seconds.";
        return {
          content: [
            {
              type: "text" as const,
              text: `### Import status\n\n${summaryLine(s)}${s.status_reason ? `\n\n**Reason:** ${s.status_reason}` : ""}${failureText}${next}`,
            },
          ],
          structuredContent: {
            success: true,
            import: s,
            failures: result.failures,
            failures_by_code: result.failures_by_code,
            more_failures_not_listed: more,
          },
        };
      } catch (err) {
        return toolError("INTERNAL_ERROR", `Could not read the import status: ${sanitize(err)}. Try again shortly.`);
      }
    }
  );
}
