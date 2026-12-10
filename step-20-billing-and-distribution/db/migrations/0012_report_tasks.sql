-- Migration 0012: Sales reports as MCP tasks (step 14)
-- Additive only, so step 13 (which shares this table on the same branch) keeps working:
-- - a report can now cover any range of whole months (period_from .. period_to, the
--   end exclusive), not just one calendar year;
-- - two new statuses: 'awaiting_confirmation' (the task is input_required: a report
--   longer than 12 months waits for its starter to confirm) and 'cancelled' (the task
--   was cancelled and its Workflow run terminated);
-- - confirmation_key is the inputRequests key the client must answer with tasks/update,
--   and confirmation_message is the text of that elicitation form.

ALTER TABLE sales_reports ADD COLUMN IF NOT EXISTS period_from DATE;
ALTER TABLE sales_reports ADD COLUMN IF NOT EXISTS period_to DATE;
ALTER TABLE sales_reports ADD COLUMN IF NOT EXISTS estimated_orders INTEGER CHECK (estimated_orders IS NULL OR estimated_orders >= 0);
ALTER TABLE sales_reports ADD COLUMN IF NOT EXISTS confirmation_key VARCHAR(64);
ALTER TABLE sales_reports ADD COLUMN IF NOT EXISTS confirmation_message TEXT;
ALTER TABLE sales_reports ADD COLUMN IF NOT EXISTS cancelled_by VARCHAR(128);

ALTER TABLE sales_reports DROP CONSTRAINT IF EXISTS sales_reports_status_check;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN ('queued', 'running', 'awaiting_confirmation', 'awaiting_approval', 'published', 'rejected', 'refused', 'expired', 'failed', 'cancelled'));

ALTER TABLE sales_reports DROP CONSTRAINT IF EXISTS sales_reports_period_check;
ALTER TABLE sales_reports ADD CONSTRAINT sales_reports_period_check
  CHECK (period_from IS NULL OR period_to IS NULL OR period_from < period_to);
