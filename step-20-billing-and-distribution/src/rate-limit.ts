/**
 * Per-user write rate limit, enforced by the caller's own UserState Durable Object.
 *
 * Every write tool calls enforceWriteRateLimit() first. The counter lives in the
 * Durable Object named from the verified company and user, so it is exact across
 * every Worker copy, and one company's traffic never uses up another's budget.
 */
import type { TenantContext } from "./tenant.js";
import { getUserState, WRITE_RATE_LIMIT, WRITE_RATE_WINDOW_MS } from "./user-state.js";

/** Tools that change data. Each one checks the limit before doing anything. */
export const WRITE_TOOLS = [
  "create_order",
  "add_to_draft",
  "clear_draft",
  "submit_draft",
  "update_company_settings",
  "invite_member",
  "remove_member",
  "register_company_sso",
  "update_company_playbook",
  "add_policy_document",
  "bulk_import_orders",
  "start_sales_report",
  "generate_sales_report",
  "cancel_sales_report",
  "approve_report",
  // Step 20: each call creates a Stripe Checkout session.
  "upgrade_plan",
] as const;

export type WriteToolName = (typeof WRITE_TOOLS)[number];

// A type alias (not an interface) so it is assignable to the SDK's index-signature result type.
export type RateLimitedToolResult = {
  isError: true;
  content: { type: "text"; text: string }[];
  structuredContent: {
    success: false;
    error: {
      code: "RATE_LIMITED" | "RATE_LIMIT_UNAVAILABLE";
      status: 429 | 503;
      message: string;
      retry_after_seconds: number;
      retry_at: string;
      limit: number;
      window_seconds: number;
    };
  };
};

function limitedResult(
  code: "RATE_LIMITED" | "RATE_LIMIT_UNAVAILABLE",
  status: 429 | 503,
  message: string,
  retryAfterSeconds: number,
  retryAt: number
): RateLimitedToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: `### ⏳ ${code} (${status})\n\n${message}` }],
    structuredContent: {
      success: false,
      error: {
        code,
        status,
        message,
        retry_after_seconds: retryAfterSeconds,
        retry_at: new Date(retryAt).toISOString(),
        limit: WRITE_RATE_LIMIT,
        window_seconds: WRITE_RATE_WINDOW_MS / 1000,
      },
    },
  };
}

/**
 * Returns null when the write may go ahead, or a recoverable tool error that tells
 * the model exactly when to try again. Nothing has been written when it returns an error.
 */
export async function enforceWriteRateLimit(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  toolName: WriteToolName
): Promise<RateLimitedToolResult | null> {
  let result;
  try {
    result = await getUserState(env, tenant).checkWriteRateLimit();
  } catch {
    // Fail closed: if we can't count the call, we don't let the write through.
    const retryAfter = 5;
    return limitedResult(
      "RATE_LIMIT_UNAVAILABLE",
      503,
      `The rate-limit check for ${toolName} is temporarily unavailable, so nothing was written. Try the same call again in about ${retryAfter} seconds.`,
      retryAfter,
      Date.now() + retryAfter * 1000
    );
  }

  if (result.allowed) return null;

  return limitedResult(
    "RATE_LIMITED",
    429,
    `Rate limit reached: at most ${WRITE_RATE_LIMIT} write-tool calls per user per minute. ` +
      `${toolName} was NOT run and nothing was changed. Wait ${result.retry_after_seconds} seconds ` +
      `(until ${new Date(result.retry_at).toISOString()}), then retry the same call. ` +
      `Read-only tools (such as view_draft or list_orders) still work meanwhile.`,
    result.retry_after_seconds,
    result.retry_at
  );
}
