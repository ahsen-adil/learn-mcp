/**
 * Step 20: the plan catalogue and what each tool call costs.
 *
 * Usage is counted in "units" per company per calendar month (UTC). Most tool calls cost
 * one unit. Work that costs us more (reading every order for a report, importing many
 * rows) costs more units, so the limit tracks our real Cloudflare and Neon costs.
 *
 * Prices are set in Stripe (scripts/stripe-setup.mjs); the server only knows the plan
 * names, their limits and the Stripe price IDs (wrangler vars STRIPE_PRICE_PRO/TEAM).
 * The full reasoning is in BILLING.md.
 */
export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
export type PaidPlanId = Exclude<PlanId, "free">;

export interface PlanDefinition {
  id: PlanId;
  name: string;
  /** Monthly price in US cents (display only: Stripe's price is the one charged). */
  priceCents: number;
  /** Units a company may use per calendar month (UTC). */
  monthlyUnits: number;
  summary: string;
}

export const PLANS: Record<PlanId, PlanDefinition> = {
  free: {
    id: "free",
    name: "Free",
    priceCents: 0,
    monthlyUnits: 250,
    summary: "250 units a month: enough to try every tool with one small team.",
  },
  pro: {
    id: "pro",
    name: "Pro",
    priceCents: 2900,
    monthlyUnits: 5_000,
    summary: "5,000 units a month: daily use by a sales team, with reports and imports.",
  },
  team: {
    id: "team",
    name: "Team",
    priceCents: 9900,
    monthlyUnits: 25_000,
    summary: "25,000 units a month: heavy use, large reports and frequent bulk imports.",
  },
};

/** Higher rank = more allowance. A job started on a plan stops if the company drops below it. */
export const PLAN_RANK: Record<PlanId, number> = { free: 0, pro: 1, team: 2 };

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === "string" && (PLAN_IDS as readonly string[]).includes(value);
}

/** Tools that never use up the allowance: a company at its limit must still see its plan and upgrade. */
export const FREE_TOOLS = new Set(["get_my_plan", "upgrade_plan", "whoami"]);

/** A call using at least this share of the monthly limit is confirmed with the user first. */
export const LARGE_SHARE = 0.05;

/** Units per month of data a sales report reads. */
export const REPORT_UNITS_PER_MONTH = 2;
/** Units per started block of imported CSV rows. */
export const IMPORT_ROWS_PER_UNIT = 50;

function monthsBetween(from: string, to: string): number {
  const [fy, fm] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  if (!fy || !fm || !ty || !tm) return 1;
  return Math.max(1, (ty - fy) * 12 + (tm - fm) + 1);
}

/**
 * Units a tool call costs. Arguments are the validated tool input, read defensively: an
 * unexpected shape costs the default one unit rather than throwing.
 */
export function unitsForCall(tool: string, args: unknown): number {
  if (FREE_TOOLS.has(tool)) return 0;
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  switch (tool) {
    case "start_sales_report":
      return 12 * REPORT_UNITS_PER_MONTH;
    case "generate_sales_report":
      if (typeof a.from_month === "string" && typeof a.to_month === "string") {
        return monthsBetween(a.from_month, a.to_month) * REPORT_UNITS_PER_MONTH;
      }
      return REPORT_UNITS_PER_MONTH;
    case "bulk_import_orders": {
      const csv = typeof a.csv === "string" ? a.csv : "";
      const rows = Math.max(0, csv.split(/\r?\n/).filter((l) => l.trim()).length - 1);
      return 1 + Math.ceil(rows / IMPORT_ROWS_PER_UNIT);
    }
    default:
      return 1;
  }
}

/** The usage period: the calendar month in UTC, e.g. "2026-12". */
export function usagePeriod(now: number = Date.now()): string {
  return new Date(now).toISOString().slice(0, 7);
}

/** When the current period ends (first moment of next month, UTC). */
export function periodResetsAt(now: number = Date.now()): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString();
}

export function formatPrice(cents: number): string {
  return cents === 0 ? "$0" : `$${(cents / 100).toFixed(0)}/month`;
}
