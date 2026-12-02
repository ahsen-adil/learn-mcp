-- Migration 0004: Connector Role without BYPASSRLS
-- Creates a least-privilege connector role 'stockroom_app' that has NOBYPASSRLS,
-- ensuring Postgres row-level security is strictly enforced at all times.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOBYPASSRLS;
  END IF;
END
$$;

-- Grant standard DML rights to connector role
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public, staging TO stockroom_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public, staging TO stockroom_app;

-- Grant connector role to current owner so SET LOCAL ROLE stockroom_app can be used
GRANT stockroom_app TO CURRENT_USER;

-- Ensure future tables grant rights to stockroom_app
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO stockroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO stockroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE ON SEQUENCES TO stockroom_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging GRANT USAGE ON SEQUENCES TO stockroom_app;
