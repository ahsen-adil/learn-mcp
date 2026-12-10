import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, neonConfig } from "@neondatabase/serverless";
import ws from "ws";

neonConfig.webSocketConstructor = ws;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

function getDatabaseUrl(): string {
  if (process.env.DATABASE_URL && !process.env.DATABASE_URL.includes("placeholder")) {
    return process.env.DATABASE_URL;
  }
  const devVarsPath = path.resolve(PROJECT_ROOT, ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const [key, ...values] = trimmed.split("=");
      if (key?.trim() === "DATABASE_URL") {
        const val = values.join("=").trim().replace(/^["']|["']$/g, "");
        if (val && !val.includes("placeholder")) return val;
      }
    }
  }
  throw new Error("DATABASE_URL is not set.");
}

/**
 * Copies sample sales data from 'org_stockroom_demo' into a target company.
 */
export async function seedCompany(targetOrgId: string = "org_test_default"): Promise<void> {
  console.log(`=== Seeding Company Data: ${targetOrgId} ===`);
  const databaseUrl = getDatabaseUrl();
  const maskedUrl = databaseUrl.replace(/:([^:@]+)@/, ":****@");
  console.log(`Connecting to: ${maskedUrl}`);

  const client = new Client(databaseUrl);
  await client.connect();

  try {
    await client.query("BEGIN");

    // 1. Seed categories
    const catRes = await client.query(
      `INSERT INTO categories (org_id, category_id, name, description)
       SELECT $1, category_id, name, description FROM categories WHERE org_id = 'org_stockroom_demo'
       ON CONFLICT (org_id, category_id) DO NOTHING;`,
      [targetOrgId]
    );

    // 2. Seed customers
    const custRes = await client.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = 'org_stockroom_demo'
       ON CONFLICT (org_id, customer_id) DO NOTHING;`,
      [targetOrgId]
    );

    // 3. Seed products
    const prodRes = await client.query(
      `INSERT INTO products (org_id, product_id, category_id, name, list_price)
       SELECT $1, product_id, category_id, name, list_price FROM products WHERE org_id = 'org_stockroom_demo'
       ON CONFLICT (org_id, product_id) DO NOTHING;`,
      [targetOrgId]
    );

    // 4. Seed orders
    const ordRes = await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date)
       SELECT $1, order_id, customer_id, order_date FROM orders WHERE org_id = 'org_stockroom_demo'
       ON CONFLICT (org_id, order_id) DO NOTHING;`,
      [targetOrgId]
    );

    // 5. Seed order_items
    const itemsRes = await client.query(
      `INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total)
       SELECT $1, order_id, line_number, product_id, unit_price, quantity, line_total FROM order_items WHERE org_id = 'org_stockroom_demo'
       ON CONFLICT (org_id, order_id, line_number) DO NOTHING;`,
      [targetOrgId]
    );

    // 6. Also copy staging flat sales rows for compare_designs tool testing
    await client.query(
      `INSERT INTO staging.flat_sales (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity, line_total)
       SELECT $1, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity, line_total
       FROM staging.flat_sales WHERE org_id = 'org_stockroom_demo';`,
      [targetOrgId]
    );

    await client.query("COMMIT");
    console.log(`[SUCCESS] Copied demo sales data into tenant: ${targetOrgId}`);
    console.log(`- Categories: ${catRes.rowCount ?? 4}`);
    console.log(`- Customers:  ${custRes.rowCount ?? 8}`);
    console.log(`- Products:   ${prodRes.rowCount ?? 9}`);
    console.log(`- Orders:     ${ordRes.rowCount ?? 27}`);
    console.log(`- Order Items:${itemsRes.rowCount ?? 34}`);
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("[ERROR] Failed to seed company data:", err);
    throw err;
  } finally {
    await client.end();
  }
}

// Allow passing company ID as CLI argument: npm run db:seed -- [orgId]
const targetOrg = process.argv[2] || "org_test_default";
seedCompany(targetOrg).catch((err) => {
  console.error("Seed execution failed:", err.message);
  process.exit(1);
});
