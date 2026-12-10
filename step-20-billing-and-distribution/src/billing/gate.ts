/**
 * Step 20: the plan check on every tool call.
 *
 * meterToolCalls() wraps server.registerTool (like the step 16 audit wrapper), so every
 * tool registered after it is checked BEFORE its handler runs:
 *
 *   1. Work out the units the call costs (plans.ts: unitsForCall).
 *   2. Read the company's plan (cached in its CompanyUsage Durable Object, loaded from
 *      Neon when the cache is empty or old).
 *   3. If the call uses a large share of the monthly limit (LARGE_SHARE), ask the user
 *      first: input_required with a form-mode elicitation that states the share, and a
 *      sealed requestState (the step 16 HMAC helper) for the retry.
 *   4. Count the units in the Durable Object, which refuses atomically past the limit.
 *      A refusal is a clear, recoverable error with an upgrade link that opens outside
 *      the chat (Stripe Checkout, never a form in the chat or a widget).
 *   5. Run the tool. If it returns an error, the units are given back.
 *
 * The model and the widget never decide whether a call is allowed: only this server does.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { TenantContext } from "../tenant.js";
import { tenantKey } from "../tenant.js";
import { isConfirmationSecretValid, openConfirmation, sealConfirmation, CONFIRMATION_TTL_MS } from "../security/confirm.js";
import { FREE_TOOLS, LARGE_SHARE, PLANS, formatPrice, periodResetsAt, unitsForCall, type PaidPlanId, type PlanId } from "./plans.js";
import { readCompanyPlan } from "./store.js";
import { getCompanyUsage } from "./usage.js";

/** The plan in force for the tool call being handled (read by tools that start background jobs). */
const callPlan = new AsyncLocalStorage<{ plan: PlanId }>();

/** The plan the current tool call was checked against, so a job can record what it started on. */
export function currentCallPlan(): PlanId | undefined {
  return callPlan.getStore()?.plan;
}

/** Retry fields added to every tool whose cost can be large. */
export const USAGE_CONFIRM_FIELDS = {
  usage_confirmation_token: z
    .string()
    .max(2048)
    .optional()
    .describe("Leave empty. Only when a previous call asked to confirm its share of the monthly plan: the token it returned."),
  approve_usage: z
    .boolean()
    .optional()
    .describe("Only with usage_confirmation_token: true after the user agreed to use that share of the monthly plan."),
};
/** Tools whose cost depends on their input and can reach LARGE_SHARE. */
export const SIZED_TOOLS = new Set(["start_sales_report", "generate_sales_report", "bulk_import_orders"]);

const USED_NONCE_TTL_SECONDS = 15 * 60;

/** The plan in effect for a company: cached in its Durable Object, else read from Neon. */
export async function effectivePlan(env: Env, orgId: string): Promise<PlanId> {
  const stub = getCompanyUsage(env, { orgId });
  const cached = await stub.getCachedPlan();
  if (cached) return cached.plan;
  const row = await readCompanyPlan(env, orgId);
  return stub.setPlan(row.plan, row.last_event_created);
}

// -----------------------------------------------------------------------------
// Upgrade links: a link the user opens in a browser, outside the chat.
// -----------------------------------------------------------------------------
/** How long an upgrade link in a message or widget stays valid. */
export const UPGRADE_LINK_TTL_MS = 60 * 60_000;
export const UPGRADE_LINK_TOOL = "billing_upgrade_link";

function baseUrl(env: Env): string {
  return (env.BETTER_AUTH_URL || "http://localhost:8787").replace(/\/$/, "");
}

/**
 * A signed link to /billing/upgrade for one company, one admin and one plan. Opening it
 * re-checks that the user is still an owner or admin, then creates the Checkout session
 * on the server and redirects to Stripe. Only admins get a link at all.
 */
export async function upgradeLink(env: Env, tenant: TenantContext, plan: PaidPlanId): Promise<string | null> {
  const secret = (env as { CONFIRMATION_SECRET?: string }).CONFIRMATION_SECRET;
  if (tenant.role !== "admin" || !isConfirmationSecretValid(secret)) return null;
  // sealConfirmation sets expiry = now + CONFIRMATION_TTL_MS; shift "now" to get UPGRADE_LINK_TTL_MS.
  const token = await sealConfirmation(secret, tenant, UPGRADE_LINK_TOOL, { plan }, Date.now() + UPGRADE_LINK_TTL_MS - CONFIRMATION_TTL_MS);
  const q = new URLSearchParams({ o: tenant.orgId, u: tenant.userId, plan, t: token });
  return `${baseUrl(env)}/billing/upgrade?${q.toString()}`;
}

export function nextPlan(plan: PlanId): PaidPlanId | null {
  return plan === "free" ? "pro" : plan === "pro" ? "team" : null;
}

// -----------------------------------------------------------------------------
// Results
// -----------------------------------------------------------------------------
type ToolResult = { content: { type: "text"; text: string }[]; structuredContent: Record<string, unknown>; isError?: boolean };

async function limitReached(env: Env, tenant: TenantContext, tool: string, plan: PlanId, used: number, limit: number, requested: number): Promise<ToolResult> {
  const target = nextPlan(plan);
  const link = target ? await upgradeLink(env, tenant, target) : null;
  const resets = periodResetsAt();
  const how = !target
    ? `This is the highest plan. Usage resets on ${resets}.`
    : link
      ? `To keep going now, open this link in your browser to upgrade to ${PLANS[target].name} (${formatPrice(PLANS[target].priceCents)}, ${PLANS[target].monthlyUnits.toLocaleString("en-US")} units a month) on Stripe's secure page: ${link}\nOr call upgrade_plan. Otherwise usage resets on ${resets}.`
      : `Ask an owner or admin of your company to upgrade (they can call upgrade_plan). Otherwise usage resets on ${resets}.`;
  const message =
    `Your company has used ${used.toLocaleString("en-US")} of its ${limit.toLocaleString("en-US")} ${PLANS[plan].name}-plan units this month, ` +
    `and ${tool} needs ${requested}. ${tool} was NOT run and nothing was changed. ${how}`;
  return {
    isError: true,
    content: [{ type: "text", text: `### 📈 Plan limit reached\n\n${message}` }],
    structuredContent: {
      success: false,
      error: {
        code: "USAGE_LIMIT_REACHED",
        status: 402,
        message,
        plan,
        used,
        limit,
        requested,
        resets_at: resets,
        upgrade_plan: target,
        upgrade_url: link,
      },
    },
  };
}

function billingError(code: string, message: string): ToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: `### ⛔ ${code}\n\n${message}` }],
    structuredContent: { success: false, error: { code, message } },
  };
}

/**
 * Step 3 of the gate: a call that uses a large share of the plan asks first. Returns null
 * when the call may go ahead (small, or confirmed), else the result to send back.
 */
async function gateLargeShare(
  env: Env,
  tenant: TenantContext,
  tool: string,
  args: Record<string, unknown>,
  units: number,
  plan: PlanId,
  used: number
): Promise<ToolResult | null> {
  const limit = PLANS[plan].monthlyUnits;
  const share = units / limit;
  if (share < LARGE_SHARE) return null;

  const secret = (env as { CONFIRMATION_SECRET?: string }).CONFIRMATION_SECRET;
  if (!isConfirmationSecretValid(secret)) {
    return billingError("CONFIRMATION_UNAVAILABLE", "This call uses a large share of the plan and needs a confirmation, but confirmations are not configured on this server (CONFIRMATION_SECRET).");
  }
  const token = typeof args.usage_confirmation_token === "string" ? args.usage_confirmation_token : undefined;
  const bound = { ...stripConfirmFields(args), units };

  if (!token) {
    const sealed = await sealConfirmation(secret, tenant, `usage:${tool}`, bound);
    const pct = Math.round(share * 1000) / 10;
    const consequence =
      `${tool} will use ${units} of your company's ${limit.toLocaleString("en-US")} ${PLANS[plan].name}-plan units this month (${pct}% of the monthly limit; ` +
      `${used.toLocaleString("en-US")} used so far).`;
    return {
      content: [
        {
          type: "text",
          text:
            `### ❓ Confirm plan usage\n\n${consequence}\n\nNothing has run yet. Ask the user whether to go ahead. ` +
            `If they agree, call ${tool} again with the same arguments plus usage_confirmation_token set to the token below and approve_usage: true. ` +
            `The confirmation expires in ${Math.round(CONFIRMATION_TTL_MS / 1000)} seconds.\n\nConfirmation token: ${sealed}`,
        },
      ],
      structuredContent: {
        success: false,
        resultType: "input_required",
        confirmation_required: true,
        usage: { units, limit, used, share_percent: pct, plan },
        requestState: sealed,
        expires_in_seconds: Math.round(CONFIRMATION_TTL_MS / 1000),
        inputRequests: {
          approve_usage: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: `${consequence} Go ahead?`,
              requestedSchema: {
                type: "object",
                properties: {
                  approve_usage: {
                    type: "boolean",
                    title: `Use ${units} units (${pct}% of this month's plan)`,
                    description: "Only a yes or no. Nothing else is asked for.",
                  },
                },
                required: ["approve_usage"],
              },
            },
          },
        },
      },
    };
  }

  const opened = await openConfirmation(secret, token, tenant, `usage:${tool}`, bound);
  if (!opened.ok) {
    return billingError(
      opened.reason === "expired" ? "CONFIRMATION_EXPIRED" : "CONFIRMATION_REJECTED",
      opened.reason === "expired"
        ? "The usage confirmation expired. Call the tool again without a token so the user can confirm afresh."
        : "The usage confirmation does not match this call (it was changed, forged, or issued to another company, user or set of arguments). Nothing was run."
    );
  }
  if (args.approve_usage !== true) {
    return billingError("USAGE_DECLINED", "The user did not approve this use of the plan, so nothing was run.");
  }
  const usedKey = tenantKey(tenant, "usage-confirm-used", opened.payload.n);
  if (await env.SETTINGS_KV.get(usedKey)) {
    return billingError("CONFIRMATION_REUSED", "This usage confirmation was already used. Call the tool again without a token to ask the user afresh.");
  }
  await env.SETTINGS_KV.put(usedKey, "1", { expirationTtl: USED_NONCE_TTL_SECONDS });
  return null;
}

function stripConfirmFields(args: Record<string, unknown>): Record<string, unknown> {
  const { usage_confirmation_token: _t, approve_usage: _a, ...rest } = args;
  return rest;
}

/** Adds the confirmation fields to a tool's input schema (a raw Zod shape or a Zod object). */
function withConfirmFields(inputSchema: unknown): unknown {
  if (!inputSchema) return USAGE_CONFIRM_FIELDS;
  if (inputSchema instanceof z.ZodObject) return inputSchema.extend(USAGE_CONFIRM_FIELDS);
  if (typeof inputSchema === "object") return { ...(inputSchema as Record<string, unknown>), ...USAGE_CONFIRM_FIELDS };
  return inputSchema;
}

/**
 * Wraps server.registerTool so every tool registered afterwards is metered. Call it after
 * auditToolCalls (so refusals are audited too) and before any tool is registered.
 */
export function meterToolCalls(server: McpServer, env: Env, tenant: TenantContext): void {
  const original = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  (server as unknown as { registerTool: unknown }).registerTool = (
    name: string,
    config: { inputSchema?: unknown } & Record<string, unknown>,
    handler: (args: unknown, extra: unknown) => Promise<unknown>
  ) => {
    const sized = SIZED_TOOLS.has(name);
    const finalConfig = sized ? { ...config, inputSchema: withConfirmFields(config.inputSchema) } : config;
    return original(name, finalConfig, async (args: unknown, extra: unknown) => {
      if (FREE_TOOLS.has(name)) return handler(args, extra);
      const argObj = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
      const units = unitsForCall(name, argObj);

      let plan: PlanId;
      try {
        plan = await effectivePlan(env, tenant.orgId);
      } catch {
        // Fail closed: if the plan can't be read, nothing runs.
        return billingError("PLAN_CHECK_UNAVAILABLE", `The plan check for ${name} is temporarily unavailable, so nothing was run. Try again in a few seconds.`);
      }
      const limit = PLANS[plan].monthlyUnits;
      const usage = getCompanyUsage(env, tenant);

      if (sized) {
        const { used } = await usage.getUsage();
        if (used + units <= limit) {
          const gate = await gateLargeShare(env, tenant, name, argObj, units, plan, used);
          if (gate) return gate;
        }
      }

      const counted = await usage.consume(units, limit);
      if (!counted.allowed) return limitReached(env, tenant, name, plan, counted.used, limit, units);

      const toolArgs = sized ? stripConfirmFields(argObj) : args;
      let result: unknown;
      try {
        result = await callPlan.run({ plan }, () => handler(toolArgs, extra));
      } catch (err) {
        await usage.release(units, counted.period).catch(() => {});
        throw err;
      }
      if (result && typeof result === "object" && (result as { isError?: unknown }).isError === true) {
        // A refused or failed call did no work, so it costs nothing.
        await usage.release(units, counted.period).catch(() => {});
      }
      return result;
    });
  };
}
