/**
 * Resources: the four widgets (MCP Apps UI resources) and, as the "reference data" extra,
 * each company's supplier terms and product catalog.
 *
 * Supplier and catalog resources are read per company through the KV-cached supplier
 * list and a tenant-scoped query, so one company's reference data is never served to
 * another. Supplier notes are written by people, so they are fenced as untrusted data.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { TenantContext } from "./tenant.js";
import { getTenantDb } from "./db.js";
import { getSuppliers } from "./settings.js";
import { fenceUntrusted, UNTRUSTED_NOTICE } from "./security/untrusted.js";
import { STOCK_TABLE_HTML, REORDER_FORM_HTML, PURCHASE_ORDER_HTML, DASHBOARD_HTML } from "./widgets/generated.js";

export const STOCK_TABLE_URI = "ui://stockroom-inventory/stock-table.html";
export const REORDER_FORM_URI = "ui://stockroom-inventory/reorder-form.html";
export const PURCHASE_ORDER_URI = "ui://stockroom-inventory/purchase-order.html";
export const DASHBOARD_URI = "ui://stockroom-inventory/dashboard.html";

const WIDGETS = [
  { name: "Stock Table", uri: STOCK_TABLE_URI, html: STOCK_TABLE_HTML, description: "Filterable, paged table of stock levels with low-stock highlighting." },
  { name: "Reorder Form", uri: REORDER_FORM_URI, html: REORDER_FORM_HTML, description: "Editable purchase order prefilled with reorder suggestions for one supplier." },
  { name: "Purchase Order Card", uri: PURCHASE_ORDER_URI, html: PURCHASE_ORDER_HTML, description: "One purchase order: supplier, lines, total, status and next steps." },
  { name: "Inventory Dashboard", uri: DASHBOARD_URI, html: DASHBOARD_HTML, description: "KPI dashboard: stock value, low stock, open orders, weekly flow." },
];

export function registerResources(server: McpServer, env: Env, tenant: TenantContext): void {
  for (const w of WIDGETS) {
    registerAppResource(server, `Stockroom Inventory ${w.name}`, w.uri, { description: w.description }, async () => ({
      contents: [{ uri: w.uri, mimeType: RESOURCE_MIME_TYPE, text: w.html }],
    }));
  }

  server.registerResource(
    "supplier-terms",
    "inventory://suppliers/terms",
    {
      title: "Supplier terms",
      description: "Your company's suppliers with lead times, payment and return terms, and minimum order values. Read it before proposing or approving orders.",
      mimeType: "text/markdown",
    },
    async () => {
      const { suppliers } = await getSuppliers(env, tenant);
      const lines = [
        "# Supplier terms",
        "",
        UNTRUSTED_NOTICE,
        "",
        ...suppliers.flatMap((s) => [
          `## ${s.name} (${s.supplier_id})`,
          `- Lead time: ${s.lead_time_days} days`,
          `- Minimum order value: ${s.min_order_value}`,
          `- Terms: ${fenceUntrusted(`supplier:${s.supplier_id}:terms`, s.payment_terms)}`,
          `- Notes: ${fenceUntrusted(`supplier:${s.supplier_id}:notes`, s.notes || "none")}`,
          "",
        ]),
      ];
      if (suppliers.length === 0) lines.push("No suppliers yet. A manager can add one with upsert_supplier, or load sample data.");
      return { contents: [{ uri: "inventory://suppliers/terms", mimeType: "text/markdown", text: lines.join("\n") }] };
    }
  );

  server.registerResource(
    "product-catalog",
    "inventory://catalog",
    {
      title: "Product catalog",
      description: "Every active product: SKU, name, category, unit, unit cost, reorder point and quantity, and supplier.",
      mimeType: "text/csv",
    },
    async () => {
      const rows = await getTenantDb(env, tenant).transaction(
        (sql) => sql`SELECT sku, name, category, unit, unit_cost, reorder_point, reorder_qty, supplier_id
                     FROM products WHERE active ORDER BY category, name LIMIT 1000`
      );
      const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const csv = [
        "sku,name,category,unit,unit_cost,reorder_point,reorder_qty,supplier_id",
        ...rows.map((r) => [r.sku, r.name, r.category, r.unit, r.unit_cost, r.reorder_point, r.reorder_qty, r.supplier_id].map(esc).join(",")),
      ].join("\n");
      return { contents: [{ uri: "inventory://catalog", mimeType: "text/csv", text: csv }] };
    }
  );
}
