# Requirements — TurfBook

Status: Stage 1 baseline. Last updated: 2026-12-28.

TurfBook (working title) is a web marketplace where players find and book sports
turfs, pay online, cancel, and join waitlists. Owners manage their turfs,
schedules, peak pricing, and blocked dates, and see earnings and occupancy.
Admins approve owners and review an append-only audit log.

Initial market: India. Currency: INR only, stored as integer paise. Payments:
Razorpay **test mode** only. Language: English. Interface: responsive web.

---

## 1. Actors and permissions

Roles are single-valued on `users.role`: `PLAYER`, `OWNER`, `ADMIN`.

- Public signup always creates a `PLAYER`. A player may apply to become an owner.
- `OWNER` is granted only when an admin approves an owner application.
- `ADMIN` accounts are created by a seed CLI using environment variables; there is
  no public admin signup or admin-promotion endpoint.
- Owners and admins can also book turfs as players. Elevated roles never bypass
  booking rules (overlap, hold expiry, payment).

| Capability | Guest | Player | Owner | Admin |
|---|---|---|---|---|
| Browse active turfs and availability | Yes | Yes | Yes | Yes |
| Register / log in | Yes | — | — | — |
| Create/cancel own booking, pay, join waitlist | No | Yes | Own bookings | Own bookings |
| Apply to become an owner | No | Yes | No (already an owner) | No |
| Manage turfs, hours, peak prices, blocks | No | No | Own turfs only | No |
| View bookings, earnings, occupancy for a turf | No | No | Own turfs only | No |
| Cancel a booking on a turf | No | Own booking | Own turf's bookings | No (MVP) |
| Approve/reject owner applications | No | No | No | Yes |
| View audit log | No | No | No | Yes |
| View reconciliation issues, retry failed refunds (P1) | No | No | No | Yes |

Authorization is enforced server-side on every request. The React UI only hides
controls the user cannot use.

---

## 2. Domain rules

### 2.1 Turfs

- A turf belongs to one owner and has a name, address, city, one or more sports,
  an IANA timezone (default `Asia/Kolkata`), a slot length, a base slot price, a
  cancellation cutoff, weekly opening hours, and optional peak-price windows.
- Turf status: `DRAFT` → `ACTIVE` ↔ `INACTIVE`. Only `ACTIVE` turfs are public,
  bookable, and waitlistable. New turfs start as `DRAFT`. Publishing requires all
  required fields, at least one opening window, and a valid schedule.
- `INACTIVE` stops new holds, waitlist entries and waitlist offers. Existing
  confirmed bookings remain valid and can still be cancelled/refunded.
- Turfs are archived, never hard-deleted. This preserves booking and payment
  history.
- Slot length (`slot_minutes`) must be between 15 and 240 and divisible by 15.
- Base price is the price of **one slot** in non-peak hours. Peak prices are also
  per slot. Prices are positive integers in paise.
- `cancellation_cutoff_hours` is between 0 and 168 (default 24).

### 2.2 Slots and time

- All instants are stored as `timestamptz` (UTC). Opening hours and peak windows
  are stored as local **minutes from midnight** in the turf's timezone
  (`0` = 00:00, `1440` = 24:00). An overnight opening window is not supported;
  split it into two windows on adjacent weekdays.
- Weekdays use 0 = Sunday … 6 = Saturday (JavaScript and PostgreSQL
  `EXTRACT(DOW)` agree).
- For each local date in the turf's timezone and each opening window on that
  weekday, slots start at `opens_at + k * slot_minutes` local time and end
  `slot_minutes` later. A slot exists only if it ends no later than `closes_at`
  and starts strictly after the current instant. The slot grid is aligned to each
  opening window's start, not to midnight.
- One booking covers exactly **one slot** (see ADR-004). The client submits the
  slot's UTC start instant; the server verifies it is a canonical slot and computes
  the end from the turf's slot length.
- DST: conversions between local time and UTC use the IANA timezone (planned:
  Luxon). India has no DST, but the design does not assume that.
- Schedule edits:
  - Changing the timezone is allowed only while the turf is `DRAFT`.
  - Changing `slot_minutes` or `cancellation_cutoff_hours` is rejected (409) while
    the turf has any future `HELD`/`CONFIRMED` booking or any open waitlist entry.
    This stops an owner changing the deal a player already accepted.
  - Changing opening hours, base price, or peak prices is allowed at any time. It
    affects only **new** quotes and future slot generation. Existing reservations
    keep their slot, price snapshot, and refund policy.
  - Replacing opening hours cancels `WAITING` entries whose slot is no longer
    generated. Existing `OFFERED` holds remain valid; if such a hold is later
    released for a slot that no longer exists, no further offer is made.
  - Blocking dates cancels `WAITING` entries inside the blocked range. Because an
    offered hold is an active reservation, a block overlapping it fails with
    `409 BLOCK_CONFLICT` until the hold is paid, declined, or expired.
- Example: opens 06:00–10:00 and 18:00–23:00 with 60-minute slots gives starts at
  06:00–09:00 and 18:00–22:00. A 90-minute slot length in 06:00–10:00 gives
  06:00, 07:30, 09:00 (09:00–10:30 does not fit).

### 2.3 Pricing

- Non-peak slot price = turf's `base_price_minor` at hold creation.
- A slot is peak-priced when the slot's **start** local minute-of-day lies in
  `[starts_at_minute, ends_at_minute)` of a peak rule for that weekday and turf.
- Peak windows for the same turf and weekday may not overlap (database exclusion
  constraint), so at most one rule applies.
- A peak rule's `price_minor` replaces the base price for that slot.
- The price and a breakdown are snapshotted on the reservation when the hold is
  created and never change afterwards, even if the owner edits prices.
- Only INR is supported. Amounts are integers in paise; floats are never used for
  money.

### 2.4 Holds, bookings, and their states

A **reservation** is any claim on a turf's time range:

- `kind = BOOKING`: status `HELD`, `CONFIRMED`, `EXPIRED`, or `CANCELLED`.
- `kind = OWNER_BLOCK`: status `BLOCKED`.

A **booking** in the API and UI is a `BOOKING` reservation.

Hold timeout defaults (environment variables, not hard-coded in logic):

- `HOLD_TTL_SECONDS=600` (10 minutes) for direct bookings.
- `WAITLIST_OFFER_TTL_MINUTES=15` for waitlist offer holds.

Rules:

1. Creating a hold is a single database transaction: expire stale holds on that
   turf/time, insert `HELD` with `hold_expires_at = now() + TTL` and price
   snapshot, insert one payment row in `CREATED`. If the slot is already
   occupied, the insert fails and the API returns `409 SLOT_UNAVAILABLE`.
2. A payment is applied **only if**, inside the confirming transaction, the
   reservation is still `HELD`, `now() < hold_expires_at`, and
   `now() < start_at`. That confirms the booking (`CONFIRMED`) and marks the
   payment `PAID`.
3. If no payment captures in time, the hold becomes `EXPIRED` and its payment row
   `CLOSED` (if no money was captured). The slot becomes available again.
4. **Late payment:** if a capture arrives when the reservation is expired,
   cancelled, already confirmed, or its hold has passed, the money is recorded as
   `UNALLOCATED` and a full refund obligation is created automatically. The
   booking is never reinstated.
5. A player may hold different slots at once, subject to rate limits, but only one
   active claim per slot can exist.
6. Holds and bookings starting in the past are rejected. Payment must also
   complete before the slot starts.

See [database.md](database.md) for the exclusion constraint that enforces rule 1
and [ADR-003](decisions.md#adr-003-single-reservations-table-with-a-postgresql-exclusion-constraint).

### 2.5 Cancellation and refunds (MVP policy)

- A player may cancel their own `HELD` booking at any time before expiry; it
  becomes `CANCELLED`, the hold is released, and any unpaid payment row is
  `CLOSED`.
- A player may cancel their own `CONFIRMED` booking only before `start_at`.
  - Cancelled at least `cancellation_cutoff_hours` before `start_at`: full refund
    of the amount paid (`PLAYER_CANCELLED`).
  - Cancelled later than that: no refund; the slot is still released.
- An owner may cancel any `HELD` or future `CONFIRMED` booking on their own turf
  with a required reason. Any captured payment is refunded in full
  (`OWNER_CANCELLED`), regardless of cutoff. Admin cancellation/dispute handling
  is out of the MVP app flow.
- Only full refunds are supported. Partial refunds are not offered in the MVP;
  the schema allows multiple refund rows per payment for future use.
- Cancellation of a confirmed booking always releases the slot. If waitlisted
  players exist, the offer pipeline (2.6) runs.
- Refunds are asynchronous: a refund row is created (`PENDING`) in the same
  transaction as the cancellation, then a background job calls Razorpay and
  updates the row to `PROCESSING` → `SUCCEEDED` or `FAILED` based on the API
  response and webhooks/reconciliation.
- A `HELD` booking that had a late capture after cancellation is handled by the
  late-payment rule (auto refund).
- Cancelling an already-cancelled booking is idempotent: it returns the existing
  cancellation/refund state and never creates a second refund.
- A slot that has already started cannot be cancelled through the API.

### 2.6 Waitlist

- A logged-in player may join the waitlist for a canonical, future slot of an
  `ACTIVE` turf only when the slot is currently claimed by an active `HELD` or
  `CONFIRMED` booking. If the slot is free, they are told to book it (409
  `SLOT_AVAILABLE`). Owner-blocked slots, past slots, and times outside the
  schedule cannot be waitlisted.
- One open entry (`WAITING` or `OFFERED`) per player per slot. A player cannot
  waitlist a slot they already hold or have booked (`409 ALREADY_HAS_SLOT`).
  Queue order is FIFO by `(created_at, id)`. Queue position is informational and
  can move when earlier entries are cancelled or expired.
- Joining an already-full slot is idempotent only with the same `Idempotency-Key`;
  a different key while an open entry exists returns `409 ALREADY_WAITLISTED`.
- **Offer:** whenever an active claim on a slot ends and the slot is still in the
  future on an `ACTIVE` turf, the first `WAITING` entry receives an offer:
  - a `HELD` reservation is created for that player for the same slot at the
    current slot price, with `hold_expires_at = now() + WAITLIST_OFFER_TTL_MINUTES`;
  - a payment row in `CREATED` is created for that reservation;
  - the entry becomes `OFFERED` and an email with a payment link is sent.
  - Triggers include: a confirmed booking cancelled by the player or owner, a
    direct hold expiring or being cancelled, a previous offer expiring, and a
    waitlisted player declining an offer.
  - If the slot's start has passed or the turf is no longer `ACTIVE`, no offer is
    made and stale waiting entries are closed during cleanup.
- **Accepting** an offer means paying for the offer's held reservation before its
  hold expires. The usual payment rules apply. On confirmation the entry becomes
  `FULFILLED`.
- **Declining** (`DELETE /waitlist/:id` while `OFFERED`) cancels the offer hold
  (`DECLINED`) and immediately tries to offer the slot to the next `WAITING` entry.
- **Expiry:** when an offer hold expires (or is swept), the entry becomes
  `EXPIRED` and the slot is offered to the next `WAITING` entry. If none remain,
  the slot becomes publicly bookable.
- A late payment against an expired offer hold is an unallocated payment and is
  auto-refunded; it does not jump the queue.
- Withdrawing while `WAITING` sets `CANCELLED`.

### 2.7 Payments and refunds with Razorpay (test mode)

Chosen gateway: **Razorpay** (India), test mode. See
[ADR-001](decisions.md#adr-001-razorpay-test-mode-for-india).

- Credentials come from environment variables: `RAZORPAY_KEY_ID`,
  `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`. Only the public key id is sent
  to the browser. Card/UPI credentials are entered in Razorpay Checkout and never
  reach our servers.
- **Payment order:** after a hold is created, the client calls
  `POST /bookings/:id/payment-order`. The server ensures exactly one Razorpay
  order exists for the reservation's single payment row and returns the order id,
  public key id, amount, and hold deadline. Repeated calls return the same order.
- **Client checkout result:** the browser receives `razorpay_payment_id`,
  `razorpay_order_id`, and `razorpay_signature`. The server verifies the
  signature, fetches the payment from Razorpay, checks order/amount/currency, and
  applies the same capture logic as webhooks. A browser callback alone never
  confirms a booking.
- **Webhooks:** `POST /api/v1/webhooks/razorpay` reads the raw body and verifies
  `X-Razorpay-Signature` (HMAC-SHA256 with the webhook secret). Invalid signatures
  get 401 and change nothing. Verified events are stored in `webhook_events` keyed
  by provider event id; duplicates and retries are no-ops. We handle captured
  payments, order paid, failed payments (record only), and refund processed/failed.
- **Retry safety:** every payment row belongs to one reservation, gateway order
  ids and payment ids are unique, captured payments are applied under row locks
  and state checks, and webhook/event processing is transactional. Re-delivered or
  out-of-order events cannot create a second confirmation, second charge, or
  second refund.
- **Reconciliation:** a scheduled job (default every 15 minutes) and an
  admin-triggered run compare our payment/refund ledger with Razorpay for a
  rolling window and for any non-terminal local records. It recovers missed
  captures/webhooks, updates pending refunds, and records mismatches as
  `reconciliation_issues`. Open issues are deduplicated by type and provider
  reference.
- **Refund retries:** each refund attempt has a server-generated idempotency key
  sent as `X-Refund-Idempotency`. Failed automatic refunds are flagged as open
  reconciliation issues and may be retried automatically with backoff; P1 adds an
  admin endpoint to retry a failed refund. A player-visible refund is never
  reported as succeeded until Razorpay confirms it.
- Earnings reported to owners come from our captured-payment and refund ledger,
  not from the client.

### 2.8 Notifications

- Transactional emails only (no marketing). Templates/events:
  - booking confirmed (slot, turf, local time, amount paid);
  - booking cancelled (refund amount and status, or no-refund policy);
  - booking reminders at 24 hours and 2 hours before `start_at`;
  - waitlist offer (slot, turf, local time, price, payment deadline/link);
  - refund updates (succeeded/failed);
  - owner application approved/rejected.
- Emails are written to the transactional outbox in the same database transaction
  as the state change. A dispatcher enqueues due rows into BullMQ; a worker sends
  them over SMTP (Mailpit locally) and records attempts.
- Reminders are scheduled at confirmation time only for reminder times that are
  still in the future. They are cancelled when a booking is cancelled. The worker
  re-checks that the booking is still `CONFIRMED` and `start_at > now()` before
  sending.
- Delivery is at-least-once with idempotent job ids and dedupe keys; a user may
  rarely receive a duplicate only if a failure happens after SMTP accepts a
  message. Each message includes enough detail to be useful without opening the
  app.

### 2.9 Owner dashboard

All metrics are for one turf owned by the caller and a local-date range
`[from, to]` inclusive in the turf's timezone (defaults: current local month;
maximum 366 days).

- **Gross collected:** sum of `payments.amount_minor` for `PAID` payments whose
  reservation starts in the range.
- **Refunded:** sum of `SUCCEEDED` refunds for those payments. **Refund pending:**
  sum of `PENDING` + `PROCESSING` refunds; **refund failed:** sum of `FAILED`
  refunds, shown separately.
- **Net earnings (test-mode ledger):** gross collected − refunded. Gateway fees,
  taxes, and payouts to owners are not modeled; no money is actually settled.
- **Booked slots:** count of `CONFIRMED` bookings starting in the range.
- **Scheduled slots:** count of canonical slots generated from the current opening
  hours and slot length for the local dates in range. Past date ranges use the
  current schedule (documented limitation).
- **Occupancy:** booked slots ÷ scheduled slots × 100 (0 when there are no
  scheduled slots). Holds, cancelled bookings, and owner blocks do not count as
  booked.
- Owner booking list shows player name/email for bookings on their own turf only.

### 2.10 Admin and audit log

- Admin sees owner applications by status, approves or rejects `PENDING`
  applications (reason required for rejection). On approval, the applicant's role
  becomes `OWNER` in the same transaction. Rejected applicants remain `PLAYER`
  and may re-apply.
- Audit log is append-only (enforced by a database trigger that rejects UPDATE and
  DELETE) and readable only by admins, newest first, with filters.
- Recorded audit actions include: `owner_application.submitted`,
  `owner_application.approved`, `owner_application.rejected`,
  `user.role_changed`, `turf.created`, `turf.updated`, `turf.status_changed`,
  `opening_hours.replaced`, `peak_prices.replaced`, `owner_block.created`,
  `owner_block.deleted`, `booking.cancelled`, `payment.unallocated`,
  `refund.created`, `refund.retry_requested`, and `reconciliation_issue.resolved`.
- Metadata never contains passwords, session tokens, API keys, or full webhook
  secrets. IP address and user agent are stored for actor-initiated admin actions.

---

## 3. State machines

### 3.1 Reservation

```mermaid
stateDiagram-v2
    [*] --> HELD: create hold
    HELD --> CONFIRMED: capture before hold_expires_at and start_at
    HELD --> EXPIRED: hold_expires_at passes with no capture
    HELD --> CANCELLED: player cancels, or waitlist offer declined
    CONFIRMED --> CANCELLED: player, owner, or admin cancels
    BLOCKED: OWNER_BLOCK
    CANCELLED --> [*]
    EXPIRED --> [*]
```

`CONFIRMED` stays `CONFIRMED` after the slot ends; "past" or "upcoming" is derived
from `start_at`, so there is no separate `COMPLETED` state.

### 3.2 Payment

```mermaid
stateDiagram-v2
    [*] --> CREATED: hold created
    CREATED --> PENDING: gateway order saved
    CREATED --> CLOSED: reservation ended before order
    PENDING --> PAID: capture while confirmable
    PENDING --> UNALLOCATED: capture when not confirmable
    PENDING --> CLOSED: reservation ended with no capture
    CLOSED --> UNALLOCATED: very late capture arrives
    PAID --> [*]
    UNALLOCATED --> [*]: refund obligation
```

### 3.3 Refund

```mermaid
stateDiagram-v2
    [*] --> PENDING: refund obligation created
    PENDING --> PROCESSING: request sent / accepted by gateway
    PROCESSING --> SUCCEEDED: gateway confirms processed
    PROCESSING --> FAILED: gateway reports failure
    FAILED --> PENDING: retry with new idempotency key
    SUCCEEDED --> [*]
```

If a gateway call times out, the refund stays `PROCESSING` and reconciliation
resolves it using the provider refund id or by retrying with the same idempotency
key.

### 3.4 Waitlist entry

```mermaid
stateDiagram-v2
    [*] --> WAITING: join waitlist
    WAITING --> OFFERED: previous claim released, slot still future
    WAITING --> CANCELLED: player withdraws
    OFFERED --> FULFILLED: offer hold paid in time
    OFFERED --> DECLINED: player declines
    OFFERED --> EXPIRED: offer hold expires
    FULFILLED --> [*]
    DECLINED --> [*]
    EXPIRED --> [*]
    CANCELLED --> [*]
```

---

## 4. Invariants

These must hold after any sequence of requests, retries, jobs, and crashes:

1. No two active occupancies (`HELD`, `CONFIRMED`, `BLOCKED`) on the same turf
   have overlapping `[start_at, end_at)` ranges.
2. A `CONFIRMED` booking has exactly one `PAID` payment whose amount equals the
   reservation amount; that payment's gateway id and order id are unique.
3. A gateway payment capture is either applied once to one booking, or recorded
   once as `UNALLOCATED` with a refund obligation. It is never both, never twice.
4. The sum of refunds that are pending, processing, or succeeded for a payment
   never exceeds the paid amount (enforced in the service transaction that locks
   the payment row).
5. A refund is never marked `SUCCEEDED` without a provider refund id and
   confirmation time from Razorpay (API or verified webhook/reconciliation).
6. Each waitlist entry has at most one open row per player and slot, and at most
   one entry is `OFFERED` for a given offer hold.
7. Every verified webhook event id is stored at most once and processed at most
   once; reprocessing it is a no-op.
8. An audit log row can never be updated or deleted through the database.
9. A non-admin user cannot read or modify another user's booking, waitlist, or
   turf by changing an id in a request (ownership checks on every route).

---

## 5. Non-functional requirements

### 5.1 Security

- Passwords hashed with Argon2id (memory/tuning parameters set in Stage 2 via a
  well-maintained library). Passwords are 12–128 characters, never logged.
- Opaque 256-bit session tokens stored hashed (SHA-256); cookie is `HttpOnly`,
  `SameSite=Lax`, and `Secure` in production. Session lifetime default 7 days.
  Login rotates the session; logout revokes it; deactivating a user invalidates
  sessions.
- Login errors are generic (`INVALID_CREDENTIALS`); password verification runs a
  dummy hash for unknown emails to reduce timing leaks.
- Browser-facing mutations (including register, login and logout) require a
  matching `Origin` (or same-origin `Referer` fallback) against `APP_ORIGIN` in
  addition to `SameSite=Lax` on the session cookie.
- Role checks (`PLAYER`, `OWNER`, `ADMIN`) and resource ownership checks are
  separate middleware/service checks.
- All input is validated at the API boundary (zod schemas planned) and database
  constraints remain the last line of defense.
- Parameterized SQL only; no string-concatenated queries.
- Security headers via `helmet`; no stack traces or SQL errors returned to clients.
- Webhook route uses raw body and signature verification; it never uses cookies.
- Structured logs redact `password`, `token`, `cookie`, `authorization`,
  `razorpay_signature`, and secrets.
- Secrets live only in `.env`/deployment environment; `.env` is git-ignored and
  `.env.example` contains placeholders only.

### 5.2 Rate limits (initial defaults, configurable)

| Scope | Key | Initial limit |
|---|---|---|
| All `/api/v1` routes | client IP | 300 requests/min |
| `POST /auth/register`, `POST /auth/login` | IP | 10 requests/min |
| Failed logins | account email | 5 failures / 15 min (temporary block) |
| `POST /bookings` | user | 20 requests/min |
| `POST /bookings/:id/payment-order` | user | 20 requests/min |
| `POST /bookings/:id/cancel`, owner/admin cancels | user | 10 requests/min |
| Waitlist writes | user | 20 requests/min |
| Admin routes | admin user | 120 requests/min |
| Razorpay webhook | client IP | 600 requests/min |

Rate limit state lives in Redis (shared across API processes). Responses use
`429 RATE_LIMITED` with `Retry-After`. Auth and write routes fail closed (`503`)
if Redis is unavailable; public read-only routes may continue.

### 5.3 Performance targets (to be measured in Stage 7 — not results)

- `GET` turf list/detail/availability: p95 under 300 ms at 50 concurrent users on
  the demo deployment.
- `POST /bookings` (database work only, excluding external gateway calls): p95
  under 500 ms under normal load.
- Zero oversells and zero duplicate confirmations in a 100-concurrent-request
  test for one slot.
- Under the documented load test, HTTP 5xx rate below 1% (excluding deliberate
  overload responses) and no unexpected 4xx responses.

These are targets. Measured numbers will be recorded in the README only after
running the tests.

### 5.4 Observability, backups, and deployment (goals for Stage 8)

- JSON logs with request id, user id (when authenticated), route, status,
  duration; `/health/live` and `/health/ready` (Postgres + Redis checks).
- Metrics and alert-worthy signals for webhook failures, open reconciliation
  issues, failed refunds, hold-expiry backlog, and outbox backlog.
- Daily encrypted Postgres backups plus restore drill documented; Redis data is
  treated as reconstructible (queue/outbox rows are recoverable from Postgres).
- Target RPO ≤ 24 hours and RTO ≤ 1 hour for the demo deployment; these are goals
  until a restore drill is actually run and recorded in Stage 8.

### 5.5 Testing requirements (Stage 7)

- Unit tests for pricing, slot generation, timezone conversion, refund policy,
  state transitions, and signature verification.
- Integration tests against real Postgres and Redis for constraints, auth,
  ownership, webhooks, idempotency, and refunds (Razorpay adapter faked where
  appropriate; at least one documented sandbox smoke test).
- End-to-end browser tests for the main player, owner, and admin journeys on a
  mobile viewport.
- Concurrency test: 100 simultaneous booking requests for one slot by different
  users; exactly one hold succeeds. Additional tests for concurrent cancel/pay,
  duplicate webhooks, and waitlist offer races.
- Load tests (for example with k6) before and after indexing/query optimisation;
  report only real measured results, environment, and limitations.

### 5.6 Accessibility and mobile

- Pages must work from 360 px width upward, with touch-friendly controls.
- Forms have labels, errors are announced/associated, focus states are visible,
  and color is not the only status indicator.

---

## 6. Out of scope for the MVP

- Live payments, settlements/payouts to owners, platform commission, GST/tax
  invoices, and payment gateway fees in earnings calculations.
- Partial refunds, rescheduling (cancel and rebook instead), and multi-slot
  shopping carts.
- Multi-currency, multi-language, native mobile apps.
- Password reset, email verification, OAuth/social login, and multi-factor auth.
- Reviews, ratings, maps/geolocation, photos/media uploads, chat, push/SMS/WhatsApp
  notifications, and real-time WebSocket updates.
- Recurring bookings, tournaments, memberships, and dynamic/weather pricing.
- Admin user management beyond owner approvals; live support/dispute tooling.
- Waitlist entries for owner-blocked or unscheduled times.

---

## 7. Edge-case catalogue

| Situation | Required behavior |
|---|---|
| Two players submit the same slot simultaneously | One hold succeeds; the other gets `409 SLOT_UNAVAILABLE`. |
| Same player double-clicks book with the same `Idempotency-Key` | Same `201` response replayed; one hold, one payment row. |
| Same player double-clicks with a different key | Second attempt gets `409 SLOT_UNAVAILABLE` (slot already held by them). |
| Webhook delivered twice | Second delivery finds the processed event id; returns 200, changes nothing. |
| `order.paid` and `payment.captured` both arrive | First applies capture; second is an idempotent no-op. |
| Capture arrives after hold expiry, slot still free | Booking stays `EXPIRED`; payment `UNALLOCATED`; full refund created. |
| Capture arrives after slot was rebooked | Same as late payment; new booking unaffected; old capture refunded. |
| Player cancels while checkout is open, then pays | Cancel succeeds; later capture is `UNALLOCATED` and auto-refunded. |
| Capture and cancellation race | Row lock on reservation decides: if confirmation commits first, normal player refund rules apply; if cancellation commits first, capture becomes late and is fully refunded. |
| Capture occurs after slot start | Not confirmable; `UNALLOCATED` + auto-refund (even if hold had not expired). |
| Amount/currency/order mismatch in capture event | Never confirmed automatically; recorded as an open reconciliation issue for investigation. |
| Gateway order call times out | Payment stays `CREATED`; retry returns/creates the same order using idempotency key `payment:{paymentId}`; hold expiry closes it. |
| Refund API call times out | Refund remains `PROCESSING`; retry uses the same idempotency key or reconciliation resolves it by provider refund id. |
| Refund fails at gateway | Refund `FAILED`, open reconciliation issue, email/ops signal; automatic/admin retry creates a new attempt with a new idempotency key. |
| Refund webhook arrives before API response is saved | Event is stored; it is applied when the provider refund id is saved or by reconciliation; never lost. |
| Owner blocks dates overlapping a booking/hold | `409 BLOCK_CONFLICT`; owner must cancel the booking(s) first. |
| Owner shortens hours with future bookings | Existing bookings remain valid; new slot generation uses new hours; stale waitlist entries are closed. |
| Owner lowers/changes price after a hold | Existing hold/booking keeps its price snapshot; new quotes use new price. |
| Owner tries to change slot length or cutoff with future bookings/waitlist | Rejected with `409 TURF_HAS_ACTIVE_BOOKINGS`. |
| Waitlist join while slot is available | `409 SLOT_AVAILABLE`; direct booking is required. |
| Waitlist join twice with different keys | `409 ALREADY_WAITLISTED`; queue is unchanged. |
| Offer expires while player is paying | Payment confirmation and offer expiry race on the reservation row; whichever commits first wins. If expiry wins, capture is late → auto-refund; if payment wins, entry is `FULFILLED`. |
| Cancelled confirmed booking with empty waitlist | Slot becomes publicly bookable immediately. |
| Waitlisted player declines | Offer hold cancelled; next `WAITING` entry offered in the same processing flow. |
| Slot start passes with waiting entries | No offer; stale entries are expired/closed on cleanup. |
| Owner tries to edit another owner's turf, or player reads another's booking | `404 NOT_FOUND` (do not confirm the resource exists). |
| Player or owner token used after logout/deactivation | `401 UNAUTHENTICATED`. |
| Redis unavailable | Auth/write endpoints return `503 SERVICE_UNAVAILABLE`; health readiness fails; Postgres remains source of truth. |
| Worker crashes mid-email | BullMQ retries; outbox worker claims messages with row locks; delivery may duplicate only after SMTP accepted but before marking sent. |

---

## 8. Deferred decisions

- Production hosting provider (Stage 8) and production email provider.
- Whether to add password reset/email verification after the core stages.
- Exact Argon2id parameters based on deployment memory limits (Stage 2).
- Final load-test thresholds after baseline measurements (Stage 7).
