-- 0001_init.sql
-- Initial PostgreSQL schema for the turf booking system (Stage 1 design).
-- Conventions:
--   * All timestamps are timestamptz (stored as UTC instants).
--   * All money is integer minor units (INR paise). No floating point, no NUMERIC money.
--   * Weekdays use JavaScript / PostgreSQL EXTRACT(DOW): 0 = Sunday ... 6 = Saturday.
--   * Opening hours and peak windows use minutes since local midnight: 0..1440.
--   * One booking covers exactly one configured slot for MVP (see docs/decisions.md).

BEGIN;

CREATE EXTENSION IF NOT EXISTS btree_gist;
CREATE EXTENSION IF NOT EXISTS citext;

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------

CREATE TYPE user_role AS ENUM ('PLAYER', 'OWNER', 'ADMIN');

CREATE TYPE owner_application_status AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

CREATE TYPE turf_status AS ENUM ('DRAFT', 'ACTIVE', 'INACTIVE');

CREATE TYPE reservation_kind AS ENUM ('BOOKING', 'OWNER_BLOCK');

CREATE TYPE reservation_status AS ENUM ('HELD', 'CONFIRMED', 'BLOCKED', 'EXPIRED', 'CANCELLED');

CREATE TYPE payment_status AS ENUM ('CREATED', 'PENDING', 'PAID', 'UNALLOCATED', 'CLOSED');

CREATE TYPE refund_status AS ENUM ('PENDING', 'PROCESSING', 'SUCCEEDED', 'FAILED');

CREATE TYPE refund_reason AS ENUM (
  'PLAYER_CANCELLED',
  'OWNER_CANCELLED',
  'LATE_PAYMENT',
  'DUPLICATE_PAYMENT',
  'ADMIN_ACTION'
);

CREATE TYPE waitlist_status AS ENUM ('WAITING', 'OFFERED', 'FULFILLED', 'EXPIRED', 'DECLINED', 'CANCELLED');

CREATE TYPE outbox_status AS ENUM ('PENDING', 'ENQUEUED', 'PROCESSING', 'SENT', 'FAILED', 'CANCELLED');

CREATE TYPE webhook_status AS ENUM ('RECEIVED', 'PROCESSING', 'PROCESSED', 'IGNORED', 'FAILED');

CREATE TYPE idempotency_status AS ENUM ('IN_PROGRESS', 'COMPLETED');

CREATE TYPE reconciliation_run_status AS ENUM ('RUNNING', 'COMPLETED', 'FAILED');

CREATE TYPE reconciliation_issue_status AS ENUM ('OPEN', 'RESOLVED', 'IGNORED');

CREATE TYPE reconciliation_issue_type AS ENUM (
  'MISSING_LOCAL_PAYMENT',
  'PAYMENT_STATUS_MISMATCH',
  'MISSING_LOCAL_REFUND',
  'REFUND_STATUS_MISMATCH',
  'STALE_PENDING',
  'AMOUNT_MISMATCH'
);

-- ---------------------------------------------------------------------------
-- Shared trigger helpers
-- ---------------------------------------------------------------------------

CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Users, sessions, owner applications
-- ---------------------------------------------------------------------------

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email citext NOT NULL UNIQUE,
  password_hash text NOT NULL,
  full_name text NOT NULL,
  phone text,
  role user_role NOT NULL DEFAULT 'PLAYER',
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_email_normalized CHECK (email::text = lower(email::text)),
  CONSTRAINT users_email_shape CHECK (email::text ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  CONSTRAINT users_full_name_length CHECK (char_length(btrim(full_name)) BETWEEN 2 AND 100),
  CONSTRAINT users_password_hash_present CHECK (char_length(password_hash) > 0)
);

CREATE TRIGGER users_set_updated_at
  BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Opaque session tokens. Only the SHA-256 hash of the cookie value is stored.
CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash bytea NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  ip_address inet,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX sessions_user_active_idx ON sessions (user_id) WHERE revoked_at IS NULL;
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

CREATE TABLE owner_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  business_name text NOT NULL,
  contact_phone text NOT NULL,
  note text,
  status owner_application_status NOT NULL DEFAULT 'PENDING',
  reviewed_by_user_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  reviewed_at timestamptz,
  rejection_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT owner_applications_business_name_length CHECK (char_length(btrim(business_name)) BETWEEN 2 AND 120),
  CONSTRAINT owner_applications_contact_phone_present CHECK (char_length(btrim(contact_phone)) > 0),
  CONSTRAINT owner_applications_review_shape CHECK (
    (status = 'PENDING' AND reviewed_by_user_id IS NULL AND reviewed_at IS NULL AND rejection_reason IS NULL)
    OR (status = 'APPROVED' AND reviewed_by_user_id IS NOT NULL AND reviewed_at IS NOT NULL AND rejection_reason IS NULL)
    OR (status = 'REJECTED' AND reviewed_by_user_id IS NOT NULL AND reviewed_at IS NOT NULL
        AND rejection_reason IS NOT NULL AND char_length(btrim(rejection_reason)) > 0)
  )
);

-- A user can have at most one open application, while rejected users may re-apply.
CREATE UNIQUE INDEX owner_applications_one_pending_per_user
  ON owner_applications (user_id) WHERE status = 'PENDING';
CREATE INDEX owner_applications_status_created_idx ON owner_applications (status, created_at);

CREATE TRIGGER owner_applications_set_updated_at
  BEFORE UPDATE ON owner_applications
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- Turfs, opening hours, peak prices
-- ---------------------------------------------------------------------------

CREATE TABLE turfs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  name text NOT NULL,
  description text,
  address text NOT NULL,
  city text NOT NULL,
  sports text[] NOT NULL,
  timezone text NOT NULL DEFAULT 'Asia/Kolkata',
  slot_minutes smallint NOT NULL DEFAULT 60,
  currency char(3) NOT NULL DEFAULT 'INR',
  -- Base price for ONE slot in non-peak hours, in minor units.
  base_price_minor integer NOT NULL,
  cancellation_cutoff_hours smallint NOT NULL DEFAULT 24,
  status turf_status NOT NULL DEFAULT 'DRAFT',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT turfs_name_length CHECK (char_length(btrim(name)) BETWEEN 2 AND 120),
  CONSTRAINT turfs_address_present CHECK (char_length(btrim(address)) > 0),
  CONSTRAINT turfs_city_present CHECK (char_length(btrim(city)) > 0),
  CONSTRAINT turfs_sports_present CHECK (cardinality(sports) > 0),
  CONSTRAINT turfs_sports_no_empty CHECK (array_position(sports, '') IS NULL),
  CONSTRAINT turfs_timezone_present CHECK (char_length(btrim(timezone)) > 0),
  CONSTRAINT turfs_slot_minutes_valid CHECK (slot_minutes BETWEEN 15 AND 240 AND slot_minutes % 15 = 0),
  CONSTRAINT turfs_currency_inr CHECK (currency = 'INR'),
  CONSTRAINT turfs_base_price_positive CHECK (base_price_minor > 0),
  CONSTRAINT turfs_cutoff_valid CHECK (cancellation_cutoff_hours BETWEEN 0 AND 168)
);

CREATE INDEX turfs_owner_idx ON turfs (owner_id);
CREATE INDEX turfs_browse_idx ON turfs (status, city);
CREATE INDEX turfs_sports_gin_idx ON turfs USING gin (sports);

CREATE TRIGGER turfs_set_updated_at
  BEFORE UPDATE ON turfs
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Weekly recurring opening windows in the turf's local timezone.
-- Multiple windows per weekday are allowed (e.g. 06:00-10:00 and 16:00-23:00),
-- but windows on the same weekday may not overlap.
CREATE TABLE turf_opening_hours (
  turf_id uuid NOT NULL REFERENCES turfs(id) ON DELETE CASCADE,
  weekday smallint NOT NULL,
  opens_at_minute smallint NOT NULL,
  closes_at_minute smallint NOT NULL,
  PRIMARY KEY (turf_id, weekday, opens_at_minute),
  CONSTRAINT turf_opening_hours_weekday_valid CHECK (weekday BETWEEN 0 AND 6),
  CONSTRAINT turf_opening_hours_minutes_valid CHECK (
    opens_at_minute BETWEEN 0 AND 1439
    AND closes_at_minute BETWEEN 1 AND 1440
    AND closes_at_minute > opens_at_minute
  ),
  CONSTRAINT turf_opening_hours_no_overlap EXCLUDE USING gist (
    turf_id WITH =,
    weekday WITH =,
    int4range(opens_at_minute, closes_at_minute, '[)') WITH &&
  )
);

-- Peak windows in local time. A slot is peak-priced when its START minute-of-day
-- falls inside [starts_at_minute, ends_at_minute) on that weekday.
CREATE TABLE turf_peak_prices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  turf_id uuid NOT NULL REFERENCES turfs(id) ON DELETE CASCADE,
  weekday smallint NOT NULL,
  starts_at_minute smallint NOT NULL,
  ends_at_minute smallint NOT NULL,
  price_minor integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT turf_peak_prices_weekday_valid CHECK (weekday BETWEEN 0 AND 6),
  CONSTRAINT turf_peak_prices_minutes_valid CHECK (
    starts_at_minute BETWEEN 0 AND 1439
    AND ends_at_minute BETWEEN 1 AND 1440
    AND ends_at_minute > starts_at_minute
  ),
  CONSTRAINT turf_peak_prices_price_positive CHECK (price_minor > 0),
  CONSTRAINT turf_peak_prices_no_overlap EXCLUDE USING gist (
    turf_id WITH =,
    weekday WITH =,
    int4range(starts_at_minute, ends_at_minute, '[)') WITH &&
  )
);

CREATE INDEX turf_peak_prices_turf_idx ON turf_peak_prices (turf_id, weekday);

-- ---------------------------------------------------------------------------
-- Reservations: holds, confirmed bookings, and owner blocks in ONE table
-- ---------------------------------------------------------------------------

-- A reservation is any claim on a time range for a turf.
--   kind = BOOKING:     player_id is set; status HELD/CONFIRMED/EXPIRED/CANCELLED.
--   kind = OWNER_BLOCK: player_id is null; status BLOCKED; amount_minor = 0.
--
-- The exclusion constraint is the final authority against double booking:
-- two rows for the same turf whose half-open ranges [start_at, end_at) overlap
-- cannot both be in an active state (HELD, CONFIRMED, BLOCKED).
CREATE TABLE reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  turf_id uuid NOT NULL REFERENCES turfs(id) ON DELETE RESTRICT,
  kind reservation_kind NOT NULL,
  status reservation_status NOT NULL,
  player_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_by_user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  hold_expires_at timestamptz,
  currency char(3) NOT NULL DEFAULT 'INR',
  amount_minor integer NOT NULL DEFAULT 0,
  price_breakdown jsonb NOT NULL DEFAULT '[]'::jsonb,
  block_note text,
  cancelled_at timestamptz,
  cancelled_by_user_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  cancellation_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reservations_time_valid CHECK (end_at > start_at),
  CONSTRAINT reservations_currency_inr CHECK (currency = 'INR'),
  CONSTRAINT reservations_price_breakdown_array CHECK (jsonb_typeof(price_breakdown) = 'array'),
  CONSTRAINT reservations_kind_shape CHECK (
    (
      kind = 'OWNER_BLOCK'
      AND status = 'BLOCKED'
      AND player_id IS NULL
      AND amount_minor = 0
      AND jsonb_array_length(price_breakdown) = 0
    )
    OR (
      kind = 'BOOKING'
      AND player_id IS NOT NULL
      AND status IN ('HELD', 'CONFIRMED', 'EXPIRED', 'CANCELLED')
      AND amount_minor > 0
    )
  ),
  CONSTRAINT reservations_hold_expiry_shape CHECK ((status = 'HELD') = (hold_expires_at IS NOT NULL)),
  CONSTRAINT reservations_cancel_shape CHECK (
    (
      status = 'CANCELLED'
      AND cancelled_at IS NOT NULL
      AND cancelled_by_user_id IS NOT NULL
      AND cancellation_reason IS NOT NULL
      AND char_length(btrim(cancellation_reason)) > 0
    )
    OR (
      status <> 'CANCELLED'
      AND cancelled_at IS NULL
      AND cancelled_by_user_id IS NULL
      AND cancellation_reason IS NULL
    )
  ),
  CONSTRAINT reservations_no_overlap EXCLUDE USING gist (
    turf_id WITH =,
    tstzrange(start_at, end_at, '[)') WITH &&
  ) WHERE (status IN ('HELD', 'CONFIRMED', 'BLOCKED'))
);

CREATE INDEX reservations_turf_start_idx ON reservations (turf_id, start_at);
CREATE INDEX reservations_player_start_idx
  ON reservations (player_id, start_at DESC) WHERE kind = 'BOOKING';
CREATE INDEX reservations_held_expiry_idx
  ON reservations (hold_expires_at) WHERE status = 'HELD';

CREATE TRIGGER reservations_set_updated_at
  BEFORE UPDATE ON reservations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Read helper: reservations that currently occupy a slot. Expired-but-unswept
-- HELD rows are intentionally excluded here, but still exist in the table and
-- must be expired inside the booking transaction before inserting a new hold.
CREATE VIEW active_reservations AS
SELECT
  id, turf_id, kind, status, player_id, created_by_user_id,
  start_at, end_at, hold_expires_at, currency, amount_minor, price_breakdown,
  created_at, updated_at
FROM reservations
WHERE status IN ('CONFIRMED', 'BLOCKED')
   OR (status = 'HELD' AND hold_expires_at > now());

-- ---------------------------------------------------------------------------
-- Waitlist
-- ---------------------------------------------------------------------------

CREATE TABLE waitlist_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  turf_id uuid NOT NULL REFERENCES turfs(id) ON DELETE CASCADE,
  player_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  status waitlist_status NOT NULL DEFAULT 'WAITING',
  offer_reservation_id uuid UNIQUE REFERENCES reservations(id) ON DELETE SET NULL,
  offered_at timestamptz,
  offer_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT waitlist_time_valid CHECK (end_at > start_at),
  CONSTRAINT waitlist_status_shape CHECK (
    (status = 'WAITING' AND offer_reservation_id IS NULL AND offered_at IS NULL AND offer_expires_at IS NULL)
    OR (status = 'OFFERED' AND offer_reservation_id IS NOT NULL AND offered_at IS NOT NULL AND offer_expires_at IS NOT NULL)
    OR status IN ('FULFILLED', 'EXPIRED', 'DECLINED', 'CANCELLED')
  )
);

-- One open (waiting or offered) entry per player per slot.
CREATE UNIQUE INDEX waitlist_one_open_per_player_slot
  ON waitlist_entries (turf_id, start_at, end_at, player_id)
  WHERE status IN ('WAITING', 'OFFERED');
-- FIFO matching for the next offer.
CREATE INDEX waitlist_match_idx
  ON waitlist_entries (turf_id, start_at, end_at, created_at, id)
  WHERE status = 'WAITING';
CREATE INDEX waitlist_player_idx ON waitlist_entries (player_id, created_at DESC);
CREATE INDEX waitlist_offer_expiry_idx
  ON waitlist_entries (offer_expires_at) WHERE status = 'OFFERED';

CREATE TRIGGER waitlist_entries_set_updated_at
  BEFORE UPDATE ON waitlist_entries
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- Payments and refunds
-- ---------------------------------------------------------------------------

-- One payment intent/order per reservation. The gateway order id is unique;
-- so is a captured gateway payment id, so one gateway payment can never be
-- applied to two reservations.
--   CREATED     local row exists; gateway order not confirmed saved yet
--   PENDING     gateway order exists, payment not captured yet
--   PAID        captured and applied to the confirmed reservation
--   UNALLOCATED captured but cannot be applied (late/duplicate/etc.) -> refund
--   CLOSED      reservation ended without any capture
CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reservation_id uuid NOT NULL UNIQUE REFERENCES reservations(id) ON DELETE RESTRICT,
  provider text NOT NULL DEFAULT 'razorpay',
  provider_order_id text UNIQUE,
  provider_payment_id text UNIQUE,
  amount_minor integer NOT NULL,
  currency char(3) NOT NULL DEFAULT 'INR',
  status payment_status NOT NULL DEFAULT 'CREATED',
  paid_at timestamptz,
  closed_at timestamptz,
  last_failure_code text,
  last_failure_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payments_provider_present CHECK (char_length(btrim(provider)) > 0),
  CONSTRAINT payments_amount_positive CHECK (amount_minor > 0),
  CONSTRAINT payments_currency_inr CHECK (currency = 'INR'),
  CONSTRAINT payments_status_shape CHECK (
    (status = 'CREATED' AND provider_order_id IS NULL AND provider_payment_id IS NULL
      AND paid_at IS NULL AND closed_at IS NULL)
    OR (status = 'PENDING' AND provider_order_id IS NOT NULL AND provider_payment_id IS NULL
      AND paid_at IS NULL AND closed_at IS NULL)
    OR (status = 'PAID' AND provider_order_id IS NOT NULL AND provider_payment_id IS NOT NULL
      AND paid_at IS NOT NULL AND closed_at IS NULL)
    OR (status = 'UNALLOCATED' AND provider_order_id IS NOT NULL AND provider_payment_id IS NOT NULL
      AND paid_at IS NOT NULL AND closed_at IS NULL)
    OR (status = 'CLOSED' AND provider_payment_id IS NULL AND paid_at IS NULL AND closed_at IS NOT NULL)
  )
);

CREATE INDEX payments_status_idx ON payments (status) WHERE status IN ('CREATED', 'PENDING');
CREATE INDEX payments_provider_order_idx ON payments (provider_order_id) WHERE provider_order_id IS NOT NULL;
-- provider_order_id and provider_payment_id already have unique indexes from UNIQUE constraints.

CREATE TRIGGER payments_set_updated_at
  BEFORE UPDATE ON payments
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Refunds are obligations against a captured payment. Amounts are in paise and
-- are validated against the payment total inside a transaction that locks the
-- payment row. idempotency_key is sent to the gateway (X-Refund-Idempotency).
CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
  amount_minor integer NOT NULL,
  currency char(3) NOT NULL DEFAULT 'INR',
  reason refund_reason NOT NULL,
  note text,
  status refund_status NOT NULL DEFAULT 'PENDING',
  idempotency_key text NOT NULL UNIQUE,
  provider_refund_id text UNIQUE,
  requested_by_user_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  processed_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT refunds_amount_positive CHECK (amount_minor > 0),
  CONSTRAINT refunds_currency_inr CHECK (currency = 'INR'),
  CONSTRAINT refunds_idempotency_key_length CHECK (char_length(idempotency_key) BETWEEN 10 AND 200),
  CONSTRAINT refunds_succeeded_shape CHECK (
    status <> 'SUCCEEDED'
    OR (provider_refund_id IS NOT NULL AND processed_at IS NOT NULL)
  ),
  CONSTRAINT refunds_failed_error_present CHECK (
    status <> 'FAILED' OR (last_error IS NOT NULL AND char_length(btrim(last_error)) > 0)
  )
);

CREATE INDEX refunds_payment_idx ON refunds (payment_id);
CREATE INDEX refunds_open_idx ON refunds (status, created_at)
  WHERE status IN ('PENDING', 'PROCESSING', 'FAILED');

CREATE TRIGGER refunds_set_updated_at
  BEFORE UPDATE ON refunds
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- Webhook inbox, outbox, idempotency, audit log
-- ---------------------------------------------------------------------------

-- Verified gateway webhook events. UNIQUE(provider, provider_event_id) makes
-- duplicate deliveries harmless; payload is stored for replay/debugging.
CREATE TABLE webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  provider_event_id text NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  status webhook_status NOT NULL DEFAULT 'RECEIVED',
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  CONSTRAINT webhook_events_provider_present CHECK (char_length(btrim(provider)) > 0),
  CONSTRAINT webhook_events_event_id_present CHECK (char_length(btrim(provider_event_id)) > 0),
  CONSTRAINT webhook_events_event_type_present CHECK (char_length(btrim(event_type)) > 0),
  CONSTRAINT webhook_events_provider_event_unique UNIQUE (provider, provider_event_id)
);

CREATE INDEX webhook_events_retry_idx ON webhook_events (status, received_at)
  WHERE status IN ('RECEIVED', 'PROCESSING', 'FAILED');

-- Transactional outbox for emails. Rows are written in the same DB transaction
-- as the business change; a dispatcher enqueues due rows into BullMQ.
CREATE TABLE outbox_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  topic text NOT NULL,
  recipient_email citext NOT NULL,
  payload jsonb NOT NULL,
  dedupe_key text NOT NULL UNIQUE,
  scheduled_for timestamptz NOT NULL DEFAULT now(),
  status outbox_status NOT NULL DEFAULT 'PENDING',
  attempts integer NOT NULL DEFAULT 0,
  enqueued_at timestamptz,
  processing_started_at timestamptz,
  sent_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outbox_topic_present CHECK (char_length(btrim(topic)) > 0),
  CONSTRAINT outbox_dedupe_key_present CHECK (char_length(btrim(dedupe_key)) > 0)
);

CREATE INDEX outbox_due_idx ON outbox_messages (scheduled_for) WHERE status = 'PENDING';
CREATE INDEX outbox_stale_enqueued_idx ON outbox_messages (enqueued_at)
  WHERE status = 'ENQUEUED';

CREATE TRIGGER outbox_messages_set_updated_at
  BEFORE UPDATE ON outbox_messages
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Generic idempotency records for unsafe endpoints that take an Idempotency-Key.
-- The row is inserted and completed in the SAME transaction as the business work.
CREATE TABLE idempotency_keys (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope text NOT NULL,
  key text NOT NULL,
  request_hash text NOT NULL,
  status idempotency_status NOT NULL DEFAULT 'IN_PROGRESS',
  response_status integer,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
  PRIMARY KEY (user_id, scope, key),
  CONSTRAINT idempotency_key_length CHECK (char_length(key) BETWEEN 8 AND 255),
  CONSTRAINT idempotency_scope_present CHECK (char_length(btrim(scope)) > 0),
  CONSTRAINT idempotency_completed_shape CHECK (
    (status = 'COMPLETED' AND response_status IS NOT NULL AND response_body IS NOT NULL AND completed_at IS NOT NULL)
    OR (status = 'IN_PROGRESS' AND response_status IS NULL AND response_body IS NULL AND completed_at IS NULL)
  )
);

CREATE INDEX idempotency_expires_idx ON idempotency_keys (expires_at);

-- Append-only audit trail. Actor role is snapshotted; no UPDATE or DELETE.
CREATE TABLE audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_user_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  actor_role user_role,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip_address inet,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT audit_action_present CHECK (char_length(btrim(action)) > 0),
  CONSTRAINT audit_entity_type_present CHECK (char_length(btrim(entity_type)) > 0)
);

CREATE INDEX audit_logs_created_idx ON audit_logs (created_at DESC, id DESC);
CREATE INDEX audit_logs_actor_idx ON audit_logs (actor_user_id, created_at DESC);
CREATE INDEX audit_logs_entity_idx ON audit_logs (entity_type, entity_id, created_at DESC);
CREATE INDEX audit_logs_action_idx ON audit_logs (action, created_at DESC);

CREATE FUNCTION prevent_audit_log_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER audit_logs_no_update_delete
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_mutation();

-- ---------------------------------------------------------------------------
-- Gateway reconciliation
-- ---------------------------------------------------------------------------

CREATE TABLE reconciliation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  status reconciliation_run_status NOT NULL DEFAULT 'RUNNING',
  window_start timestamptz NOT NULL,
  window_end timestamptz NOT NULL,
  payments_checked integer NOT NULL DEFAULT 0,
  refunds_checked integer NOT NULL DEFAULT 0,
  issues_found integer NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  error_message text,
  CONSTRAINT reconciliation_runs_window_valid CHECK (window_end > window_start),
  CONSTRAINT reconciliation_runs_counts_nonnegative CHECK (
    payments_checked >= 0 AND refunds_checked >= 0 AND issues_found >= 0
  ),
  CONSTRAINT reconciliation_runs_finish_shape CHECK (
    (status = 'RUNNING' AND finished_at IS NULL)
    OR (status IN ('COMPLETED', 'FAILED') AND finished_at IS NOT NULL)
  )
);

CREATE INDEX reconciliation_runs_started_idx ON reconciliation_runs (started_at DESC);

-- One OPEN issue per (type, provider_ref); later runs update the open issue
-- instead of creating duplicates.
CREATE TABLE reconciliation_issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL REFERENCES reconciliation_runs(id) ON DELETE CASCADE,
  type reconciliation_issue_type NOT NULL,
  provider_ref text NOT NULL,
  payment_id uuid REFERENCES payments(id) ON DELETE SET NULL,
  refund_id uuid REFERENCES refunds(id) ON DELETE SET NULL,
  status reconciliation_issue_status NOT NULL DEFAULT 'OPEN',
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  resolved_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reconciliation_issues_provider_ref_present CHECK (char_length(btrim(provider_ref)) > 0),
  CONSTRAINT reconciliation_issues_resolution_shape CHECK (
    (status = 'OPEN' AND resolved_at IS NULL AND resolved_by_user_id IS NULL)
    OR (status IN ('RESOLVED', 'IGNORED') AND resolved_at IS NOT NULL)
  )
);

CREATE INDEX reconciliation_issues_run_idx ON reconciliation_issues (run_id);
CREATE INDEX reconciliation_issues_open_idx ON reconciliation_issues (status, created_at DESC);
CREATE UNIQUE INDEX reconciliation_issues_one_open_per_ref
  ON reconciliation_issues (type, provider_ref) WHERE status = 'OPEN';

CREATE TRIGGER reconciliation_issues_set_updated_at
  BEFORE UPDATE ON reconciliation_issues
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMIT;
