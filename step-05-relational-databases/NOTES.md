**Live `/mcp` URL:** https://learn-mcp-step-05.learn-mcp-ahsen.workers.dev/mcp

# Step 05: Relational Databases and Normal Forms with Neon

## Overview & Stockroom Context
Stockroom's sales assistant needs a robust, relational business database. In steps 2 to 4, notes were stored as simple key-value entries in Cloudflare Workers KV. When users ask real business questions (*"What was our monthly revenue?"*, *"Which customer spent the most last quarter?"*), flat spreadsheets fail due to data anomalies, inconsistencies, and unstructured repetition.

In this step, we introduced Neon serverless Postgres for business data (keeping Cloudflare D1 strictly for Better Auth sign-in records). We loaded a flat sales spreadsheet into `staging.flat_sales` and systematically normalized it through the first three normal forms (1NF, 2NF, 3NF), ending with multi-tenant composite keys bound by `org_id`.

---

## 1. The Flat Sales Spreadsheet and Its Anomalies

The starting spreadsheet was loaded into `staging.flat_sales`:
- Every row represented an order line.
- Customer facts (`customer_name`, `customer_email`, `customer_city`) were repeated on every line.
- Product facts (`product_name`, `product_category`, `unit_price`) were repeated on every line.
- Several rows violated 1NF by cramming multiple products into a single cell (e.g. `'Ergonomic Keyboard, Wireless Mouse'`).

### Demonstrated Relational Anomalies (Live on Neon Dev Branch)
1. **Update Anomaly**:
   - Customer Alice Walker moved from Seattle to Portland.
   - Updating only one order line resulted in two contradictory records for the same customer: Alice was simultaneously in Seattle and Portland.
2. **Insert Anomaly**:
   - Stockroom stocked a new catalog product (`Wi-Fi 7 Enterprise AP`), but no customer had purchased it yet.
   - Because `order_id` and customer fields are `NOT NULL`, the database rejected inserting the product without fabricating dummy order and customer data.
3. **Delete Anomaly**:
   - Customer David Miller placed a single order for `'Heavy Duty Shelving Unit'`.
   - When that order was deleted/canceled, both David Miller's customer record and the entire catalog existence of `'Heavy Duty Shelving Unit'` were permanently lost.

---

## 2. Walkthrough: Normalization from Flat to 3NF

### First Normal Form (1NF)
> **The Rule**: Each column must hold only atomic (indivisible) values. There must be no repeating groups or composite lists packed into a single cell, and each row must have a unique identity.

- **Columns that broke 1NF**:
  - `product_name` and `product_category` in rows such as:
    - `'Ergonomic Keyboard, Wireless Mouse'` (category: `'Electronics'`)
    - `'Barcode Scanner USB; Thermal Receipt Paper (50pk)'` (category: `'Hardware, Office Supplies'`)
    - `'Cat6 Cable 50ft / 8-Port Switch Bundle'` (category: `'Networking'`)
- **1NF Fix**:
  - Decompose composite cells into individual rows with single products, distinct quantities, and atomic prices.
  - Establish a primary key `(org_id, order_id, line_number)`.

---

### Second Normal Form (2NF)
> **The Rule**: The table must be in 1NF, and every non-key column must depend on the **entire** primary key, not a subset of it (no partial dependencies).

- **Columns that broke 2NF**:
  - In a composite key `(order_id, line_number)` or `(order_id, product_id)`:
    - `order_date`: Depends strictly on `order_id`, regardless of the line item or product.
    - `customer_name`, `customer_email`, `customer_city`: Depend on the order, not on the individual product on that line.
    - `product_name`, `product_category`, `list_price`: Depend strictly on the product, regardless of which order it was bought in.
- **2NF Fix**:
  - Split tables by entity:
    - **`orders`**: Holds header facts that depend only on `order_id` (`order_date`, customer reference).
    - **`products`**: Holds product facts that depend only on `product_id`.
    - **`order_items`**: Holds line-item facts that depend on both `order_id` and `line_number`.

---

### Third Normal Form (3NF)
> **The Rule**: The table must be in 2NF, and no non-key column may depend on another non-key column (no transitive dependencies: if $X \to Y$ and $Y \to Z$, where $X$ is the primary key, $Z$ must be extracted to its own table). Every non-key column must depend on the key, the whole key, and nothing but the key.

- **Columns that broke 3NF**:
  - In `orders`: `customer_name`, `customer_email`, `customer_city` depend on `customer_id`, not directly on `order_id` ($order\_id \to customer\_id \to customer\_city$).
  - In `products`: `product_category` (and its description) depends on `category_id`, not directly on `product_id` ($product\_id \to category\_id \to category\_name$).
- **3NF Fix**:
  - Extract **`customers`**: `(org_id, customer_id)` -> `name`, `email`, `city`.
  - Extract **`categories`**: `(org_id, category_id)` -> `name`, `description`.
  - `orders` retains a foreign key to `customers`.
  - `products` retains a foreign key to `categories`.

---

## 3. The Copy We Keep on Purpose: `unit_price` on `order_items`

In strict theoretical 3NF, storing `unit_price` on `order_items` when `products` already has `list_price` might appear redundant. However, **this duplication is intentional and mandatory**:

1. **Catalog vs. Historical Price**:
   - `products.list_price` represents the **current catalog price** (which fluctuates over time due to inflation, supplier costs, or pricing changes).
   - `order_items.unit_price` records the **exact historical price paid at the time of purchase**.
2. **Preventing Retroactive Financial Distortion**:
   - If `order_items` dynamically looked up `products.list_price`, updating a product's price from $29.99 to $39.99 today would retroactively change historical accounting totals, customer receipts, and tax records from previous years.
3. **Audit Ledger Integrity**:
   - The order item snapshot guarantees that historical invoices remain immutable and legally verifiable.

---

## 4. Multi-Tenant Key Architecture (Book Lesson 19.7)

Stockroom is an AI-native multi-tenant platform. Tenant isolation is enforced directly by Postgres foreign key constraints:

1. **Every business table includes `org_id VARCHAR(64) NOT NULL`**.
2. **Every Primary Key is composite and starts with `org_id`**:
   - `categories (org_id, category_id)`
   - `customers (org_id, customer_id)`
   - `products (org_id, product_id)`
   - `orders (org_id, order_id)`
   - `order_items (org_id, order_id, line_number)`
3. **Every Foreign Key includes `org_id`**:
   ```sql
   CONSTRAINT fk_orders_customer FOREIGN KEY (org_id, customer_id)
     REFERENCES customers (org_id, customer_id)
   
   CONSTRAINT fk_order_items_product FOREIGN KEY (org_id, product_id)
     REFERENCES products (org_id, product_id)
   ```
4. **Why this matters**:
   - It is impossible for Company A's order to point to Company B's customer or product.
   - The Postgres engine rejects cross-tenant references at the foreign key level, preventing cross-tenant data leaks before application code ever runs.

---

## 5. Entity-Relationship (ER) Diagram

```mermaid
erDiagram
    CATEGORIES ||--o{ PRODUCTS : "contains (org_id, category_id)"
    CUSTOMERS ||--o{ ORDERS : "places (org_id, customer_id)"
    ORDERS ||--|{ ORDER_ITEMS : "includes (org_id, order_id)"
    PRODUCTS ||--o{ ORDER_ITEMS : "ordered_in (org_id, product_id)"

    CATEGORIES {
        varchar org_id PK
        varchar category_id PK
        varchar name UK
        text description
        timestamptz created_at
    }

    CUSTOMERS {
        varchar org_id PK
        varchar customer_id PK
        varchar name
        varchar email UK
        varchar city
        timestamptz created_at
    }

    PRODUCTS {
        varchar org_id PK
        varchar product_id PK
        varchar category_id FK
        varchar name UK
        numeric list_price
        timestamptz created_at
    }

    ORDERS {
        varchar org_id PK
        varchar order_id PK
        varchar customer_id FK
        date order_date
        timestamptz created_at
    }

    ORDER_ITEMS {
        varchar org_id PK
        varchar order_id PK,FK
        integer line_number PK
        varchar product_id FK
        numeric unit_price "copy on purpose"
        integer quantity
        numeric line_total
        timestamptz created_at
    }
```

---

## 6. Migration and Seeding Scripts

- **Migration Runner**:
  ```bash
  npm run db:migrate
  ```
  Applies `db/migrations/0000_schema_migrations.sql`, `0001_staging_flat_sales.sql`, and `0002_normalized_sales.sql`.
- **Anomaly Demonstration**:
  ```bash
  npm run db:anomalies
  ```
  Runs live queries demonstrating update, insert, and delete anomalies.
- **Tenant Seeding**:
  ```bash
  npm run db:seed -- [targetOrgId]
  ```
  Copies all categories, customers, products, orders, and order lines from `'org_stockroom_demo'` into the specified company (defaults to `'org_test_default'`), allowing signed-in users to query sales data under their own tenant context.
