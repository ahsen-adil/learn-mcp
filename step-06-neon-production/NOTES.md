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

---

<!-- Sections below drafted by Claude from the code and tests; reread and rewrite in your own words. -->

## What I built

- **Production data tools:** `list_orders` pages with a cursor (newest first) so a large order history never floods the model's context, and `create_order` writes the order header and its lines in one transaction, so a failed line leaves no half-written order. The other tools (`describe_schema`, `answer_business_question`, `compare_designs`, `get_sales_summary`) are read-only.
- **Hyperdrive** sits between the Worker and Neon, connecting as `stockroom_app`, with query caching off so a cached result can never be served to another company.
- **Row-level security** is enabled and forced on every business table, with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`. One helper (`forTenant`) sets the company per transaction with `set_config(..., $1, true)`.

## Choices I made

- `stockroom_app` has `NOBYPASSRLS`, so even a query that forgets `WHERE org_id = …` sees only the current company's rows.
- Migration `0005` closes the remaining gaps: `TRUNCATE` is revoked and functions and views are restricted, because RLS doesn't cover them.

## The data matrix and the three planted bugs (`test/matrix.spec.ts`)

The matrix checks every business table and tool as two companies. To prove it catches real mistakes, three bugs were planted and each one was caught:

1. **A query with no `WHERE` clause:** leaks Company 2's orders when RLS is bypassed, and returns only the caller's rows when RLS is enforced.
2. **A policy without `WITH CHECK`:** a cross-company insert is rejected.
3. **A query outside `forTenant`:** fails closed with zero rows instead of reading data.

## Screenshots

- `claude.png`: paging through orders with the cursor, plus monthly revenue.
- `chatgpt.png`: creating order `ORD-2026-9003` and reading it back with `list_orders`.

## How to run it

```bash
cd step-06-neon-production
npm install
cp .dev.vars.example .dev.vars   # Neon and Better Auth values
npm run db:migrate && npm run db:seed
npm run dev
npm test                         # includes test/matrix.spec.ts
npm run deploy
```
