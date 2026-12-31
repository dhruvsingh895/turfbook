-- 0001_constraints_test.sql
-- Self-contained schema verification for Stage 1.
-- Runs inside a transaction and ROLLS BACK, so it never leaves data behind.
-- Usage:
--   Get-Content -Raw db/tests/0001_constraints_test.sql |
--     docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U turf -d turf_booking -f -

\set ON_ERROR_STOP on

BEGIN;

-- ---------------------------------------------------------------------------
-- Seed rows used by the checks below
-- ---------------------------------------------------------------------------

INSERT INTO users (id, email, password_hash, full_name, role) VALUES
  ('10000000-0000-4000-8000-000000000001', 'owner@example.test',   'test-hash-not-real', 'Test Owner',   'OWNER'),
  ('10000000-0000-4000-8000-000000000002', 'player1@example.test', 'test-hash-not-real', 'Player One',   'PLAYER'),
  ('10000000-0000-4000-8000-000000000003', 'player2@example.test', 'test-hash-not-real', 'Player Two',   'PLAYER'),
  ('10000000-0000-4000-8000-000000000004', 'admin@example.test',   'test-hash-not-real', 'Admin User',   'ADMIN');

INSERT INTO turfs (
  id, owner_id, name, address, city, sports, timezone, slot_minutes,
  base_price_minor, status
) VALUES
  (
    '20000000-0000-4000-8000-000000000001',
    '10000000-0000-4000-8000-000000000001',
    'Green Field Turf', '1 Test Road', 'Pune', ARRAY['football', 'cricket'],
    'Asia/Kolkata', 60, 100000, 'ACTIVE'
  ),
  (
    '20000000-0000-4000-8000-000000000002',
    '10000000-0000-4000-8000-000000000001',
    'Second Turf', '2 Test Road', 'Pune', ARRAY['badminton'],
    'Asia/Kolkata', 60, 80000, 'ACTIVE'
  );

-- Emails must be stored lower-case.
DO $$
BEGIN
  BEGIN
    INSERT INTO users (email, password_hash, full_name)
    VALUES ('MixedCase@Example.test', 'test-hash-not-real', 'Mixed Case');
    RAISE EXCEPTION 'Expected users_email_normalized to reject mixed-case email';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END;
$$;

-- One pending owner application per user; rejected users can re-apply later.
INSERT INTO owner_applications (user_id, business_name, contact_phone)
VALUES ('10000000-0000-4000-8000-000000000002', 'Player One Sports', '+91 90000 00001');

DO $$
BEGIN
  BEGIN
    INSERT INTO owner_applications (user_id, business_name, contact_phone)
    VALUES ('10000000-0000-4000-8000-000000000002', 'Second Pending App', '+91 90000 00002');
    RAISE EXCEPTION 'Expected only one pending owner application per user';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO owner_applications (
      user_id, business_name, contact_phone, status, reviewed_by_user_id, reviewed_at
    ) VALUES (
      '10000000-0000-4000-8000-000000000003', 'No Reviewer', '+91 90000 00003',
      'APPROVED', NULL, now()
    );
    RAISE EXCEPTION 'Expected owner application review shape check';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END;
$$;

-- ---------------------------------------------------------------------------
-- Opening hours and peak prices
-- ---------------------------------------------------------------------------

-- Monday (weekday 1): 06:00-10:00 and 16:00-23:00 local time.
INSERT INTO turf_opening_hours (turf_id, weekday, opens_at_minute, closes_at_minute) VALUES
  ('20000000-0000-4000-8000-000000000001', 1, 360, 600),
  ('20000000-0000-4000-8000-000000000001', 1, 960, 1380);

-- Adjacent window is allowed.
INSERT INTO turf_opening_hours (turf_id, weekday, opens_at_minute, closes_at_minute)
VALUES ('20000000-0000-4000-8000-000000000001', 1, 600, 720);

DO $$
BEGIN
  BEGIN
    INSERT INTO turf_opening_hours (turf_id, weekday, opens_at_minute, closes_at_minute)
    VALUES ('20000000-0000-4000-8000-000000000001', 1, 540, 660);
    RAISE EXCEPTION 'Expected overlapping opening hours to be rejected';
  EXCEPTION WHEN exclusion_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO turf_opening_hours (turf_id, weekday, opens_at_minute, closes_at_minute)
    VALUES ('20000000-0000-4000-8000-000000000001', 1, 1320, 1410);
    RAISE EXCEPTION 'Expected opening hours overlapping the evening window to be rejected';
  EXCEPTION WHEN exclusion_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO turf_opening_hours (turf_id, weekday, opens_at_minute, closes_at_minute)
    VALUES ('20000000-0000-4000-8000-000000000001', 1, 600, 600);
    RAISE EXCEPTION 'Expected empty/invalid opening window to be rejected';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END;
$$;

-- Monday peak window: 18:00-22:00.
INSERT INTO turf_peak_prices (turf_id, weekday, starts_at_minute, ends_at_minute, price_minor)
VALUES ('20000000-0000-4000-8000-000000000001', 1, 1080, 1320, 150000);

-- Adjacent peak window is allowed.
INSERT INTO turf_peak_prices (turf_id, weekday, starts_at_minute, ends_at_minute, price_minor)
VALUES ('20000000-0000-4000-8000-000000000001', 1, 1320, 1410, 120000);

DO $$
BEGIN
  BEGIN
    INSERT INTO turf_peak_prices (turf_id, weekday, starts_at_minute, ends_at_minute, price_minor)
    VALUES ('20000000-0000-4000-8000-000000000001', 1, 1260, 1380, 130000);
    RAISE EXCEPTION 'Expected overlapping peak prices to be rejected';
  EXCEPTION WHEN exclusion_violation THEN
    NULL;
  END;

  BEGIN
    INSERT INTO turf_peak_prices (turf_id, weekday, starts_at_minute, ends_at_minute, price_minor)
    VALUES ('20000000-0000-4000-8000-000000000001', 2, 1080, 1320, 0);
    RAISE EXCEPTION 'Expected non-positive peak price to be rejected';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END;
$$;

-- ---------------------------------------------------------------------------
-- Reservations: overlap protection, adjacency, owner blocks, holds, shape
-- ---------------------------------------------------------------------------

-- Booking 1: Turf 1, 2030-01-07 04:30-05:30 UTC, confirmed.
INSERT INTO reservations (
  id, turf_id, kind, status, player_id, created_by_user_id,
  start_at, end_at, amount_minor, price_breakdown
) VALUES (
  '30000000-0000-4000-8000-000000000001',
  '20000000-0000-4000-8000-000000000001',
  'BOOKING', 'CONFIRMED',
  '10000000-0000-4000-8000-000000000002',
  '10000000-0000-4000-8000-000000000002',
  '2030-01-07 04:30:00+00', '2030-01-07 05:30:00+00',
  100000, '[{"peak": false, "priceMinor": 100000}]'::jsonb
);

-- Booking 2: adjacent slot 05:30-06:30 UTC on Turf 1 must be allowed.
INSERT INTO reservations (
  id, turf_id, kind, status, player_id, created_by_user_id,
  start_at, end_at, amount_minor, price_breakdown
) VALUES (
  '30000000-0000-4000-8000-000000000002',
  '20000000-0000-4000-8000-000000000001',
  'BOOKING', 'CONFIRMED',
  '10000000-0000-4000-8000-000000000002',
  '10000000-0000-4000-8000-000000000002',
  '2030-01-07 05:30:00+00', '2030-01-07 06:30:00+00',
  100000, '[{"peak": false, "priceMinor": 100000}]'::jsonb
);

-- Booking 3: same time as Booking 1 on a DIFFERENT turf is allowed.
INSERT INTO reservations (
  id, turf_id, kind, status, player_id, created_by_user_id,
  start_at, end_at, amount_minor, price_breakdown
) VALUES (
  '30000000-0000-4000-8000-000000000003',
  '20000000-0000-4000-8000-000000000002',
  'BOOKING', 'CONFIRMED',
  '10000000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000003',
  '2030-01-07 04:30:00+00', '2030-01-07 05:30:00+00',
  80000, '[{"peak": false, "priceMinor": 80000}]'::jsonb
);

DO $$
BEGIN
  -- Overlapping HELD must fail against a CONFIRMED booking.
  BEGIN
    INSERT INTO reservations (
      turf_id, kind, status, player_id, created_by_user_id,
      start_at, end_at, hold_expires_at, amount_minor
    ) VALUES (
      '20000000-0000-4000-8000-000000000001', 'BOOKING', 'HELD',
      '10000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000003',
      '2030-01-07 05:00:00+00', '2030-01-07 06:00:00+00', now() + interval '10 minutes', 100000
    );
    RAISE EXCEPTION 'Expected overlapping HELD to be rejected';
  EXCEPTION WHEN exclusion_violation THEN
    NULL;
  END;

  -- Overlapping OWNER_BLOCK must fail against a CONFIRMED booking.
  BEGIN
    INSERT INTO reservations (
      turf_id, kind, status, created_by_user_id, start_at, end_at, block_note
    ) VALUES (
      '20000000-0000-4000-8000-000000000001', 'OWNER_BLOCK', 'BLOCKED',
      '10000000-0000-4000-8000-000000000001',
      '2030-01-07 04:00:00+00', '2030-01-07 06:00:00+00', 'Maintenance'
    );
    RAISE EXCEPTION 'Expected overlapping owner block to be rejected';
  EXCEPTION WHEN exclusion_violation THEN
    NULL;
  END;

  -- A HELD row without hold_expires_at is invalid.
  BEGIN
    INSERT INTO reservations (
      turf_id, kind, status, player_id, created_by_user_id, start_at, end_at, amount_minor
    ) VALUES (
      '20000000-0000-4000-8000-000000000001', 'BOOKING', 'HELD',
      '10000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000003',
      '2030-01-07 09:00:00+00', '2030-01-07 10:00:00+00', 100000
    );
    RAISE EXCEPTION 'Expected HELD without hold_expires_at to be rejected';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- CONFIRMED must not carry hold_expires_at.
  BEGIN
    INSERT INTO reservations (
      turf_id, kind, status, player_id, created_by_user_id, start_at, end_at,
      hold_expires_at, amount_minor
    ) VALUES (
      '20000000-0000-4000-8000-000000000001', 'BOOKING', 'CONFIRMED',
      '10000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000003',
      '2030-01-07 09:00:00+00', '2030-01-07 10:00:00+00', now() + interval '10 minutes', 100000
    );
    RAISE EXCEPTION 'Expected CONFIRMED with hold_expires_at to be rejected';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- Owner blocks must have zero amount, no player, and no hold expiry.
  BEGIN
    INSERT INTO reservations (
      turf_id, kind, status, player_id, created_by_user_id, start_at, end_at, amount_minor
    ) VALUES (
      '20000000-0000-4000-8000-000000000001', 'OWNER_BLOCK', 'BLOCKED',
      '10000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001',
      '2030-01-07 12:00:00+00', '2030-01-07 13:00:00+00', 0
    );
    RAISE EXCEPTION 'Expected owner block with player_id to be rejected';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- CANCELLED requires cancellation metadata.
  BEGIN
    INSERT INTO reservations (
      turf_id, kind, status, player_id, created_by_user_id, start_at, end_at, amount_minor
    ) VALUES (
      '20000000-0000-4000-8000-000000000001', 'BOOKING', 'CANCELLED',
      '10000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000003',
      '2030-01-07 09:00:00+00', '2030-01-07 10:00:00+00', 100000
    );
    RAISE EXCEPTION 'Expected CANCELLED without cancellation metadata to be rejected';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END;
$$;

-- A valid owner block on a free range.
INSERT INTO reservations (
  id, turf_id, kind, status, created_by_user_id, start_at, end_at, block_note
) VALUES (
  '30000000-0000-4000-8000-000000000006',
  '20000000-0000-4000-8000-000000000001',
  'OWNER_BLOCK', 'BLOCKED',
  '10000000-0000-4000-8000-000000000001',
  '2030-01-07 12:00:00+00', '2030-01-07 13:00:00+00', 'Maintenance'
);

DO $$
BEGIN
  -- A booking overlapping a valid owner block must fail.
  BEGIN
    INSERT INTO reservations (
      turf_id, kind, status, player_id, created_by_user_id, start_at, end_at, amount_minor
    ) VALUES (
      '20000000-0000-4000-8000-000000000001', 'BOOKING', 'CONFIRMED',
      '10000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000003',
      '2030-01-07 12:30:00+00', '2030-01-07 13:30:00+00', 100000
    );
    RAISE EXCEPTION 'Expected booking overlapping owner block to be rejected';
  EXCEPTION WHEN exclusion_violation THEN
    NULL;
  END;
END;
$$;

-- ---------------------------------------------------------------------------
-- Hold lifecycle: expired-but-unswept holds still block until marked EXPIRED
-- ---------------------------------------------------------------------------

INSERT INTO reservations (
  id, turf_id, kind, status, player_id, created_by_user_id,
  start_at, end_at, hold_expires_at, amount_minor
) VALUES (
  '30000000-0000-4000-8000-000000000004',
  '20000000-0000-4000-8000-000000000001',
  'BOOKING', 'HELD',
  '10000000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000003',
  '2030-01-07 07:30:00+00', '2030-01-07 08:30:00+00',
  now() - interval '1 minute', 100000
);

DO $$
BEGIN
  BEGIN
    INSERT INTO reservations (
      turf_id, kind, status, player_id, created_by_user_id,
      start_at, end_at, hold_expires_at, amount_minor
    ) VALUES (
      '20000000-0000-4000-8000-000000000001', 'BOOKING', 'HELD',
      '10000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000002',
      '2030-01-07 07:30:00+00', '2030-01-07 08:30:00+00',
      now() + interval '10 minutes', 100000
    );
    RAISE EXCEPTION 'Expected expired-but-unswept HELD row to still block the slot';
  EXCEPTION WHEN exclusion_violation THEN
    NULL;
  END;
END;
$$;

-- Booking transaction marks the expired hold EXPIRED, then the slot is free.
UPDATE reservations
SET status = 'EXPIRED', hold_expires_at = NULL
WHERE id = '30000000-0000-4000-8000-000000000004';

INSERT INTO reservations (
  id, turf_id, kind, status, player_id, created_by_user_id,
  start_at, end_at, hold_expires_at, amount_minor
) VALUES (
  '30000000-0000-4000-8000-000000000005',
  '20000000-0000-4000-8000-000000000001',
  'BOOKING', 'HELD',
  '10000000-0000-4000-8000-000000000002',
  '10000000-0000-4000-8000-000000000002',
  '2030-01-07 07:30:00+00', '2030-01-07 08:30:00+00',
  now() + interval '10 minutes', 100000
);

-- Cancelling the hold releases the slot for a different player.
UPDATE reservations
SET status = 'CANCELLED', hold_expires_at = NULL, cancelled_at = now(),
    cancelled_by_user_id = '10000000-0000-4000-8000-000000000002',
    cancellation_reason = 'Test cancellation'
WHERE id = '30000000-0000-4000-8000-000000000005';

INSERT INTO reservations (
  id, turf_id, kind, status, player_id, created_by_user_id,
  start_at, end_at, amount_minor, price_breakdown
) VALUES (
  '30000000-0000-4000-8000-000000000007',
  '20000000-0000-4000-8000-000000000001',
  'BOOKING', 'CONFIRMED',
  '10000000-0000-4000-8000-000000000003',
  '10000000-0000-4000-8000-000000000003',
  '2030-01-07 07:30:00+00', '2030-01-07 08:30:00+00',
  100000, '[{"peak": false, "priceMinor": 100000}]'::jsonb
);

-- ---------------------------------------------------------------------------
-- Payments and refunds
-- ---------------------------------------------------------------------------

-- Payment intent for Booking 1. (One payment per reservation, one order id each.)
INSERT INTO payments (id, reservation_id, provider_order_id, amount_minor, status)
VALUES (
  '40000000-0000-4000-8000-000000000001',
  '30000000-0000-4000-8000-000000000001',
  'order_test_1', 100000, 'PENDING'
);

DO $$
BEGIN
  -- A second payment for the same reservation is rejected.
  BEGIN
    INSERT INTO payments (reservation_id, provider_order_id, amount_minor, status)
    VALUES (
      '30000000-0000-4000-8000-000000000001', 'order_test_other', 100000, 'PENDING'
    );
    RAISE EXCEPTION 'Expected one payment row per reservation';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- A gateway order id cannot be attached to two reservations.
  BEGIN
    INSERT INTO payments (reservation_id, provider_order_id, amount_minor, status)
    VALUES (
      '30000000-0000-4000-8000-000000000007', 'order_test_1', 100000, 'PENDING'
    );
    RAISE EXCEPTION 'Expected duplicate provider_order_id to be rejected';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- PENDING must not have a provider payment id yet.
  BEGIN
    INSERT INTO payments (
      reservation_id, provider_order_id, provider_payment_id, amount_minor, status
    ) VALUES (
      '30000000-0000-4000-8000-000000000007', 'order_test_2', 'pay_test_bad', 100000, 'PENDING'
    );
    RAISE EXCEPTION 'Expected PENDING payment with a provider_payment_id to be rejected';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END;
$$;

-- Normal capture: PENDING -> PAID with unique gateway payment id and timestamp.
UPDATE payments
SET status = 'PAID', provider_payment_id = 'pay_test_1', paid_at = now()
WHERE id = '40000000-0000-4000-8000-000000000001';

DO $$
BEGIN
  -- Negative refund amount is rejected.
  BEGIN
    INSERT INTO refunds (payment_id, amount_minor, reason, idempotency_key)
    VALUES ('40000000-0000-4000-8000-000000000001', -1, 'PLAYER_CANCELLED', 'refund:test:negative');
    RAISE EXCEPTION 'Expected negative refund amount to be rejected';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- SUCCEEDED refund requires provider refund id and processed timestamp.
  BEGIN
    INSERT INTO refunds (payment_id, amount_minor, reason, idempotency_key, status)
    VALUES ('40000000-0000-4000-8000-000000000001', 100000, 'PLAYER_CANCELLED',
            'refund:test:missing-ref', 'SUCCEEDED');
    RAISE EXCEPTION 'Expected SUCCEEDED refund without provider_refund_id to be rejected';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;

  -- FAILED refund requires an error message.
  BEGIN
    INSERT INTO refunds (payment_id, amount_minor, reason, idempotency_key, status)
    VALUES ('40000000-0000-4000-8000-000000000001', 100000, 'PLAYER_CANCELLED',
            'refund:test:missing-error', 'FAILED');
    RAISE EXCEPTION 'Expected FAILED refund without last_error to be rejected';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END;
$$;

INSERT INTO refunds (payment_id, amount_minor, reason, idempotency_key)
VALUES ('40000000-0000-4000-8000-000000000001', 100000, 'PLAYER_CANCELLED', 'refund:test:valid-0001');

DO $$
BEGIN
  BEGIN
    INSERT INTO refunds (payment_id, amount_minor, reason, idempotency_key)
    VALUES ('40000000-0000-4000-8000-000000000001', 50000, 'ADMIN_ACTION', 'refund:test:valid-0001');
    RAISE EXCEPTION 'Expected duplicate refund idempotency key to be rejected';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;
END;
$$;

-- ---------------------------------------------------------------------------
-- Waitlist: one open entry per player+slot, FIFO-friendly, offer link
-- ---------------------------------------------------------------------------

INSERT INTO waitlist_entries (id, turf_id, player_id, start_at, end_at) VALUES
  (
    '50000000-0000-4000-8000-000000000001',
    '20000000-0000-4000-8000-000000000001',
    '10000000-0000-4000-8000-000000000001',
    '2030-01-07 05:30:00+00', '2030-01-07 06:30:00+00'
  ),
  (
    '50000000-0000-4000-8000-000000000002',
    '20000000-0000-4000-8000-000000000001',
    '10000000-0000-4000-8000-000000000003',
    '2030-01-07 05:30:00+00', '2030-01-07 06:30:00+00'
  );

-- Cancel Booking 2 (05:30-06:30) to free the slot for a waitlist offer.
UPDATE reservations
SET status = 'CANCELLED', cancelled_at = now(),
    cancelled_by_user_id = '10000000-0000-4000-8000-000000000002',
    cancellation_reason = 'Test cancellation'
WHERE id = '30000000-0000-4000-8000-000000000002';

-- First waitlisted player gets a HELD offer reservation.
INSERT INTO reservations (
  id, turf_id, kind, status, player_id, created_by_user_id,
  start_at, end_at, hold_expires_at, amount_minor
) VALUES (
  '30000000-0000-4000-8000-000000000008',
  '20000000-0000-4000-8000-000000000001',
  'BOOKING', 'HELD',
  '10000000-0000-4000-8000-000000000001',
  '10000000-0000-4000-8000-000000000001',
  '2030-01-07 05:30:00+00', '2030-01-07 06:30:00+00',
  now() + interval '15 minutes', 100000
);

UPDATE waitlist_entries
SET status = 'OFFERED',
    offer_reservation_id = '30000000-0000-4000-8000-000000000008',
    offered_at = now(),
    offer_expires_at = now() + interval '15 minutes'
WHERE id = '50000000-0000-4000-8000-000000000001';

DO $$
BEGIN
  -- Same player cannot hold duplicate open waitlist rows for the same slot.
  BEGIN
    INSERT INTO waitlist_entries (turf_id, player_id, start_at, end_at)
    VALUES (
      '20000000-0000-4000-8000-000000000001',
      '10000000-0000-4000-8000-000000000001',
      '2030-01-07 05:30:00+00', '2030-01-07 06:30:00+00'
    );
    RAISE EXCEPTION 'Expected duplicate open waitlist entry to be rejected';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- One offer reservation can belong to only one waitlist entry.
  BEGIN
    UPDATE waitlist_entries
    SET status = 'OFFERED',
        offer_reservation_id = '30000000-0000-4000-8000-000000000008',
        offered_at = now(),
        offer_expires_at = now() + interval '15 minutes'
    WHERE id = '50000000-0000-4000-8000-000000000002';
    RAISE EXCEPTION 'Expected one offer reservation to be linked to one waitlist entry';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  -- OFFERED requires offer metadata.
  BEGIN
    UPDATE waitlist_entries SET status = 'OFFERED'
    WHERE id = '50000000-0000-4000-8000-000000000002';
    RAISE EXCEPTION 'Expected OFFERED entry without offer metadata to be rejected';
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END;
$$;

-- ---------------------------------------------------------------------------
-- Audit log is append-only
-- ---------------------------------------------------------------------------

INSERT INTO audit_logs (actor_user_id, actor_role, action, entity_type, entity_id, metadata)
VALUES (
  '10000000-0000-4000-8000-000000000004', 'ADMIN', 'owner_application.approved',
  'owner_application', 'test-entity', '{"note":"schema test"}'::jsonb
);

DO $$
BEGIN
  BEGIN
    UPDATE audit_logs SET action = 'tampered' WHERE entity_id = 'test-entity';
    RAISE EXCEPTION 'Expected audit_logs UPDATE to be rejected';
  EXCEPTION WHEN SQLSTATE '55000' THEN
    NULL;
  END;

  BEGIN
    DELETE FROM audit_logs WHERE entity_id = 'test-entity';
    RAISE EXCEPTION 'Expected audit_logs DELETE to be rejected';
  EXCEPTION WHEN SQLSTATE '55000' THEN
    NULL;
  END;
END;
$$;

ROLLBACK;

SELECT 'Stage 1 schema checks passed (transaction rolled back).' AS result;
