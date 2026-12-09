-- Migration 0009: Per-company playbook settings with forced Row-Level Security
-- Stores sales targets, product terms, and sign-off steps per tenant as plain data
-- for the per-company `company-playbook` MCP skill.

CREATE TABLE IF NOT EXISTS company_playbook (
  org_id VARCHAR(64) PRIMARY KEY,
  sales_targets VARCHAR(500) NOT NULL DEFAULT '',
  product_terms VARCHAR(500) NOT NULL DEFAULT '',
  sign_off_steps VARCHAR(500) NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by VARCHAR(128)
);

-- Enable and FORCE Row-Level Security so policies apply even to table owners
ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON company_playbook;
CREATE POLICY tenant_isolation_policy ON company_playbook
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Grant least-privilege DML to connector role and close TRUNCATE gap
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE company_playbook TO stockroom_app;
REVOKE TRUNCATE ON TABLE company_playbook FROM PUBLIC, stockroom_app, CURRENT_USER;
