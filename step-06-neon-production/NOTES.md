# Step 06: Production Data Tools on Neon

Live MCP URL: `https://learn-mcp-step-06.learn-mcp-ahsen.workers.dev/mcp`

## Deployment & Configuration Summary

- **Production Branch**: `step-06` on Neon (`calm-poetry-02640881`), endpoint `ep-crimson-surf-be2plnsx`
- **Development Branch**: `step-06-dev` on Neon, endpoint `ep-rough-flower-beve2df9`
- **Hyperdrive Config**: ID `4ba8824022a6479e9be599d0750a9a18` (`learn-mcp-step-06-hyperdrive`)
  - Target Host: `ep-crimson-surf-be2plnsx.c-9.us-east-2.aws.neon.tech`
  - User: `stockroom_app` (least-privilege connector role with `NOBYPASSRLS`)
  - Query Caching: Disabled (`caching.disabled: true`) to avoid cross-tenant caching leaks
- **Database Migrations Applied**:
  1. `0000_schema_migrations.sql`: Master migration tracking tables
  2. `0001_staging_flat_sales.sql`: Unnormalized staging table for comparison
  3. `0002_normalized_sales.sql`: 3NF relational sales schema
  4. `0003_row_level_security.sql`: ENABLE & FORCE RLS with tenant policies
  5. `0004_connector_role.sql`: `stockroom_app` role with NOBYPASSRLS
  6. `0005_close_19_10_gaps.sql`: Revoked TRUNCATE, restricted functions/views

## Test Results

- All 61 automated tests pass (`test/index.spec.ts` and `test/matrix.spec.ts`).
- Data matrix validates physical row isolation across all 6 business tables and 6 MCP tools.
