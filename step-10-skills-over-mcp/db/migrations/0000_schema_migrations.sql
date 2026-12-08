-- Migration 0000: Schema migrations and audit log tracking tables
-- Explains tables, rows, primary keys and foreign keys

-- Table 1: Master migration registry
CREATE TABLE IF NOT EXISTS schema_migrations (
  id SERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL UNIQUE,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Table 2: Migration execution log (demonstrating Foreign Key relation to schema_migrations)
CREATE TABLE IF NOT EXISTS schema_migration_logs (
  log_id SERIAL PRIMARY KEY,
  migration_id INTEGER NOT NULL REFERENCES schema_migrations(id) ON DELETE CASCADE,
  executed_by VARCHAR(100) DEFAULT CURRENT_USER,
  duration_ms INTEGER,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
