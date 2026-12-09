/**
 * Step 11 end-to-end: draft orders and the write rate limit, through /mcp.
 *
 * - A draft built over several tool calls lives in the caller's UserState object
 *   and is submitted to Neon through the shared create_order logic.
 * - The same user ID in two companies (two tokens) never shares a draft, and an
 *   injected org_id / user_id argument is ignored.
 * - The 21st write in a minute gets a recoverable RATE_LIMITED error.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { env } from "cloudflare:test";
import worker from "../../src/index.js";
import { getDb } from "../../src/db.js";
import { WRITE_RATE_LIMIT } from "../../src/user-state.js";
// @ts-expect-error raw query import
import migrationSql from "../../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../../migrations/0001_tenants.sql?raw";

describe("Step 11: draft orders and write rate limit over MCP", () => {
  const orgA = "org_do_e2e_a";
  const orgB = "org_do_e2e_b";
  // One person who belongs to BOTH companies: same user ID, two tokens.
  const sharedUser = "user_do_e2e_shared";
  const rateUser = "user_do_e2e_rate";

  const tokenSharedA = "token_do_e2e_shared_a";
  const tokenSharedB = "token_do_e2e_shared_b";
  const tokenRate = "token_do_e2e_rate";

  const mcpHeaders = {
    "content-type": "application/json",
    host: "localhost",
    accept: "application/json, text/event-stream",
  };

  function parseMcp(text: string): any {
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data: ")) return JSON.parse(trimmed.substring(6));
    }
    return JSON.parse(text);
  }

  let nextId = 1;
  async function callTool(token: string, name: string, args: Record<string, unknown> = {}) {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...mcpHeaders, authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }),
    });
    const res = await worker.fetch(req, env, {} as ExecutionContext);
    const body = parseMcp(await res.text());
    return body.result as { isError?: boolean; content: { text: string }[]; structuredContent: any };
  }

  // Step 16: clear_draft asks for a confirmation first. The retry sends the token back with CLEAR typed.
  async function clearDraft(token: string) {
    const first = await callTool(token, "clear_draft");
    return callTool(token, "clear_draft", {
      confirmation_token: first.structuredContent.requestState,
      confirm_text: "CLEAR",
    });
  }

  beforeAll(async () => {
    for (const sql of [migrationSql as string, tenantsMigrationSql as string]) {
      for (const stmt of sql.split(";").map((s) => s.replace(/--.*$/gm, "").trim()).filter(Boolean)) {
        await env.DB.prepare(stmt).run();
      }
    }

    const now = new Date().toISOString();
    const future = new Date(Date.now() + 86400000).toISOString();

    for (const org of [orgA, orgB]) {
      await env.DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`)
        .bind(org, `DO ${org}`, org.replace(/_/g, "-"), now).run();
      await env.DB.prepare(`INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`)
        .bind(org).run();
    }
    await env.DB.prepare(`INSERT OR IGNORE INTO oauthClient (id, clientId, name, redirectUris) VALUES (?, ?, ?, ?)`)
      .bind("oc_do_e2e", "client_do_e2e", "DO E2E Client", JSON.stringify(["http://localhost/cb"])).run();

    for (const [id, email] of [[sharedUser, "shared@do.local"], [rateUser, "rate@do.local"]]) {
      await env.DB.prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(id, id, email, 1, now, now).run();
    }
    for (const [memId, org, user] of [
      ["mem_do_shared_a", orgA, sharedUser],
      ["mem_do_shared_b", orgB, sharedUser],
      ["mem_do_rate", orgA, rateUser],
    ]) {
      await env.DB.prepare(`INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
        .bind(memId, org, user, now).run();
    }
    for (const [id, token, user, org] of [
      ["oat_do_sa", tokenSharedA, sharedUser, orgA],
      ["oat_do_sb", tokenSharedB, sharedUser, orgB],
      ["oat_do_rate", tokenRate, rateUser, orgA],
    ]) {
      await env.DB.prepare(
        `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind('["https://learn-mcp-step-16.learn-mcp-ahsen.workers.dev/mcp"]', id, token, "client_do_e2e", user, org, future, now, "openid").run();
    }

    // Company A catalog in the shared Neon database.
    const sql = getDb(env.DATABASE_URL);
    await sql`DELETE FROM order_items WHERE org_id = ${orgA}`;
    await sql`DELETE FROM orders WHERE org_id = ${orgA}`;
    await sql`INSERT INTO categories (org_id, category_id, name, description) VALUES (${orgA}, 'CAT-DO', 'DO Category', 'Step 11 test') ON CONFLICT (org_id, category_id) DO NOTHING`;
    await sql`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES (${orgA}, 'CUST-DO-1', 'Draft Buyer', 'buyer@do.local', 'Lahore') ON CONFLICT (org_id, customer_id) DO NOTHING`;
    await sql`INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES (${orgA}, 'PROD-DO-1', 'CAT-DO', 'Widget', 10.00) ON CONFLICT (org_id, product_id) DO NOTHING`;
    await sql`INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES (${orgA}, 'PROD-DO-2', 'CAT-DO', 'Gadget', 2.50) ON CONFLICT (org_id, product_id) DO NOTHING`;
  });

  afterAll(async () => {
    const sql = getDb(env.DATABASE_URL);
    await sql`DELETE FROM order_items WHERE org_id = ${orgA}`;
    await sql`DELETE FROM orders WHERE org_id = ${orgA}`;
    await sql`DELETE FROM products WHERE org_id = ${orgA}`;
    await sql`DELETE FROM customers WHERE org_id = ${orgA}`;
    await sql`DELETE FROM categories WHERE org_id = ${orgA}`;
  });

  it("lists the draft tools with correct annotations", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...mcpHeaders, authorization: `Bearer ${tokenSharedA}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/list", params: {} }),
    });
    const body = parseMcp(await (await worker.fetch(req, env, {} as ExecutionContext)).text());
    const tools = body.result.tools as { name: string; annotations?: Record<string, boolean> }[];
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.view_draft?.annotations?.readOnlyHint).toBe(true);
    expect(byName.add_to_draft?.annotations?.readOnlyHint).toBe(false);
    expect(byName.clear_draft?.annotations?.destructiveHint).toBe(true);
    expect(byName.submit_draft?.annotations?.destructiveHint).toBe(true);
    expect(byName.submit_draft?.annotations?.idempotentHint).toBe(false);
  });

  it("builds a draft over several calls, submits it to Neon, then clears it", async () => {
    await clearDraft(tokenSharedA);

    const r1 = await callTool(tokenSharedA, "add_to_draft", { customer_id: "CUST-DO-1" });
    expect(r1.isError).toBeFalsy();
    const r2 = await callTool(tokenSharedA, "add_to_draft", { lines: [{ product_id: "PROD-DO-1", quantity: 2 }] });
    const r3 = await callTool(tokenSharedA, "add_to_draft", {
      lines: [{ product_id: "PROD-DO-1", quantity: 1 }, { product_id: "PROD-DO-2", quantity: 4 }],
    });
    expect(r2.isError).toBeFalsy();
    expect(r3.structuredContent.draft.lines).toEqual([
      { product_id: "PROD-DO-1", quantity: 3 },
      { product_id: "PROD-DO-2", quantity: 4 },
    ]);

    const view = await callTool(tokenSharedA, "view_draft");
    expect(view.structuredContent.estimate.estimated_total).toBe(40); // 3 × 10 + 4 × 2.5
    expect(view.structuredContent.estimate.ready_to_submit).toBe(true);

    const submit = await callTool(tokenSharedA, "submit_draft", { order_id: "ORD-DO-E2E-1" });
    expect(submit.isError).toBeFalsy();
    expect(submit.structuredContent.order.order_total).toBe(40);
    expect(submit.structuredContent.draft_cleared).toBe(true);

    const rows = await getDb(env.DATABASE_URL)`SELECT order_id FROM orders WHERE org_id = ${orgA} AND order_id = 'ORD-DO-E2E-1'`;
    expect(rows).toHaveLength(1);

    const after = await callTool(tokenSharedA, "view_draft");
    expect(after.structuredContent.draft).toBeNull();
  });

  it("keeps the draft when submit fails validation", async () => {
    await callTool(tokenSharedA, "add_to_draft", { customer_id: "CUST-DO-1", lines: [{ product_id: "PROD-NOPE", quantity: 1 }] });
    const submit = await callTool(tokenSharedA, "submit_draft", { order_id: "ORD-DO-E2E-2" });
    expect(submit.isError).toBe(true);
    expect(submit.structuredContent.error.code).toBe("PRODUCT_NOT_FOUND");

    const view = await callTool(tokenSharedA, "view_draft");
    expect(view.structuredContent.draft).not.toBeNull();
    expect(view.structuredContent.estimate.unknown_products).toEqual(["PROD-NOPE"]);
    await clearDraft(tokenSharedA);
  });

  it("never shares a draft between companies, even for the same user ID, and ignores injected IDs", async () => {
    await clearDraft(tokenSharedA);
    await clearDraft(tokenSharedB);

    await callTool(tokenSharedA, "add_to_draft", {
      customer_id: "CUST-DO-1",
      lines: [{ product_id: "PROD-DO-1", quantity: 7 }],
      // Injected identity fields must be ignored: the object comes from the token.
      org_id: orgB,
      user_id: "someone_else",
    });

    const inB = await callTool(tokenSharedB, "view_draft", { org_id: orgA });
    expect(inB.structuredContent.draft).toBeNull();
    expect(JSON.stringify(inB)).not.toContain("PROD-DO-1");

    const inA = await callTool(tokenSharedA, "view_draft");
    expect(inA.structuredContent.draft.lines).toEqual([{ product_id: "PROD-DO-1", quantity: 7 }]);

    // Submitting from B finds nothing to submit and touches nothing of A's.
    const submitB = await callTool(tokenSharedB, "submit_draft");
    expect(submitB.structuredContent.error.code).toBe("NO_DRAFT");
    await clearDraft(tokenSharedA);
  });

  it(`returns a recoverable RATE_LIMITED error on write #${WRITE_RATE_LIMIT + 1} within a minute`, async () => {
    for (let i = 0; i < WRITE_RATE_LIMIT; i++) {
      const r = await callTool(tokenRate, "add_to_draft", { lines: [{ product_id: "PROD-DO-1", quantity: 1 }] });
      expect(r.isError).toBeFalsy();
    }

    const limited = await callTool(tokenRate, "add_to_draft", { lines: [{ product_id: "PROD-DO-1", quantity: 1 }] });
    expect(limited.isError).toBe(true);
    expect(limited.structuredContent.error.code).toBe("RATE_LIMITED");
    expect(limited.structuredContent.error.retry_after_seconds).toBeGreaterThan(0);
    expect(limited.structuredContent.error.retry_after_seconds).toBeLessThanOrEqual(60);
    expect(limited.content[0]!.text).toMatch(/Wait \d+ seconds/);

    // Every write tool is limited, including create_order — and nothing was written.
    const order = await callTool(tokenRate, "create_order", {
      order_id: "ORD-DO-RL-1",
      customer_id: "CUST-DO-1",
      order_date: "2026-12-09",
      lines: [{ product_id: "PROD-DO-1", quantity: 1 }],
    });
    expect(order.structuredContent.error.code).toBe("RATE_LIMITED");
    const rows = await getDb(env.DATABASE_URL)`SELECT 1 FROM orders WHERE org_id = ${orgA} AND order_id = 'ORD-DO-RL-1'`;
    expect(rows).toHaveLength(0);

    // Read-only tools still work, and the refused call did not change the draft.
    const view = await callTool(tokenRate, "view_draft");
    expect(view.isError).toBeFalsy();
    expect(view.structuredContent.draft.lines).toEqual([{ product_id: "PROD-DO-1", quantity: WRITE_RATE_LIMIT }]);

    // A different user in the same company is not affected.
    const other = await callTool(tokenSharedA, "add_to_draft", { lines: [{ product_id: "PROD-DO-2", quantity: 1 }] });
    expect(other.isError).toBeFalsy();
    await clearDraft(tokenSharedA);
  });
});
