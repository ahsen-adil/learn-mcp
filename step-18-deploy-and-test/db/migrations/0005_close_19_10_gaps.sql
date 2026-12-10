-- Migration 0005: Close Lesson 19.10 Security Gaps
-- 1. Ensure neither role (table owner or connector role) may TRUNCATE business tables.
--    Row-level security does NOT apply to TRUNCATE operations in PostgreSQL.
REVOKE TRUNCATE ON TABLE categories, customers, products, orders, order_items, staging.flat_sales FROM PUBLIC, stockroom_app;
REVOKE TRUNCATE ON TABLE categories, customers, products, orders, order_items, staging.flat_sales FROM CURRENT_USER;

ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE TRUNCATE ON TABLES FROM PUBLIC, stockroom_app, CURRENT_USER;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging REVOKE TRUNCATE ON TABLES FROM PUBLIC, stockroom_app, CURRENT_USER;

-- 2. Prevent connector role from reaching any SECURITY DEFINER functions.
--    In PostgreSQL, PUBLIC has EXECUTE privileges on functions by default.
--    Revoking EXECUTE prevents executing functions as the definer/superuser.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public, staging FROM PUBLIC, stockroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, stockroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, stockroom_app;

-- 3. Prevent connector role from querying views that lack security_invoker = true,
--    and ensure connector role cannot query materialized views (which do not support RLS).
DO $$
DECLARE
  v RECORD;
  m RECORD;
BEGIN
  -- Check existing views: if any view lacks security_invoker, revoke SELECT from stockroom_app
  FOR v IN (
    SELECT table_schema, table_name 
    FROM information_schema.views 
    WHERE table_schema IN ('public', 'staging')
  ) LOOP
    -- In PostgreSQL 15+, inspect pg_class.reloptions for security_invoker
    IF NOT EXISTS (
      SELECT 1 FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = v.table_schema
        AND c.relname = v.table_name
        AND ('security_invoker=true' = ANY(c.reloptions) OR 'security_invoker=on' = ANY(c.reloptions))
    ) THEN
      EXECUTE format('REVOKE SELECT ON %I.%I FROM PUBLIC, stockroom_app', v.table_schema, v.table_name);
    END IF;
  END LOOP;

  -- Revoke access to materialized views (materialized views cannot enforce RLS)
  FOR m IN (SELECT schemaname, matviewname FROM pg_matviews WHERE schemaname IN ('public', 'staging')) LOOP
    EXECUTE format('REVOKE ALL ON %I.%I FROM PUBLIC, stockroom_app', m.schemaname, m.matviewname);
  END LOOP;
END
$$;
