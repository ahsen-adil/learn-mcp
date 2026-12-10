-- Migration 0003: Row-Level Security (RLS) & Tenant Isolation
-- Enforces database-level multi-tenancy as taught in Book Lessons 19.8, 19.9, and 19.10.

-- 1. Enable and FORCE Row-Level Security on all business tables.
-- FORCE ROW LEVEL SECURITY ensures policies apply even to table owners/superuser roles.
ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;

ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;

ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;

-- 2. Create tenant isolation policies on each table.
-- USING: filters which rows queries (SELECT, UPDATE, DELETE) can read/target.
-- WITH CHECK: prevents inserting or updating rows with an org_id other than app.tenant_id.
-- current_setting('app.tenant_id', true) returns NULL if not set; org_id = NULL evaluates to unknown (fails closed).

DROP POLICY IF EXISTS tenant_isolation_policy ON categories;
CREATE POLICY tenant_isolation_policy ON categories
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation_policy ON customers;
CREATE POLICY tenant_isolation_policy ON customers
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation_policy ON products;
CREATE POLICY tenant_isolation_policy ON products
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation_policy ON orders;
CREATE POLICY tenant_isolation_policy ON orders
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation_policy ON order_items;
CREATE POLICY tenant_isolation_policy ON order_items
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation_policy ON staging.flat_sales;
CREATE POLICY tenant_isolation_policy ON staging.flat_sales
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- 3. Close the gaps from Lesson 19.10:
-- Row-level security does not apply to TRUNCATE operations in Postgres.
-- Revoke TRUNCATE privilege on all business tables from PUBLIC to prevent bypassing RLS.
REVOKE TRUNCATE ON TABLE categories, customers, products, orders, order_items FROM PUBLIC;
REVOKE TRUNCATE ON TABLE staging.flat_sales FROM PUBLIC;
