/**
 * The generate_sales_report Workflow (step 13).
 *
 * Durable execution: each `step.do` result is saved by Cloudflare. If the Worker
 * crashes, is redeployed or a step throws, the instance resumes from the last saved
 * step: finished steps are NOT run again, their saved results are replayed. That is
 * why the loop over pages below can live in ordinary code: on a resume, pages that
 * were already read come back from storage instantly.
 *
 * Rules this class follows (https://developers.cloudflare.com/workflows/build/rules-of-workflows/):
 * - Step names are deterministic (`read-orders-page-3`), never random or time-based.
 * - All side effects happen inside `step.do`, and each one is idempotent.
 * - Nothing is kept in instance variables: state is what the steps return.
 * - Step results stay small (page totals, not raw rows).
 *
 * The tenant envelope (orgId, userId, requestId) arrives as the instance's params.
 * Every query goes through the step 7 tenant router, and the user's membership and
 * role are re-read from D1 before each consequential step.
 */
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  APPROVAL_TIMEOUT,
  MAX_PAGES,
  REPORT_APPROVAL_EVENT,
  approvalPayloadSchema,
  buildSummary,
  currentMember,
  finishReportForOrg,
  mergeTotals,
  publishReport,
  readOrdersPage,
  saveReport,
  salesReportParamsSchema,
  setReportState,
  type ApprovalPayload,
  type PageResult,
  type PageTotals,
  type PublishOutcome,
  type ReportSummary,
  type SalesReportParams,
} from "./sales-report.js";

/** Database steps: retried with backoff, so a sleeping Neon compute has time to wake. */
const DB_STEP = {
  retries: { limit: 5, delay: "5 seconds", backoff: "exponential" },
  timeout: "2 minutes",
} as const;

export interface SalesReportOutput {
  report_id: string;
  status: "published" | "rejected" | "refused" | "expired";
  reason?: string;
  orders?: number;
  revenue?: number;
}

function log(event: string, params: SalesReportParams, extra: Record<string, unknown> = {}): void {
  // One JSON line per milestone, with the tenant envelope, for `wrangler tail` and Workers Logs.
  console.log(JSON.stringify({ event, orgId: params.envelope.orgId, requestId: params.envelope.requestId, reportId: params.reportId, ...extra }));
}

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, SalesReportParams> {
  async run(event: WorkflowEvent<SalesReportParams>, step: WorkflowStep): Promise<SalesReportOutput> {
    // Params cross a durable boundary, so validate them. A malformed run can never succeed.
    const parsed = salesReportParamsSchema.safeParse(event.payload);
    if (!parsed.success) {
      throw new NonRetryableError(`Invalid sales report params: ${parsed.error.issues[0]?.message ?? "unknown"}`);
    }
    const params = parsed.data;
    const { envelope, reportId, year } = params;

    // 1. Re-check the starter and mark the run as running.
    //    Idempotent: only moves 'queued'/'running' to 'running'.
    const starter = await step.do("verify-starter", DB_STEP, async () => {
      const member = await currentMember(this.env, envelope);
      if (!member) {
        await finishReportForOrg(this.env, params, "refused", "The user who started this report is no longer a member of this company.");
        return { ok: false as const };
      }
      await setReportState(this.env, member, reportId, { status: "running", current_step: "verify-starter" }, ["queued", "running"]);
      return { ok: true as const, tier: member.tier };
    });
    if (!starter.ok) {
      log("report.refused", params, { at: "verify-starter" });
      return { report_id: reportId, status: "refused", reason: "The starter is no longer a member of this company." };
    }
    const tenant = { orgId: envelope.orgId, tier: starter.tier };

    // 2. Read the year's orders in pages. Each page is its own saved step, so a crash on
    //    page 40 resumes at page 40. Idempotent: a page is a pure read of one cursor range.
    const pages: PageTotals[] = [];
    let cursor: PageResult["next_cursor"] = null;
    let ordersSoFar = 0;
    for (let page = 1; ; page++) {
      if (page > MAX_PAGES) {
        await step.do("too-many-pages", DB_STEP, async () => {
          await finishReportForOrg(this.env, params, "failed", `The year has more than ${MAX_PAGES} pages of orders; split the report or raise MAX_PAGES.`);
        });
        throw new NonRetryableError("Too many pages of orders for one report");
      }
      const pageCursor = cursor;
      const before = ordersSoFar;
      const result: PageResult = await step.do(`read-orders-page-${page}`, DB_STEP, async () =>
        readOrdersPage(this.env, tenant, reportId, year, page, pageCursor, before)
      );
      pages.push(result.totals);
      ordersSoFar += result.totals.orders;
      cursor = result.next_cursor;
      if (!cursor) break;
    }

    // 3. Compute totals by month, product and customer. Pure function of the saved
    //    pages, so it gives the same summary however often it runs.
    const summary: ReportSummary = await step.do("compute-totals", async () => buildSummary(year, mergeTotals(pages)));

    // 4. Save the report to Neon and mark it awaiting approval. Re-checks the starter,
    //    because saving is a write made on their behalf. Idempotent: an UPDATE of
    //    absolute values that only applies while the report is unfinished.
    const saved = await step.do("save-report", DB_STEP, async () => {
      const member = await currentMember(this.env, envelope);
      if (!member) {
        await finishReportForOrg(this.env, params, "refused", "The user who started this report was removed from the company before it was saved.");
        return false;
      }
      return await saveReport(this.env, member, reportId, summary);
    });
    if (!saved) {
      log("report.refused", params, { at: "save-report" });
      return { report_id: reportId, status: "refused", reason: "The report could not be saved for its starter." };
    }
    log("report.awaiting_approval", params, { orders: summary.orders });

    // 5. Wait for an admin's approval. While waiting the instance is paused: it uses no
    //    CPU and costs nothing but its stored state. If nobody approves within the
    //    timeout, waitForEvent throws and the report expires.
    // The payload type is only a hint: it is validated below, like any outside input.
    let approvalEvent: { payload: unknown };
    try {
      approvalEvent = await step.waitForEvent<ApprovalPayload>("wait-for-approval", {
        type: REPORT_APPROVAL_EVENT,
        timeout: APPROVAL_TIMEOUT,
      });
    } catch {
      await step.do("mark-expired", DB_STEP, async () => {
        await finishReportForOrg(this.env, params, "expired", `No admin approved the report within ${APPROVAL_TIMEOUT}. Start a new report to try again.`);
      });
      log("report.expired", params);
      return { report_id: reportId, status: "expired", reason: `Not approved within ${APPROVAL_TIMEOUT}.` };
    }

    const approval = approvalPayloadSchema.safeParse(approvalEvent.payload);
    if (!approval.success) {
      await step.do("mark-bad-approval", DB_STEP, async () => {
        await finishReportForOrg(this.env, params, "refused", "The approval event was malformed, so the report was not published.");
      });
      return { report_id: reportId, status: "refused", reason: "Malformed approval event." };
    }

    // 6. Publish. Re-checks, right now, that the approver is still an admin and the
    //    starter still a member (authority at run time). Idempotent: only moves the
    //    report out of 'awaiting_approval' once.
    const outcome: PublishOutcome = await step.do("publish-report", DB_STEP, async () => publishReport(this.env, params, approval.data));
    log(`report.${outcome.status}`, params, outcome.status === "refused" ? { reason: outcome.reason } : { approver: outcome.approver });

    return {
      report_id: reportId,
      status: outcome.status,
      ...(outcome.status === "refused" ? { reason: outcome.reason } : {}),
      orders: summary.orders,
      revenue: summary.revenue,
    };
  }
}
