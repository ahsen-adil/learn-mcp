-- Migration 0013: Business events (step 15, MCP Events extension)
-- Additive only, so steps 12 to 14 (which share this Neon branch) keep working.
--
-- `events` is each company's event log. The queue consumer writes one row per event;
-- events/poll, events/stream and the list_recent_events fallback tool read it.
--
-- - (org_id, event_id) is the primary key. Event IDs are deterministic (derived from the
--   order ID, or from the month and threshold), so a redelivered queue message inserts
--   nothing new: that is how a duplicate delivery is ignored.
-- - seq is a per-company counter (1, 2, 3 ... inside each company), not a global
--   sequence, so a cursor never reveals how busy other companies are.
-- - data is the small payload sent to clients: IDs, totals and a customer name, never
--   emails, cities or other personal data.

CREATE TABLE IF NOT EXISTS events (
  org_id VARCHAR(64) NOT NULL,
  event_id VARCHAR(96) NOT NULL,
  seq BIGINT NOT NULL CHECK (seq > 0),
  name VARCHAR(64) NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  data JSONB NOT NULL,
  actor_user_id VARCHAR(128),
  request_id VARCHAR(64),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, event_id),
  CONSTRAINT events_org_seq_unique UNIQUE (org_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_events_org_name_seq ON events (org_id, name, seq);
CREATE INDEX IF NOT EXISTS idx_events_org_time ON events (org_id, occurred_at);

-- Forced row-level security, same policy as every other business table.
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_policy ON events;
CREATE POLICY tenant_isolation_policy ON events
  FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The event log is append-only for the app: no UPDATE or DELETE.
GRANT SELECT, INSERT ON TABLE events TO stockroom_app;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE events FROM PUBLIC, stockroom_app;
