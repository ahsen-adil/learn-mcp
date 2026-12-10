-- Migration 0001: Create staging.flat_sales with realistic sales spreadsheet data
-- Demonstrates flat unnormalized structure with repeated facts and 1NF violations

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id SERIAL PRIMARY KEY,
  org_id VARCHAR(64) NOT NULL,
  order_id VARCHAR(32) NOT NULL,
  order_date DATE NOT NULL,
  customer_name VARCHAR(128) NOT NULL,
  customer_email VARCHAR(128) NOT NULL,
  customer_city VARCHAR(64) NOT NULL,
  product_name VARCHAR(255) NOT NULL,
  product_category VARCHAR(64) NOT NULL,
  unit_price NUMERIC(10, 2) NOT NULL,
  quantity INTEGER NOT NULL,
  line_total NUMERIC(10, 2) NOT NULL
);

-- Index for querying by org_id and customer_email
CREATE INDEX IF NOT EXISTS idx_flat_sales_org_customer ON staging.flat_sales(org_id, customer_email);

-- Insert realistic sales history spanning Jan 2026 to Nov 2026
-- Notice:
-- 1. Repeated customer facts (name, email, city) on every order line
-- 2. Repeated product facts (name, category, price) on every order line
-- 3. Deliberate 1NF violations where multiple products/categories are crammed into a single cell
INSERT INTO staging.flat_sales (
  org_id, order_id, order_date, customer_name, customer_email, customer_city,
  product_name, product_category, unit_price, quantity, line_total
) VALUES
  -- Alice Walker (Seattle) - Orders throughout the year
  ('org_stockroom_demo', 'ORD-2026-1001', '2026-01-14', 'Alice Walker', 'alice@apexretail.com', 'Seattle', 'Ergonomic Keyboard', 'Electronics', 89.99, 2, 179.98),
  ('org_stockroom_demo', 'ORD-2026-1001', '2026-01-14', 'Alice Walker', 'alice@apexretail.com', 'Seattle', 'Wireless Mouse', 'Electronics', 29.99, 2, 59.98),
  ('org_stockroom_demo', 'ORD-2026-1008', '2026-03-22', 'Alice Walker', 'alice@apexretail.com', 'Seattle', '4K Monitor 27-inch', 'Electronics', 349.50, 1, 349.50),
  ('org_stockroom_demo', 'ORD-2026-1015', '2026-05-18', 'Alice Walker', 'alice@apexretail.com', 'Seattle', 'Standing Desk Frame', 'Office Supplies', 499.00, 1, 499.00),
  ('org_stockroom_demo', 'ORD-2026-1025', '2026-08-04', 'Alice Walker', 'alice@apexretail.com', 'Seattle', 'Cat6 Ethernet Cable 50ft', 'Networking', 19.99, 5, 99.95),

  -- Bob Vance (Scranton)
  ('org_stockroom_demo', 'ORD-2026-1002', '2026-01-19', 'Bob Vance', 'bob@vancerefrigeration.com', 'Scranton', 'Barcode Scanner USB', 'Hardware', 129.99, 3, 389.97),
  ('org_stockroom_demo', 'ORD-2026-1002', '2026-01-19', 'Bob Vance', 'bob@vancerefrigeration.com', 'Scranton', 'Thermal Receipt Paper (50pk)', 'Office Supplies', 45.00, 4, 180.00),
  ('org_stockroom_demo', 'ORD-2026-1011', '2026-04-10', 'Bob Vance', 'bob@vancerefrigeration.com', 'Scranton', 'Gigabit 8-Port Switch', 'Networking', 64.99, 2, 129.98),
  ('org_stockroom_demo', 'ORD-2026-1021', '2026-07-15', 'Bob Vance', 'bob@vancerefrigeration.com', 'Scranton', 'Barcode Scanner USB', 'Hardware', 129.99, 2, 259.98),

  -- Clara Oswald (London)
  ('org_stockroom_demo', 'ORD-2026-1003', '2026-02-03', 'Clara Oswald', 'clara@tardisbooks.co.uk', 'London', 'Wireless Mouse', 'Electronics', 29.99, 1, 29.99),
  ('org_stockroom_demo', 'ORD-2026-1003', '2026-02-03', 'Clara Oswald', 'clara@tardisbooks.co.uk', 'London', 'Ergonomic Keyboard', 'Electronics', 89.99, 1, 89.99),
  ('org_stockroom_demo', 'ORD-2026-1014', '2026-05-02', 'Clara Oswald', 'clara@tardisbooks.co.uk', 'London', 'Standing Desk Frame', 'Office Supplies', 499.00, 1, 499.00),

  -- David Miller (Austin) - Only orders Heavy Duty Shelving
  ('org_stockroom_demo', 'ORD-2026-1004', '2026-02-17', 'David Miller', 'david@millerhardware.com', 'Austin', 'Heavy Duty Shelving Unit', 'Hardware', 189.00, 4, 756.00),

  -- Elena Rostova (Chicago)
  ('org_stockroom_demo', 'ORD-2026-1005', '2026-02-28', 'Elena Rostova', 'elena@rostovatech.io', 'Chicago', 'Gigabit 8-Port Switch', 'Networking', 64.99, 4, 259.96),
  ('org_stockroom_demo', 'ORD-2026-1005', '2026-02-28', 'Elena Rostova', 'elena@rostovatech.io', 'Chicago', 'Cat6 Ethernet Cable 50ft', 'Networking', 19.99, 10, 199.90),
  ('org_stockroom_demo', 'ORD-2026-1018', '2026-06-12', 'Elena Rostova', 'elena@rostovatech.io', 'Chicago', '4K Monitor 27-inch', 'Electronics', 349.50, 2, 699.00),

  -- Frank Castle (New York)
  ('org_stockroom_demo', 'ORD-2026-1006', '2026-03-05', 'Frank Castle', 'frank@castlesecurity.net', 'New York', 'Barcode Scanner USB', 'Hardware', 129.99, 1, 129.99),
  ('org_stockroom_demo', 'ORD-2026-1022', '2026-07-29', 'Frank Castle', 'frank@castlesecurity.net', 'New York', 'Gigabit 8-Port Switch', 'Networking', 64.99, 3, 194.97),
  ('org_stockroom_demo', 'ORD-2026-1029', '2026-09-14', 'Frank Castle', 'frank@castlesecurity.net', 'New York', 'Cat6 Ethernet Cable 50ft', 'Networking', 19.99, 8, 159.92),

  -- Grace Hopper (Boston)
  ('org_stockroom_demo', 'ORD-2026-1007', '2026-03-12', 'Grace Hopper', 'grace@nanocorp.org', 'Boston', 'Ergonomic Keyboard', 'Electronics', 89.99, 5, 449.95),
  ('org_stockroom_demo', 'ORD-2026-1007', '2026-03-12', 'Grace Hopper', 'grace@nanocorp.org', 'Boston', 'Wireless Mouse', 'Electronics', 29.99, 5, 149.95),
  ('org_stockroom_demo', 'ORD-2026-1019', '2026-06-25', 'Grace Hopper', 'grace@nanocorp.org', 'Boston', '4K Monitor 27-inch', 'Electronics', 349.50, 3, 1048.50),
  ('org_stockroom_demo', 'ORD-2026-1033', '2026-10-18', 'Grace Hopper', 'grace@nanocorp.org', 'Boston', 'Standing Desk Frame', 'Office Supplies', 499.00, 2, 998.00),

  -- Hannah Abbott (London)
  ('org_stockroom_demo', 'ORD-2026-1009', '2026-04-01', 'Hannah Abbott', 'hannah@leakycauldron.pub', 'London', 'Thermal Receipt Paper (50pk)', 'Office Supplies', 45.00, 6, 270.00),
  ('org_stockroom_demo', 'ORD-2026-1026', '2026-08-20', 'Hannah Abbott', 'hannah@leakycauldron.pub', 'London', 'Barcode Scanner USB', 'Hardware', 129.99, 1, 129.99),

  -- More Q3 and Q4 2026 orders
  ('org_stockroom_demo', 'ORD-2026-1030', '2026-09-28', 'Bob Vance', 'bob@vancerefrigeration.com', 'Scranton', '4K Monitor 27-inch', 'Electronics', 349.50, 1, 349.50),
  ('org_stockroom_demo', 'ORD-2026-1031', '2026-10-05', 'Elena Rostova', 'elena@rostovatech.io', 'Chicago', 'Standing Desk Frame', 'Office Supplies', 499.00, 3, 1497.00),
  ('org_stockroom_demo', 'ORD-2026-1035', '2026-11-02', 'Alice Walker', 'alice@apexretail.com', 'Seattle', 'Wireless Mouse', 'Electronics', 29.99, 3, 89.97),
  ('org_stockroom_demo', 'ORD-2026-1036', '2026-11-15', 'Clara Oswald', 'clara@tardisbooks.co.uk', 'London', 'Cat6 Ethernet Cable 50ft', 'Networking', 19.99, 2, 39.98),

  -- 1NF VIOLATIONS (Multiple products / non-atomic values packed into single cells):
  ('org_stockroom_demo', 'ORD-2026-1010', '2026-04-05', 'Bob Vance', 'bob@vancerefrigeration.com', 'Scranton', 'Ergonomic Keyboard, Wireless Mouse', 'Electronics', 119.98, 1, 119.98),
  ('org_stockroom_demo', 'ORD-2026-1020', '2026-07-02', 'Frank Castle', 'frank@castlesecurity.net', 'New York', 'Barcode Scanner USB; Thermal Receipt Paper (50pk)', 'Hardware, Office Supplies', 174.99, 2, 349.98),
  ('org_stockroom_demo', 'ORD-2026-1032', '2026-10-12', 'David Miller', 'david@millerhardware.com', 'Austin', 'Cat6 Cable 50ft / 8-Port Switch Bundle', 'Networking', 84.98, 1, 84.98);
