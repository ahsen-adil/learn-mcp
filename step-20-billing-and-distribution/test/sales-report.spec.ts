/**
 * Step 13 and 14 unit tests: the pure parts of the sales report Workflow (totals, summary,
 * params and approval validation). These run without Neon.
 */
import { describe, it, expect } from "vitest";
import {
  approvalPayloadSchema,
  buildSummary,
  emptyTotals,
  mergeTotals,
  newReportId,
  REPORT_ID_PATTERN,
  salesReportParamsSchema,
  monthsPeriod,
  periodMonths,
  periodLabel,
  confirmationPayloadSchema,
  type PageTotals,
  type ReportRow,
} from "../src/sales-report.js";
import { buildTask, taskStatusOf, toIso } from "../src/report-tasks.js";

function page(month: string, product: string, customer: string, cents: number, units: number): PageTotals {
  const t = emptyTotals();
  const b = { orders: 1, units, revenue_cents: cents };
  t.orders = 1;
  t.units = units;
  t.revenue_cents = cents;
  t.by_month[month] = { ...b };
  t.by_product[product] = { ...b, name: `Product ${product}` };
  t.by_customer[customer] = { ...b, name: `Customer ${customer}` };
  return t;
}

describe("Step 13: sales report totals", () => {
  it("merges page totals by month, product and customer", () => {
    const merged = mergeTotals([page("2025-01", "P1", "C1", 1000, 1), page("2025-01", "P2", "C1", 2550, 3), page("2025-03", "P1", "C2", 500, 2)]);
    expect(merged.orders).toBe(3);
    expect(merged.units).toBe(6);
    expect(merged.revenue_cents).toBe(4050);
    expect(merged.by_month["2025-01"]).toEqual({ orders: 2, units: 4, revenue_cents: 3550 });
    expect(merged.by_product["P1"]).toMatchObject({ orders: 2, units: 3, revenue_cents: 1500, name: "Product P1" });
    expect(merged.by_customer["C1"]).toMatchObject({ orders: 2, revenue_cents: 3550 });
  });

  it("is deterministic and does not change its inputs (safe to re-run as a step)", () => {
    const pages = [page("2025-02", "P1", "C1", 1234, 1), page("2025-02", "P1", "C1", 1, 1)];
    const copy = JSON.parse(JSON.stringify(pages));
    expect(mergeTotals(pages)).toEqual(mergeTotals(pages));
    expect(pages).toEqual(copy);
  });

  it("builds a 12-month summary with money in units, rankings and the best month", () => {
    const s = buildSummary(2025, mergeTotals([page("2025-01", "P1", "C1", 1000, 1), page("2025-03", "P2", "C2", 2550, 3)]));
    expect(s.months).toHaveLength(12);
    expect(s.months[0]).toEqual({ month: "2025-01", orders: 1, units: 1, revenue: 10 });
    expect(s.months[1].revenue).toBe(0);
    expect(s.revenue).toBe(35.5);
    expect(s.average_order_value).toBe(17.75);
    expect(s.best_month).toBe("2025-03");
    expect(s.products[0]).toMatchObject({ product_id: "P2", revenue: 25.5 });
    expect(s.customers.map((c) => c.customer_id)).toEqual(["C2", "C1"]);
    expect(s.product_count).toBe(2);
  });

  it("handles a year with no orders", () => {
    const s = buildSummary(2020, mergeTotals([]));
    expect(s.orders).toBe(0);
    expect(s.average_order_value).toBe(0);
    expect(s.best_month).toBeNull();
  });
});

describe("Step 13: params and approval validation", () => {
  const envelope = { orgId: "org_1", userId: "user_1", requestId: "req_1" };

  it("creates report IDs that are valid Workflow instance IDs", () => {
    const id = newReportId();
    expect(id).toMatch(REPORT_ID_PATTERN);
    expect(id.length).toBeLessThanOrEqual(100);
  });

  it("requires the full tenant envelope in the Workflow params", () => {
    const ok = { kind: "sales-report", version: 1, envelope, reportId: newReportId(), year: 2025 };
    expect(salesReportParamsSchema.safeParse(ok).success).toBe(true);
    expect(salesReportParamsSchema.safeParse({ ...ok, envelope: { orgId: "org_1", userId: "user_1" } }).success).toBe(false);
    expect(salesReportParamsSchema.safeParse({ ...ok, year: 1999 }).success).toBe(false);
  });

  it("rejects malformed approval events", () => {
    const ok = { orgId: "org_1", reportId: newReportId(), approverId: "u", decision: "approve", note: null, requestId: "r" };
    expect(approvalPayloadSchema.safeParse(ok).success).toBe(true);
    expect(approvalPayloadSchema.safeParse({ ...ok, decision: "maybe" }).success).toBe(false);
    expect(approvalPayloadSchema.safeParse({ ...ok, approverId: undefined }).success).toBe(false);
  });
});

describe("Step 14: report periods", () => {
  it("turns an inclusive month range into a period with an exclusive end", () => {
    expect(monthsPeriod("2024-07", "2025-12")).toEqual({ from: "2024-07-01", to: "2026-01-01" });
    expect(monthsPeriod("2025-03", "2025-03")).toEqual({ from: "2025-03-01", to: "2025-04-01" });
    expect(periodMonths(monthsPeriod("2024-07", "2025-12"))).toHaveLength(18);
    expect(periodLabel(monthsPeriod("2024-07", "2025-12"))).toBe("2024-07 to 2025-12");
  });

  it("builds one summary row per month of an 18-month period", () => {
    const s = buildSummary(monthsPeriod("2024-07", "2025-12"), mergeTotals([page("2024-12", "P1", "C1", 3000, 3), page("2025-01", "P1", "C1", 1000, 1)]));
    expect(s.months).toHaveLength(18);
    expect(s.months[0].month).toBe("2024-07");
    expect(s.months[17].month).toBe("2025-12");
    expect(s.period).toMatchObject({ months: 18, label: "2024-07 to 2025-12" });
    expect(s.best_month).toBe("2024-12");
    expect(s.year).toBe(2024);
  });

  it("accepts version 1 (step 13) and version 2 (step 14) Workflow params", () => {
    const envelope = { orgId: "org_1", userId: "user_1", requestId: "req_1" };
    const v2 = { kind: "sales-report", version: 2, envelope, reportId: newReportId(), year: 2024, period: { from: "2024-07-01", to: "2026-01-01" }, needsConfirmation: true };
    expect(salesReportParamsSchema.safeParse(v2).success).toBe(true);
    expect(salesReportParamsSchema.safeParse({ ...v2, period: { from: "2024-07-15", to: "2026-01-01" } }).success).toBe(false);
    expect(confirmationPayloadSchema.safeParse({ orgId: "o", reportId: v2.reportId, userId: "u", confirm: true, requestId: "r" }).success).toBe(true);
    expect(confirmationPayloadSchema.safeParse({ orgId: "o", reportId: v2.reportId, confirm: true, requestId: "r" }).success).toBe(false);
  });
});

describe("Step 14: report → task mapping", () => {
  const tenant = { orgId: "org_1", userId: "user_1", role: "member" as const, tier: "shared" as const };
  function row(over: Partial<ReportRow>): ReportRow {
    return {
      report_id: newReportId(),
      created_by: "user_1",
      report_year: 2025,
      status: "running",
      current_step: "read-orders-page-1",
      pages_read: 1,
      orders_read: 200,
      summary: null,
      decided_by: null,
      decided_at: null,
      published_at: null,
      status_reason: null,
      created_at: "2026-12-09 07:00:00.123456+00",
      finished_at: null,
      updated_at: "2026-12-09 07:00:05+00",
      period_from: "2025-01-01",
      period_to: "2026-01-01",
      estimated_orders: null,
      confirmation_key: null,
      confirmation_message: null,
      cancelled_by: null,
      ...over,
    };
  }
  const summary = buildSummary(2025, mergeTotals([page("2025-01", "P1", "C1", 1000, 1)]));

  it("converts Postgres timestamps to ISO 8601", () => {
    expect(toIso("2026-12-09 07:00:05+00")).toBe("2026-12-09T07:00:05.000Z");
    expect(toIso("2026-12-09 07:00:00.123456+05:30")).toBe("2026-12-09T01:30:00.123Z");
  });

  it("maps each report status to a task status", () => {
    expect(taskStatusOf(row({ status: "queued" }), null).status).toBe("working");
    expect(taskStatusOf(row({ status: "running" }), null).message).toContain("200 orders");
    expect(taskStatusOf(row({ status: "awaiting_confirmation", confirmation_message: "Run it?" }), null)).toEqual({ status: "input_required", message: "Run it?" });
    expect(taskStatusOf(row({ status: "awaiting_confirmation", current_step: "confirmation-received" }), null).status).toBe("working");
    expect(taskStatusOf(row({ status: "awaiting_approval", summary }), null).status).toBe("completed");
    expect(taskStatusOf(row({ status: "published", summary }), null).status).toBe("completed");
    expect(taskStatusOf(row({ status: "refused", summary: null }), null).status).toBe("failed");
    expect(taskStatusOf(row({ status: "cancelled" }), null).status).toBe("cancelled");
    expect(taskStatusOf(row({ status: "running" }), { status: "terminated", error: null }).status).toBe("cancelled");
    expect(taskStatusOf(row({ status: "running" }), { status: "errored", error: "boom" }).status).toBe("failed");
  });

  it("puts the elicitation in inputRequests and the report in result", () => {
    const waiting = buildTask(row({ status: "awaiting_confirmation", confirmation_key: "confirm_large_report", confirmation_message: "18 months?" }), null, tenant, true);
    expect(waiting.status).toBe("input_required");
    expect(waiting.inputRequests?.confirm_large_report.method).toBe("elicitation/create");
    expect(waiting.inputRequests?.confirm_large_report.params).toMatchObject({ mode: "form", message: "18 months?" });
    expect(waiting.pollIntervalMs).toBeGreaterThan(0);

    const done = buildTask(row({ status: "awaiting_approval", summary }), null, tenant, true);
    expect(done.status).toBe("completed");
    expect(done.pollIntervalMs).toBeUndefined();
    expect((done.result as any).structuredContent.summary.orders).toBe(1);
    expect(done.createdAt).toBe("2026-12-09T07:00:00.123Z");

    const failed = buildTask(row({ status: "failed", status_reason: "Too many pages" }), null, tenant, true);
    expect(failed.error).toEqual({ code: -32603, message: "Too many pages" });
  });
});
