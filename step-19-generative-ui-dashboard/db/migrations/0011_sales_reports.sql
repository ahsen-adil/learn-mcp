-- Migration 0011: Year-end sales reports (step 13)
-- One row per run of the generate_sales_report Workflow. The row's report_id is the
-- Workflow instance ID, so the tools can find the instance from the row and the
-- Workflow can find the row from its instance. The row is the business record
-- (summary, approval, publication); the Workflow only orchestrates the steps.

CREATE TABLE IF NOT EXISTS sales_reports (
  org_id VARCHAR(64) NOT NULL,
  report_id VARCHAR(64) NOT NULL,
  created_by VARCHAR(128) NOT NULL,
  request_id VARCHAR(64) NOT NULL,
  report_year INTEGER NOT NULL CHECK (report_year BETWEEN 2000 AND 2100),
  status VARCHAR(32) NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'awaiting_approval', 'published', 'rejected', 'refused', 'expired', 'failed')),
  current_step VARCHAR(64) NOT NULL DEFAULT 'queued',
  pages_read INTEGER NOT NULL DEFAULT 0 CHECK (pages_read >= 0),
  orders_read INTEGER NOT NULL DEFAULT 0 CHECK (orders_read >= 0),
  summary JSONB,
  decided_by VARCHAR(128),
  decided_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  status_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, report_id)
);

CREATE INDEX IF NOT EXISTS idx_sales_reports_org_created ON sales_reports (org_id, created_at DESC);

-- Forced row-level security, same policy as every other business table.
ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON sales_reports;
CREATE POLICY tenant_isolation_policy ON sales_reports
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON TABLE sales_reports TO stockroom_app;
REVOKE TRUNCATE, DELETE ON TABLE sales_reports FROM PUBLIC, stockroom_app;
