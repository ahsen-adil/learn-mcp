/**
 * Step 16: an audit log of tool calls.
 *
 * Every tool is wrapped once, when it is registered. After each call, one JSON line is
 * written to the Worker's logs (Workers Logs / `wrangler tail`):
 *   { event, tool, orgId, userId, role, requestId, status, errorCode, ms, environment, version }
 *
 * Step 18: `environment` (development, staging, production) and `version` (the Worker
 * version ID) let you filter production logs by release, before and after a rollback.
 *
 * What is deliberately NOT logged: the arguments (they can hold emails, CSV rows or
 * free text), the result content, tokens, and any secret. The company and user IDs
 * are opaque identifiers, not personal data.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import type { TenantContext } from "../tenant.js";

export type AuditStatus = "ok" | "error" | "exception";

export interface AuditRecord {
  event: "tool.call";
  tool: string;
  orgId: string;
  userId: string;
  role: string;
  requestId: string;
  status: AuditStatus;
  errorCode: string | null;
  ms: number;
  environment?: string;
  version?: string;
}

/** Step 18: which deployment wrote a log line. */
export interface ReleaseInfo {
  environment: string;
  version: string;
}

/**
 * Removes anything that looks like a credential from a message before it is logged or
 * returned. Connection strings lose their password; long token-like strings are masked.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/:\/\/[^:\s/]+:[^@\s]+@/g, "://[REDACTED]@")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{8,}/gi, "$1[REDACTED]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[REDACTED]");
}

/** Reads the outcome from a tool result without trusting its shape. */
function outcomeOf(result: unknown): { status: AuditStatus; errorCode: string | null } {
  if (!result || typeof result !== "object") {
    return { status: "ok", errorCode: null };
  }
  const r = result as { isError?: unknown; structuredContent?: { error?: { code?: unknown } } };
  const code = typeof r.structuredContent?.error?.code === "string" ? r.structuredContent.error.code : null;
  return { status: r.isError === true ? "error" : "ok", errorCode: code };
}

export function writeAuditRecord(record: AuditRecord): void {
  console.log(JSON.stringify(record));
}

/**
 * Wraps server.registerTool so every tool call writes an audit record. Call it before
 * registerTools(), so every tool registered afterwards is covered.
 */
export function auditToolCalls(server: McpServer, tenant: TenantContext, release?: ReleaseInfo): void {
  // The SDK's registerTool is generic per call. This wrapper passes its arguments through
  // unchanged, so the loose typing here only keeps the wrapper small.
  const original = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  (server as unknown as { registerTool: unknown }).registerTool = (
    name: string,
    config: unknown,
    handler: (args: unknown, extra: unknown) => Promise<unknown>
  ) =>
    original(name, config, async (args: unknown, extra: unknown) => {
      const started = Date.now();
      const requestId = crypto.randomUUID();
      const base = {
        event: "tool.call" as const,
        tool: name,
        orgId: tenant.orgId,
        userId: tenant.userId,
        role: tenant.role,
        requestId,
        ...(release ? { environment: release.environment, version: release.version } : {}),
      };
      try {
        const result = await handler(args, extra);
        const outcome = outcomeOf(result);
        writeAuditRecord({ ...base, ...outcome, ms: Date.now() - started });
        return result;
      } catch (err) {
        // The message may hold database details, so only the error's name is logged.
        const errorName = err instanceof Error ? err.name : "UnknownError";
        writeAuditRecord({ ...base, status: "exception", errorCode: redactSecrets(errorName), ms: Date.now() - started });
        throw err;
      }
    });
}
