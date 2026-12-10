import { currentCallPlan } from "./billing/gate.js";
import { withSpan } from "./observability.js";
/**
 * Step 14: the sales report Workflow as an MCP task (`io.modelcontextprotocol/tasks`).
 *
 *   tools/call generate_sales_report ──> sales_reports row + Workflow instance (same ID)
 *        └─ returns a task handle at once: { resultType: "task", taskId: <report_id>, status: "working", ... }
 *   tasks/get    { taskId } ──> the row (kept up to date by the Workflow) + instance.status()
 *                              working → input_required → working → completed | failed | cancelled
 *   tasks/update { taskId, inputResponses } ──> instance.sendEvent("report-confirmation")
 *   tasks/cancel { taskId } ──> instance.terminate() + row marked cancelled
 *
 * Why the task ID is the Workflow instance ID (and the report ID): this Worker is
 * stateless, so any copy of it must be able to answer tasks/get. The instance and the
 * row are both durable and both found from the ID alone; nothing lives in memory.
 *
 * Ownership: every handler looks the ID up under the caller's company, with row-level
 * security (getReport). A task ID from another company is "not found" (-32602), exactly
 * like an ID that never existed, so a guessed ID reveals nothing.
 *
 * Clients that don't declare the extension get the plain step 13 behaviour instead: a
 * report_id they follow with get_report_status (the fallback tools stay registered).
 */
import { McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { createTenantEnvelope, type TenantContext } from "./tenant.js";
import { enforceWriteRateLimit } from "./rate-limit.js";
import { TASK_STATUS_URI } from "./resources.js";
import {
  CANCELLABLE_STATUSES,
  CONFIRM_ABOVE_MONTHS,
  CONFIRMATION_KEY,
  CONFIRMATION_TIMEOUT,
  MAX_REPORT_MONTHS,
  MONTH_PATTERN,
  REPORT_CONFIRMATION_EVENT,
  REPORT_ID_PATTERN,
  cancelReport,
  getReport,
  insertReport,
  monthsPeriod,
  newReportId,
  periodLabel,
  periodMonths,
  rowPeriod,
  setReportState,
  type ConfirmationPayload,
  type ReportRow,
  type SalesReportParams,
} from "./sales-report.js";
import { STATUS_ICON, reportView, sanitize, shortSummary, summaryText, toolError, workflowStatus } from "./report-tools.js";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";

/** How long a finished task stays readable. Reports are kept for good, so this is generous. */
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** How often the client should poll tasks/get while the task is working. */
export const TASK_POLL_INTERVAL_MS = 3000;

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";
const TERMINAL_TASK_STATUSES: ReadonlyArray<TaskStatus> = ["completed", "failed", "cancelled"];

/** The Task object of the extension (field names as in SEP-2663). */
export interface Task {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
}

/** A task as tasks/get returns it: the Task plus the payload of its current status. */
export interface DetailedTask extends Task {
  inputRequests?: Record<string, { method: "elicitation/create"; params: Record<string, unknown> }>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

// -----------------------------------------------------------------------------
// Client support
// -----------------------------------------------------------------------------

/**
 * The parts of the SDK's request context this module reads. Typed narrowly here so the
 * module does not depend on the SDK's internal context types.
 */
interface CtxLike {
  mcpReq?: { envelope?: Record<string, unknown>; inputResponses?: Record<string, unknown> };
}

/**
 * Did this request's client declare the Tasks extension? On protocol 2026-07-28 the
 * client sends its capabilities on every request, in the `_meta` envelope; on older
 * revisions they came once, with `initialize`.
 */
export function clientSupportsTasks(server: McpServer, ctx: unknown): boolean {
  const envelope = (ctx as CtxLike | undefined)?.mcpReq?.envelope;
  const perRequest = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
  if (perRequest?.extensions?.[TASKS_EXTENSION_ID] !== undefined) return true;
  const legacy = server.server.getClientCapabilities() as { extensions?: Record<string, unknown> } | undefined;
  return legacy?.extensions?.[TASKS_EXTENSION_ID] !== undefined;
}

// -----------------------------------------------------------------------------
// Row + Workflow status → Task
// -----------------------------------------------------------------------------

/** Postgres `timestamptz::text` ("2026-12-09 07:00:00.12+00") → ISO 8601. */
export function toIso(pgTime: string): string {
  let t = pgTime.trim().replace(" ", "T");
  if (/[+-]\d\d$/.test(t)) t += ":00";
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? pgTime : d.toISOString();
}

/**
 * Maps a report to its task status. The report "task" is building the report, so it is
 * completed once the report is saved (the admin approval of step 13 is a separate
 * business step that happens after the task's result is ready).
 */
export function taskStatusOf(row: ReportRow, wf: { status: string; error: string | null } | null): { status: TaskStatus; message: string } {
  const progress = `Read ${row.pages_read} page(s), ${row.orders_read.toLocaleString("en-US")} orders so far.`;
  // The Workflow's own status wins while the row is not finished.
  const rowFinished = ["published", "rejected", "refused", "expired", "failed", "cancelled"].includes(row.status);
  if (!rowFinished && wf?.status === "terminated") {
    return { status: "cancelled", message: "The report's Workflow run was terminated." };
  }
  if (!rowFinished && wf?.status === "errored") {
    return { status: "failed", message: `The report job failed after its retries: ${wf.error ?? "unknown error"}.` };
  }
  switch (row.status) {
    case "queued":
      return { status: "working", message: "Queued: the report job is starting." };
    case "running":
      return { status: "working", message: `Building the ${periodLabel(rowPeriod(row))} report (${row.current_step}). ${progress}` };
    case "awaiting_confirmation":
      // tasks/update marks the answer as received; the Workflow then checks it.
      return row.current_step === "confirmation-received"
        ? { status: "working", message: "Answer received: checking it and continuing." }
        : { status: "input_required", message: row.confirmation_message ?? "Waiting for you to confirm this large report." };
    case "cancelled":
      return { status: "cancelled", message: row.status_reason ?? "The report was cancelled." };
    case "failed":
      return { status: "failed", message: row.status_reason ?? "The report job failed." };
    case "refused":
    case "expired":
      // Refused or expired after the report was built: the result exists. Before that: failed.
      return row.summary
        ? { status: "completed", message: `The report was built; afterwards it was ${row.status}: ${row.status_reason ?? ""}`.trim() }
        : { status: "failed", message: row.status_reason ?? `The report was ${row.status}.` };
    case "awaiting_approval":
      return { status: "completed", message: "The report is built and saved. A company admin can now publish it with approve_report." };
    case "published":
      return { status: "completed", message: "The report is built and published." };
    case "rejected":
      return { status: "completed", message: "The report was built; an admin rejected it for publication." };
    default:
      return { status: "working", message: progress };
  }
}

/** The finished report as a CallToolResult: what tools/call would have returned. */
export function reportCallToolResult(row: ReportRow, wf: { status: string; error: string | null } | null, tenant: TenantContext) {
  const view = reportView(row, wf, tenant);
  return {
    content: [
      {
        type: "text" as const,
        text:
          `### ${STATUS_ICON[view.status] ?? "•"} Sales report ${view.report_id} (${view.period}): ${view.status}` +
          (view.reason ? `\n\n**Note:** ${view.reason}` : "") +
          summaryText(row) +
          (view.status === "awaiting_approval" ? "\n\nA company admin can publish it with approve_report." : ""),
      },
    ],
    structuredContent: { success: true, report: view, summary: shortSummary(row) },
    isError: false,
  };
}

export function buildTask(row: ReportRow, wf: { status: string; error: string | null } | null, tenant: TenantContext, detailed: boolean): DetailedTask {
  const { status, message } = taskStatusOf(row, wf);
  const task: DetailedTask = {
    taskId: row.report_id,
    status,
    statusMessage: message,
    createdAt: toIso(row.created_at),
    lastUpdatedAt: toIso(row.updated_at),
    ttlMs: TASK_TTL_MS,
    ...(TERMINAL_TASK_STATUSES.includes(status) ? {} : { pollIntervalMs: TASK_POLL_INTERVAL_MS }),
  };
  if (!detailed) return task;
  if (status === "input_required") {
    task.inputRequests = {
      [row.confirmation_key ?? CONFIRMATION_KEY]: {
        method: "elicitation/create",
        params: {
          mode: "form",
          message: row.confirmation_message ?? "This report covers more than 12 months. Do you want to run it?",
          requestedSchema: {
            type: "object",
            properties: {
              confirm: {
                type: "boolean",
                title: "Run this large report",
                description: `Yes builds the report; no cancels it. Unanswered, it is cancelled after ${CONFIRMATION_TIMEOUT}.`,
                default: false,
              },
            },
            required: ["confirm"],
          },
        },
      },
    };
  } else if (status === "completed") {
    task.result = reportCallToolResult(row, wf, tenant);
  } else if (status === "failed") {
    task.error = { code: ProtocolErrorCode.InternalError, message };
  }
  return task;
}

function taskNotFound(): ProtocolError {
  // The same answer for "never existed" and "belongs to another company".
  return new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");
}

const taskIdSchema = z.string().max(100);

/** Loads a task of the caller's company, or throws "not found". */
async function loadTask(env: Env, tenant: TenantContext, taskId: string): Promise<ReportRow> {
  if (!REPORT_ID_PATTERN.test(taskId)) throw taskNotFound();
  const row = await getReport(env, tenant, taskId);
  if (!row) throw taskNotFound();
  return row;
}

// -----------------------------------------------------------------------------
// Cancellation (shared by tasks/cancel and the cancel_sales_report fallback tool)
// -----------------------------------------------------------------------------

export type CancelOutcome =
  | { kind: "not_found" }
  | { kind: "forbidden" }
  | { kind: "already_finished"; status: string }
  | { kind: "cancelled"; terminated: boolean };

/**
 * Cancels a report that is still being built: terminates its Workflow run (so no more
 * steps run) and marks the row cancelled with who did it. Only the user who started it
 * or a company admin may cancel. `allowed` lists the statuses it may be cancelled from.
 */
export async function cancelReportRun(
  env: Env,
  tenant: TenantContext,
  reportId: string,
  allowed: ReadonlyArray<string> = CANCELLABLE_STATUSES
): Promise<CancelOutcome> {
  const row = REPORT_ID_PATTERN.test(reportId) ? await getReport(env, tenant, reportId) : null;
  if (!row) return { kind: "not_found" };
  if (row.created_by !== tenant.userId && tenant.role !== "admin") return { kind: "forbidden" };
  if (!allowed.includes(row.status)) return { kind: "already_finished", status: row.status };

  // Terminate first, so the run cannot write anything after the row says cancelled.
  let terminated = false;
  try {
    const instance = await env.SALES_REPORT_WORKFLOW.get(reportId);
    await instance.terminate();
    terminated = true;
  } catch (err) {
    // Already finished or errored: there is nothing left to stop.
    console.log(JSON.stringify({ event: "report.terminate_skipped", orgId: tenant.orgId, reportId, error: sanitize(err) }));
  }
  const who = row.created_by === tenant.userId ? "the user who started it" : "a company admin";
  await cancelReport(env, tenant, reportId, `Cancelled by ${who}.`, tenant.userId);
  console.log(JSON.stringify({ event: "report.cancelled", orgId: tenant.orgId, reportId, by: tenant.userId, terminated }));
  return { kind: "cancelled", terminated };
}

// -----------------------------------------------------------------------------
// Registration
// -----------------------------------------------------------------------------

const monthInput = (what: string) =>
  z.string().regex(MONTH_PATTERN, "Must be a month in YYYY-MM format, e.g. 2025-01").describe(what);

export function registerReportTasks(server: McpServer, env: Env, tenant: TenantContext): void {
  // Advertise the extension. No settings are defined yet: an empty object means support.
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION_ID]: {} } });

  // ---------------------------------------------------------------------------
  // generate_sales_report: task-based when the client supports Tasks.
  // ---------------------------------------------------------------------------
  registerAppTool(
    server,
    "generate_sales_report",
    {
      description:
        "Build a sales report for the signed-in user's company over a range of whole months (up to 36): totals, revenue by month, top products and top customers. " +
        "It runs as a long background job. Clients that support MCP Tasks get a task to track (progress, then the finished report as the task's result; it can be cancelled). " +
        "Other clients get a report_id: follow it with get_report_status and cancel it with cancel_sales_report. " +
        `A report longer than ${CONFIRM_ABOVE_MONTHS} months first asks the user to confirm its size. ` +
        "Without Tasks support, ask the user yourself and pass confirm_large: true only after they agree. Shown in the TaskStatus widget.",
      _meta: { ui: { resourceUri: TASK_STATUS_URI } },
      annotations: {
        title: "Generate Sales Report",
        readOnlyHint: false, // writes a report record
        destructiveHint: false, // never changes existing data
        idempotentHint: false, // each call starts a new report
        openWorldHint: false,
      },
      inputSchema: {
        from_month: monthInput("First month of the report, inclusive (YYYY-MM)."),
        to_month: monthInput("Last month of the report, inclusive (YYYY-MM). Not in the future."),
        confirm_large: z
          .boolean()
          .optional()
          .describe(
            `Only for clients without Tasks support: set true after the user has confirmed a report longer than ${CONFIRM_ABOVE_MONTHS} months. Ignored when the client supports Tasks (it asks the user itself).`
          ),
      },
    },
    async ({ from_month, to_month, confirm_large }, ctx) => {
      if (from_month > to_month) {
        return toolError("INVALID_PERIOD", `from_month (${from_month}) is after to_month (${to_month}). Swap them or pick a valid range.`);
      }
      const nowMonth = new Date().toISOString().slice(0, 7);
      if (to_month > nowMonth) {
        return toolError("INVALID_PERIOD", `to_month (${to_month}) is in the future. The latest month you can report on is ${nowMonth}.`);
      }
      if (from_month < "2000-01") {
        return toolError("INVALID_PERIOD", "Reports start from 2000-01 at the earliest.");
      }
      const period = monthsPeriod(from_month, to_month);
      const months = periodMonths(period).length;
      if (months > MAX_REPORT_MONTHS) {
        return toolError("PERIOD_TOO_LONG", `The range covers ${months} months; one report covers at most ${MAX_REPORT_MONTHS}. Split it into smaller reports.`);
      }

      const asTask = clientSupportsTasks(server, ctx);
      const large = months > CONFIRM_ABOVE_MONTHS;
      // Plain two-call fallback: without Tasks there is no input_required, so the model
      // must ask the user and call again with confirm_large: true. Nothing starts yet.
      if (large && !asTask && confirm_large !== true) {
        return {
          content: [
            {
              type: "text" as const,
              text:
                `### ❓ Confirmation needed\n\nThis report covers ${months} months (${periodLabel(period)}), more than the usual ${CONFIRM_ABOVE_MONTHS}. ` +
                "Nothing has started. Ask the user whether to run it; if they agree, call generate_sales_report again with the same months and confirm_large: true.",
            },
          ],
          structuredContent: { success: false, confirmation_required: true, months, period: periodLabel(period) },
        };
      }

      const limited = await enforceWriteRateLimit(env, tenant, "generate_sales_report");
      if (limited) return limited;

      const reportId = newReportId();
      const envelope = createTenantEnvelope(tenant);
      try {
        // The row first: a task handle must resolve in tasks/get before it is returned.
        await insertReport(env, tenant, envelope, reportId, period);
      } catch (err) {
        return toolError("INTERNAL_ERROR", `The report was not started: ${sanitize(err)}. Try again in a minute.`);
      }
      const params: SalesReportParams = {
        kind: "sales-report",
        version: 2,
        envelope,
        reportId,
        year: Number(period.from.slice(0, 4)),
        period,
        // Tasks clients answer the size question through input_required; the fallback
        // already asked (confirm_large), so its run does not wait.
        needsConfirmation: large && asTask,
        // Step 20: checked again at each run-time check of the Workflow.
        startedOnPlan: currentCallPlan(),
      };
      try {
        await withSpan("workflow.create", { "workflow.name": "sales-report", "report.id": reportId }, () => env.SALES_REPORT_WORKFLOW.create({ id: reportId, params }));
      } catch (err) {
        await setReportState(env, tenant, reportId, { status: "failed", current_step: "done", reason: "The background job could not be started." }).catch(() => {});
        return toolError("WORKFLOW_UNAVAILABLE", `The report job could not be started (${sanitize(err)}). Nothing was built; try again in a minute.`);
      }
      console.log(JSON.stringify({ event: "report.started", orgId: envelope.orgId, requestId: envelope.requestId, reportId, months, asTask }));

      if (asTask) {
        const row = await getReport(env, tenant, reportId);
        if (row) {
          // CreateTaskResult: the Task fields, flattened into the result.
          const task = buildTask(row, null, tenant, false);
          return { resultType: "task", ...task, content: [] } as unknown as { content: [] };
        }
      }
      return {
        content: [
          {
            type: "text" as const,
            text:
              `### 🕒 Sales report started: ${reportId}\n\n` +
              `The ${periodLabel(period)} report is being built in the background. Call get_report_status with report_id "${reportId}" to follow it, ` +
              "or cancel_sales_report to stop it.",
          },
        ],
        structuredContent: {
          success: true,
          report: { report_id: reportId, year: params.year, period: periodLabel(period), status: "queued", finished: false },
        },
      };
    }
  );

  // ---------------------------------------------------------------------------
  // tasks/get: status, progress, the elicitation to answer, or the result.
  // ---------------------------------------------------------------------------
  server.server.setRequestHandler("tasks/get", { params: z.object({ taskId: taskIdSchema }).loose() }, async ({ taskId }) => {
    const row = await loadTask(env, tenant, taskId);
    const task = buildTask(row, await workflowStatus(env, taskId), tenant, true);
    return { resultType: "complete", ...task };
  });

  // ---------------------------------------------------------------------------
  // tasks/update: the user's answer to input_required.
  // ---------------------------------------------------------------------------
  server.server.setRequestHandler(
    "tasks/update",
    {
      params: z
        .object({
          taskId: taskIdSchema,
          // On protocol 2026-07-28 the SDK lifts inputResponses out of params into
          // ctx.mcpReq.inputResponses (it is a reserved multi-round-trip key), so it may
          // be missing here; older revisions leave it in params.
          inputResponses: z.record(z.string(), z.unknown()).optional(),
        })
        .loose(),
    },
    async ({ taskId, inputResponses: inParams }, ctx) => {
      const inputResponses = inParams ?? (ctx as CtxLike).mcpReq?.inputResponses ?? {};
      const row = await loadTask(env, tenant, taskId);
      // Only the user who started the task may answer it. The company already matched
      // (loadTask), and this request's membership was re-read from D1 by the auth layer.
      if (row.created_by !== tenant.userId) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the user who started this task can answer it.");
      }
      const key = row.confirmation_key ?? CONFIRMATION_KEY;
      // Keys that are not outstanding are ignored, as the extension asks.
      if (row.status !== "awaiting_confirmation" || row.current_step === "confirmation-received" || !(key in inputResponses)) {
        return { resultType: "complete" };
      }
      const answer = z
        .object({ action: z.enum(["accept", "decline", "cancel"]), content: z.object({ confirm: z.boolean().optional() }).loose().optional() })
        .safeParse(inputResponses[key]);
      const confirm = answer.success && answer.data.action === "accept" && answer.data.content?.confirm === true;

      const payload: ConfirmationPayload = {
        orgId: tenant.orgId,
        reportId: taskId,
        userId: tenant.userId,
        confirm,
        requestId: crypto.randomUUID(),
      };
      const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
      await instance.sendEvent({ type: REPORT_CONFIRMATION_EVENT, payload });
      // Shown as "working" until the Workflow has checked the answer.
      await setReportState(env, tenant, taskId, { current_step: "confirmation-received" }, ["awaiting_confirmation"]);
      console.log(JSON.stringify({ event: "report.confirmation_sent", orgId: tenant.orgId, requestId: payload.requestId, reportId: taskId, confirm }));
      return { resultType: "complete" };
    }
  );

  // ---------------------------------------------------------------------------
  // tasks/cancel: terminates the Workflow run.
  // ---------------------------------------------------------------------------
  server.server.setRequestHandler("tasks/cancel", { params: z.object({ taskId: taskIdSchema }).loose() }, async ({ taskId }) => {
    // A task is cancellable while it is working or waiting for input; once its result
    // exists (completed) it is terminal and stays as it is.
    const outcome = await cancelReportRun(env, tenant, taskId, ["queued", "running", "awaiting_confirmation"]);
    if (outcome.kind === "not_found") throw taskNotFound();
    if (outcome.kind === "forbidden") {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Only the user who started this task or a company admin can cancel it.");
    }
    return { resultType: "complete" };
  });
}
