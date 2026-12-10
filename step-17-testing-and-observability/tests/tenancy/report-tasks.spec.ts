/**
 * Step 14 end-to-end: the sales report Workflow as an MCP task.
 *
 * Everything goes through /mcp and the real SalesReportWorkflow (Miniflare's Workflows
 * engine) against the Neon test branch:
 * - a client that declares `io.modelcontextprotocol/tasks` gets a task handle from
 *   generate_sales_report, follows it with tasks/get and receives the report as the
 *   task's result;
 * - tenant isolation: another company's tasks/get, tasks/update and tasks/cancel on the
 *   task ID are refused exactly like an unknown ID, and change nothing;
 * - cancelling a task terminates its Workflow run (tasks/cancel and the fallback tool);
 * - a report over 12 months moves to input_required with an elicitation form, and
 *   continues or is cancelled by the starter's answer through tasks/update;
 * - authority at run time: a starter removed while the task waits is cancelled, not run;
 * - clients without Tasks get the step 13 behaviour, with a two-call confirmation.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { env, createExecutionContext, introspectWorkflow } from "cloudflare:test";
import worker from "../../src/index.js";
import { getDb } from "../../src/db.js";
import { REPORT_CONFIRMATION_EVENT } from "../../src/sales-report.js";
// @ts-expect-error raw query import
import migrationSql from "../../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../../migrations/0001_tenants.sql?raw";

const TASKS_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest-tasks", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } },
};

describe("Step 14: sales reports as MCP tasks", { timeout: 180_000 }, () => {
  const orgA = "org_tk_e2e_a";
  const orgB = "org_tk_e2e_b";
  const adminA = "user_tk_admin_a";
  const memberA = "user_tk_member_a";
  const leaverA = "user_tk_leaver_a"; // removed while their task waits for confirmation
  const adminB = "user_tk_admin_b";

  const tokens: Record<string, string> = {
    [adminA]: "token_tk_admin_a",
    [memberA]: "token_tk_member_a",
    [leaverA]: "token_tk_leaver_a",
    [adminB]: "token_tk_admin_b",
  };

  const sql = () => getDb(env.DATABASE_URL);

  function parseMcp(text: string): any {
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data: ")) return JSON.parse(trimmed.substring(6));
    }
    return JSON.parse(text);
  }

  let nextId = 1;
  async function rpc(user: string, method: string, params: Record<string, unknown>) {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "localhost",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${tokens[user]}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    });
    const res = await worker.fetch(req, env, createExecutionContext());
    return parseMcp(await res.text());
  }
  /**
   * A request from a client that supports Tasks, on protocol revision 2026-07-28: the
   * version and method headers, and the client's capabilities in every request's _meta.
   */
  async function modernRpc(user: string, method: string, params: Record<string, unknown>, mcpName?: string) {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "localhost",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${tokens[user]}`,
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(mcpName ? { "mcp-name": mcpName } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: TASKS_META } }),
    });
    const res = await worker.fetch(req, env, createExecutionContext());
    return parseMcp(await res.text());
  }
  async function callAsTaskClient(user: string, name: string, args: Record<string, unknown>) {
    return await modernRpc(user, "tools/call", { name, arguments: args }, name);
  }
  async function callTool(user: string, name: string, args: Record<string, unknown> = {}) {
    const body = await rpc(user, "tools/call", { name, arguments: args });
    return body.result as { isError?: boolean; content: { text: string }[]; structuredContent: any };
  }
  // Step 16: cancel_sales_report asks for a confirmation first. The retry sends the token back with the report ID typed.
  async function cancelConfirmed(user: string, reportId: string) {
    const first = await callTool(user, "cancel_sales_report", { report_id: reportId });
    return callTool(user, "cancel_sales_report", {
      report_id: reportId,
      confirmation_token: first.structuredContent?.requestState,
      confirm_text: reportId,
    });
  }
  const tasksGet = (user: string, taskId: string) => modernRpc(user, "tasks/get", { taskId }, taskId);
  const tasksCancel = (user: string, taskId: string) => modernRpc(user, "tasks/cancel", { taskId }, taskId);
  const tasksUpdate = (user: string, taskId: string, inputResponses: Record<string, unknown>) =>
    modernRpc(user, "tasks/update", { taskId, inputResponses }, taskId);

  async function setMember(user: string, org: string, role: "admin" | "member") {
    await env.DB.prepare(`INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
      .bind(`mem_${user}`, org, user, role, new Date().toISOString())
      .run();
  }
  async function removeMember(user: string) {
    await env.DB.prepare(`DELETE FROM member WHERE id = ?`).bind(`mem_${user}`).run();
  }
  async function reportRow(org: string, reportId: string) {
    const rows = await sql()<{ status: string; status_reason: string | null; cancelled_by: string | null; summary: any; estimated_orders: number | null }>`
      SELECT status, status_reason, cancelled_by, summary, estimated_orders FROM sales_reports WHERE org_id = ${org} AND report_id = ${reportId}
    `;
    return rows[0];
  }

  /** Starts generate_sales_report as a Tasks client, with an introspector watching the run. */
  async function startTask(user: string, from_month: string, to_month: string) {
    const introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    const body = await callAsTaskClient(user, "generate_sales_report", { from_month, to_month });
    expect(body.error).toBeUndefined();
    const created = body.result;
    expect(created.resultType).toBe("task");
    const instances = await introspector.get();
    expect(instances).toHaveLength(1);
    return { taskId: created.taskId as string, created, instance: instances[0], introspector };
  }

  async function cleanBusinessData() {
    for (const org of [orgA, orgB]) {
      await sql()`DELETE FROM sales_reports WHERE org_id = ${org}`;
      await sql()`DELETE FROM order_items WHERE org_id = ${org}`;
      await sql()`DELETE FROM orders WHERE org_id = ${org}`;
    }
  }

  beforeAll(async () => {
    for (const s of [migrationSql as string, tenantsMigrationSql as string]) {
      for (const stmt of s.split(";").map((x) => x.replace(/--.*$/gm, "").trim()).filter(Boolean)) {
        await env.DB.prepare(stmt).run();
      }
    }
    const now = new Date().toISOString();
    const future = new Date(Date.now() + 86400000).toISOString();
    for (const org of [orgA, orgB]) {
      await env.DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`)
        .bind(org, `Tasks ${org}`, org.replace(/_/g, "-"), now).run();
      await env.DB.prepare(`INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`)
        .bind(org).run();
    }
    await env.DB.prepare(`INSERT OR IGNORE INTO oauthClient (id, clientId, name, redirectUris) VALUES (?, ?, ?, ?)`)
      .bind("oc_tk_e2e", "client_tk_e2e", "Tasks E2E Client", JSON.stringify(["http://localhost/cb"])).run();
    const orgOf: Record<string, string> = { [adminA]: orgA, [memberA]: orgA, [leaverA]: orgA, [adminB]: orgB };
    for (const [user, token] of Object.entries(tokens)) {
      await env.DB.prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(user, user, `${user}@tk.local`, 1, now, now).run();
      await env.DB.prepare(
        `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind('["https://learn-mcp-step-17.learn-mcp-ahsen.workers.dev/mcp"]', `oat_${user}`, token, "client_tk_e2e", user, orgOf[user], future, now, "openid").run();
    }
    await setMember(adminA, orgA, "admin");
    await setMember(memberA, orgA, "member");
    await setMember(leaverA, orgA, "member");
    await setMember(adminB, orgB, "admin");

    // Same customer and product IDs in both companies, so a leak would add B's revenue to A.
    await cleanBusinessData();
    for (const org of [orgA, orgB]) {
      await sql()`INSERT INTO categories (org_id, category_id, name, description) VALUES (${org}, 'CAT-TK', 'Tasks Category', 'Step 14 test') ON CONFLICT (org_id, category_id) DO NOTHING`;
      await sql()`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES (${org}, 'CUST-TK-1', 'Alpha Traders', 'a@tk.local', 'Lahore') ON CONFLICT (org_id, customer_id) DO NOTHING`;
      await sql()`INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES (${org}, 'PROD-TK-1', 'CAT-TK', 'Crate', 10.00) ON CONFLICT (org_id, product_id) DO NOTHING`;
    }
    // Company A: 205 orders in 2025 (two pages of 200), one Crate (10.00) each = 2,050.00,
    // plus one 2024-12-31 order of 3 Crates (30.00) that only the 18-month report includes.
    await sql()`
      INSERT INTO orders (org_id, order_id, customer_id, order_date)
      SELECT ${orgA}, 'TK-' || LPAD(i::text, 4, '0'), 'CUST-TK-1', DATE '2025-01-01' + ((i * 7) % 365)
        FROM generate_series(1, 205) AS i
    `;
    await sql()`
      INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total)
      SELECT ${orgA}, 'TK-' || LPAD(i::text, 4, '0'), 1, 'PROD-TK-1', 10.00, 1, 10.00 FROM generate_series(1, 205) AS i
    `;
    await sql()`INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES (${orgA}, 'TK-2024', 'CUST-TK-1', '2024-12-31')`;
    await sql()`INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total) VALUES (${orgA}, 'TK-2024', 1, 'PROD-TK-1', 10.00, 3, 30.00)`;
    // Company B: one big 2025 order that must never show up in A's reports.
    await sql()`INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES (${orgB}, 'TK-0001', 'CUST-TK-1', '2025-06-01')`;
    await sql()`INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total) VALUES (${orgB}, 'TK-0001', 1, 'PROD-TK-1', 10.00, 100, 1000.00)`;
  });

  afterAll(async () => {
    await cleanBusinessData();
    for (const org of [orgA, orgB]) {
      await sql()`DELETE FROM products WHERE org_id = ${org}`;
      await sql()`DELETE FROM customers WHERE org_id = ${org}`;
      await sql()`DELETE FROM categories WHERE org_id = ${org}`;
    }
  });

  it("advertises the Tasks extension and lists the task tool and fallbacks without company or user inputs", async () => {
    const discover = await modernRpc(adminA, "server/discover", {});
    expect(discover.result?.capabilities?.extensions?.["io.modelcontextprotocol/tasks"]).toEqual({});

    const body = await rpc(adminA, "tools/list", {});
    const tools = body.result.tools as { name: string; annotations: Record<string, boolean>; inputSchema: any; _meta?: any }[];
    const names = tools.map((t) => t.name);
    for (const n of ["generate_sales_report", "start_sales_report", "get_report_status", "cancel_sales_report", "approve_report"]) {
      expect(names).toContain(n);
    }
    const gen = tools.find((t) => t.name === "generate_sales_report")!;
    expect(gen.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    expect(gen._meta?.ui?.resourceUri).toBe("ui://stockroom/task-status.html");
    expect(tools.find((t) => t.name === "cancel_sales_report")!.annotations).toMatchObject({ destructiveHint: true });
    for (const t of tools.filter((t) => /report/.test(t.name))) {
      expect(Object.keys(t.inputSchema.properties ?? {})).not.toEqual(expect.arrayContaining(["org_id", "orgId", "user_id", "userId"]));
    }
  });

  it("returns a task handle at once, reports progress through tasks/get, and returns the report as the result", async () => {
    const { taskId, created, instance, introspector } = await startTask(memberA, "2025-01", "2025-12");
    try {
      // The handle is the Workflow instance ID and resolves in tasks/get straight away.
      expect(taskId).toMatch(/^rpt_[a-f0-9]{32}$/);
      expect(created).toMatchObject({ status: "working", ttlMs: expect.any(Number), pollIntervalMs: expect.any(Number) });
      expect(new Date(created.createdAt).toISOString()).toBe(created.createdAt);
      const early = await tasksGet(memberA, taskId);
      expect(early.result.resultType).toBe("complete");
      expect(["working", "completed"]).toContain(early.result.status);

      await instance.waitForStepResult({ name: "save-report" });
      const done = await tasksGet(memberA, taskId);
      expect(done.result).toMatchObject({ taskId, status: "completed" });
      expect(done.result.pollIntervalMs).toBeUndefined();
      const result = done.result.result;
      expect(result.isError).toBe(false);
      expect(result.structuredContent.summary).toMatchObject({ orders: 205, revenue: 2050 });
      expect(result.structuredContent.report).toMatchObject({ report_id: taskId, status: "awaiting_approval", period: "2025-01 to 2025-12" });

      // The step 13 status tool (the fallback) sees the same run.
      const status = await callTool(memberA, "get_report_status", { report_id: taskId });
      expect(status.structuredContent.report.status).toBe("awaiting_approval");
    } finally {
      await introspector.dispose();
    }
  });

  it("refuses another company's tasks/get, tasks/update and tasks/cancel like an unknown ID, and changes nothing", async () => {
    const { taskId, instance, introspector } = await startTask(adminA, "2024-07", "2025-12");
    try {
      await instance.waitForStepResult({ name: "estimate-size" });

      const unknown = await tasksGet(adminB, "rpt_" + "f".repeat(32));
      const get = await tasksGet(adminB, taskId);
      const update = await tasksUpdate(adminB, taskId, { confirm_large_report: { action: "accept", content: { confirm: true } } });
      const cancel = await tasksCancel(adminB, taskId);
      for (const res of [unknown, get, update, cancel]) {
        expect(res.result).toBeUndefined();
        expect(res.error.code).toBe(-32602);
        expect(res.error.message).toContain("Task not found");
      }
      // The same message for "another company's" and "never existed": nothing leaks.
      expect(get.error.message).toBe(unknown.error.message);
      // A's task is untouched and still waiting for its starter.
      const row = await reportRow(orgA, taskId);
      expect(row.status).toBe("awaiting_confirmation");
      const mine = await tasksGet(adminA, taskId);
      expect(mine.result.status).toBe("input_required");
      // The fallback tools refuse it too.
      expect((await callTool(adminB, "get_report_status", { report_id: taskId })).structuredContent.error.code).toBe("REPORT_NOT_FOUND");
      expect((await cancelConfirmed(adminB, taskId)).structuredContent.error.code).toBe("REPORT_NOT_FOUND");
    } finally {
      await introspector.dispose();
    }
  });

  it("cancelling a task terminates its Workflow run", async () => {
    const { taskId, instance, introspector } = await startTask(adminA, "2024-07", "2025-12");
    try {
      await instance.waitForStepResult({ name: "estimate-size" });
      // Another member of the same company is neither the starter nor an admin.
      const notAllowed = await tasksCancel(memberA, taskId);
      expect(notAllowed.error.code).toBe(-32602);

      const cancelled = await tasksCancel(adminA, taskId);
      expect(cancelled.error).toBeUndefined();
      expect(cancelled.result.resultType).toBe("complete");
      await instance.waitForStatus("terminated");
      const handle = await env.SALES_REPORT_WORKFLOW.get(taskId);
      expect((await handle.status()).status).toBe("terminated");

      const after = await tasksGet(adminA, taskId);
      expect(after.result.status).toBe("cancelled");
      const row = await reportRow(orgA, taskId);
      expect(row).toMatchObject({ status: "cancelled", cancelled_by: adminA });
      // Cancelling again is a no-op on a terminal task.
      expect((await tasksCancel(adminA, taskId)).result.resultType).toBe("complete");
    } finally {
      await introspector.dispose();
    }
  });

  it("the cancel_sales_report fallback also terminates the run", async () => {
    const introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    try {
      const started = await callTool(memberA, "start_sales_report", { year: 2025 });
      const reportId = started.structuredContent.report.report_id as string;
      const [instance] = await introspector.get();
      await instance.waitForStepResult({ name: "save-report" }); // now waiting for approval
      const res = await cancelConfirmed(memberA, reportId);
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent.report).toMatchObject({ status: "cancelled", workflow_terminated: true });
      await instance.waitForStatus("terminated");
      expect((await reportRow(orgA, reportId)).status).toBe("cancelled");
      const again = await cancelConfirmed(memberA, reportId);
      expect(again.structuredContent.error.code).toBe("REPORT_ALREADY_FINISHED");
    } finally {
      await introspector.dispose();
    }
  });

  it("asks to confirm a report over 12 months (input_required) and continues after tasks/update", async () => {
    const { taskId, instance, introspector } = await startTask(adminA, "2024-07", "2025-12");
    try {
      await instance.waitForStepResult({ name: "estimate-size" });
      const waiting = await tasksGet(adminA, taskId);
      expect(waiting.result.status).toBe("input_required");
      const request = waiting.result.inputRequests.confirm_large_report;
      expect(request.method).toBe("elicitation/create");
      expect(request.params.mode).toBe("form");
      expect(request.params.message).toContain("18 months");
      expect(request.params.message).toContain("206 orders");
      expect(request.params.requestedSchema.required).toEqual(["confirm"]);
      expect((await reportRow(orgA, taskId)).estimated_orders).toBe(206);

      // Only the user who started the task may answer it.
      const other = await tasksUpdate(memberA, taskId, { confirm_large_report: { action: "accept", content: { confirm: true } } });
      expect(other.error.code).toBe(-32602);
      // A key that is not outstanding is ignored.
      const stray = await tasksUpdate(adminA, taskId, { something_else: { action: "accept" } });
      expect(stray.result.resultType).toBe("complete");
      expect((await reportRow(orgA, taskId)).status).toBe("awaiting_confirmation");

      const answered = await tasksUpdate(adminA, taskId, { confirm_large_report: { action: "accept", content: { confirm: true } } });
      expect(answered.result.resultType).toBe("complete");
      await instance.waitForStepResult({ name: "save-report" });

      const done = await tasksGet(adminA, taskId);
      expect(done.result.status).toBe("completed");
      const summary = done.result.result.structuredContent.summary;
      expect(summary).toMatchObject({ orders: 206, revenue: 2080 });
      expect(summary.months).toHaveLength(18);
      expect(summary.period).toMatchObject({ months: 18, label: "2024-07 to 2025-12" });
    } finally {
      await introspector.dispose();
    }
  });

  it("cancels the task when the starter declines", async () => {
    const { taskId, instance, introspector } = await startTask(adminA, "2024-01", "2025-06");
    try {
      await instance.waitForStepResult({ name: "estimate-size" });
      await tasksUpdate(adminA, taskId, { confirm_large_report: { action: "decline" } });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "cancelled" });
      const done = await tasksGet(adminA, taskId);
      expect(done.result.status).toBe("cancelled");
      expect(done.result.statusMessage).toContain("declined");
    } finally {
      await introspector.dispose();
    }
  });

  it("authority at run time: a starter removed while the task waits is cancelled instead of continuing", async () => {
    const { taskId, instance, introspector } = await startTask(leaverA, "2024-07", "2025-12");
    try {
      await instance.waitForStepResult({ name: "estimate-size" });
      expect((await tasksGet(leaverA, taskId)).result.status).toBe("input_required");

      await removeMember(leaverA);
      // A removed user can no longer reach the server at all...
      const blocked = await tasksUpdate(leaverA, taskId, { confirm_large_report: { action: "accept", content: { confirm: true } } });
      expect(blocked.result).toBeUndefined();
      // ...and an answer in their name that still arrives (sent before removal, or
      // delivered late) is re-checked by the Workflow against D1 right now.
      const handle = await env.SALES_REPORT_WORKFLOW.get(taskId);
      await handle.sendEvent({
        type: REPORT_CONFIRMATION_EVENT,
        payload: { orgId: orgA, reportId: taskId, userId: leaverA, confirm: true, requestId: "late" },
      });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "cancelled" });

      const row = await reportRow(orgA, taskId);
      expect(row.status).toBe("cancelled");
      expect(row.status_reason).toContain("removed from the company");
      expect(row.summary).toBeNull(); // not one order was read
      const seen = await tasksGet(adminA, taskId);
      expect(seen.result.status).toBe("cancelled");
    } finally {
      await setMember(leaverA, orgA, "member");
      await introspector.dispose();
    }
  });

  it("cancels on a confirmation forged for another company or user", async () => {
    const { taskId, instance, introspector } = await startTask(adminA, "2024-07", "2025-12");
    try {
      await instance.waitForStepResult({ name: "estimate-size" });
      const handle = await env.SALES_REPORT_WORKFLOW.get(taskId);
      await handle.sendEvent({
        type: REPORT_CONFIRMATION_EVENT,
        payload: { orgId: orgB, reportId: taskId, userId: adminB, confirm: true, requestId: "forged" },
      });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "cancelled" });
      expect((await reportRow(orgA, taskId)).status_reason).toContain("different company or user");
      const inB = await sql()<{ n: number }>`SELECT COUNT(*)::int AS n FROM sales_reports WHERE org_id = ${orgB}`;
      expect(inB[0].n).toBe(0);
    } finally {
      await introspector.dispose();
    }
  });

  it("serves clients without Tasks with a report_id and a two-call confirmation", async () => {
    const before = await sql()<{ n: number }>`SELECT COUNT(*)::int AS n FROM sales_reports WHERE org_id = ${orgA}`;
    const ask = await callTool(memberA, "generate_sales_report", { from_month: "2024-07", to_month: "2025-12" });
    expect(ask.structuredContent).toMatchObject({ success: false, confirmation_required: true, months: 18 });
    const after = await sql()<{ n: number }>`SELECT COUNT(*)::int AS n FROM sales_reports WHERE org_id = ${orgA}`;
    expect(after[0].n).toBe(before[0].n); // nothing started

    const introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    try {
      const started = await callTool(memberA, "generate_sales_report", { from_month: "2024-07", to_month: "2025-12", confirm_large: true });
      expect(started.isError).toBeFalsy();
      expect((started as any).resultType).not.toBe("task");
      const reportId = started.structuredContent.report.report_id as string;
      const [instance] = await introspector.get();
      await instance.waitForStepResult({ name: "save-report" }); // no confirmation wait
      const status = await callTool(memberA, "get_report_status", { report_id: reportId });
      expect(status.structuredContent.report.status).toBe("awaiting_approval");
      expect(status.structuredContent.summary).toMatchObject({ orders: 206 });
    } finally {
      await introspector.dispose();
    }

    const bad = await callTool(memberA, "generate_sales_report", { from_month: "2025-06", to_month: "2025-01" });
    expect(bad.structuredContent.error.code).toBe("INVALID_PERIOD");
    const tooLong = await callTool(memberA, "generate_sales_report", { from_month: "2021-01", to_month: "2025-12" });
    expect(tooLong.structuredContent.error.code).toBe("PERIOD_TOO_LONG");
  });
});
