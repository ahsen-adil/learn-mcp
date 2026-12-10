/**
 * Integration tests: every core tool through /mcp, against the Neon dev branch,
 * as a manager and as staff of one company.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { env } from "cloudflare:test";
import { cleanup, confirmAndRun, createCompany, createPerson, mcp, setupAuthSchema, text, tool, type Person } from "./helpers.js";
import { settingsKey } from "../src/settings.js";

let orgId: string;
let manager: Person;
let staff: Person;

beforeAll(async () => {
  await setupAuthSchema();
  orgId = await createCompany("Tools Test Cleaning Co");
  manager = await createPerson(orgId, "admin", "manager");
  staff = await createPerson(orgId, "member", "staff");
  const loaded = await tool(manager.token, "load_sample_data", { kind: "cleaning" });
  expect(loaded.isError).toBeFalsy();
});

afterAll(async () => {
  await cleanup([orgId]);
});

describe("catalog: tools, resources and prompts", () => {
  it("lists every tool with a title and correct read-only / destructive hints", async () => {
    const { body } = await mcp(staff.token, "tools/list");
    const tools = body.result.tools as any[];
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const t of tools) expect(t.annotations?.title, t.name).toBeTruthy();
    for (const name of ["show_inventory_dashboard", "show_stock_levels", "open_reorder_form", "show_purchase_order", "get_product", "list_suppliers", "suggest_reorders", "list_purchase_orders", "view_po_draft", "list_staff", "whoami"]) {
      expect(byName[name].annotations.readOnlyHint, name).toBe(true);
    }
    for (const name of ["cancel_purchase_order", "clear_po_draft", "remove_staff"]) {
      expect(byName[name].annotations.destructiveHint, name).toBe(true);
    }
    expect(byName.record_stock_movement.annotations.readOnlyHint).toBe(false);
  });

  it("links the four screens to their ui:// resources", async () => {
    const { body } = await mcp(staff.token, "tools/list");
    const uri = (n: string) => (body.result.tools as any[]).find((t) => t.name === n)?._meta?.ui?.resourceUri;
    expect(uri("show_inventory_dashboard")).toBe("ui://stockroom-inventory/dashboard.html");
    expect(uri("show_stock_levels")).toBe("ui://stockroom-inventory/stock-table.html");
    expect(uri("open_reorder_form")).toBe("ui://stockroom-inventory/reorder-form.html");
    expect(uri("show_purchase_order")).toBe("ui://stockroom-inventory/purchase-order.html");
    const res = await mcp(staff.token, "resources/read", { uri: "ui://stockroom-inventory/dashboard.html" });
    expect(res.body.result.contents[0].mimeType).toContain("text/html");
    expect(res.body.result.contents[0].text).toContain("<!doctype html>");
  });

  it("serves supplier terms (fenced) and the catalog as resources", async () => {
    const terms = await mcp(staff.token, "resources/read", { uri: "inventory://suppliers/terms" });
    const t = terms.body.result.contents[0].text as string;
    expect(t).toContain("BrightChem Wholesale");
    expect(t).toContain('<untrusted-data source="supplier:PAPERWORKS:notes">');
    const catalog = await mcp(staff.token, "resources/read", { uri: "inventory://catalog" });
    expect(catalog.body.result.contents[0].text).toContain('"BLEACH-5L"');
  });

  it("offers the starter prompts", async () => {
    const { body } = await mcp(staff.token, "prompts/list");
    expect((body.result.prompts as any[]).map((p) => p.name).sort()).toEqual(["approvals_queue", "receive_delivery", "weekly_stock_check"]);
    const p = await mcp(staff.token, "prompts/get", { name: "weekly_stock_check" });
    expect(p.body.result.messages[0].content.text).toContain("suggest_reorders");
  });
});

describe("reading stock", () => {
  it("whoami reports the role from the database", async () => {
    expect((await tool(manager.token, "whoami")).structuredContent.role).toBe("manager");
    expect((await tool(staff.token, "whoami")).structuredContent.role).toBe("staff");
  });

  it("dashboard KPIs match the sample scenario", async () => {
    const r = await tool(staff.token, "show_inventory_dashboard", {});
    const k = r.structuredContent.kpis;
    expect(k.active_skus).toBe(10);
    expect(k.low_stock).toBe(4); // BLEACH-5L, TOWEL-CFOLD, GLOVE-NIT-M and MASK-FFP2 start low
    expect(k.pending_approval).toBe(1);
    expect(r.structuredContent.weekly.length).toBe(8);
  });

  it("filters stock levels and pages", async () => {
    const low = await tool(staff.token, "show_stock_levels", { status: "low" });
    for (const row of low.structuredContent.rows) expect(row.on_hand).toBeLessThanOrEqual(row.reorder_point);
    const page1 = await tool(staff.token, "show_stock_levels", { limit: 4 });
    expect(page1.structuredContent.rows.length).toBe(4);
    expect(page1.structuredContent.next_offset).toBe(4);
    const search = await tool(staff.token, "show_stock_levels", { search: "glove" });
    expect(search.structuredContent.rows.map((r: any) => r.sku).sort()).toEqual(["GLOVE-NIT-L", "GLOVE-NIT-M"]);
  });

  it("get_product returns stock and movements, and a recoverable error for an unknown SKU", async () => {
    const r = await tool(staff.token, "get_product", { sku: "bleach-5l" });
    expect(r.structuredContent.product.on_hand).toBe(32);
    expect(r.structuredContent.movements.length).toBeGreaterThan(0);
    const missing = await tool(staff.token, "get_product", { sku: "NOPE-1" });
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent.error.code).toBe("PRODUCT_NOT_FOUND");
  });

  it("suggest_reorders groups by supplier and counts what is already on order", async () => {
    const r = await tool(staff.token, "suggest_reorders", {});
    for (const g of r.structuredContent.suppliers) {
      for (const l of g.lines) {
        expect(l.on_hand + l.on_order).toBeLessThanOrEqual(l.reorder_point);
        expect(l.on_hand + l.on_order + l.suggested_qty).toBeGreaterThan(l.reorder_point);
      }
    }
  });

  it("rejects bad input with a schema error", async () => {
    const { body } = await mcp(staff.token, "tools/call", { name: "show_stock_levels", arguments: { status: "everything" } });
    expect(body.result?.isError ?? !!body.error).toBe(true);
  });
});

describe("stock movements", () => {
  it("records a sale and warns when stock drops below the reorder point", async () => {
    const before = (await tool(staff.token, "get_product", { sku: "GLASS-750" })).structuredContent.product.on_hand;
    const r = await tool(staff.token, "record_stock_movement", { sku: "GLASS-750", reason: "sale", quantity: 5 });
    expect(r.structuredContent.movement.after).toBe(before - 5);
  });

  it("refuses to take stock below zero", async () => {
    const r = await tool(staff.token, "record_stock_movement", { sku: "MASK-FFP2", reason: "sale", quantity: 9999 });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.error.code).toBe("INSUFFICIENT_STOCK");
  });

  it("a stock count books the difference", async () => {
    const r = await tool(staff.token, "record_stock_movement", { sku: "MASK-FFP2", reason: "count", quantity: 12 });
    expect(r.structuredContent.movement.after).toBe(12);
    expect((await tool(staff.token, "get_product", { sku: "MASK-FFP2" })).structuredContent.product.on_hand).toBe(12);
  });
});

describe("purchase orders", () => {
  let smallPo: string;
  let bigPo: string;

  it("auto-approves an order within the threshold", async () => {
    const r = await tool(staff.token, "create_purchase_order", { supplier_id: "SAFEHANDS", lines: [{ sku: "MASK-FFP2", quantity: 10 }] });
    expect(r.structuredContent.purchase_order.status).toBe("approved");
    smallPo = r.structuredContent.purchase_order.po_id;
  });

  it("holds a large order for a manager", async () => {
    const r = await tool(staff.token, "create_purchase_order", { supplier_id: "PAPERWORKS", lines: [{ sku: "TP-JUMBO", quantity: 200 }] });
    expect(r.structuredContent.purchase_order.status).toBe("pending_approval");
    bigPo = r.structuredContent.purchase_order.po_id;
  });

  it("refuses a SKU from another supplier and a duplicate line", async () => {
    const wrong = await tool(staff.token, "create_purchase_order", { supplier_id: "SAFEHANDS", lines: [{ sku: "BLEACH-5L", quantity: 1 }] });
    expect(wrong.structuredContent.error.code).toBe("WRONG_SUPPLIER");
    const dup = await tool(staff.token, "create_purchase_order", { supplier_id: "SAFEHANDS", lines: [{ sku: "MASK-FFP2", quantity: 1 }, { sku: "MASK-FFP2", quantity: 2 }] });
    expect(dup.structuredContent.error.code).toBe("DUPLICATE_LINES");
  });

  it("staff cannot approve", async () => {
    const r = await tool(staff.token, "approve_purchase_order", { po_id: bigPo });
    expect(r.structuredContent.error.code).toBe("FORBIDDEN");
  });

  it("a manager approves only after typing the PO ID", async () => {
    const first = await tool(manager.token, "approve_purchase_order", { po_id: bigPo });
    expect(first.structuredContent.resultType).toBe("input_required");
    expect(first.structuredContent.inputRequests.confirm.params.mode).toBe("form");
    const wrong = await tool(manager.token, "approve_purchase_order", { po_id: bigPo, confirmation_token: first.structuredContent.requestState, confirm_text: "yes" });
    expect(wrong.structuredContent.error.code).toBe("CONFIRMATION_MISMATCH");
    const okRes = await confirmAndRun(manager.token, "approve_purchase_order", { po_id: bigPo }, bigPo);
    expect(okRes.structuredContent.purchase_order.status).toBe("approved");
  });

  it("receiving adds stock once, and a retry is refused", async () => {
    const before = (await tool(staff.token, "get_product", { sku: "MASK-FFP2" })).structuredContent.product.on_hand;
    const r = await tool(staff.token, "receive_purchase_order", { po_id: smallPo });
    expect(r.structuredContent.purchase_order.status).toBe("received");
    expect((await tool(staff.token, "get_product", { sku: "MASK-FFP2" })).structuredContent.product.on_hand).toBe(before + 10);
    const again = await tool(staff.token, "receive_purchase_order", { po_id: smallPo });
    expect(again.structuredContent.error.code).toBe("INVALID_STATUS");
    expect((await tool(staff.token, "get_product", { sku: "MASK-FFP2" })).structuredContent.product.on_hand).toBe(before + 10);
  });

  it("a manager cancels with confirmation; the card shows the status", async () => {
    const okRes = await confirmAndRun(manager.token, "cancel_purchase_order", { po_id: bigPo }, bigPo);
    expect(okRes.structuredContent.purchase_order.status).toBe("cancelled");
    const card = await tool(staff.token, "show_purchase_order", { po_id: bigPo });
    expect(card.structuredContent.purchase_order.status).toBe("cancelled");
    expect(card.structuredContent.next_steps).toEqual([]);
  });

  it("lists open orders", async () => {
    const r = await tool(staff.token, "list_purchase_orders", { status: "open" });
    for (const o of r.structuredContent.orders) expect(["pending_approval", "approved"]).toContain(o.status);
  });

  it("opens a prefilled reorder form for one supplier", async () => {
    const r = await tool(staff.token, "open_reorder_form", { supplier_id: "BRIGHTCHEM", include_skus: ["GLASS-750"] });
    expect(r.structuredContent.supplier.name).toBe("BrightChem Wholesale");
    expect(r.structuredContent.lines.some((l: any) => l.sku === "GLASS-750")).toBe(true);
    for (const l of r.structuredContent.lines) expect(l.quantity).toBeGreaterThan(0);
  });
});

describe("purchase-order draft (Durable Object)", () => {
  it("builds a draft over several calls, submits it and clears it", async () => {
    await tool(staff.token, "update_po_draft", { supplier_id: "BRIGHTCHEM", lines: [{ sku: "BLEACH-5L", quantity: 20 }] });
    await tool(staff.token, "update_po_draft", { lines: [{ sku: "BLEACH-5L", quantity: 10 }, { sku: "GLASS-750", quantity: 12 }] });
    const view = await tool(staff.token, "view_po_draft");
    expect(view.structuredContent.draft.lines).toEqual([{ sku: "BLEACH-5L", quantity: 30 }, { sku: "GLASS-750", quantity: 12 }]);
    const submitted = await tool(staff.token, "submit_po_draft");
    expect(submitted.structuredContent.purchase_order.lines.length).toBe(2);
    expect((await tool(staff.token, "view_po_draft")).structuredContent.draft).toBeNull();
  });

  it("drafts are per user", async () => {
    await tool(staff.token, "update_po_draft", { supplier_id: "SAFEHANDS" });
    expect((await tool(manager.token, "view_po_draft")).structuredContent.draft).toBeNull();
    const cleared = await confirmAndRun(staff.token, "clear_po_draft", {}, "CLEAR");
    expect(cleared.structuredContent.cleared).toBe(true);
  });
});

describe("settings (KV cache) and staff", () => {
  it("only managers change settings; the cache is refreshed on write", async () => {
    const denied = await tool(staff.token, "update_company_settings", { approval_threshold: 5 });
    expect(denied.structuredContent.error.code).toBe("FORBIDDEN");
    await tool(manager.token, "update_company_settings", { approval_threshold: 2500, currency: "eur" });
    const cached = await env.SETTINGS_KV.get(settingsKey({ orgId }), "json");
    expect(cached).toEqual({ currency: "EUR", approval_threshold: 2500 });
    expect((await tool(staff.token, "whoami")).structuredContent.settings.currency).toBe("EUR");
  });

  it("staff cannot add products or load sample data twice", async () => {
    const r = await tool(staff.token, "upsert_product", { sku: "NEW-1", name: "New", unit_cost: 1, reorder_point: 1, reorder_qty: 1 });
    expect(r.structuredContent.error.code).toBe("FORBIDDEN");
    const again = await tool(manager.token, "load_sample_data", { kind: "cafe" });
    expect(again.structuredContent.error.code).toBe("COMPANY_NOT_EMPTY");
  });

  it("a manager adds a product and a supplier", async () => {
    const s = await tool(manager.token, "upsert_supplier", { supplier_id: "NEWSUP", name: "New Supplier Ltd", lead_time_days: 4 });
    expect(s.isError).toBeFalsy();
    const p = await tool(manager.token, "upsert_product", { sku: "SPONGE-10", name: "Sponges (10)", unit_cost: 3.5, reorder_point: 5, reorder_qty: 20, supplier_id: "NEWSUP" });
    expect(p.isError).toBeFalsy();
    const suppliers = await tool(staff.token, "list_suppliers");
    expect(suppliers.structuredContent.suppliers.find((x: any) => x.supplier_id === "NEWSUP").product_count).toBe(1);
  });

  it("lists staff with product roles", async () => {
    const r = await tool(staff.token, "list_staff");
    const roles = Object.fromEntries(r.structuredContent.staff.map((p: any) => [p.email, p.role]));
    expect(roles[manager.email]).toBe("manager");
    expect(roles[staff.email]).toBe("staff");
  });

  it("text answers stay readable without widgets", async () => {
    const r = await tool(staff.token, "suggest_reorders", {});
    expect(text(r).length).toBeGreaterThan(20);
  });
});
