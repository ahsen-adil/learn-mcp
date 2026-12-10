-- Migration 0006: Per-company settings table with forced Row-Level Security
-- Stores currency, fiscal year start month (1-12), and sales threshold per tenant.

CREATE TABLE IF NOT EXISTS company_settings (
  org_id VARCHAR(64) PRIMARY KEY,
  currency VARCHAR(3) NOT NULL DEFAULT 'USD',
  fiscal_year_start INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold NUMERIC(12, 2) NOT NULL DEFAULT 10000.00 CHECK (sales_threshold >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enable and FORCE Row-Level Security so policies apply even to table owners
ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON company_settings;
CREATE POLICY tenant_isolation_policy ON company_settings
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Grant least-privilege DML to connector role and close TRUNCATE gap
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE company_settings TO stockroom_app;
REVOKE TRUNCATE ON TABLE company_settings FROM PUBLIC, stockroom_app, CURRENT_USER;
