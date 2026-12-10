/**
 * Per-user write rate limit, counted by the caller's own UserState Durable Object
 * (named org:<orgId>:user:<userId>), so it is exact across every Worker copy and one
 * company's traffic never uses up another's budget. Every write tool calls it first.
 */
import type { TenantContext } from "./tenant.js";
import { getUserState, WRITE_RATE_LIMIT, WRITE_RATE_WINDOW_MS } from "./user-state.js";
import { toolError, type ToolResult } from "./results.js";

export async function enforceWriteRateLimit(
  env: Env,
  tenant: Pick<TenantContext, "orgId" | "userId">,
  toolName: string
): Promise<ToolResult | null> {
  let result;
  try {
    result = await getUserState(env, tenant).checkWriteRateLimit();
  } catch {
    // Fail closed: if the call can't be counted, the write doesn't go through.
    return toolError("RATE_LIMIT_UNAVAILABLE", 503, `The rate-limit check for ${toolName} is unavailable, so nothing was written. Try again in a few seconds.`, {
      retry_after_seconds: 5,
    });
  }
  if (result.allowed) return null;
  return toolError(
    "RATE_LIMITED",
    429,
    `At most ${WRITE_RATE_LIMIT} changes per user per minute. ${toolName} was NOT run. Wait ${result.retry_after_seconds} seconds, then retry the same call. Read-only tools still work meanwhile.`,
    { retry_after_seconds: result.retry_after_seconds, limit: WRITE_RATE_LIMIT, window_seconds: WRITE_RATE_WINDOW_MS / 1000 }
  );
}
