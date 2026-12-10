/**
 * Cross-tenant suite: two companies (A: cleaning distributor, B: coffee shop) on the same
 * shared tables. Every way one company could reach the other's data is tried, through the
 * tools, the resources, KV, the Durable Object, confirmations, and straight at the database.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { env } from "cloudflare:test";
import { cleanup, createCompany, createPerson, issueToken, mcp, setupAuthSchema, text, tool, type Person } from "./helpers.js";
import { forTenant, getDb } from "../src/db.js";
import { settingsKey } from "../src/settings.js";

let orgA: string;
let orgB: string;
let managerA: Person;
let staffA: Person;
let managerB: Person;
let poB: string;

beforeAll(async () => {
  await setupAuthSchema();
  orgA = await createCompany("Company A (cleaning)");
  orgB = await createCompany("Company B (cafe)");
  managerA = await createPerson(orgA, "admin", "manager-a");
  staffA = await createPerson(orgA, "member", "staff-a");
  managerB = await createPerson(orgB, "owner", "manager-b");
  await tool(managerA.token, "load_sample_data", { kind: "cleaning" });
  await tool(managerB.token, "load_sample_data", { kind: "cafe" });
  // A canary only company B has.
  await tool(managerB.token, "upsert_supplier", { supplier_id: "CANARYB", name: "Secret Canary Roasters B", notes: "B-only canary note" });
  const created = await tool(managerB.token, "create_purchase_order", { supplier_id: "ROASTCO", lines: [{ sku: "BEANS-HOUSE-1KG", quantity: 100 }] });
  poB = created.structuredContent.purchase_order.po_id;
});

afterAll(async () => {
  await cleanup([orgA, orgB]);
});

describe("tools only ever see the caller's company", () => {
  it("stock levels, dashboard and suppliers never include the other company's rows", async () => {
    const stock = await tool(staffA.token, "show_stock_levels", { limit: 50 });
    const skus = stock.structuredContent.rows.map((r: any) => r.sku);
    expect(skus).toContain("BLEACH-5L");
    expect(skus).not.toContain("BEANS-HOUSE-1KG");
    const dash = await tool(staffA.token, "show_inventory_dashboard", {});
    expect(dash.structuredContent.kpis.active_skus).toBe(10);
    const sup = await tool(staffA.token, "list_suppliers");
    expect(JSON.stringify(sup)).not.toContain("Canary");
    expect(JSON.stringify(sup)).not.toContain("RoastCo");
  });

  it("company B's product and purchase order are 'not found' for company A, even by exact ID", async () => {
    const p = await tool(staffA.token, "get_product", { sku: "BEANS-HOUSE-1KG" });
    expect(p.structuredContent.error.code).toBe("PRODUCT_NOT_FOUND");
    const po = await tool(staffA.token, "show_purchase_order", { po_id: poB });
    expect(po.structuredContent.error.code).toBe("PO_NOT_FOUND");
    const list = await tool(staffA.token, "list_purchase_orders", { limit: 50 });
    expect(list.structuredContent.orders.map((o: any) => o.po_id)).not.toContain(poB);
  });

  it("company A can't change company B's data", async () => {
    const approve = await tool(managerA.token, "approve_purchase_order", { po_id: poB });
    expect(approve.structuredContent.error.code).toBe("PO_NOT_FOUND");
    const receive = await tool(staffA.token, "receive_purchase_order", { po_id: poB });
    expect(receive.structuredContent.error.code).toBe("PO_NOT_FOUND");
    const move = await tool(staffA.token, "record_stock_movement", { sku: "BEANS-HOUSE-1KG", reason: "sale", quantity: 1 });
    expect(move.structuredContent.error.code).toBe("PRODUCT_NOT_FOUND");
    const order = await tool(staffA.token, "create_purchase_order", { supplier_id: "ROASTCO", lines: [{ sku: "BEANS-HOUSE-1KG", quantity: 1 }] });
    expect(order.structuredContent.error.code).toBe("SUPPLIER_NOT_FOUND");
    // B's order is untouched.
    const card = await tool(managerB.token, "show_purchase_order", { po_id: poB });
    expect(card.structuredContent.purchase_order.status).toBe("pending_approval");
  });

  it("an upsert with the same SKU in another company creates a separate row", async () => {
    await tool(managerA.token, "upsert_product", { sku: "BEANS-HOUSE-1KG", name: "A's own beans", unit_cost: 1, reorder_point: 0, reorder_qty: 1 });
    const b = await tool(managerB.token, "get_product", { sku: "BEANS-HOUSE-1KG" });
    expect(b.structuredContent.product.name).toBe("House Espresso Beans 1 kg");
  });

  it("resources are per company", async () => {
    const terms = await mcp(staffA.token, "resources/read", { uri: "inventory://suppliers/terms" });
    expect(terms.body.result.contents[0].text).not.toContain("Canary");
    const catalog = await mcp(staffA.token, "resources/read", { uri: "inventory://catalog" });
    expect(catalog.body.result.contents[0].text).not.toContain("Espresso");
  });

  it("no tool accepts a company or user ID as input", async () => {
    const { body } = await mcp(staffA.token, "tools/list");
    for (const t of body.result.tools as any[]) {
      const props = Object.keys(t.inputSchema?.properties ?? {});
      for (const p of props) expect(/org|tenant|company|user_?id/i.test(p), `${t.name}.${p}`).toBe(false);
    }
  });
});

describe("KV, Durable Objects and confirmations are scoped to the company", () => {
  it("settings live under each company's own KV key", async () => {
    await tool(managerB.token, "update_company_settings", { currency: "GBP" });
    expect(settingsKey({ orgId: orgA })).not.toBe(settingsKey({ orgId: orgB }));
    expect((await tool(staffA.token, "whoami")).structuredContent.settings.currency).toBe("USD");
    expect((await tool(managerB.token, "whoami")).structuredContent.settings.currency).toBe("GBP");
  });

  it("the same user in two companies has two separate drafts", async () => {
    // Make manager A also a staff member of B, with a token for each company.
    await env.DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
      .bind(`mem_x_${orgB}`, orgB, managerA.userId, new Date().toISOString())
      .run();
    const tokenAinB = await issueToken(managerA.userId, orgB);
    await tool(managerA.token, "update_po_draft", { supplier_id: "BRIGHTCHEM", lines: [{ sku: "BLEACH-5L", quantity: 5 }] });
    expect((await tool(tokenAinB, "view_po_draft")).structuredContent.draft).toBeNull();
    // In B they are staff, whatever their role in A.
    expect((await tool(tokenAinB, "whoami")).structuredContent.role).toBe("staff");
  });

  it("a confirmation issued in company B is refused in company A", async () => {
    const first = await tool(managerB.token, "approve_purchase_order", { po_id: poB });
    const stolen = first.structuredContent.requestState;
    // Same PO ID string, other company: not found before any token is checked.
    const replay = await tool(managerA.token, "approve_purchase_order", { po_id: poB, confirmation_token: stolen, confirm_text: poB });
    expect(replay.isError).toBe(true);
    expect((await tool(managerB.token, "show_purchase_order", { po_id: poB })).structuredContent.purchase_order.status).toBe("pending_approval");
  });

  it("a token whose company was switched by forging the referenceId is refused", async () => {
    const forged = await issueToken(staffA.userId, orgB);
    const { status } = await mcp(forged, "tools/list");
    expect(status).toBe(403);
  });

  it("a removed person loses access on the next call", async () => {
    const temp = await createPerson(orgA, "member", "temp-a");
    expect((await mcp(temp.token, "tools/list")).status).toBe(200);
    await env.DB.prepare(`DELETE FROM member WHERE userId = ? AND organizationId = ?`).bind(temp.userId, orgA).run();
    expect((await mcp(temp.token, "tools/list")).status).toBe(403);
  });

  it("a demoted manager loses manager tools on the next call", async () => {
    const m = await createPerson(orgA, "admin", "demoted-a");
    expect((await tool(m.token, "whoami")).structuredContent.role).toBe("manager");
    await env.DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?`).bind(m.userId, orgA).run();
    const r = await tool(m.token, "update_company_settings", { approval_threshold: 1 });
    expect(r.structuredContent.error.code).toBe("FORBIDDEN");
  });
});

describe("the database itself enforces isolation (row-level security)", () => {
  it("the app role sees only the company set for the transaction, and nothing with none set", async () => {
    const url = env.DATABASE_URL;
    const asA = await forTenant({ orgId: orgA, databaseUrl: url }, (sql) => sql`SELECT DISTINCT org_id FROM products`);
    expect(asA.map((r) => r.org_id)).toEqual([orgA]);
    const none = await forTenant({ orgId: "", databaseUrl: url }, (sql) => sql`SELECT count(*)::int AS n FROM products`);
    expect(none[0]!.n).toBe(0);
  });

  it("the app role can't write a row for another company", async () => {
    await expect(
      forTenant({ orgId: orgA, databaseUrl: env.DATABASE_URL }, (sql) =>
        sql`INSERT INTO suppliers (org_id, supplier_id, name) VALUES (${orgB}, 'INTRUDER', 'Intruder')`
      )
    ).rejects.toThrow(/row-level security/i);
  });

  it("the app role can't bypass RLS or delete history", async () => {
    const sql = getDb(env.DATABASE_URL);
    const role = await sql`SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user`;
    expect(role[0]!.rolbypassrls).toBe(false);
    await expect(
      forTenant({ orgId: orgA, databaseUrl: env.DATABASE_URL }, (s) => s`DELETE FROM stock_movements`)
    ).rejects.toThrow(/permission denied/i);
  });

  it("every business table has row-level security enabled and forced", async () => {
    const sql = getDb(env.DATABASE_URL_OWNER);
    const rows = await sql`
      SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relname IN ('company_settings','suppliers','products','purchase_orders','purchase_order_lines','stock_movements')`;
    expect(rows.length).toBe(6);
    for (const r of rows) {
      expect(r.relrowsecurity, String(r.relname)).toBe(true);
      expect(r.relforcerowsecurity, String(r.relname)).toBe(true);
    }
  });

  it("text answers never mention the other company", async () => {
    const r = await tool(staffA.token, "suggest_reorders", {});
    expect(text(r)).not.toMatch(/RoastCo|Dairy Lane|Canary/);
  });
});
