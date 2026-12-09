/**
 * Step 13 end-to-end: durable year-end sales reports with Cloudflare Workflows.
 *
 * Everything goes through /mcp and the real SalesReportWorkflow (run by Miniflare's
 * Workflows engine) against the Neon test branch:
 * - start_sales_report returns a report ID at once; the Workflow reads the year in
 *   pages (205 orders = 2 pages), saves the report and waits for approval;
 * - approve_report (admins only) sends the event, and the publish step publishes;
 * - a failed step is retried and the job still finishes with the right totals;
 * - authority at run time: an approver demoted between approval and publish, or a
 *   starter removed before publish, means the report is refused, not published;
 * - tenant isolation: another company can't see or approve the run, its data never
 *   enters the totals, and a forged event for another company is refused;
 * - an approval that never comes expires the report.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { env, createExecutionContext, introspectWorkflow } from "cloudflare:test";
import worker from "../../src/index.js";
import { getDb } from "../../src/db.js";
import { REPORT_APPROVAL_EVENT } from "../../src/sales-report.js";
// @ts-expect-error raw query import
import migrationSql from "../../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../../migrations/0001_tenants.sql?raw";

// Workflow runs make several Neon round trips each, and a cold Neon compute adds seconds.
describe("Step 13: durable sales reports through Workflows", { timeout: 180_000 }, () => {
  const orgA = "org_wf_e2e_a";
  const orgB = "org_wf_e2e_b";
  const adminA = "user_wf_admin_a";
  const memberA = "user_wf_member_a";
  const approverA2 = "user_wf_approver_a2"; // demoted between approval and publish
  const leaverA = "user_wf_leaver_a"; // removed before publish
  const adminB = "user_wf_admin_b";

  const tokens: Record<string, string> = {
    [adminA]: "token_wf_admin_a",
    [memberA]: "token_wf_member_a",
    [approverA2]: "token_wf_approver_a2",
    [leaverA]: "token_wf_leaver_a",
    [adminB]: "token_wf_admin_b",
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
  async function callTool(user: string, name: string, args: Record<string, unknown> = {}) {
    const body = await rpc(user, "tools/call", { name, arguments: args });
    return body.result as { isError?: boolean; content: { text: string }[]; structuredContent: any };
  }

  async function setMember(user: string, org: string, role: "admin" | "member") {
    await env.DB.prepare(`INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
      .bind(`mem_${user}`, org, user, role, new Date().toISOString())
      .run();
  }
  async function removeMember(user: string) {
    await env.DB.prepare(`DELETE FROM member WHERE id = ?`).bind(`mem_${user}`).run();
  }

  async function reportRow(org: string, reportId: string) {
    const rows = await sql()<{ status: string; status_reason: string | null; created_by: string; request_id: string; decided_by: string | null; summary: any }>`
      SELECT status, status_reason, created_by, request_id, decided_by, summary FROM sales_reports WHERE org_id = ${org} AND report_id = ${reportId}
    `;
    return rows[0];
  }

  /**
   * Starts a report through the tool with an introspector watching it, and returns
   * the report ID and the introspected instance. `modify` applies mocks first.
   */
  async function startReport(user: string, year: number, modify?: Parameters<Awaited<ReturnType<typeof introspectWorkflow>>["modifyAll"]>[0]) {
    const introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    if (modify) await introspector.modifyAll(modify);
    const started = await callTool(user, "start_sales_report", { year });
    expect(started.isError).toBeFalsy();
    const reportId = started.structuredContent.report.report_id as string;
    const instances = await introspector.get();
    expect(instances).toHaveLength(1);
    return { reportId, instance: instances[0], introspector };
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
        .bind(org, `Workflow ${org}`, org.replace(/_/g, "-"), now).run();
      await env.DB.prepare(`INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`)
        .bind(org).run();
    }
    await env.DB.prepare(`INSERT OR IGNORE INTO oauthClient (id, clientId, name, redirectUris) VALUES (?, ?, ?, ?)`)
      .bind("oc_wf_e2e", "client_wf_e2e", "Workflow E2E Client", JSON.stringify(["http://localhost/cb"])).run();
    const orgOf: Record<string, string> = { [adminA]: orgA, [memberA]: orgA, [approverA2]: orgA, [leaverA]: orgA, [adminB]: orgB };
    for (const [user, token] of Object.entries(tokens)) {
      await env.DB.prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(user, user, `${user}@wf.local`, 1, now, now).run();
      await env.DB.prepare(
        `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', `oat_${user}`, token, "client_wf_e2e", user, orgOf[user], future, now, "openid").run();
    }
    await setMember(adminA, orgA, "admin");
    await setMember(memberA, orgA, "member");
    await setMember(approverA2, orgA, "admin");
    await setMember(leaverA, orgA, "member");
    await setMember(adminB, orgB, "admin");

    // Same customer and product IDs in both companies, so a leak would silently
    // add company B's revenue to company A's report rather than fail.
    await cleanBusinessData();
    for (const org of [orgA, orgB]) {
      await sql()`INSERT INTO categories (org_id, category_id, name, description) VALUES (${org}, 'CAT-WF', 'Workflow Category', 'Step 13 test') ON CONFLICT (org_id, category_id) DO NOTHING`;
      await sql()`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES (${org}, 'CUST-WF-1', 'Alpha Traders', 'a@wf.local', 'Lahore') ON CONFLICT (org_id, customer_id) DO NOTHING`;
      await sql()`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES (${org}, 'CUST-WF-2', 'Beta Retail', 'b@wf.local', 'Karachi') ON CONFLICT (org_id, customer_id) DO NOTHING`;
      await sql()`INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES (${org}, 'PROD-WF-1', 'CAT-WF', 'Crate', 10.00) ON CONFLICT (org_id, product_id) DO NOTHING`;
      await sql()`INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES (${org}, 'PROD-WF-2', 'CAT-WF', 'Pallet', 25.00) ON CONFLICT (org_id, product_id) DO NOTHING`;
    }
    // Company A, 2025: 205 orders (two pages of 200). Each has one Crate line (10.00);
    // every fifth also has 2 Pallets (50.00). Revenue 205*10 + 41*50 = 4,100.00, units 287.
    await sql()`
      INSERT INTO orders (org_id, order_id, customer_id, order_date)
      SELECT ${orgA}, 'WF-' || LPAD(i::text, 4, '0'), CASE WHEN i % 2 = 0 THEN 'CUST-WF-2' ELSE 'CUST-WF-1' END,
             DATE '2025-01-01' + ((i * 7) % 365)
        FROM generate_series(1, 205) AS i
    `;
    await sql()`
      INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total)
      SELECT ${orgA}, 'WF-' || LPAD(i::text, 4, '0'), 1, 'PROD-WF-1', 10.00, 1, 10.00 FROM generate_series(1, 205) AS i
    `;
    await sql()`
      INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total)
      SELECT ${orgA}, 'WF-' || LPAD(i::text, 4, '0'), 2, 'PROD-WF-2', 25.00, 2, 50.00 FROM generate_series(1, 205) AS i WHERE i % 5 = 0
    `;
    // A 2024 order in A (must not be counted in 2025) and a big 2025 order in B.
    await sql()`INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES (${orgA}, 'WF-2024', 'CUST-WF-1', '2024-12-31')`;
    await sql()`INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total) VALUES (${orgA}, 'WF-2024', 1, 'PROD-WF-1', 10.00, 3, 30.00)`;
    await sql()`INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES (${orgB}, 'WF-0001', 'CUST-WF-1', '2025-06-01')`;
    await sql()`INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total) VALUES (${orgB}, 'WF-0001', 1, 'PROD-WF-2', 25.00, 40, 1000.00)`;
  });

  afterAll(async () => {
    await cleanBusinessData();
    for (const org of [orgA, orgB]) {
      await sql()`DELETE FROM products WHERE org_id = ${org}`;
      await sql()`DELETE FROM customers WHERE org_id = ${org}`;
      await sql()`DELETE FROM categories WHERE org_id = ${org}`;
    }
  });

  it("lists the three tools with the right annotations and no company or user inputs", async () => {
    const body = await rpc(adminA, "tools/list", {});
    const tools = body.result.tools as { name: string; annotations: Record<string, boolean>; inputSchema: any }[];
    const start = tools.find((t) => t.name === "start_sales_report")!;
    const status = tools.find((t) => t.name === "get_report_status")!;
    const approve = tools.find((t) => t.name === "approve_report")!;
    expect(start.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(status.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true, openWorldHint: false });
    expect(approve.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
    for (const t of [start, status, approve]) {
      expect(Object.keys(t.inputSchema.properties ?? {})).not.toEqual(expect.arrayContaining(["org_id", "orgId", "user_id", "userId"]));
    }
  });

  it("builds the report in pages, waits for an admin, and publishes it", async () => {
    const { reportId, instance, introspector } = await startReport(memberA, 2025);
    try {
      // The tool answered before the job finished; the row carries the envelope.
      const created = await reportRow(orgA, reportId);
      expect(created.created_by).toBe(memberA);
      expect(created.request_id).toBeTruthy();

      await instance.waitForStepResult({ name: "read-orders-page-2" });
      await instance.waitForStepResult({ name: "save-report" });

      const status = await callTool(memberA, "get_report_status", { report_id: reportId });
      expect(status.isError).toBeFalsy();
      const view = status.structuredContent.report;
      expect(view).toMatchObject({ status: "awaiting_approval", current_step: "wait-for-approval", pages_read: 2, orders_read: 205, started_by_you: true, finished: false });
      const summary = status.structuredContent.summary;
      expect(summary).toMatchObject({ orders: 205, units: 287, revenue: 4100, customer_count: 2, product_count: 2 });
      expect(summary.months.reduce((s: number, m: { orders: number }) => s + m.orders, 0)).toBe(205);
      expect(summary.top_products[0]).toMatchObject({ product_id: "PROD-WF-1", revenue: 2050, orders: 205 });

      // A member can't approve; another company can't see or approve it.
      const asMember = await callTool(memberA, "approve_report", { report_id: reportId });
      expect(asMember.structuredContent.error.code).toBe("FORBIDDEN");
      const otherStatus = await callTool(adminB, "get_report_status", { report_id: reportId });
      expect(otherStatus.structuredContent.error.code).toBe("REPORT_NOT_FOUND");
      const otherApprove = await callTool(adminB, "approve_report", { report_id: reportId });
      expect(otherApprove.structuredContent.error.code).toBe("REPORT_NOT_FOUND");
      const otherList = await callTool(adminB, "get_report_status", {});
      expect(JSON.stringify(otherList.structuredContent)).not.toContain(reportId);

      // The company's admin approves; the publish step publishes.
      const approved = await callTool(adminA, "approve_report", { report_id: reportId, note: "Looks right" });
      expect(approved.isError).toBeFalsy();
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ report_id: reportId, status: "published", orders: 205, revenue: 4100 });

      const final = await callTool(memberA, "get_report_status", { report_id: reportId });
      expect(final.structuredContent.report).toMatchObject({ status: "published", decided_by: adminA, finished: true, workflow_status: "complete" });
      expect(final.structuredContent.report.published_at).toBeTruthy();

      // Approving again is refused: there is nothing waiting.
      const again = await callTool(adminA, "approve_report", { report_id: reportId });
      expect(again.structuredContent.error.code).toBe("REPORT_NOT_AWAITING_APPROVAL");
    } finally {
      await introspector.dispose();
    }
  });

  it("retries a failed step and still finishes with the same totals", async () => {
    const { reportId, instance, introspector } = await startReport(adminA, 2025, async (m) => {
      await m.disableRetryDelays();
      // The first page fails twice (e.g. Neon waking up), then succeeds on the third try.
      await m.mockStepError({ name: "read-orders-page-1" }, new Error("Simulated Neon outage"), 2);
      await m.mockEvent({
        type: REPORT_APPROVAL_EVENT,
        payload: { orgId: orgA, reportId: "rpt_" + "0".repeat(32), approverId: adminA, decision: "approve", note: null, requestId: "r" },
      });
    });
    try {
      // The mocked event above names a different report ID, so publish refuses it:
      // the job must check the event belongs to this run.
      await instance.waitForStatus("complete");
      const output = (await instance.getOutput()) as { status: string; orders: number; revenue: number };
      expect(output).toMatchObject({ status: "refused", orders: 205, revenue: 4100 });
      const row = await reportRow(orgA, reportId);
      expect(row.status).toBe("refused");
      expect(row.summary.orders).toBe(205);
    } finally {
      await introspector.dispose();
    }
  });

  it("does not publish when the approver is demoted between approval and publish", async () => {
    const { reportId, instance, introspector } = await startReport(memberA, 2025, async (m) => {
      // The first publish attempt fails, so publish runs again after the retry delay
      // (5 s). The approver is demoted inside that window.
      await m.mockStepError({ name: "publish-report" }, new Error("Simulated crash before publish"), 1);
    });
    try {
      await instance.waitForStepResult({ name: "save-report" });
      const approved = await callTool(approverA2, "approve_report", { report_id: reportId });
      expect(approved.isError).toBeFalsy(); // still an admin when approving

      await setMember(approverA2, orgA, "member"); // demoted before publish runs

      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "refused" });
      const row = await reportRow(orgA, reportId);
      expect(row.status).toBe("refused");
      expect(row.status_reason).toContain("no longer an admin");
      expect(row.decided_by).toBeNull();

      const status = await callTool(memberA, "get_report_status", { report_id: reportId });
      expect(status.structuredContent.report).toMatchObject({ status: "refused", finished: true, published_at: null });
    } finally {
      await setMember(approverA2, orgA, "admin");
      await introspector.dispose();
    }
  });

  it("does not publish when the starter was removed from the company before publish", async () => {
    const { reportId, instance, introspector } = await startReport(leaverA, 2025);
    try {
      await instance.waitForStepResult({ name: "save-report" });
      await removeMember(leaverA);
      const approved = await callTool(adminA, "approve_report", { report_id: reportId });
      expect(approved.isError).toBeFalsy();
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "refused" });
      const row = await reportRow(orgA, reportId);
      expect(row.status).toBe("refused");
      expect(row.status_reason).toContain("no longer a member");
    } finally {
      await setMember(leaverA, orgA, "member");
      await introspector.dispose();
    }
  });

  it("refuses an approval event that names another company", async () => {
    const { reportId, instance, introspector } = await startReport(memberA, 2025);
    try {
      await instance.waitForStepResult({ name: "save-report" });
      // A forged event straight to the instance, claiming company B's admin approved.
      const handle = await env.SALES_REPORT_WORKFLOW.get(reportId);
      await handle.sendEvent({
        type: REPORT_APPROVAL_EVENT,
        payload: { orgId: orgB, reportId, approverId: adminB, decision: "approve", note: null, requestId: "forged" },
      });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "refused" });
      expect((await reportRow(orgA, reportId)).status).toBe("refused");
      // Nothing was written into company B.
      const inB = await sql()<{ n: number }>`SELECT COUNT(*)::int AS n FROM sales_reports WHERE org_id = ${orgB}`;
      expect(inB[0].n).toBe(0);
    } finally {
      await introspector.dispose();
    }
  });

  it("closes the report without publishing when an admin rejects it", async () => {
    const { reportId, instance, introspector } = await startReport(adminA, 2025);
    try {
      await instance.waitForStepResult({ name: "save-report" });
      const rejected = await callTool(adminA, "approve_report", { report_id: reportId, decision: "reject", note: "Q4 numbers look off" });
      expect(rejected.isError).toBeFalsy();
      await instance.waitForStatus("complete");
      const row = await reportRow(orgA, reportId);
      expect(row.status).toBe("rejected");
      expect(row.status_reason).toContain("Q4 numbers look off");
    } finally {
      await introspector.dispose();
    }
  });

  it("expires the report when no approval arrives in time", async () => {
    const { reportId, instance, introspector } = await startReport(adminA, 2024, async (m) => {
      await m.forceEventTimeout({ name: "wait-for-approval" });
    });
    try {
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toMatchObject({ status: "expired" });
      const row = await reportRow(orgA, reportId);
      expect(row.status).toBe("expired");
      // The 2024 report holds only the 2024 order.
      expect(row.summary).toMatchObject({ orders: 1, revenue: 30 });
    } finally {
      await introspector.dispose();
    }
  });

  it("refuses to approve a report that is still running", async () => {
    const reportId = "rpt_" + "a".repeat(32);
    await sql()`
      INSERT INTO sales_reports (org_id, report_id, created_by, request_id, report_year, status, current_step)
      VALUES (${orgA}, ${reportId}, ${adminA}, 'req', 2025, 'running', 'read-orders-page-1')
    `;
    const res = await callTool(adminA, "approve_report", { report_id: reportId });
    expect(res.structuredContent.error.code).toBe("REPORT_NOT_AWAITING_APPROVAL");
  });
});
