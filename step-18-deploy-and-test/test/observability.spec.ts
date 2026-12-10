import { describe, it, expect, vi, afterEach } from "vitest";
import { auditToolCalls, redactSecrets } from "../src/security/audit.js";
import type { TenantContext } from "../src/tenant.js";

// Unit tests (Step 17): the audit log must record what a tool call did, and never its
// arguments or a secret. These run on plain functions, with a fake server that only
// records the handlers it is given.

const tenant = { userId: "user_obs_1", orgId: "org_obs_a", role: "member" } as unknown as TenantContext;

function fakeServer() {
  const handlers = new Map<string, (args: unknown, extra: unknown) => Promise<unknown>>();
  const server = {
    registerTool(name: string, _config: unknown, handler: (args: unknown, extra: unknown) => Promise<unknown>) {
      handlers.set(name, handler);
      return {};
    },
  };
  return { server, handlers };
}

function logLines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((c) => String(c[0]));
}

describe("redactSecrets", () => {
  it("removes the password from a database connection string", () => {
    const out = redactSecrets("failed to connect to postgresql://stockroom_app:s3cret-pass@db.example.com/main");
    expect(out).not.toContain("s3cret-pass");
    expect(out).toContain("[REDACTED]");
  });

  it("masks a Bearer token", () => {
    const out = redactSecrets("Authorization: Bearer abcDEF123456xyz");
    expect(out).not.toContain("abcDEF123456xyz");
  });

  it("masks long token-like strings", () => {
    const token = "a".repeat(48);
    expect(redactSecrets(`token=${token}`)).not.toContain(token);
  });

  it("leaves ordinary messages alone", () => {
    const text = "Order ORD-1001 was created for Harbor Cafe.";
    expect(redactSecrets(text)).toBe(text);
  });
});

describe("auditToolCalls (structured tool-call log)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes one ok record with tool, company, user and duration, and no arguments", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { server, handlers } = fakeServer();
    auditToolCalls(server as never, tenant);
    server.registerTool("list_orders", {}, async () => ({ content: [], structuredContent: { rows: [] } }));

    await handlers.get("list_orders")!({ customerEmail: "buyer@example.com" }, {});

    const records = logLines(spy).map((l) => JSON.parse(l));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      event: "tool.call",
      tool: "list_orders",
      orgId: "org_obs_a",
      userId: "user_obs_1",
      role: "member",
      status: "ok",
      errorCode: null,
    });
    expect(typeof records[0].ms).toBe("number");
    expect(logLines(spy).join("\n")).not.toContain("buyer@example.com");
  });

  it("records a business error by its code, not its text", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { server, handlers } = fakeServer();
    auditToolCalls(server as never, tenant);
    server.registerTool("approve_report", {}, async () => ({
      isError: true,
      structuredContent: { error: { code: "NOT_FOUND", message: "no such report" } },
    }));

    await handlers.get("approve_report")!({}, {});

    const record = JSON.parse(logLines(spy)[0]);
    expect(record.status).toBe("error");
    expect(record.errorCode).toBe("NOT_FOUND");
    expect(logLines(spy).join("\n")).not.toContain("no such report");
  });

  it("logs an exception by error name only, and still rethrows it", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { server, handlers } = fakeServer();
    auditToolCalls(server as never, tenant);
    server.registerTool("create_order", {}, async () => {
      throw new TypeError("postgresql://stockroom_app:hunter2-secret@db.example.com failed");
    });

    await expect(handlers.get("create_order")!({}, {})).rejects.toThrow(TypeError);

    const record = JSON.parse(logLines(spy)[0]);
    expect(record.status).toBe("exception");
    expect(record.errorCode).toBe("TypeError");
    expect(logLines(spy).join("\n")).not.toContain("hunter2-secret");
  });
});
