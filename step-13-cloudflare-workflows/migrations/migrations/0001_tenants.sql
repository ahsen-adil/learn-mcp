-- Migration: 0001_tenants.sql
-- Tenant isolation registry in Cloudflare D1.
-- Maps each company (org_id) to its isolation tier ('shared' vs 'enterprise'/'dedicated')
-- and the Cloudflare Hyperdrive binding name serving its Neon database.

CREATE TABLE IF NOT EXISTS "tenants" (
  "org_id" TEXT NOT NULL PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier" TEXT NOT NULL DEFAULT 'shared' CHECK ("tier" IN ('shared', 'dedicated', 'enterprise')),
  "database_binding_name" TEXT NOT NULL DEFAULT 'HYPERDRIVE',
  "created_at" TEXT NOT NULL DEFAULT (datetime('now')),
  "updated_at" TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS "tenants_tier_idx" ON "tenants" ("tier");

-- Backfill existing organizations onto the shared tier unless explicitly registered otherwise
INSERT OR IGNORE INTO "tenants" ("org_id", "tier", "database_binding_name")
SELECT "id",
  CASE
    WHEN json_valid("metadata") AND json_extract("metadata", '$.tier') IN ('dedicated', 'enterprise') THEN 'enterprise'
    ELSE 'shared'
  END,
  CASE
    WHEN json_valid("metadata") AND json_extract("metadata", '$.tier') IN ('dedicated', 'enterprise') THEN 'HYPERDRIVE_ENTERPRISE'
    ELSE 'HYPERDRIVE'
  END
FROM "organization";
