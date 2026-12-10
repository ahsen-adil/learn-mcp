/**
 * Step 20: billing attack tests. These must pass before the step is done.
 *
 * Everything goes through the real Worker (/mcp and /billing/webhook) against the Neon
 * step-20 branch, with Stripe events signed here with the test webhook secret:
 * - a member who isn't an owner or admin can't start an upgrade;
 * - a Checkout session recorded for company A can't change company B's plan, even when
 *   the event's metadata and client_reference_id name B;
 * - the same event delivered twice changes the plan once;
 * - an older event arriving after a newer one doesn't undo it;
 * - twenty tool calls at once can't go past the usage limit, and one company's usage
 *   never counts against another's;
 * - a cancellation while an import or report is queued stops it at its next run-time check;
 * - a costly call asks to confirm its share of the plan first (form-mode elicitation),
 *   and the confirmation is bound to the user and used once;
 * - upgrades go through a URL-mode elicitation to Stripe Checkout, or a signed link.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { env, createExecutionContext, introspectWorkflow } from "cloudflare:test";
import worker from "../../src/index.js";
import { getDb } from "../../src/db.js";
import { processImportBatch, type ImportBatchMessage } from "../../src/imports.js";
import { REPORT_CONFIRMATION_EVENT } from "../../src/sales-report.js";
import { recordCheckoutSession } from "../../src/billing/store.js";
import { signStripePayload } from "../../src/billing/stripe.js";
import { getCompanyUsage } from "../../src/billing/usage.js";
import { PLANS } from "../../src/billing/plans.js";
// @ts-expect-error raw query import
import migrationSql from "../../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../../migrations/0001_tenants.sql?raw";

const TASKS_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest-billing", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } },
};

describe("Step 20: billing can't be tricked", { timeout: 180_000 }, () => {
  // A fresh suffix per run: the Neon branch and Durable Objects outlive a test run.
  const run = Math.random().toString(36).slice(2, 8);
  const orgA = `org_bill_a_${run}`;
  const orgB = `org_bill_b_${run}`;
  const orgC = `org_bill_c_${run}`; // concurrency and limits (free plan)
  const orgD = `org_bill_d_${run}`; // never used: its usage must stay 0
  const adminA = `user_bill_admin_a_${run}`;
  const memberA = `user_bill_member_a_${run}`;
  const adminB = `user_bill_admin_b_${run}`;
  const adminC = `user_bill_admin_c_${run}`;
  const memberC = `user_bill_member_c_${run}`;
  const orgOf: Record<string, string> = { [adminA]: orgA, [memberA]: orgA, [adminB]: orgB, [adminC]: orgC, [memberC]: orgC };
  const token = (user: string) => `token_${user}`;
  const WEBHOOK_SECRET = (env as unknown as { STRIPE_WEBHOOK_SECRET: string }).STRIPE_WEBHOOK_SECRET;
  const PRICE_PRO = (env as unknown as { STRIPE_PRICE_PRO: string }).STRIPE_PRICE_PRO;
  const hasStripeKey = Boolean((env as unknown as { STRIPE_SECRET_KEY?: string }).STRIPE_SECRET_KEY);

  const sql = () => getDb(env.DATABASE_URL);

  function parseMcp(text: string): any {
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data: ")) return JSON.parse(trimmed.substring(6));
    }
    return JSON.parse(text);
  }
  let nextId = 1;
  async function rpc(user: string, method: string, params: Record<string, unknown>, modern = false) {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "localhost",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token(user)}`,
        ...(modern ? { "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(params.name ? { "mcp-name": String(params.name) } : {}) } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: modern ? { ...params, _meta: TASKS_META } : params }),
    });
    const res = await worker.fetch(req, env, createExecutionContext());
    return parseMcp(await res.text());
  }
  async function callTool(user: string, name: string, args: Record<string, unknown> = {}) {
    const body = await rpc(user, "tools/call", { name, arguments: args });
    return body.result as { isError?: boolean; content: { text: string }[]; structuredContent: any };
  }

  async function setPlanRow(org: string, plan: "free" | "pro" | "team", subscriptionId: string | null = null) {
    await sql()`
      INSERT INTO company_plans (org_id, plan, stripe_subscription_id, last_event_created)
      VALUES (${org}, ${plan}, ${subscriptionId}, 0)
      ON CONFLICT (org_id) DO UPDATE SET plan = EXCLUDED.plan, stripe_subscription_id = EXCLUDED.stripe_subscription_id, last_event_created = 0
    `;
    // Drop the Durable Object's cached plan so the next call reads Neon.
    await getCompanyUsage(env, { orgId: org }).setPlan(plan, 0, 0);
  }
  async function planOf(org: string) {
    const rows = await sql()<{ plan: string; last_event_created: string; stripe_subscription_id: string | null }>`
      SELECT plan, last_event_created, stripe_subscription_id FROM company_plans WHERE org_id = ${org}
    `;
    return rows[0];
  }

  async function postWebhook(event: Record<string, unknown>, signWith = WEBHOOK_SECRET) {
    const body = JSON.stringify(event);
    const res = await worker.fetch(
      new Request("http://localhost/billing/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": await signStripePayload(signWith, body) },
        body,
      }),
      env,
      createExecutionContext()
    );
    return { status: res.status, body: (await res.json()) as any };
  }
  const now = () => Math.floor(Date.now() / 1000);
  function checkoutCompleted(id: string, sessionId: string, created: number, extra: Record<string, unknown> = {}) {
    return {
      id,
      type: "checkout.session.completed",
      created,
      livemode: false,
      data: {
        object: {
          id: sessionId,
          object: "checkout.session",
          mode: "subscription",
          payment_status: "paid",
          subscription: `sub_${sessionId}`,
          customer: `cus_${sessionId}`,
          ...extra,
        },
      },
    };
  }
  function subscriptionEvent(id: string, type: string, subId: string, status: string, created: number) {
    return {
      id,
      type,
      created,
      livemode: false,
      data: { object: { id: subId, object: "subscription", status, items: { data: [{ price: { id: PRICE_PRO } }] } } },
    };
  }

  async function cleanup() {
    const orgs = [orgA, orgB, orgC, orgD];
    for (const org of orgs) {
      await sql()`DELETE FROM billing_events WHERE org_id = ${org}`;
      await sql()`DELETE FROM billing_checkout_sessions WHERE org_id = ${org}`;
      await sql()`DELETE FROM company_plans WHERE org_id = ${org}`;
      await sql()`DELETE FROM billing_routes WHERE org_id = ${org}`;
      await sql()`DELETE FROM imports WHERE org_id = ${org}`;
      await sql()`DELETE FROM sales_reports WHERE org_id = ${org}`;
    }
  }

  beforeAll(async () => {
    for (const s of [migrationSql as string, tenantsMigrationSql as string]) {
      for (const stmt of s.split(";").map((x) => x.replace(/--.*$/gm, "").trim()).filter(Boolean)) {
        await env.DB.prepare(stmt).run();
      }
    }
    const ts = new Date().toISOString();
    const future = new Date(Date.now() + 86_400_000).toISOString();
    for (const org of [orgA, orgB, orgC, orgD]) {
      await env.DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(org, `Billing ${org}`, org.replace(/_/g, "-"), ts).run();
      await env.DB.prepare(`INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`).bind(org).run();
    }
    await env.DB.prepare(`INSERT OR IGNORE INTO oauthClient (id, clientId, name, redirectUris) VALUES (?, ?, ?, ?)`)
      .bind("oc_bill", "client_bill", "Billing Client", JSON.stringify(["http://localhost/cb"])).run();
    for (const [user, org] of Object.entries(orgOf)) {
      await env.DB.prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(user, user, `${user}@bill.local`, 1, ts, ts).run();
      await env.DB.prepare(
        `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind('["http://localhost:8787/mcp"]', `oat_${user}`, token(user), "client_bill", user, org, future, ts, "openid").run();
      await env.DB.prepare(`INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
        .bind(`mem_${user}`, org, user, user.includes("member") ? "member" : "admin", ts).run();
    }
    await cleanup();
    await setPlanRow(orgA, "free");
    await setPlanRow(orgB, "free");
    await setPlanRow(orgC, "free");
  });

  afterAll(async () => {
    await cleanup();
  });

  // ---------------------------------------------------------------------------
  it("lists get_my_plan and upgrade_plan without company or user inputs", async () => {
    const list = await rpc(adminA, "tools/list", {});
    const tools = list.result.tools as Array<{ name: string; inputSchema: { properties?: Record<string, unknown> }; _meta?: any }>;
    const plan = tools.find((t) => t.name === "get_my_plan")!;
    const upgrade = tools.find((t) => t.name === "upgrade_plan")!;
    expect(plan._meta.ui.resourceUri).toBe("ui://stockroom/plan-usage.html");
    expect(Object.keys(upgrade.inputSchema.properties ?? {})).toEqual(["plan"]);
    for (const t of tools as Array<typeof tools[number] & { annotations?: Record<string, unknown> }>) {
      // Directory review: every tool has a title and an explicit read-only or destructive hint, and a short name.
      expect(t.name.length).toBeLessThanOrEqual(64);
      expect(typeof t.annotations?.title, `${t.name} has no title`).toBe("string");
      expect(typeof t.annotations?.readOnlyHint === "boolean" || typeof t.annotations?.destructiveHint === "boolean", `${t.name} has no hints`).toBe(true);
      const keys = Object.keys(t.inputSchema.properties ?? {});
      expect(keys.some((k) => /org|company_id|user_id/i.test(k)), `${t.name} takes a company or user input`).toBe(false);
    }
    // Costly tools carry the usage-confirmation fields.
    expect(Object.keys(tools.find((t) => t.name === "start_sales_report")!.inputSchema.properties ?? {})).toContain("usage_confirmation_token");
  });

  it("get_my_plan shows the plan and usage, costs nothing, and gives upgrade links only to admins", async () => {
    const admin = await callTool(adminA, "get_my_plan");
    expect(admin.isError).toBeFalsy();
    expect(admin.structuredContent.plan.id).toBe("free");
    expect(admin.structuredContent.usage.limit).toBe(PLANS.free.monthlyUnits);
    const used = admin.structuredContent.usage.used;
    expect(admin.structuredContent.upgrades[0].upgrade_url).toMatch(/\/billing\/upgrade\?/);
    const again = await callTool(adminA, "get_my_plan");
    expect(again.structuredContent.usage.used).toBe(used); // free tool: no units used

    const member = await callTool(memberA, "get_my_plan");
    expect(member.structuredContent.can_manage_billing).toBe(false);
    expect(member.structuredContent.upgrades.every((u: any) => u.upgrade_url === null)).toBe(true);
  });

  // ---------------------------------------------------------------------------
  it("refuses an upgrade by a member who isn't an owner or admin, and records nothing", async () => {
    const res = await callTool(memberA, "upgrade_plan", { plan: "pro" });
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error.code).toBe("FORBIDDEN");
    const sessions = await sql()`SELECT 1 FROM billing_checkout_sessions WHERE org_id = ${orgA}`;
    expect(sessions).toHaveLength(0);
    expect((await planOf(orgA)).plan).toBe("free");
  });

  it("a forged or tampered upgrade link is refused", async () => {
    const res = await worker.fetch(
      new Request(`http://localhost/billing/upgrade?o=${orgA}&u=${memberA}&plan=pro&t=forged.token`),
      env,
      createExecutionContext()
    );
    expect(res.status).toBe(403);
    // A real admin link, changed to another company, fails its signature binding.
    const link = (await callTool(adminA, "get_my_plan")).structuredContent.upgrades[0].upgrade_url as string;
    const tampered = link.replace(`o=${orgA}`, `o=${orgB}`);
    const res2 = await worker.fetch(new Request(tampered), env, createExecutionContext());
    expect(res2.status).toBe(403);
  });

  it.skipIf(!hasStripeKey)("an admin's upgrade returns a URL-mode elicitation to a real Stripe test Checkout, recorded against the company", async () => {
    const res = await callTool(adminA, "upgrade_plan", { plan: "pro" });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.resultType).toBe("input_required");
    const req = res.structuredContent.inputRequests.checkout;
    expect(req.method).toBe("elicitation/create");
    expect(req.params.mode).toBe("url");
    expect(req.params.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(res.content[0].text).toContain(req.params.url); // plain-link fallback
    const rows = await sql()<{ session_id: string; plan: string; requested_by: string }>`
      SELECT session_id, plan, requested_by FROM billing_checkout_sessions WHERE org_id = ${orgA}
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ session_id: req.params.elicitationId, plan: "pro", requested_by: adminA });
    // The plan changes only when Stripe's webhook says so.
    expect((await planOf(orgA)).plan).toBe("free");
  });

  // ---------------------------------------------------------------------------
  it("rejects a webhook with a bad signature and changes nothing", async () => {
    await recordCheckoutSession(env, orgA, `cs_test_sig_${run}`, "pro", adminA);
    const res = await postWebhook(checkoutCompleted(`evt_sig_${run}`, `cs_test_sig_${run}`, now()), "whsec_wrong_secret_for_this_test_0000");
    expect(res.status).toBe(400);
    expect((await planOf(orgA)).plan).toBe("free");
  });

  it("a Checkout session recorded for company A can't change company B's plan, even when the event names B", async () => {
    const session = `cs_test_a_${run}`;
    await recordCheckoutSession(env, orgA, session, "pro", adminA);
    const res = await postWebhook(
      checkoutCompleted(`evt_a_${run}`, session, now() - 100, { metadata: { org_id: orgB, plan: "team" }, client_reference_id: orgB })
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ outcome: "applied", orgId: orgA, plan: "pro" });
    expect((await planOf(orgA)).plan).toBe("pro"); // the plan from OUR session record, not metadata's "team"
    expect((await planOf(orgB)).plan).toBe("free");
    // Company B's admin can't claim A's session either: the route can't be re-pointed.
    await expect(recordCheckoutSession(env, orgB, session, "team", adminB)).rejects.toThrow(/another company/);
    // A session this server never created is ignored.
    const unknown = await postWebhook(checkoutCompleted(`evt_unknown_${run}`, `cs_test_never_${run}`, now()));
    expect(unknown.body.outcome).toBe("unknown_company");
  });

  it("the same event delivered twice changes the plan once", async () => {
    const sub = `sub_cs_test_a_${run}`; // linked to A by the checkout above
    const ev = subscriptionEvent(`evt_dup_${run}`, "customer.subscription.updated", sub, "active", now() - 50);
    const [first, second] = await Promise.all([postWebhook(ev), postWebhook(ev)]);
    const outcomes = [first.body.outcome, second.body.outcome].sort();
    expect(outcomes).toEqual(["applied", "duplicate"]);
    const third = await postWebhook(ev);
    expect(third.body.outcome).toBe("duplicate");
    const rows = await sql()`SELECT 1 FROM billing_events WHERE event_id = ${`evt_dup_${run}`}`;
    expect(rows).toHaveLength(1);
  });

  it("an older event arriving after a newer one doesn't undo it", async () => {
    const sub = `sub_cs_test_a_${run}`;
    const t = now();
    const cancelled = await postWebhook(subscriptionEvent(`evt_new_${run}`, "customer.subscription.deleted", sub, "canceled", t - 10));
    expect(cancelled.body).toMatchObject({ outcome: "applied", plan: "free" });
    // A late "active" from before the cancellation arrives afterwards.
    const late = await postWebhook(subscriptionEvent(`evt_old_${run}`, "customer.subscription.updated", sub, "active", t - 30));
    expect(late.body.outcome).toBe("stale");
    expect((await planOf(orgA)).plan).toBe("free");
    // And the tool sees the change at once (pushed to the usage object).
    expect((await callTool(adminA, "get_my_plan")).structuredContent.plan.id).toBe("free");
  });

  // ---------------------------------------------------------------------------
  it("twenty tool calls at once can't go past the usage limit, and one company's usage never counts against another's", async () => {
    const limit = PLANS.free.monthlyUnits;
    const usage = getCompanyUsage(env, { orgId: orgC });
    const before = (await usage.getUsage()).used;
    // Leave exactly 10 units in company C's month.
    await usage.consume(limit - 10 - before, limit);
    const results = await Promise.all(Array.from({ length: 20 }, () => callTool(adminC, "view_draft")));
    const refused = results.filter((r) => r.structuredContent?.error?.code === "USAGE_LIMIT_REACHED");
    const allowed = results.filter((r) => r.structuredContent?.error?.code !== "USAGE_LIMIT_REACHED");
    expect(allowed.length).toBeLessThanOrEqual(10);
    expect(refused.length).toBeGreaterThanOrEqual(10);
    expect((await usage.getUsage()).used).toBeLessThanOrEqual(limit);

    // The refusal is clear and recoverable, with an upgrade link that opens outside the chat.
    const msg = refused[0]!;
    expect(msg.isError).toBe(true);
    expect(msg.structuredContent.error).toMatchObject({ status: 402, plan: "free", upgrade_plan: "pro" });
    expect(msg.structuredContent.error.upgrade_url).toMatch(/^http:\/\/localhost:8787\/billing\/upgrade\?/);
    expect(msg.content[0].text).toContain("NOT run");
    // A member gets no link, only who to ask.
    const member = await callTool(memberC, "view_draft");
    expect(member.structuredContent.error.code).toBe("USAGE_LIMIT_REACHED");
    expect(member.structuredContent.error.upgrade_url).toBeNull();
    expect(member.content[0].text).toContain("owner or admin");
    // get_my_plan still works at the limit.
    expect((await callTool(adminC, "get_my_plan")).structuredContent.usage.remaining).toBe(0);

    // Company D was never used; company A's usage is its own.
    expect((await getCompanyUsage(env, { orgId: orgD }).getUsage()).used).toBe(0);
    expect((await getCompanyUsage(env, { orgId: orgA }).getUsage()).used).toBeLessThan(limit);
    expect((await callTool(adminA, "view_draft")).structuredContent?.error?.code).not.toBe("USAGE_LIMIT_REACHED");
  });

  // ---------------------------------------------------------------------------
  it("a call that uses a large share of the plan asks first (form elicitation), bound to the user and used once", async () => {
    await setPlanRow(orgB, "free");
    const first = await callTool(adminB, "start_sales_report", { year: 2024 });
    expect(first.isError).toBeFalsy();
    expect(first.structuredContent.resultType).toBe("input_required");
    expect(first.structuredContent.usage).toMatchObject({ units: 24, limit: PLANS.free.monthlyUnits, plan: "free" });
    const ask = first.structuredContent.inputRequests.approve_usage;
    expect(ask.params.mode).toBe("form");
    expect(ask.params.message).toMatch(/24 of your company's 250/);
    const usageBefore = (await getCompanyUsage(env, { orgId: orgB }).getUsage()).used;
    const tokenB = first.structuredContent.requestState as string;

    // Changed arguments or a declined answer run nothing.
    const changed = await callTool(adminB, "start_sales_report", { year: 2023, usage_confirmation_token: tokenB, approve_usage: true });
    expect(changed.structuredContent.error.code).toBe("CONFIRMATION_REJECTED");
    const declined = await callTool(adminB, "start_sales_report", { year: 2024, usage_confirmation_token: tokenB, approve_usage: false });
    expect(declined.structuredContent.error.code).toBe("USAGE_DECLINED");
    expect((await getCompanyUsage(env, { orgId: orgB }).getUsage()).used).toBe(usageBefore);

    const ok = await callTool(adminB, "start_sales_report", { year: 2024, usage_confirmation_token: tokenB, approve_usage: true });
    expect(ok.isError).toBeFalsy();
    expect(ok.structuredContent.report.report_id).toMatch(/^rpt_/);
    expect((await getCompanyUsage(env, { orgId: orgB }).getUsage()).used).toBe(usageBefore + 24);
    const replay = await callTool(adminB, "start_sales_report", { year: 2024, usage_confirmation_token: tokenB, approve_usage: true });
    expect(replay.structuredContent.error.code).toBe("CONFIRMATION_REUSED");
  });

  // ---------------------------------------------------------------------------
  it("a cancellation while an import is queued stops it at the next batch", async () => {
    await setPlanRow(orgA, "free"); // A's pro subscription was cancelled above
    const importId = "imp_" + run.padEnd(32, "0").slice(0, 32).replace(/[^a-f0-9]/g, "a");
    await sql()`
      INSERT INTO imports (org_id, import_id, created_by, status, total_rows, total_batches)
      VALUES (${orgA}, ${importId}, ${adminA}, 'queued', 1, 1)
    `;
    const message: ImportBatchMessage = {
      kind: "order-import-batch",
      version: 1,
      envelope: { orgId: orgA, userId: adminA, requestId: crypto.randomUUID() },
      importId,
      batchNumber: 1,
      totalBatches: 1,
      rows: [{ row_number: 1, order_id: `BILL-${run}`, customer_id: "CUST-NONE", order_date: "2025-06-01", product_id: "PROD-NONE", quantity: "1" }],
      startedOnPlan: "pro",
    };
    const outcome = await processImportBatch(env, message);
    expect(outcome.kind).toBe("refused");
    const state = (await sql()<{ status: string; status_reason: string }>`SELECT status, status_reason FROM imports WHERE org_id = ${orgA} AND import_id = ${importId}`)[0]!;
    expect(state.status).toBe("refused");
    expect(state.status_reason).toMatch(/pro plan ended/);
  });

  it("a cancellation while a report waits stops it at its next run-time check", async () => {
    // Company C on pro, with a known subscription.
    const sub = `sub_bill_c_${run}`;
    await setPlanRow(orgC, "pro", sub);
    await sql()`INSERT INTO billing_routes (kind, external_id, org_id) VALUES ('subscription', ${sub}, ${orgC}) ON CONFLICT DO NOTHING`;

    const introspector = await introspectWorkflow(env.SALES_REPORT_WORKFLOW);
    try {
      // An 18-month report waits for its size confirmation.
      const body = await rpc(adminC, "tools/call", { name: "generate_sales_report", arguments: { from_month: "2024-01", to_month: "2025-06" } }, true);
      expect(body.error).toBeUndefined();
      expect(body.result.resultType).toBe("task");
      const taskId = body.result.taskId as string;
      const [instance] = await introspector.get();
      await instance!.waitForStepResult({ name: "estimate-size" });

      // Stripe cancels the subscription while the report waits.
      const cancelled = await postWebhook(subscriptionEvent(`evt_c_cancel_${run}`, "customer.subscription.deleted", sub, "canceled", now()));
      expect(cancelled.body).toMatchObject({ outcome: "applied", orgId: orgC, plan: "free" });

      // The starter confirms anyway: the Workflow re-checks the plan and stops.
      const handle = await env.SALES_REPORT_WORKFLOW.get(taskId);
      await handle.sendEvent({ type: REPORT_CONFIRMATION_EVENT, payload: { orgId: orgC, reportId: taskId, userId: adminC, confirm: true, requestId: "after-cancel" } });
      await instance!.waitForStatus("complete");
      expect(await instance!.getOutput()).toMatchObject({ status: "cancelled" });
      const row = (await sql()<{ status: string; status_reason: string; summary: unknown }>`
        SELECT status, status_reason, summary FROM sales_reports WHERE org_id = ${orgC} AND report_id = ${taskId}
      `)[0]!;
      expect(row.status).toBe("cancelled");
      expect(row.status_reason).toMatch(/pro plan ended/);
      expect(row.summary).toBeNull();
    } finally {
      await introspector.dispose();
    }
  });
});
