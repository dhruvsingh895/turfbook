BEGIN;

-- Issues can be opened by webhooks, the refund worker, or an admin retry flow,
-- not only by a reconciliation run. Keep the optional link to the run that
-- detected or refreshed the issue.
ALTER TABLE reconciliation_issues ALTER COLUMN run_id DROP NOT NULL;

-- Optional note recorded by an admin when resolving or ignoring an issue.
ALTER TABLE reconciliation_issues ADD COLUMN resolution_note text;

-- A refund execution that fails is tracked as its own issue type instead of
-- being disguised as a status mismatch.
ALTER TYPE reconciliation_issue_type ADD VALUE IF NOT EXISTS 'REFUND_FAILED';

COMMIT;
