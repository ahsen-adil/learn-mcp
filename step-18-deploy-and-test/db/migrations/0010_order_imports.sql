-- Migration 0010: Bulk order imports (step 12)
-- `imports` holds one row per bulk import started by bulk_import_orders.
-- `import_rows` is the per-row ledger the queue consumer writes. Its primary key
-- (org_id, import_id, row_number) is what makes the consumer idempotent: a retried
-- or duplicated queue message finds its rows already recorded and skips them.

CREATE TABLE IF NOT EXISTS imports (
  org_id VARCHAR(64) NOT NULL,
  import_id VARCHAR(64) NOT NULL,
  created_by VARCHAR(128) NOT NULL,
  source_name VARCHAR(128),
  status VARCHAR(32) NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused', 'failed')),
  total_rows INTEGER NOT NULL CHECK (total_rows >= 0),
  total_batches INTEGER NOT NULL CHECK (total_batches >= 0),
  rows_imported INTEGER NOT NULL DEFAULT 0 CHECK (rows_imported >= 0),
  rows_failed INTEGER NOT NULL DEFAULT 0 CHECK (rows_failed >= 0),
  status_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id)
);

CREATE INDEX IF NOT EXISTS idx_imports_org_creator ON imports (org_id, created_by, created_at DESC);

CREATE TABLE IF NOT EXISTS import_rows (
  org_id VARCHAR(64) NOT NULL,
  import_id VARCHAR(64) NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number > 0),
  order_id VARCHAR(64),
  status VARCHAR(16) NOT NULL CHECK (status IN ('imported', 'failed')),
  error_code VARCHAR(48),
  error_message VARCHAR(300),
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id, row_number),
  CONSTRAINT fk_import_rows_import FOREIGN KEY (org_id, import_id)
    REFERENCES imports (org_id, import_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_import_rows_failed ON import_rows (org_id, import_id) WHERE status = 'failed';

-- Forced row-level security, same policy as every other business table.
ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON imports;
CREATE POLICY tenant_isolation_policy ON imports
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation_policy ON import_rows;
CREATE POLICY tenant_isolation_policy ON import_rows
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE imports, import_rows TO stockroom_app;
REVOKE TRUNCATE ON TABLE imports, import_rows FROM PUBLIC, stockroom_app, CURRENT_USER;
