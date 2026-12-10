-- Migration 0014: Plans and billing (step 20)
-- Additive only, so earlier steps that shared a parent branch keep working.
--
-- Billing is the platform's record about a company, so it always lives in the shared
-- (platform) database, also for enterprise-tier companies whose business data is in a
-- dedicated database. Stripe's webhook needs one place to look a company up.
--
--   company_plans               one row per company: its plan, Stripe IDs, and the
--                               creation time of the last Stripe event applied
--   billing_checkout_sessions   every Checkout session the server created, recorded
--                               against the company that asked for it
--   billing_events              every Stripe event processed (event ID is unique), so a
--                               redelivered event changes nothing
--   billing_routes              Stripe ID -> company. The webhook arrives with no tenant,
--                               so it finds the company here, never from Stripe metadata.
--
-- The first three are business tables: org_id on every row, forced row-level security.
-- billing_routes holds only routing keys and is not granted to stockroom_app at all:
-- the app reaches it only through the two SECURITY DEFINER functions below, and can only
-- register routes for the company of its own transaction (app.tenant_id).

CREATE TABLE IF NOT EXISTS company_plans (
  org_id VARCHAR(64) PRIMARY KEY,
  plan VARCHAR(16) NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro', 'team')),
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  stripe_customer_id VARCHAR(255),
  stripe_subscription_id VARCHAR(255),
  current_period_end TIMESTAMPTZ,
  -- Stripe's event.created (seconds) of the last change applied; older events are ignored.
  last_event_created BIGINT NOT NULL DEFAULT 0,
  last_event_id VARCHAR(255),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS billing_checkout_sessions (
  org_id VARCHAR(64) NOT NULL,
  session_id VARCHAR(255) NOT NULL,
  plan VARCHAR(16) NOT NULL CHECK (plan IN ('pro', 'team')),
  requested_by VARCHAR(128) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'expired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, session_id)
);

CREATE TABLE IF NOT EXISTS billing_events (
  org_id VARCHAR(64) NOT NULL,
  event_id VARCHAR(255) NOT NULL,
  type VARCHAR(64) NOT NULL,
  event_created BIGINT NOT NULL,
  outcome VARCHAR(32) NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, event_id)
);
-- An event ID is processed once, whichever company it resolved to.
CREATE UNIQUE INDEX IF NOT EXISTS billing_events_event_id_unique ON billing_events (event_id);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['company_plans', 'billing_checkout_sessions', 'billing_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I FOR ALL ' ||
      'USING (org_id = current_setting(''app.tenant_id'', true)) ' ||
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON TABLE company_plans TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON TABLE billing_checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT ON TABLE billing_events TO stockroom_app;
REVOKE DELETE, TRUNCATE ON TABLE company_plans, billing_checkout_sessions, billing_events FROM PUBLIC, stockroom_app;

-- Routing keys: Stripe Checkout session ID or subscription ID -> company.
CREATE TABLE IF NOT EXISTS billing_routes (
  kind VARCHAR(16) NOT NULL CHECK (kind IN ('checkout', 'subscription', 'customer')),
  external_id VARCHAR(255) NOT NULL,
  org_id VARCHAR(64) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (kind, external_id)
);
REVOKE ALL ON TABLE billing_routes FROM PUBLIC, stockroom_app;

-- Registers a route for the company of the CURRENT transaction only. A route that
-- already points at another company is never moved (returns false).
CREATE OR REPLACE FUNCTION billing_register_route(p_kind TEXT, p_external_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_org TEXT := current_setting('app.tenant_id', true);
  v_existing TEXT;
BEGIN
  IF v_org IS NULL OR v_org = '' THEN
    RAISE EXCEPTION 'billing_register_route needs a tenant transaction';
  END IF;
  INSERT INTO billing_routes (kind, external_id, org_id)
  VALUES (p_kind, p_external_id, v_org)
  ON CONFLICT (kind, external_id) DO NOTHING;
  SELECT org_id INTO v_existing FROM billing_routes WHERE kind = p_kind AND external_id = p_external_id;
  RETURN v_existing = v_org;
END;
$$;

-- Looks a company up from a Stripe ID. Returns NULL when the ID is unknown.
CREATE OR REPLACE FUNCTION billing_route_org(p_kind TEXT, p_external_id TEXT)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT org_id FROM billing_routes WHERE kind = p_kind AND external_id = p_external_id;
$$;

REVOKE ALL ON FUNCTION billing_register_route(TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION billing_route_org(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION billing_register_route(TEXT, TEXT) TO stockroom_app;
GRANT EXECUTE ON FUNCTION billing_route_org(TEXT, TEXT) TO stockroom_app;
