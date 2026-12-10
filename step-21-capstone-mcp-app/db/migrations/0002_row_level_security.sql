-- Row-level security on every business table, and the least-privilege connector role.
--
-- The Worker connects as stockroom_app: NOLOGIN here (migrate.ts turns on LOGIN with a
-- password from the environment), NOBYPASSRLS, and no ownership of any table, so the
-- policies always apply. Each transaction sets app.tenant_id with set_config(..., true)
-- (src/db.ts); with no tenant set, current_setting(..., true) is NULL and no row matches.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;
ALTER ROLE stockroom_app NOBYPASSRLS;

GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON company_settings, suppliers, products, purchase_orders TO stockroom_app;
GRANT SELECT, INSERT ON purchase_order_lines, stock_movements TO stockroom_app;
GRANT SELECT ON stock_levels TO stockroom_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO stockroom_app;
-- The connector may NOT delete business rows: history is kept, orders are cancelled.
REVOKE DELETE, TRUNCATE ON company_settings, suppliers, products, purchase_orders,
  purchase_order_lines, stock_movements FROM stockroom_app;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['company_settings', 'suppliers', 'products', 'purchase_orders',
                           'purchase_order_lines', 'stock_movements']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END
$$;
