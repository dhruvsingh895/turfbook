BEGIN;

-- Stage 5: outbox worker recovery queries stale PROCESSING claims. ENQUEUED and
-- due PENDING rows already have partial indexes from 0001_init.sql.
CREATE INDEX IF NOT EXISTS outbox_stale_processing_idx
  ON outbox_messages (processing_started_at)
  WHERE status = 'PROCESSING';

COMMIT;
