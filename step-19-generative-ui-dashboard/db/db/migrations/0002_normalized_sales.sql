-- Migration 0002: Normalized 3NF Sales Schema with Composite Multi-Tenant Keys
-- Creates customers, categories, products, orders, order_items with org_id in every key and constraint.

-- 1. Categories Table (3NF: Extracts category entity)
CREATE TABLE IF NOT EXISTS categories (
  org_id VARCHAR(64) NOT NULL,
  category_id VARCHAR(32) NOT NULL,
  name VARCHAR(64) NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, category_id),
  CONSTRAINT uq_categories_org_name UNIQUE (org_id, name)
);

-- 2. Customers Table (3NF: Extracts customer entity)
CREATE TABLE IF NOT EXISTS customers (
  org_id VARCHAR(64) NOT NULL,
  customer_id VARCHAR(32) NOT NULL,
  name VARCHAR(128) NOT NULL,
  email VARCHAR(128) NOT NULL,
  city VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, customer_id),
  CONSTRAINT uq_customers_org_email UNIQUE (org_id, email)
);

-- 3. Products Table (2NF & 3NF: Product details independent of order lines)
CREATE TABLE IF NOT EXISTS products (
  org_id VARCHAR(64) NOT NULL,
  product_id VARCHAR(32) NOT NULL,
  category_id VARCHAR(32) NOT NULL,
  name VARCHAR(255) NOT NULL,
  list_price NUMERIC(10, 2) NOT NULL CHECK (list_price >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, product_id),
  CONSTRAINT uq_products_org_name UNIQUE (org_id, name),
  CONSTRAINT fk_products_category FOREIGN KEY (org_id, category_id)
    REFERENCES categories (org_id, category_id) ON DELETE RESTRICT
);

-- 4. Orders Table (2NF: Order header facts dependent on whole order)
CREATE TABLE IF NOT EXISTS orders (
  org_id VARCHAR(64) NOT NULL,
  order_id VARCHAR(32) NOT NULL,
  customer_id VARCHAR(32) NOT NULL,
  order_date DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, order_id),
  CONSTRAINT fk_orders_customer FOREIGN KEY (org_id, customer_id)
    REFERENCES customers (org_id, customer_id) ON DELETE RESTRICT
);

-- 5. Order Items Table (1NF atomic line items, with deliberate snapshot unit_price)
CREATE TABLE IF NOT EXISTS order_items (
  org_id VARCHAR(64) NOT NULL,
  order_id VARCHAR(32) NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  product_id VARCHAR(32) NOT NULL,
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  line_total NUMERIC(10, 2) NOT NULL CHECK (line_total = (quantity * unit_price)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, order_id, line_number),
  CONSTRAINT fk_order_items_order FOREIGN KEY (org_id, order_id)
    REFERENCES orders (org_id, order_id) ON DELETE CASCADE,
  CONSTRAINT fk_order_items_product FOREIGN KEY (org_id, product_id)
    REFERENCES products (org_id, product_id) ON DELETE RESTRICT
);

-- Performance Indexes scoped by tenant
CREATE INDEX IF NOT EXISTS idx_customers_org_name ON customers(org_id, name);
CREATE INDEX IF NOT EXISTS idx_orders_org_customer ON orders(org_id, customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_org_date ON orders(org_id, order_date);
CREATE INDEX IF NOT EXISTS idx_order_items_org_product ON order_items(org_id, product_id);

-- Populate demo data for 'org_stockroom_demo' from staging.flat_sales

-- 1. Insert Categories
INSERT INTO categories (org_id, category_id, name, description) VALUES
  ('org_stockroom_demo', 'CAT-ELEC', 'Electronics', 'Keyboards, mice, displays and computer peripherals'),
  ('org_stockroom_demo', 'CAT-OFF', 'Office Supplies', 'Desks, chairs, receipt paper and desk accessories'),
  ('org_stockroom_demo', 'CAT-HARD', 'Hardware', 'Point of sale scanners, heavy shelving and warehouse tools'),
  ('org_stockroom_demo', 'CAT-NET', 'Networking', 'Cables, switches, patch cords and network infrastructure')
ON CONFLICT (org_id, category_id) DO NOTHING;

-- 2. Insert Customers (deduplicating repeating rows from flat_sales)
INSERT INTO customers (org_id, customer_id, name, email, city) VALUES
  ('org_stockroom_demo', 'CUST-101', 'Alice Walker', 'alice@apexretail.com', 'Seattle'),
  ('org_stockroom_demo', 'CUST-102', 'Bob Vance', 'bob@vancerefrigeration.com', 'Scranton'),
  ('org_stockroom_demo', 'CUST-103', 'Clara Oswald', 'clara@tardisbooks.co.uk', 'London'),
  ('org_stockroom_demo', 'CUST-104', 'David Miller', 'david@millerhardware.com', 'Austin'),
  ('org_stockroom_demo', 'CUST-105', 'Elena Rostova', 'elena@rostovatech.io', 'Chicago'),
  ('org_stockroom_demo', 'CUST-106', 'Frank Castle', 'frank@castlesecurity.net', 'New York'),
  ('org_stockroom_demo', 'CUST-107', 'Grace Hopper', 'grace@nanocorp.org', 'Boston'),
  ('org_stockroom_demo', 'CUST-108', 'Hannah Abbott', 'hannah@leakycauldron.pub', 'London')
ON CONFLICT (org_id, customer_id) DO NOTHING;

-- 3. Insert Products (atomic catalog entities with current list prices)
INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES
  ('org_stockroom_demo', 'PROD-101', 'CAT-ELEC', 'Ergonomic Keyboard', 89.99),
  ('org_stockroom_demo', 'PROD-102', 'CAT-ELEC', 'Wireless Mouse', 29.99),
  ('org_stockroom_demo', 'PROD-103', 'CAT-ELEC', '4K Monitor 27-inch', 349.50),
  ('org_stockroom_demo', 'PROD-104', 'CAT-OFF', 'Standing Desk Frame', 499.00),
  ('org_stockroom_demo', 'PROD-105', 'CAT-OFF', 'Thermal Receipt Paper (50pk)', 45.00),
  ('org_stockroom_demo', 'PROD-106', 'CAT-HARD', 'Barcode Scanner USB', 129.99),
  ('org_stockroom_demo', 'PROD-107', 'CAT-HARD', 'Heavy Duty Shelving Unit', 189.00),
  ('org_stockroom_demo', 'PROD-108', 'CAT-NET', 'Gigabit 8-Port Switch', 64.99),
  ('org_stockroom_demo', 'PROD-109', 'CAT-NET', 'Cat6 Ethernet Cable 50ft', 19.99)
ON CONFLICT (org_id, product_id) DO NOTHING;

-- 4. Insert Orders (Headers)
INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES
  ('org_stockroom_demo', 'ORD-2026-1001', 'CUST-101', '2026-01-14'),
  ('org_stockroom_demo', 'ORD-2026-1002', 'CUST-102', '2026-01-19'),
  ('org_stockroom_demo', 'ORD-2026-1003', 'CUST-103', '2026-02-03'),
  ('org_stockroom_demo', 'ORD-2026-1004', 'CUST-104', '2026-02-17'),
  ('org_stockroom_demo', 'ORD-2026-1005', 'CUST-105', '2026-02-28'),
  ('org_stockroom_demo', 'ORD-2026-1006', 'CUST-106', '2026-03-05'),
  ('org_stockroom_demo', 'ORD-2026-1007', 'CUST-107', '2026-03-12'),
  ('org_stockroom_demo', 'ORD-2026-1008', 'CUST-101', '2026-03-22'),
  ('org_stockroom_demo', 'ORD-2026-1009', 'CUST-108', '2026-04-01'),
  ('org_stockroom_demo', 'ORD-2026-1010', 'CUST-102', '2026-04-05'),
  ('org_stockroom_demo', 'ORD-2026-1011', 'CUST-102', '2026-04-10'),
  ('org_stockroom_demo', 'ORD-2026-1014', 'CUST-103', '2026-05-02'),
  ('org_stockroom_demo', 'ORD-2026-1015', 'CUST-101', '2026-05-18'),
  ('org_stockroom_demo', 'ORD-2026-1018', 'CUST-105', '2026-06-12'),
  ('org_stockroom_demo', 'ORD-2026-1019', 'CUST-107', '2026-06-25'),
  ('org_stockroom_demo', 'ORD-2026-1020', 'CUST-106', '2026-07-02'),
  ('org_stockroom_demo', 'ORD-2026-1021', 'CUST-102', '2026-07-15'),
  ('org_stockroom_demo', 'ORD-2026-1022', 'CUST-106', '2026-07-29'),
  ('org_stockroom_demo', 'ORD-2026-1025', 'CUST-101', '2026-08-04'),
  ('org_stockroom_demo', 'ORD-2026-1026', 'CUST-108', '2026-08-20'),
  ('org_stockroom_demo', 'ORD-2026-1029', 'CUST-106', '2026-09-14'),
  ('org_stockroom_demo', 'ORD-2026-1030', 'CUST-102', '2026-09-28'),
  ('org_stockroom_demo', 'ORD-2026-1031', 'CUST-105', '2026-10-05'),
  ('org_stockroom_demo', 'ORD-2026-1032', 'CUST-104', '2026-10-12'),
  ('org_stockroom_demo', 'ORD-2026-1033', 'CUST-107', '2026-10-18'),
  ('org_stockroom_demo', 'ORD-2026-1035', 'CUST-101', '2026-11-02'),
  ('org_stockroom_demo', 'ORD-2026-1036', 'CUST-103', '2026-11-15')
ON CONFLICT (org_id, order_id) DO NOTHING;

-- 5. Insert Order Items (Atomized lines including resolution of 1NF composite bundles)
INSERT INTO order_items (org_id, order_id, line_number, product_id, unit_price, quantity, line_total) VALUES
  -- ORD-1001 (Alice)
  ('org_stockroom_demo', 'ORD-2026-1001', 1, 'PROD-101', 89.99, 2, 179.98),
  ('org_stockroom_demo', 'ORD-2026-1001', 2, 'PROD-102', 29.99, 2, 59.98),

  -- ORD-1002 (Bob)
  ('org_stockroom_demo', 'ORD-2026-1002', 1, 'PROD-106', 129.99, 3, 389.97),
  ('org_stockroom_demo', 'ORD-2026-1002', 2, 'PROD-105', 45.00, 4, 180.00),

  -- ORD-1003 (Clara)
  ('org_stockroom_demo', 'ORD-2026-1003', 1, 'PROD-102', 29.99, 1, 29.99),
  ('org_stockroom_demo', 'ORD-2026-1003', 2, 'PROD-101', 89.99, 1, 89.99),

  -- ORD-1004 (David)
  ('org_stockroom_demo', 'ORD-2026-1004', 1, 'PROD-107', 189.00, 4, 756.00),

  -- ORD-1005 (Elena)
  ('org_stockroom_demo', 'ORD-2026-1005', 1, 'PROD-108', 64.99, 4, 259.96),
  ('org_stockroom_demo', 'ORD-2026-1005', 2, 'PROD-109', 19.99, 10, 199.90),

  -- ORD-1006 (Frank)
  ('org_stockroom_demo', 'ORD-2026-1006', 1, 'PROD-106', 129.99, 1, 129.99),

  -- ORD-1007 (Grace)
  ('org_stockroom_demo', 'ORD-2026-1007', 1, 'PROD-101', 89.99, 5, 449.95),
  ('org_stockroom_demo', 'ORD-2026-1007', 2, 'PROD-102', 29.99, 5, 149.95),

  -- ORD-1008 (Alice)
  ('org_stockroom_demo', 'ORD-2026-1008', 1, 'PROD-103', 349.50, 1, 349.50),

  -- ORD-1009 (Hannah)
  ('org_stockroom_demo', 'ORD-2026-1009', 1, 'PROD-105', 45.00, 6, 270.00),

  -- ORD-1010 (Bob) - Atomized 1NF resolution of 'Ergonomic Keyboard, Wireless Mouse'
  ('org_stockroom_demo', 'ORD-2026-1010', 1, 'PROD-101', 89.99, 1, 89.99),
  ('org_stockroom_demo', 'ORD-2026-1010', 2, 'PROD-102', 29.99, 1, 29.99),

  -- ORD-1011 (Bob)
  ('org_stockroom_demo', 'ORD-2026-1011', 1, 'PROD-108', 64.99, 2, 129.98),

  -- ORD-1014 (Clara)
  ('org_stockroom_demo', 'ORD-2026-1014', 1, 'PROD-104', 499.00, 1, 499.00),

  -- ORD-1015 (Alice)
  ('org_stockroom_demo', 'ORD-2026-1015', 1, 'PROD-104', 499.00, 1, 499.00),

  -- ORD-1018 (Elena)
  ('org_stockroom_demo', 'ORD-2026-1018', 1, 'PROD-103', 349.50, 2, 699.00),

  -- ORD-1019 (Grace)
  ('org_stockroom_demo', 'ORD-2026-1019', 1, 'PROD-103', 349.50, 3, 1048.50),

  -- ORD-1020 (Frank) - Atomized 1NF resolution of 'Barcode Scanner USB; Thermal Receipt Paper'
  ('org_stockroom_demo', 'ORD-2026-1020', 1, 'PROD-106', 129.99, 2, 259.98),
  ('org_stockroom_demo', 'ORD-2026-1020', 2, 'PROD-105', 45.00, 2, 90.00),

  -- ORD-1021 (Bob)
  ('org_stockroom_demo', 'ORD-2026-1021', 1, 'PROD-106', 129.99, 2, 259.98),

  -- ORD-1022 (Frank)
  ('org_stockroom_demo', 'ORD-2026-1022', 1, 'PROD-108', 64.99, 3, 194.97),

  -- ORD-1025 (Alice)
  ('org_stockroom_demo', 'ORD-2026-1025', 1, 'PROD-109', 19.99, 5, 99.95),

  -- ORD-1026 (Hannah)
  ('org_stockroom_demo', 'ORD-2026-1026', 1, 'PROD-106', 129.99, 1, 129.99),

  -- ORD-1029 (Frank)
  ('org_stockroom_demo', 'ORD-2026-1029', 1, 'PROD-109', 19.99, 8, 159.92),

  -- ORD-1030 (Bob)
  ('org_stockroom_demo', 'ORD-2026-1030', 1, 'PROD-103', 349.50, 1, 349.50),

  -- ORD-1031 (Elena)
  ('org_stockroom_demo', 'ORD-2026-1031', 1, 'PROD-104', 499.00, 3, 1497.00),

  -- ORD-1032 (David) - Atomized 1NF resolution of 'Cat6 Cable / 8-Port Switch Bundle'
  ('org_stockroom_demo', 'ORD-2026-1032', 1, 'PROD-109', 19.99, 1, 19.99),
  ('org_stockroom_demo', 'ORD-2026-1032', 2, 'PROD-108', 64.99, 1, 64.99),

  -- ORD-1033 (Grace)
  ('org_stockroom_demo', 'ORD-2026-1033', 1, 'PROD-104', 499.00, 2, 998.00),

  -- ORD-1035 (Alice)
  ('org_stockroom_demo', 'ORD-2026-1035', 1, 'PROD-102', 29.99, 3, 89.97),

  -- ORD-1036 (Clara)
  ('org_stockroom_demo', 'ORD-2026-1036', 1, 'PROD-109', 19.99, 2, 39.98)
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
