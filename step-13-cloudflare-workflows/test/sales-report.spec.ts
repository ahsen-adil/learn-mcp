/**
 * Step 13 unit tests: the pure parts of the sales report Workflow (totals, summary,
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
  type PageTotals,
} from "../src/sales-report.js";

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
    const merged = mergeTotals([page("01", "P1", "C1", 1000, 1), page("01", "P2", "C1", 2550, 3), page("03", "P1", "C2", 500, 2)]);
    expect(merged.orders).toBe(3);
    expect(merged.units).toBe(6);
    expect(merged.revenue_cents).toBe(4050);
    expect(merged.by_month["01"]).toEqual({ orders: 2, units: 4, revenue_cents: 3550 });
    expect(merged.by_product["P1"]).toMatchObject({ orders: 2, units: 3, revenue_cents: 1500, name: "Product P1" });
    expect(merged.by_customer["C1"]).toMatchObject({ orders: 2, revenue_cents: 3550 });
  });

  it("is deterministic and does not change its inputs (safe to re-run as a step)", () => {
    const pages = [page("02", "P1", "C1", 1234, 1), page("02", "P1", "C1", 1, 1)];
    const copy = JSON.parse(JSON.stringify(pages));
    expect(mergeTotals(pages)).toEqual(mergeTotals(pages));
    expect(pages).toEqual(copy);
  });

  it("builds a 12-month summary with money in units, rankings and the best month", () => {
    const s = buildSummary(2025, mergeTotals([page("01", "P1", "C1", 1000, 1), page("03", "P2", "C2", 2550, 3)]));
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
