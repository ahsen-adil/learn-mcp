import { currentCallPlan } from "./billing/gate.js";
import { withSpan } from "./observability.js";
/**
 * Sales report tools (step 13): start_sales_report, get_report_status and approve_report.
 *
 * Step 14: these stay as the fallback for clients that don't support the Tasks
 * extension (generate_sales_report in src/report-tasks.ts is the task-based face of the
 * same Workflow). get_report_status now renders the TaskStatus widget, and
 * cancel_sales_report is the fallback for tasks/cancel.
 *
 * They drive the SalesReportWorkflow (src/sales-report-workflow.ts), bound to this same
 * Worker as SALES_REPORT_WORKFLOW. No tool takes a company or user ID: the company and
 * user come from the verified token and travel to the Workflow in the tenant envelope.
 * A report ID from another company is simply not found, because every lookup runs
 * under the caller's company with row-level security.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { TASK_STATUS_URI } from "./resources.js";
import { cancelReportRun } from "./report-tasks.js";
import { z } from "zod";
import { createTenantEnvelope, type TenantContext } from "./tenant.js";
import { enforceWriteRateLimit } from "./rate-limit.js";
import { gateDestructiveAction } from "./security/confirm.js";
import {
  APPROVAL_TIMEOUT,
  CONFIRMATION_TIMEOUT,
  FINAL_STATUSES,
  REPORT_APPROVAL_EVENT,
  REPORT_ID_PATTERN,
  getReport,
  insertReport,
  listRecentReports,
  newReportId,
  periodLabel,
  rowPeriod,
  setReportState,
  type ApprovalPayload,
  type ReportRow,
  type SalesReportParams,
} from "./sales-report.js";

export function toolError(code: string, message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: `### ❌ ${code}\n\n${message}` }],
    structuredContent: { success: false, error: { code, message } },
  };
}

export function sanitize(err: unknown): string {
  return (err instanceof Error ? err.message : String(err))
    .replace(/:\/\/[^:]+:[^@]+@/, "://[REDACTED]@")
    .replace(/\n+/g, " ")
    .slice(0, 300);
}

export const STATUS_ICON: Record<string, string> = {
  queued: "🕒",
  running: "⏳",
  awaiting_confirmation: "❓",
  awaiting_approval: "📝",
  published: "✅",
  rejected: "🚫",
  refused: "⛔",
  expired: "⌛",
  failed: "❌",
  cancelled: "🛑",
};

/** Reads the Workflow instance's own status. Returns null if the engine can't find it. */
export async function workflowStatus(env: Env, reportId: string): Promise<{ status: string; error: string | null } | null> {
  try {
    const instance = await env.SALES_REPORT_WORKFLOW.get(reportId);
    const s = await instance.status();
    const error = s.error ? `${s.error.name}: ${s.error.message}`.slice(0, 300) : null;
    return { status: s.status, error };
  } catch {
    return null;
  }
}

/**
 * The status shown to the model: the report row, unless the Workflow itself has
 * errored or been terminated before the row reached a final status (for example a
 * step that failed every retry). Then the report is shown as failed with the error.
 */
export function effectiveStatus(row: ReportRow, wf: { status: string; error: string | null } | null) {
  const final = FINAL_STATUSES.includes(row.status);
  if (!final && wf && wf.status === "terminated") {
    // Step 14: a terminated run is a cancelled task, even if the row update was lost.
    return { status: "cancelled", reason: "The report's Workflow run was terminated." };
  }
  if (!final && wf && wf.status === "errored") {
    return { status: "failed", reason: wf.error ?? `The Workflow was ${wf.status}.` };
  }
  return { status: row.status as string, reason: row.status_reason };
}

export const reportOutput = z.object({
  report_id: z.string(),
  year: z.number(),
  period: z.string(),
  status: z.string(),
  current_step: z.string(),
  workflow_status: z.string().nullable(),
  reason: z.string().nullable(),
  started_by_you: z.boolean(),
  pages_read: z.number(),
  orders_read: z.number(),
  finished: z.boolean(),
  created_at: z.string(),
  decided_by: z.string().nullable(),
  published_at: z.string().nullable(),
});

export function reportView(row: ReportRow, wf: { status: string; error: string | null } | null, tenant: TenantContext) {
  const eff = effectiveStatus(row, wf);
  return {
    report_id: row.report_id,
    year: row.report_year,
    period: periodLabel(rowPeriod(row)),
    status: eff.status,
    current_step: row.current_step,
    workflow_status: wf?.status ?? null,
    reason: eff.reason,
    started_by_you: row.created_by === tenant.userId,
    pages_read: row.pages_read,
    orders_read: row.orders_read,
    finished: FINAL_STATUSES.includes(eff.status as ReportRow["status"]),
    created_at: row.created_at,
    decided_by: row.decided_by,
    published_at: row.published_at,
  };
}

export function summaryText(row: ReportRow): string {
  const s = row.summary;
  if (!s) return "";
  const fmt = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  const months = s.months.filter((m) => m.orders > 0).map((m) => `${m.month}: ${fmt(m.revenue)} (${m.orders} orders)`);
  return (
    `\n\n**${s.period?.label ?? s.year} summary:** ${s.orders} orders, ${s.units} units, revenue ${fmt(s.revenue)}, average order ${fmt(s.average_order_value)}` +
    (s.best_month ? `, best month ${s.best_month}` : "") +
    `.\n\n**By month:** ${months.length ? months.join("; ") : "no orders"}` +
    `\n\n**Top products:** ${s.products.slice(0, 5).map((p) => `${p.name} (${p.product_id}) ${fmt(p.revenue)}`).join("; ") || "none"}` +
    `\n\n**Top customers:** ${s.customers.slice(0, 5).map((c) => `${c.name} (${c.customer_id}) ${fmt(c.revenue)}`).join("; ") || "none"}` +
    `\n\n${s.product_count} products and ${s.customer_count} customers in total.`
  );
}

/** The short summary returned in structured content (the full report stays in Neon). */
export function shortSummary(row: ReportRow) {
  const s = row.summary;
  if (!s) return null;
  return {
    period: s.period ?? null,
    orders: s.orders,
    units: s.units,
    revenue: s.revenue,
    average_order_value: s.average_order_value,
    best_month: s.best_month,
    months: s.months,
    top_products: s.products.slice(0, 5),
    top_customers: s.customers.slice(0, 5),
    product_count: s.product_count,
    customer_count: s.customer_count,
  };
}

function nextHint(view: ReturnType<typeof reportView>): string {
  switch (view.status) {
    case "queued":
    case "running":
      return "\n\nStill running: check again in a few seconds.";
    case "awaiting_confirmation":
      return `\n\nThis report covers more than 12 months and is waiting for the user who started it to confirm (it is cancelled after ${CONFIRMATION_TIMEOUT}). Clients with Tasks support show the question; otherwise start it again with generate_sales_report and confirm_large: true.`;
    case "awaiting_approval":
      return `\n\nThe report is ready and waiting for an admin to approve it with approve_report (it expires after ${APPROVAL_TIMEOUT}).`;
    case "failed":
      return "\n\nThe job failed after its retries. Start a new report with start_sales_report; already-finished reports are not affected.";
    default:
      return "";
  }
}

export function registerReportTools(server: McpServer, env: Env, tenant: TenantContext): void {
  // ---------------------------------------------------------------------------
  // start_sales_report: creates a Workflow instance and returns its ID at once.
  // ---------------------------------------------------------------------------
  server.registerTool(
    "start_sales_report",
    {
      description:
        "Start building the year-end sales report for one calendar year of the signed-in user's company. " +
        "The report is built in the background by a durable job (it reads the year's orders in pages, totals them by month, product and customer, and saves the report), " +
        "so this tool returns a report_id straight away. Then call get_report_status with that report_id until the status is 'awaiting_approval'. " +
        "A company admin must then approve it with approve_report before it is published.",
      annotations: {
        title: "Start Sales Report",
        readOnlyHint: false,
        destructiveHint: false, // creates a new report; never changes existing data
        idempotentHint: false, // each call starts a new report
        openWorldHint: false,
      },
      inputSchema: {
        year: z
          .number()
          .int()
          .min(2000)
          .max(new Date().getUTCFullYear())
          .describe("The calendar year to report on, e.g. 2025. Must not be in the future."),
      },
      outputSchema: {
        success: z.boolean(),
        report: z.object({ report_id: z.string(), year: z.number(), status: z.string() }).optional(),
        error: z.object({ code: z.string(), message: z.string() }).optional(),
      },
    },
    async ({ year }) => {
      const limited = await enforceWriteRateLimit(env, tenant, "start_sales_report");
      if (limited) return limited;

      const reportId = newReportId();
      const envelope = createTenantEnvelope(tenant);
      try {
        // The row first, so the Workflow always has a row to update.
        await insertReport(env, tenant, envelope, reportId, year);
      } catch (err) {
        return toolError("INTERNAL_ERROR", `The report was not started: ${sanitize(err)}. Try again in a minute.`);
      }

      const params: SalesReportParams = { kind: "sales-report", version: 1, envelope, reportId, year, startedOnPlan: currentCallPlan() };
      try {
        // The instance ID is the report ID, so the row and the run always point at each other.
        await withSpan("workflow.create", { "workflow.name": "sales-report", "report.id": reportId }, () => env.SALES_REPORT_WORKFLOW.create({ id: reportId, params }));
      } catch (err) {
        await setReportState(env, tenant, reportId, { status: "failed", current_step: "done", reason: "The background job could not be started." }).catch(() => {});
        return toolError("WORKFLOW_UNAVAILABLE", `The report job could not be started (${sanitize(err)}). Nothing was built; try again in a minute.`);
      }

      console.log(JSON.stringify({ event: "report.started", orgId: envelope.orgId, requestId: envelope.requestId, reportId, year }));
      return {
        content: [
          {
            type: "text" as const,
            text:
              `### 🕒 Sales report started: ${reportId}\n\n` +
              `The ${year} report is being built in the background. Call get_report_status with report_id "${reportId}" to follow it; ` +
              "when it reaches 'awaiting_approval', a company admin approves it with approve_report.",
          },
        ],
        structuredContent: { success: true, report: { report_id: reportId, year, status: "queued" } },
      };
    }
  );

  // ---------------------------------------------------------------------------
  // get_report_status: read-only. The caller's company's reports only.
  // ---------------------------------------------------------------------------
  registerAppTool(
    server,
    "get_report_status",
    {
      description:
        "Check a year-end sales report of the signed-in user's company: its status (queued, running, awaiting_approval, published, rejected, refused, expired or failed), " +
        "the step it is on, any error, and, once it is built, a short summary (totals, months, top 5 products and customers). " +
        "Pass the report_id returned by start_sales_report. Without report_id it lists the company's 5 most recent reports. " +
        "While the status is 'queued' or 'running', wait a few seconds and check again. Shown in the TaskStatus widget.",
      _meta: { ui: { resourceUri: TASK_STATUS_URI } },
      annotations: {
        title: "Get Sales Report Status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        report_id: z
          .string()
          .regex(REPORT_ID_PATTERN, "Must be a report_id returned by start_sales_report, e.g. rpt_0123…")
          .optional()
          .describe("The report_id returned by start_sales_report. Omit to list recent reports."),
      },
      outputSchema: {
        success: z.boolean(),
        report: reportOutput.optional(),
        summary: z.any().nullable().optional(),
        recent_reports: z.array(reportOutput).optional(),
        error: z.object({ code: z.string(), message: z.string() }).optional(),
      },
    },
    async ({ report_id }) => {
      try {
        if (!report_id) {
          const rows = await listRecentReports(env, tenant);
          const views = await Promise.all(rows.map(async (r) => reportView(r, await workflowStatus(env, r.report_id), tenant)));
          return {
            content: [
              {
                type: "text" as const,
                text: views.length
                  ? `### Recent sales reports\n\n${views
                      .map((v) => `- ${STATUS_ICON[v.status] ?? "•"} **${v.report_id}** (${v.year}): ${v.status}, step ${v.current_step}${v.started_by_you ? " (yours)" : ""}`)
                      .join("\n")}`
                  : "Your company has no sales reports yet. Use start_sales_report to start one.",
              },
            ],
            structuredContent: { success: true, recent_reports: views },
          };
        }

        const row = await getReport(env, tenant, report_id);
        if (!row) {
          return toolError(
            "REPORT_NOT_FOUND",
            `No report ${report_id} exists in your company. Call get_report_status without report_id to list your company's recent reports.`
          );
        }
        const view = reportView(row, await workflowStatus(env, row.report_id), tenant);
        return {
          content: [
            {
              type: "text" as const,
              text:
                `### ${STATUS_ICON[view.status] ?? "•"} Sales report ${view.report_id} (${view.year}): ${view.status}\n\n` +
                `Step: ${view.current_step}. Pages read: ${view.pages_read}, orders read: ${view.orders_read}.` +
                (view.reason ? `\n\n**Reason:** ${view.reason}` : "") +
                (view.published_at ? `\n\nPublished ${view.published_at}, approved by ${view.decided_by}.` : "") +
                summaryText(row) +
                nextHint(view),
            },
          ],
          structuredContent: { success: true, report: view, summary: shortSummary(row) },
        };
      } catch (err) {
        return toolError("INTERNAL_ERROR", `Could not read the report status: ${sanitize(err)}. Try again shortly.`);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // approve_report: admins only. Sends the approval event the publish step waits for.
  // ---------------------------------------------------------------------------
  server.registerTool(
    "approve_report",
    {
      description:
        "Approve (or reject) a year-end sales report of the signed-in user's company that is 'awaiting_approval', so it is published (admins only). " +
        "Approving sends an event to the waiting report job; the job re-checks that you are still an admin right before it publishes. " +
        "Call get_report_status afterwards to see it published.",
      annotations: {
        title: "Approve Sales Report",
        readOnlyHint: false,
        destructiveHint: false, // publishes a report; deletes nothing
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        report_id: z
          .string()
          .regex(REPORT_ID_PATTERN, "Must be a report_id returned by start_sales_report, e.g. rpt_0123…")
          .describe("The report_id of a report whose status is 'awaiting_approval'."),
        decision: z
          .enum(["approve", "reject"])
          .default("approve")
          .describe("'approve' publishes the report; 'reject' closes it without publishing."),
        note: z.string().max(500).optional().describe("Optional short note recorded with the decision."),
      },
      outputSchema: {
        success: z.boolean(),
        report: z.object({ report_id: z.string(), decision: z.string(), status: z.string() }).optional(),
        error: z.object({ code: z.string(), message: z.string() }).optional(),
      },
    },
    async ({ report_id, decision, note }) => {
      const limited = await enforceWriteRateLimit(env, tenant, "approve_report");
      if (limited) return limited;

      // The role was re-read from D1 for this request, so a demoted admin is refused here.
      if (tenant.role !== "admin") {
        return toolError("FORBIDDEN", "Only company admins can approve sales reports. Ask an admin of your company to approve it.");
      }

      try {
        const row = await getReport(env, tenant, report_id);
        if (!row) {
          return toolError("REPORT_NOT_FOUND", `No report ${report_id} exists in your company.`);
        }
        if (row.status !== "awaiting_approval") {
          return toolError(
            "REPORT_NOT_AWAITING_APPROVAL",
            `Report ${report_id} is '${row.status}', not 'awaiting_approval'. ` +
              (row.status === "queued" || row.status === "running"
                ? "It is still being built: check get_report_status and approve it once it is ready."
                : "It has already finished, so there is nothing to approve.")
          );
        }

        const payload: ApprovalPayload = {
          orgId: tenant.orgId,
          reportId: report_id,
          approverId: tenant.userId,
          decision,
          note: note ?? null,
          requestId: crypto.randomUUID(),
        };
        const instance = await env.SALES_REPORT_WORKFLOW.get(report_id);
        await instance.sendEvent({ type: REPORT_APPROVAL_EVENT, payload });
        console.log(JSON.stringify({ event: "report.decision_sent", orgId: tenant.orgId, requestId: payload.requestId, reportId: report_id, decision }));

        return {
          content: [
            {
              type: "text" as const,
              text:
                `### ${decision === "approve" ? "✅ Approval sent" : "🚫 Rejection sent"} for ${report_id}\n\n` +
                (decision === "approve"
                  ? "The report job is publishing it now (after re-checking that you are still an admin). "
                  : "The report job is closing it without publishing. ") +
                "Call get_report_status in a few seconds to confirm.",
            },
          ],
          structuredContent: { success: true, report: { report_id, decision, status: "decision_sent" } },
        };
      } catch (err) {
        return toolError("INTERNAL_ERROR", `The decision was not sent: ${sanitize(err)}. Try again shortly.`);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // cancel_sales_report (step 14): the fallback for tasks/cancel.
  // ---------------------------------------------------------------------------
  server.registerTool(
    "cancel_sales_report",
    {
      description:
        "Cancel a sales report of the signed-in user's company that has not finished: it stops the background job (its Workflow run is terminated) and marks the report cancelled. " +
        "Only the user who started the report or a company admin can cancel it. A published, rejected or otherwise finished report cannot be cancelled. " +
        "Use this when the client does not support MCP Tasks; with Tasks, cancel the task instead.",
      annotations: {
        title: "Cancel Sales Report",
        readOnlyHint: false,
        destructiveHint: true, // stops a running job; the partial work is discarded
        idempotentHint: true, // cancelling a cancelled report changes nothing
        openWorldHint: false,
      },
      inputSchema: {
        report_id: z
          .string()
          .regex(REPORT_ID_PATTERN, "Must be a report_id returned by start_sales_report or generate_sales_report, e.g. rpt_0123…")
          .describe("The report_id of the report to cancel."),
        confirmation_token: z
          .string()
          .max(2048)
          .optional()
          .describe("Leave empty the first time. Send back the token from the confirmation request, after the user has agreed."),
        confirm_text: z
          .string()
          .max(64)
          .optional()
          .describe("What the user typed to confirm: the report_id being cancelled."),
      },
      outputSchema: {
        success: z.boolean(),
        report: z.object({ report_id: z.string(), status: z.string(), workflow_terminated: z.boolean() }).optional(),
        error: z.object({ code: z.string(), message: z.string() }).optional(),
      },
    },
    async ({ report_id, confirmation_token, confirm_text }) => {
      const limited = await enforceWriteRateLimit(env, tenant, "cancel_sales_report");
      if (limited) return limited;
      // Step 16: stopping a job throws away its partial work, so the user confirms first.
      const gate = await gateDestructiveAction(
        env,
        tenant,
        {
          tool: "cancel_sales_report",
          args: { report_id },
          target: report_id,
          consequence: `This stops report ${report_id} if it is still running. Its partial work is discarded and nothing is published.`,
          pending: { success: false },
        },
        { confirmation_token, confirm_text }
      );
      if (gate) return gate;
      try {
        const outcome = await cancelReportRun(env, tenant, report_id);
        switch (outcome.kind) {
          case "not_found":
            return toolError("REPORT_NOT_FOUND", `No report ${report_id} exists in your company.`);
          case "forbidden":
            return toolError("FORBIDDEN", "Only the user who started this report or a company admin can cancel it.");
          case "already_finished":
            return toolError("REPORT_ALREADY_FINISHED", `Report ${report_id} is already '${outcome.status}', so there is nothing to cancel.`);
          case "cancelled":
            return {
              content: [{ type: "text" as const, text: `### 🛑 Report ${report_id} cancelled\n\nIts background job was stopped; nothing more will be built or published.` }],
              structuredContent: { success: true, report: { report_id, status: "cancelled", workflow_terminated: outcome.terminated } },
            };
        }
      } catch (err) {
        return toolError("INTERNAL_ERROR", `The report was not cancelled: ${sanitize(err)}. Try again shortly.`);
      }
    }
  );
}
