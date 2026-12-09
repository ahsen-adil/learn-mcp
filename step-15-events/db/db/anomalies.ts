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

async function runDemo() {
  const client = new Client(getDatabaseUrl());
  await client.connect();

  try {
    console.log("=== 1. UPDATE ANOMALY DEMONSTRATION ===");
    console.log("Scenario: Alice Walker moves to Portland. We update only one of her orders.");
    
    // Check initial state
    const beforeUpdate = await client.query(
      "SELECT row_id, order_id, customer_name, customer_city FROM staging.flat_sales WHERE customer_email = 'alice@apexretail.com' ORDER BY row_id LIMIT 3;"
    );
    console.log("Initial state for Alice Walker (all Seattle):");
    console.table(beforeUpdate.rows);

    // Update only one order row
    await client.query(
      "UPDATE staging.flat_sales SET customer_city = 'Portland' WHERE row_id = $1;",
      [beforeUpdate.rows[0].row_id]
    );

    // Query distinct cities for Alice
    const afterUpdate = await client.query(
      "SELECT DISTINCT customer_name, customer_email, customer_city FROM staging.flat_sales WHERE customer_email = 'alice@apexretail.com';"
    );
    console.log("\nAfter partial update: Alice now has CONFLICTING cities in the same database:");
    console.table(afterUpdate.rows);

    // Revert update so data remains consistent
    await client.query(
      "UPDATE staging.flat_sales SET customer_city = 'Seattle' WHERE row_id = $1;",
      [beforeUpdate.rows[0].row_id]
    );

    console.log("\n=== 2. INSERT ANOMALY DEMONSTRATION ===");
    console.log("Scenario: Stockroom stocks a new 'Wi-Fi 7 Enterprise AP', but no customer has ordered it yet.");
    try {
      await client.query(`
        INSERT INTO staging.flat_sales (
          org_id, order_id, order_date, customer_name, customer_email, customer_city,
          product_name, product_category, unit_price, quantity, line_total
        ) VALUES (
          'org_stockroom_demo', NULL, NULL, NULL, NULL, NULL,
          'Wi-Fi 7 Enterprise AP', 'Networking', 399.00, 1, 399.00
        );
      `);
      console.log("Insert succeeded unexpectedly!");
    } catch (err: any) {
      console.log("Insert failed as expected due to NOT NULL constraints:");
      console.log(`Error: ${err.message}`);
      console.log("To record a product fact, we are forced to fabricate dummy customer/order data!");
    }

    console.log("\n=== 3. DELETE ANOMALY DEMONSTRATION ===");
    console.log("Scenario: David Miller placed one order for 'Heavy Duty Shelving Unit'. He cancels it.");
    
    // Verify David's order and product existence
    const davidOrders = await client.query(
      "SELECT row_id, order_id, customer_name, product_name FROM staging.flat_sales WHERE customer_email = 'david@millerhardware.com';"
    );
    console.log("David's order before deletion:");
    console.table(davidOrders.rows);

    // Delete David's order line inside a transaction to inspect the result, then rollback
    await client.query("BEGIN;");
    await client.query("DELETE FROM staging.flat_sales WHERE customer_email = 'david@millerhardware.com';");

    const checkProduct = await client.query(
      "SELECT * FROM staging.flat_sales WHERE product_name = 'Heavy Duty Shelving Unit';"
    );
    console.log(`\nDoes 'Heavy Duty Shelving Unit' still exist in the database? ${checkProduct.rows.length > 0 ? 'YES' : 'NO (0 rows)'}`);
    console.log("By deleting the order, we inadvertently erased the product catalog item and the customer record!");

    await client.query("ROLLBACK;");
    console.log("\nTransaction rolled back. Dev database restored.");
  } finally {
    await client.end();
  }
}

runDemo().catch((err) => {
  console.error("Anomaly demo error:", err.message);
  process.exit(1);
});
