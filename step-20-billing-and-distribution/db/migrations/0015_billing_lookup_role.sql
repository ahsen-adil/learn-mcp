-- Migration 0015: replace the billing SECURITY DEFINER functions with a lookup role (step 20)
--
-- 0014 let stockroom_app reach two SECURITY DEFINER functions. Lesson 19.10 (and the
-- matrix test) forbid that: a definer function runs with its owner's rights, so one bug
-- in it bypasses row-level security. Instead:
--
--   * billing_routes gets forced row-level security like every other table.
--     stockroom_app may only see and insert routes of its own company (app.tenant_id).
--     The primary key (kind, external_id) means a route, once recorded, can never be
--     re-pointed to another company.
--   * The Stripe webhook arrives with no tenant, so it reads routes as its own service
--     identity, stockroom_billing: NOLOGIN, NOBYPASSRLS, SELECT on billing_routes and
--     nothing else (book lesson 20.14: least scope for work with no person behind it).

DROP FUNCTION IF EXISTS billing_register_route(TEXT, TEXT);
DROP FUNCTION IF EXISTS billing_route_org(TEXT, TEXT);

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_billing') THEN
    CREATE ROLE stockroom_billing NOLOGIN NOBYPASSRLS;
  END IF;
END
$$;
GRANT stockroom_billing TO CURRENT_USER;
GRANT USAGE ON SCHEMA public TO stockroom_billing;

ALTER TABLE billing_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_routes FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON billing_routes;
CREATE POLICY tenant_isolation_policy ON billing_routes
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS billing_lookup_policy ON billing_routes;
CREATE POLICY billing_lookup_policy ON billing_routes
  FOR SELECT TO stockroom_billing
  USING (true);

REVOKE ALL ON TABLE billing_routes FROM PUBLIC, stockroom_app, stockroom_billing;
GRANT SELECT, INSERT ON TABLE billing_routes TO stockroom_app;
GRANT SELECT ON TABLE billing_routes TO stockroom_billing;
