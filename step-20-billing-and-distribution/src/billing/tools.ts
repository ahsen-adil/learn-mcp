/**
 * Step 20: get_my_plan (with the PlanUsage widget) and upgrade_plan.
 *
 * Neither tool takes a company or user ID: both act on the verified company. Neither
 * puts a checkout in the chat or in the widget: an upgrade is a link to Stripe's own
 * page (URL-mode elicitation, or a plain link as the fallback).
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { TenantContext } from "../tenant.js";
import { PLAN_USAGE_URI } from "../resources.js";
import { PLANS, PLAN_IDS, formatPrice, periodResetsAt, type PaidPlanId } from "./plans.js";
import { listRecentCheckouts, readCompanyPlan } from "./store.js";
import { getCompanyUsage } from "./usage.js";
import { nextPlan, upgradeLink } from "./gate.js";
import { CheckoutRefused, startCheckout } from "./checkout.js";
import { BillingConfigError } from "./stripe.js";
import { enforceWriteRateLimit } from "../rate-limit.js";

function toolError(code: string, message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: `### ⚠️ ${code}\n\n${message}` }],
    structuredContent: { success: false, error: { code, message } },
  };
}

export function registerBillingTools(server: McpServer, env: Env, tenant: TenantContext): void {
  // ---------------------------------------------------------------------------
  // get_my_plan: read-only, free (never uses the allowance).
  // ---------------------------------------------------------------------------
  registerAppTool(
    server,
    "get_my_plan",
    {
      description:
        "Show the signed-in user's company plan (free, pro or team), how many of this month's usage units it has used and when usage resets, " +
        "and the other plans. Use it when the user asks about their plan, usage, limits or billing, or after an upgrade to check that it went through. " +
        "Admins also get upgrade links that open Stripe's checkout page in the browser. It never uses any of the plan's units. Shown in the Plan widget.",
      _meta: { ui: { resourceUri: PLAN_USAGE_URI } },
      annotations: { title: "Get My Plan", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
    },
    async () => {
      try {
        const row = await readCompanyPlan(env, tenant.orgId);
        const stub = getCompanyUsage(env, tenant);
        // Refresh the cache from Neon, the source of truth (e.g. right after a webhook).
        const plan = await stub.setPlan(row.plan, row.last_event_created);
        const { period, used } = await stub.getUsage();
        const limit = PLANS[plan].monthlyUnits;
        const isAdmin = tenant.role === "admin";
        const upgrades = await Promise.all(
          PLAN_IDS.filter((p): p is PaidPlanId => p !== "free" && PLANS[p].monthlyUnits > limit).map(async (p) => ({
            plan: p,
            name: PLANS[p].name,
            price: formatPrice(PLANS[p].priceCents),
            monthly_units: PLANS[p].monthlyUnits,
            upgrade_url: isAdmin ? await upgradeLink(env, tenant, p) : null,
          }))
        );
        const checkouts = isAdmin ? await listRecentCheckouts(env, tenant.orgId) : [];
        const resets = periodResetsAt();
        const pct = Math.round((used / limit) * 1000) / 10;
        const target = nextPlan(plan);
        const text =
          `### 💳 ${PLANS[plan].name} plan\n\n` +
          `Used **${used.toLocaleString("en-US")} of ${limit.toLocaleString("en-US")}** units in ${period} (${pct}%); usage resets on ${resets}.` +
          (row.status !== "active" ? ` Subscription status: ${row.status}.` : "") +
          (row.current_period_end ? ` Paid until ${row.current_period_end}.` : "") +
          (target
            ? isAdmin
              ? `\n\nTo upgrade, the user opens a link from the Plan widget (or calls upgrade_plan): payment happens on Stripe's page, never in the chat.`
              : `\n\nOnly an owner or admin can upgrade the company's plan.`
            : "");
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            success: true,
            plan: {
              id: plan,
              name: PLANS[plan].name,
              price: formatPrice(PLANS[plan].priceCents),
              status: row.status,
              paid_until: row.current_period_end,
            },
            usage: { period, used, limit, remaining: Math.max(0, limit - used), percent: pct, resets_at: resets },
            can_manage_billing: isAdmin,
            upgrades,
            recent_checkouts: checkouts.map((c) => ({ plan: c.plan, status: c.status, created_at: c.created_at })),
          },
        };
      } catch {
        return toolError("PLAN_UNAVAILABLE", "The plan could not be read right now. Try again in a few seconds.");
      }
    }
  );

  // ---------------------------------------------------------------------------
  // upgrade_plan: owner/admin only. Creates a Checkout session and returns a URL-mode
  // elicitation that opens it. The plan changes only when Stripe's webhook says so.
  // ---------------------------------------------------------------------------
  server.registerTool(
    "upgrade_plan",
    {
      description:
        "Start upgrading the signed-in user's company to the pro or team plan. Only an owner or admin may do this. " +
        "It returns a link to Stripe's secure checkout page that the user opens in their browser (card details are never asked for or typed in the chat). " +
        "The plan changes only after Stripe confirms the payment; then call get_my_plan to show it. " +
        `Plans: pro ${formatPrice(PLANS.pro.priceCents)} (${PLANS.pro.monthlyUnits.toLocaleString("en-US")} units), team ${formatPrice(PLANS.team.priceCents)} (${PLANS.team.monthlyUnits.toLocaleString("en-US")} units).`,
      annotations: { title: "Upgrade Plan", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        plan: z.enum(["pro", "team"]).describe("The plan to upgrade to."),
      },
    },
    async ({ plan }: { plan: PaidPlanId }) => {
      const limited = await enforceWriteRateLimit(env, tenant, "upgrade_plan");
      if (limited) return limited;
      try {
        const checkout = await startCheckout(env, tenant, plan);
        const p = PLANS[plan];
        const message = `Open Stripe's secure checkout page to upgrade to ${p.name} (${formatPrice(p.priceCents)}, ${p.monthlyUnits.toLocaleString("en-US")} units a month). Payment happens on Stripe's page, not in this chat.`;
        return {
          content: [
            {
              type: "text" as const,
              text:
                `### 🔗 Checkout ready: ${p.name} plan\n\n${message}\n\n` +
                `If the client did not open it, give the user this link to open in their browser: ${checkout.url}\n\n` +
                `It expires at ${checkout.expiresAt}. The plan changes only once Stripe confirms the payment; afterwards call get_my_plan to show the new plan.`,
            },
          ],
          structuredContent: {
            success: true,
            resultType: "input_required",
            checkout: { plan, url: checkout.url, expires_at: checkout.expiresAt },
            inputRequests: {
              checkout: {
                method: "elicitation/create",
                params: {
                  mode: "url",
                  elicitationId: checkout.sessionId,
                  url: checkout.url,
                  message,
                },
              },
            },
          },
        };
      } catch (err) {
        if (err instanceof CheckoutRefused) return toolError(err.code, err.message);
        if (err instanceof BillingConfigError) return toolError("BILLING_UNAVAILABLE", err.message);
        return toolError("CHECKOUT_FAILED", "Stripe checkout could not be started right now. Nothing was charged; try again in a minute.");
      }
    }
  );
}
