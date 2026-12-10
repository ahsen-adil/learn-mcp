/**
 * Step 12 end-to-end: background bulk imports through Cloudflare Queues.
 *
 * - bulk_import_orders (through /mcp) queues the CSV and answers at once; the
 *   Worker's own queue() consumer writes the orders and get_import_status reports
 *   rows done and rows failed with reasons.
 * - A redelivered message never creates a duplicate order (idempotent consumer).
 * - Authority at run time: removing or demoting the user mid-import refuses the
 *   remaining batches instead of writing them.
 * - Tenant isolation: a message's envelope can't make the consumer write into
 *   another company, and nobody else can read the import's status.
 * - Transient errors retry; the dead-letter queue marks a batch's rows failed.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { env, createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import worker from "../../src/index.js";
import { getDb } from "../../src/db.js";
import {
  processImportBatch,
  ORDER_IMPORTS_QUEUE,
  ORDER_IMPORTS_DLQ,
  type ImportBatchMessage,
  type ImportRow,
} from "../../src/imports.js";
// @ts-expect-error raw query import
import migrationSql from "../../migrations/0000_better_auth.sql?raw";
// @ts-expect-error raw query import
import tenantsMigrationSql from "../../migrations/0001_tenants.sql?raw";

describe("Step 12: bulk order imports through Queues", () => {
  const orgA = "org_imp_e2e_a";
  const orgB = "org_imp_e2e_b";
  const adminA = "user_imp_admin_a";
  const memberA = "user_imp_member_a";
  const leaverA = "user_imp_leaver_a"; // removed mid-import
  const demotedA = "user_imp_demoted_a"; // demoted mid-import
  const adminB = "user_imp_admin_b";

  const tokenAdminA = "token_imp_admin_a";
  const tokenMemberA = "token_imp_member_a";
  const tokenAdminB = "token_imp_admin_b";

  const mcpHeaders = {
    "content-type": "application/json",
    host: "localhost",
    accept: "application/json, text/event-stream",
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
  async function rpc(token: string, method: string, params: Record<string, unknown>) {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: { ...mcpHeaders, authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    });
    const res = await worker.fetch(req, env, createExecutionContext());
    return parseMcp(await res.text());
  }
  async function callTool(token: string, name: string, args: Record<string, unknown> = {}) {
    const body = await rpc(token, "tools/call", { name, arguments: args });
    return body.result as { isError?: boolean; content: { text: string }[]; structuredContent: any };
  }

  async function addMember(memId: string, org: string, user: string, role: "admin" | "member") {
    await env.DB.prepare(`INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
      .bind(memId, org, user, role, new Date().toISOString())
      .run();
  }

  /** Records an import as the producer would, without sending anything to the queue. */
  async function seedImport(importId: string, org: string, createdBy: string, totalRows: number, totalBatches: number) {
    await sql()`
      INSERT INTO imports (org_id, import_id, created_by, status, total_rows, total_batches)
      VALUES (${org}, ${importId}, ${createdBy}, 'queued', ${totalRows}, ${totalBatches})
    `;
  }

  function message(importId: string, org: string, user: string, rows: ImportRow[], batchNumber = 1, totalBatches = 1): ImportBatchMessage {
    return {
      kind: "order-import-batch",
      version: 1,
      envelope: { orgId: org, userId: user, requestId: crypto.randomUUID() },
      importId,
      batchNumber,
      totalBatches,
      rows,
    };
  }

  function row(n: number, orderId: string, overrides: Partial<ImportRow> = {}): ImportRow {
    return {
      row_number: n,
      order_id: orderId,
      customer_id: "CUST-IMP-1",
      order_date: "2025-06-01",
      product_id: "PROD-IMP-1",
      quantity: "2",
      ...overrides,
    };
  }

  async function ordersIn(org: string, prefix: string): Promise<string[]> {
    const rows = await sql()<{ order_id: string }>`
      SELECT order_id FROM orders WHERE org_id = ${org} AND order_id LIKE ${prefix + "%"} ORDER BY order_id
    `;
    return rows.map((r) => r.order_id);
  }

  async function importRow(org: string, importId: string) {
    const rows = await sql()<{ status: string; status_reason: string | null; rows_imported: number; rows_failed: number }>`
      SELECT status, status_reason, rows_imported, rows_failed FROM imports WHERE org_id = ${org} AND import_id = ${importId}
    `;
    return rows[0];
  }

  async function cleanBusinessData() {
    for (const org of [orgA, orgB]) {
      await sql()`DELETE FROM imports WHERE org_id = ${org}`;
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
        .bind(org, `Import ${org}`, org.replace(/_/g, "-"), now).run();
      await env.DB.prepare(`INSERT OR REPLACE INTO tenants (org_id, tier, database_binding_name) VALUES (?, 'shared', 'HYPERDRIVE')`)
        .bind(org).run();
    }
    await env.DB.prepare(`INSERT OR IGNORE INTO oauthClient (id, clientId, name, redirectUris) VALUES (?, ?, ?, ?)`)
      .bind("oc_imp_e2e", "client_imp_e2e", "Import E2E Client", JSON.stringify(["http://localhost/cb"])).run();
    for (const u of [adminA, memberA, leaverA, demotedA, adminB]) {
      await env.DB.prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(u, u, `${u}@imp.local`, 1, now, now).run();
    }
    await addMember("mem_imp_admin_a", orgA, adminA, "admin");
    await addMember("mem_imp_member_a", orgA, memberA, "member");
    await addMember("mem_imp_admin_b", orgB, adminB, "admin");
    for (const [id, token, user, org] of [
      ["oat_imp_admin_a", tokenAdminA, adminA, orgA],
      ["oat_imp_member_a", tokenMemberA, memberA, orgA],
      ["oat_imp_admin_b", tokenAdminB, adminB, orgB],
    ]) {
      await env.DB.prepare(
        `INSERT OR REPLACE INTO oauthAccessToken (resources, id, token, clientId, userId, referenceId, expiresAt, createdAt, scopes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind('["https://learn-mcp-step-17.learn-mcp-ahsen.workers.dev/mcp"]', id, token, "client_imp_e2e", user, org, future, now, "openid").run();
    }

    // The same customer and product IDs exist in BOTH companies, so a leak would be
    // a silent write into the wrong company rather than a foreign-key error.
    await cleanBusinessData();
    for (const org of [orgA, orgB]) {
      await sql()`INSERT INTO categories (org_id, category_id, name, description) VALUES (${org}, 'CAT-IMP', 'Import Category', 'Step 12 test') ON CONFLICT (org_id, category_id) DO NOTHING`;
      await sql()`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES (${org}, 'CUST-IMP-1', 'Import Buyer', 'buyer@imp.local', 'Karachi') ON CONFLICT (org_id, customer_id) DO NOTHING`;
      await sql()`INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES (${org}, 'PROD-IMP-1', 'CAT-IMP', 'Crate', 12.50) ON CONFLICT (org_id, product_id) DO NOTHING`;
      await sql()`INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES (${org}, 'PROD-IMP-2', 'CAT-IMP', 'Pallet', 40.00) ON CONFLICT (org_id, product_id) DO NOTHING`;
    }
    // An order that already exists, to be reported as DUPLICATE_ORDER_ID.
    await sql()`INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES (${orgA}, 'IMP-EXISTING', 'CUST-IMP-1', '2025-01-01')`;
  });

  afterAll(async () => {
    await cleanBusinessData();
    for (const org of [orgA, orgB]) {
      await sql()`DELETE FROM products WHERE org_id = ${org}`;
      await sql()`DELETE FROM customers WHERE org_id = ${org}`;
      await sql()`DELETE FROM categories WHERE org_id = ${org}`;
    }
  });

  it("lists both tools with the right annotations", async () => {
    const body = await rpc(tokenAdminA, "tools/list", {});
    const tools = body.result.tools as { name: string; annotations: Record<string, boolean>; inputSchema: any }[];
    const bulk = tools.find((t) => t.name === "bulk_import_orders")!;
    const status = tools.find((t) => t.name === "get_import_status")!;
    expect(bulk.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(status.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
    // No tool takes a company or user ID.
    for (const t of [bulk, status]) {
      expect(Object.keys(t.inputSchema.properties ?? {})).not.toEqual(expect.arrayContaining(["org_id", "orgId", "user_id", "userId"]));
    }
  });

  it("refuses a member (admins only) and a bad header, and records nothing", async () => {
    const asMember = await callTool(tokenMemberA, "bulk_import_orders", {
      csv: "order_id,customer_id,order_date,product_id,quantity\nIMP-M-1,CUST-IMP-1,2025-06-01,PROD-IMP-1,1",
    });
    expect(asMember.isError).toBe(true);
    expect(asMember.structuredContent.error.code).toBe("FORBIDDEN");

    const badHeader = await callTool(tokenAdminA, "bulk_import_orders", { csv: "id,customer\n1,2" });
    expect(badHeader.isError).toBe(true);
    expect(badHeader.structuredContent.error.code).toBe("CSV_BAD_HEADER");

    const count = await sql()<{ n: number }>`SELECT COUNT(*)::int AS n FROM imports WHERE org_id = ${orgA}`;
    expect(count[0].n).toBe(0);
  });

  it("imports in the background and reports failed rows with reasons", async () => {
    const csv = [
      "order_id,customer_id,order_date,product_id,quantity",
      "IMP-OK-1,CUST-IMP-1,2025-06-01,PROD-IMP-1,2", // row 1 ┐ one order, two lines
      "IMP-OK-1,CUST-IMP-1,2025-06-01,PROD-IMP-2,1", // row 2 ┘
      "IMP-OK-2,CUST-IMP-1,2025-06-02,PROD-IMP-2,3", // row 3
      "IMP-BAD-CUST,CUST-NOPE,2025-06-03,PROD-IMP-1,1", // row 4: unknown customer
      "IMP-BAD-PROD,CUST-IMP-1,2025-06-03,PROD-IMP-1,1", // row 5 ┐ fails with row 6
      "IMP-BAD-PROD,CUST-IMP-1,2025-06-03,PROD-NOPE,1", // row 6 ┘ unknown product
      "IMP-BAD-DATE,CUST-IMP-1,2025-02-30,PROD-IMP-1,1", // row 7: not a real date
      "IMP-BAD-QTY,CUST-IMP-1,2025-06-04,PROD-IMP-1,two", // row 8: bad quantity
      "IMP-EXISTING,CUST-IMP-1,2025-06-04,PROD-IMP-1,1", // row 9: already exists
      "IMP-SHORT,CUST-IMP-1,2025-06-04,PROD-IMP-1", // row 10: missing a column
    ].join("\n");

    const started = await callTool(tokenAdminA, "bulk_import_orders", { csv, source_name: "test.csv" });
    expect(started.isError).toBeFalsy();
    const importId = started.structuredContent.import.import_id as string;
    expect(importId).toMatch(/^imp_[a-f0-9]{32}$/);
    expect(started.structuredContent.import).toMatchObject({ status: "queued", total_rows: 10, total_batches: 1 });

    // The Worker's own queue consumer picks the message up; poll like the model would.
    let status: any;
    for (let i = 0; i < 40; i++) {
      status = (await callTool(tokenAdminA, "get_import_status", { import_id: importId })).structuredContent;
      if (status.import?.finished) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    expect(status.import).toMatchObject({
      status: "completed_with_errors",
      total_rows: 10,
      rows_imported: 3,
      rows_failed: 7,
      rows_pending: 0,
      finished: true,
    });
    const codes = Object.fromEntries(status.failures.map((f: any) => [f.row_number, f.code]));
    expect(codes).toEqual({
      4: "CUSTOMER_NOT_FOUND",
      5: "ORDER_HAS_INVALID_ROWS",
      6: "PRODUCT_NOT_FOUND",
      7: "INVALID_DATE",
      8: "INVALID_QUANTITY",
      9: "DUPLICATE_ORDER_ID",
      10: "BAD_COLUMN_COUNT",
    });

    expect(await ordersIn(orgA, "IMP-OK-")).toEqual(["IMP-OK-1", "IMP-OK-2"]);
    expect(await ordersIn(orgA, "IMP-BAD-")).toEqual([]);
    // Prices are snapshotted from the catalog.
    const lines = await sql()<{ line_total: string }>`
      SELECT line_total FROM order_items WHERE org_id = ${orgA} AND order_id = 'IMP-OK-1' ORDER BY line_number
    `;
    expect(lines.map((l) => Number(l.line_total))).toEqual([25, 40]);
    // Nothing leaked into company B.
    expect(await ordersIn(orgB, "IMP-")).toEqual([]);

    // Status is only for the user who started it, in their own company.
    const otherCompany = await callTool(tokenAdminB, "get_import_status", { import_id: importId });
    expect(otherCompany.structuredContent.error.code).toBe("IMPORT_NOT_FOUND");
    const otherUser = await callTool(tokenMemberA, "get_import_status", { import_id: importId });
    expect(otherUser.structuredContent.error.code).toBe("IMPORT_NOT_FOUND");

    const recent = await callTool(tokenAdminA, "get_import_status", {});
    expect(recent.structuredContent.recent_imports.map((r: any) => r.import_id)).toContain(importId);
  });

  it("is idempotent: a redelivered message never creates a duplicate order", async () => {
    const importId = "imp_" + "1".repeat(32);
    await seedImport(importId, orgA, adminA, 2, 1);
    const msg = message(importId, orgA, adminA, [row(1, "IMP-IDEM-1"), row(2, "IMP-IDEM-2", { product_id: "PROD-IMP-2" })]);

    const first = await processImportBatch(env, msg);
    expect(first).toMatchObject({ kind: "processed", imported: 2, failed: 0, skipped: 0, status: "completed" });
    const again = await processImportBatch(env, msg);
    expect(again).toMatchObject({ kind: "processed", imported: 0, failed: 0, skipped: 2, status: "completed" });

    // The same message delivered twice in one batch, through the real queue() handler.
    const batch = createMessageBatch(ORDER_IMPORTS_QUEUE, [
      { id: "m1", timestamp: new Date(), attempts: 1, body: msg },
      { id: "m2", timestamp: new Date(), attempts: 2, body: msg },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch, env);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks.sort()).toEqual(["m1", "m2"]);
    expect(result.retryMessages).toEqual([]);

    expect(await ordersIn(orgA, "IMP-IDEM-")).toEqual(["IMP-IDEM-1", "IMP-IDEM-2"]);
    expect(await importRow(orgA, importId)).toMatchObject({ rows_imported: 2, rows_failed: 0 });
  });

  it("authority at run time: removing the user mid-import refuses the remaining batches", async () => {
    await addMember("mem_imp_leaver_a", orgA, leaverA, "admin");
    const importId = "imp_" + "2".repeat(32);
    await seedImport(importId, orgA, leaverA, 3, 2);

    const batch1 = message(importId, orgA, leaverA, [row(1, "IMP-LEAVE-1"), row(2, "IMP-LEAVE-2")], 1, 2);
    const batch2 = message(importId, orgA, leaverA, [row(3, "IMP-LEAVE-3")], 2, 2);

    expect(await processImportBatch(env, batch1)).toMatchObject({ kind: "processed", imported: 2 });

    // The user is removed from the company while the import is still running.
    await env.DB.prepare(`DELETE FROM member WHERE id = ?`).bind("mem_imp_leaver_a").run();

    const refused = await processImportBatch(env, batch2);
    expect(refused.kind).toBe("refused");
    expect(await ordersIn(orgA, "IMP-LEAVE-")).toEqual(["IMP-LEAVE-1", "IMP-LEAVE-2"]);
    const state = await importRow(orgA, importId);
    expect(state.status).toBe("refused");
    expect(state.status_reason).toMatch(/no longer a member/);

    // Later (or redelivered) batches of a refused import are ignored, never written.
    const late = await processImportBatch(env, batch2);
    expect(late).toEqual({ kind: "ignored", reason: "IMPORT_REFUSED" });
    expect(await ordersIn(orgA, "IMP-LEAVE-3")).toEqual([]);
  });

  it("authority at run time: demoting the user to member refuses the remaining batches", async () => {
    await addMember("mem_imp_demoted_a", orgA, demotedA, "admin");
    const importId = "imp_" + "3".repeat(32);
    await seedImport(importId, orgA, demotedA, 2, 2);

    expect(await processImportBatch(env, message(importId, orgA, demotedA, [row(1, "IMP-DEMOTE-1")], 1, 2))).toMatchObject({
      kind: "processed",
      imported: 1,
    });
    await env.DB.prepare(`UPDATE member SET role = 'member' WHERE id = ?`).bind("mem_imp_demoted_a").run();

    const refused = await processImportBatch(env, message(importId, orgA, demotedA, [row(2, "IMP-DEMOTE-2")], 2, 2));
    expect(refused.kind).toBe("refused");
    expect(await ordersIn(orgA, "IMP-DEMOTE-")).toEqual(["IMP-DEMOTE-1"]);
    const state = await importRow(orgA, importId);
    expect(state.status).toBe("refused");
    expect(state.status_reason).toMatch(/no longer has a role/);
  });

  it("tenant isolation: an envelope can't make the consumer write into another company", async () => {
    const importId = "imp_" + "4".repeat(32);
    await seedImport(importId, orgA, adminA, 1, 1);

    // Company B's admin, pointing at company A's import: the lookup runs under
    // company B's row-level security, so A's import isn't there.
    const foreign = await processImportBatch(env, message(importId, orgB, adminB, [row(1, "IMP-X-1")]));
    expect(foreign).toEqual({ kind: "ignored", reason: "IMPORT_NOT_FOUND_IN_COMPANY" });

    // Company A, but a different user from the one who started the import.
    const otherUser = await processImportBatch(env, message(importId, orgA, memberA, [row(1, "IMP-X-1")]));
    expect(otherUser).toEqual({ kind: "ignored", reason: "ENVELOPE_USER_MISMATCH" });

    expect(await ordersIn(orgA, "IMP-X-")).toEqual([]);
    expect(await ordersIn(orgB, "IMP-X-")).toEqual([]);
    expect(await importRow(orgA, importId)).toMatchObject({ status: "queued", rows_imported: 0 });
  });

  it("retries transient errors, drops malformed messages, and the DLQ marks rows failed", async () => {
    const importId = "imp_" + "5".repeat(32);
    await seedImport(importId, orgA, adminA, 2, 1);
    const msg = message(importId, orgA, adminA, [row(1, "IMP-DLQ-1"), row(2, "IMP-DLQ-2")]);

    // Neon unreachable: the message is retried with a backoff, not acked.
    const brokenEnv = { ...env, HYPERDRIVE: { connectionString: "postgresql://nobody:nothing@127.0.0.1:1/none" } } as unknown as Env;
    const batch = createMessageBatch(ORDER_IMPORTS_QUEUE, [
      { id: "transient", timestamp: new Date(), attempts: 3, body: msg },
      { id: "malformed", timestamp: new Date(), attempts: 1, body: { hello: "world" } },
    ]);
    const ctx = createExecutionContext();
    await worker.queue(batch, brokenEnv);
    const result = await getQueueResult(batch, ctx);
    // (getQueueResult doesn't report delaySeconds; the backoff is unit-tested in test/imports.spec.ts.)
    expect(result.retryMessages.map((m) => m.msgId)).toEqual(["transient"]);
    expect(result.explicitAcks).toEqual(["malformed"]);

    // After max_retries the message lands on the dead-letter queue.
    const dlqBatch = createMessageBatch(ORDER_IMPORTS_DLQ, [{ id: "dead", timestamp: new Date(), attempts: 1, body: msg }]);
    const dlqCtx = createExecutionContext();
    await worker.queue(dlqBatch, env);
    expect((await getQueueResult(dlqBatch, dlqCtx)).explicitAcks).toEqual(["dead"]);

    expect(await ordersIn(orgA, "IMP-DLQ-")).toEqual([]);
    const state = await importRow(orgA, importId);
    expect(state).toMatchObject({ status: "completed_with_errors", rows_imported: 0, rows_failed: 2 });
    const failed = await sql()<{ error_code: string }>`
      SELECT error_code FROM import_rows WHERE org_id = ${orgA} AND import_id = ${importId}
    `;
    expect(failed.map((f) => f.error_code)).toEqual(["BATCH_FAILED_AFTER_RETRIES", "BATCH_FAILED_AFTER_RETRIES"]);
  });
});
