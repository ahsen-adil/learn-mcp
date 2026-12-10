/**
 * Small helpers so every tool returns the same shape: a short text summary for the model,
 * structuredContent for widgets and programs, and recoverable errors with a code, an HTTP-like
 * status and a message that says what to do next.
 */
import { redactSecrets } from "./security/audit.js";
import { TenantPermissionError } from "./tenant.js";

// A type alias (not an interface) so it has the index signature the SDK's result type wants.
export type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export function ok(text: string, structured: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], structuredContent: { success: true, ...structured } };
}

export function toolError(code: string, status: number, message: string, extra: Record<string, unknown> = {}): ToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: `### ⛔ ${code} (${status})\n\n${message}` }],
    structuredContent: { success: false, error: { code, status, message, ...extra } },
  };
}

export function forbidden(err: TenantPermissionError, tool: string): ToolResult {
  return toolError("FORBIDDEN", 403, `${err.message} (${tool} needs the manager role).`);
}

/** An error message safe to show: no connection strings or tokens. */
export function sanitize(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return redactSecrets(message).slice(0, 300);
}

/** Business-rule failures raised inside a transaction, turned into a recoverable tool error. */
export class InventoryError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
    public readonly extra: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = "InventoryError";
  }
}

/** Runs a handler and maps known errors to recoverable tool errors. */
export async function guarded(tool: string, fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof TenantPermissionError) return forbidden(err, tool);
    if (err instanceof InventoryError) return toolError(err.code, err.status, err.message, err.extra);
    return toolError("INTERNAL_ERROR", 500, `${tool} failed: ${sanitize(err)}. Nothing was changed; try again shortly.`);
  }
}

export function money(value: number, currency: string): string {
  try {
    return value.toLocaleString("en-US", { style: "currency", currency, maximumFractionDigits: 2 });
  } catch {
    return `${currency} ${value.toFixed(2)}`;
  }
}
