/**
 * Step 17: custom spans for the work a tool call does outside the Worker.
 *
 * Cloudflare draws a trace for each request. Automatic spans show the request itself,
 * but not which database query, queue send or Workflow start made it slow or failed.
 * `withSpan` adds one named span around such a call, with a few safe attributes.
 *
 * Rules for attributes (they appear in the Cloudflare dashboard):
 *   - Use opaque IDs (orgId, userId, reportId) and short labels, never SQL text,
 *     CSV rows, emails or message bodies.
 *   - Record errors by name only, so no database detail or secret reaches the trace.
 */
import { tracing } from "cloudflare:workers";

export type SpanAttributes = Record<string, string | number | boolean>;

/**
 * Runs `fn` inside a span named `name`. The span ends when `fn` settles. A thrown error
 * is marked on the span and re-thrown unchanged, so callers still see the real failure.
 */
export function withSpan<T>(name: string, attributes: SpanAttributes, fn: () => Promise<T>): Promise<T> {
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      return await fn();
    } catch (err) {
      // Tracing must never change the outcome: if marking the span fails, the original error still propagates.
      try {
        const errorName = err instanceof Error ? err.name : "UnknownError";
        span.setAttribute("error.type", errorName);
        // Only the error name is recorded: the message can hold database details.
        span.recordException(new Error(errorName));
        span.setStatus({ code: "error", message: errorName });
      } catch {
        // ignored on purpose, see above
      }
      throw err;
    }
  });
}
