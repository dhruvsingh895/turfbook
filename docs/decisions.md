# Architecture decision records — TurfBook

Short records of the decisions that shape the system. Each states the context,
the decision, alternatives considered, and consequences. Status is **Accepted**
unless noted. Date: 2026-12-28 (Stage 1).

---

## ADR-001: Razorpay test mode for India

**Context.** The first players pay from India. We need a gateway with a usable
test mode, UPI/cards/netbanking support, signed webhooks, refunds, and tooling
for retries. The user asked to compare options and choose.

**Options compared.**

| Gateway | Test mode | Retry / safety tooling | Refunds | Fit |
|---|---|---|---|---|
| Razorpay | Standard test keys, test UPI/cards | `X-Idempotency-Key` on writes; `X-Refund-Idempotency` on refunds; signed webhooks | Refund API + processed/failed webhooks | Chosen |
| Cashfree | Sandbox with test payments | Timestamped webhook signatures; request idempotency mostly ours | Refund API + webhooks | Good alternative, more setup |
| PayU | Test key/salt environment | Hash verification; request idempotency ours | Refund webhooks | Older integration style |
| Stripe | Strongest sandbox | Strong idempotency and webhooks | Strong | New Indian accounts are invite-only; skipped |

**Decision.** Integrate Razorpay in test mode behind a `PaymentGateway` adapter
(`createOrder`, `fetchPayment`, `createRefund`, `fetchRefund`, signature
verification, webhook parsing). The app is still single-gateway in practice; the
adapter keeps booking logic gateway-agnostic and lets tests use a fake.

**Consequences.**

- We rely on `X-Idempotency-Key` for Orders API calls and `X-Refund-Idempotency`
  for refunds, plus our own unique constraints. Exact Orders API idempotency
  behavior will be re-checked against Razorpay's current docs in Stage 4; the
  unique `provider_order_id` and one-payment-per-reservation constraints are the
  backstop.
- Razorpay webhooks require a public HTTPS URL on port 443. Local development
  needs a tunnel (cloudflared/ngrok); the URL is configuration, not code.
- Only test-mode keys are used in this project. No real money moves.

---

## ADR-002: Modular monolith with TypeScript across the stack

**Context.** One developer (plus mentor) needs a working, testable, deployable
system quickly, with clear places to enforce security and correctness.

**Decision.** A modular monolith:

- **API:** Node.js 24, Express, TypeScript (strict). Feature modules for auth,
  turfs, bookings, payments, waitlist, notifications, admin, with shared
  validation (zod) and typed DB access.
- **Frontend:** React + TypeScript + Vite. A single-page app served from the same
  origin as the API in production; Vite proxies `/api` in development.
- **Data/infra:** PostgreSQL 17 (source of truth), Redis 7 + BullMQ (jobs, rate
  limits), Docker Compose locally, SMTP email via Mailpit locally.
- **Shared conventions:** camelCase JSON, integer paise, UTC ISO timestamps,
  `Idempotency-Key` header, standard error envelope.

**Alternatives.** Microservices (operational overhead with no benefit at this
scale); separate frontend/backend domains (cookies/CSRF/CORS complexity);
JavaScript instead of TypeScript (fewer compile-time contract checks); Next.js
(larger framework surface than needed for this API-heavy app).

**Consequences.** Types and contracts stay aligned; deployment is one API
container plus static frontend assets and worker process(es). Modules must not
reach into each other's tables directly except through shared service functions
(for example `applyCapture` and `releaseSlot`).

---

## ADR-003: Single reservations table with a PostgreSQL exclusion constraint

**Context.** Double booking must be impossible, even under 100 concurrent
requests for one slot and even if caches, UI checks, or jobs misbehave. Holds,
confirmed bookings, and owner blocks all reserve time ranges.

**Decision.** Store holds, confirmed bookings, and owner blocks as rows in one
`reservations` table. Enforce non-overlap with:

```sql
EXCLUDE USING gist (
  turf_id WITH =,
  tstzrange(start_at, end_at, '[)') WITH &&
) WHERE (status IN ('HELD', 'CONFIRMED', 'BLOCKED'))
```

**Alternatives considered.**

- *Application check (`SELECT` then `INSERT`):* races under concurrency. Rejected.
- *Redis distributed lock only:* if Redis is unavailable, restarted, or a lock
  expires while a slow transaction is still running, correctness is lost. Redis
  may optimize contention later, never decide correctness.
- *Serializable isolation with retries everywhere:* correct in principle, but
  every query path needs retry handling and the failure mode is harder to reason
  about than one declarative constraint.
- *Unique index on pre-generated slot rows:* works for single slots, but couples
  data to the current schedule, complicates price/schedule edits, and cannot
  protect arbitrary blocked ranges. The range exclusion constraint covers holds,
  bookings, and blocks uniformly.
- *Separate tables for holds, bookings, blocks:* constraints cannot span tables;
  moving a row between tables creates races and needs triggers. Rejected.

**Consequences.**

- Expired holds still participate until updated, because `now()` is not immutable
  and cannot appear in an exclusion predicate. Every hold-creating transaction
  first marks stale holds on the range `EXPIRED`. A sweeper also cleans them up.
- `btree_gist` is required for equality on UUID with GiST.
- On SQLSTATE `23P01` for `reservations_no_overlap`, the API maps to `409
  SLOT_UNAVAILABLE`. All other integrity errors are bugs or validation misses.

---

## ADR-004: One booking is one slot

**Context.** Turf operators configure a slot length (for example 60 minutes). A
booking, payment, hold, cancellation, and waitlist entry all need a concrete
time range. Allowing an arbitrary number of consecutive slots per booking adds
child rows, partial-slot cancellation, and multi-slot waitlist matching.

**Decision.** A booking covers exactly one canonical slot generated from the
turf's opening hours and slot length. Owners who want longer sessions can choose
a longer slot length (for example 120 minutes). Multi-hour sessions are separate
bookings.

**Alternatives.** A booking with child `booking_slots` and one payment for the
whole range; waitlist entries for arbitrary ranges; cart-like checkout.

**Consequences.** Pricing, cancellation cutoffs, reminders, `payments` being 1:1
with reservations, and waitlist matching are simple and easy to test. Players
cannot pay for two hours in one transaction; this is an accepted MVP limitation
and can be added later with child rows and an exclusion constraint on each child.

---

## ADR-005: Strict hold expiry with automatic refunds for late captures

**Context.** Payment gateways are asynchronous. A player can open Checkout near
the hold deadline, pay slowly, and have the capture webhook arrive after the hold
expired. The slot may already be held or booked by someone else.

**Decision.** A capture confirms a booking only if, inside the locked confirming
transaction, the reservation is `HELD`, `now() < hold_expires_at`, and
`now() < start_at`. Anything else is recorded as `UNALLOCATED` and gets a full
automatic refund obligation. The booking is never reinstated by a late capture.
Capture decisions use database time (`now()`), not client clocks.

**Alternatives considered.**

- *Trust the gateway's payment creation time to accept payments made before
  expiry:* reduces refunds for delayed webhooks, but requires defining an
  acceptance window and handling slots that were already resold in the meantime.
  More states, more edge cases.
- *Keep the hold alive while a checkout is open:* the client could hold
  indefinitely by opening checkout; the server cannot verify a checkout is active
  without extra gateway calls.
- *Reinstate the booking if the slot is still free:* creates races between the
  late payment, waitlist offers, and new direct bookings.

**Consequences.** A small number of players may be refunded even though the
gateway shows they paid before the deadline, if the capture was only applied
after expiry. This is safe and explainable: the UI shows a countdown; the email
and API explain that a refund was initiated. Reconciliation and tests must cover
late captures, including captures for cancelled offers and already-resold slots.

---

## ADR-006: Server-side sessions instead of JWTs

**Context.** The React app and API are served from one origin. We need secure
login, immediate revocation (logout, deactivation), and simple role checks.

**Decision.** Use opaque random session tokens in an `HttpOnly; SameSite=Lax;
Secure (production)` cookie. Store only the SHA-256 hash in `sessions`. Read the
user and role from the database on every request. Require an allowed `Origin`
(or same-origin `Referer`) on cookie-authenticated mutations.

**Alternatives.** Stateless JWT access tokens (revocation and role changes need
blocklists or short expiries plus refresh-token storage, which is nearly a
session table anyway); storing tokens in `localStorage` (XSS exposure).

**Consequences.** One indexed session lookup per authenticated request. Logout
and deactivation take effect immediately. CSRF is mitigated by `SameSite=Lax`
plus the origin check rather than per-form tokens. Expired/revoked sessions are
cleaned up by a periodic job.

---

## ADR-007: UTC instants, IANA timezones, minutes-from-midnight, integer paise

**Context.** Bookings are time- and money-sensitive. Local rules (opening hours,
peak pricing) must be evaluated in the turf's local timezone; clients may be in
another timezone; floating point money causes rounding bugs.

**Decision.**

- Store all instants as `timestamptz` and exchange ISO-8601 UTC with `Z`.
- Store one IANA timezone per turf; API inputs for schedules use `HH:mm` and are
  converted to minutes since local midnight in the database. Slot generation and
  display use the turf timezone.
- Weekdays are 0 = Sunday … 6 = Saturday. Overnight opening windows are not
  supported; owners split them across weekdays.
- Money is integer paise (`*_minor` fields) and `currency = 'INR'` only. Prices
  are snapshotted on holds/bookings; refunds reference captured payments.

**Alternatives.** `timestamp without time zone` (ambiguous across zones),
numeric money with decimals (rounding and serialization bugs), storing local
times on bookings (breaks when timezone rules change).

**Consequences.** All conversions happen in one server-side time utility with
unit tests, including DST-observing zones even though India does not use DST.
Multi-currency is out of scope; the CHECK constraints document that assumption.

---

## ADR-008: Payment reliability through one ledger, idempotency, webhooks inbox, and reconciliation

**Context.** Payments involve retries from browsers, duplicate/out-of-order
webhooks, late payments, refund failures, and partial knowledge of gateway state.
Requirements explicitly call out repeat-safe webhooks and reconciliation.

**Decision.**

- One `payments` row per reservation; unique gateway order id and gateway payment
  id make duplicate charges detectable and impossible to apply twice.
- `applyCapture` is the single confirmation routine, called by checkout
  verification, webhooks, and reconciliation. It locks the payment and
  reservation rows, validates amount/currency/order, and applies the strict hold
  rule or marks the capture unallocated with a refund obligation.
- Verified webhook events are stored in `webhook_events` keyed by provider event
  id before processing; handlers are idempotent; processing and event status
  commit together.
- Refunds are separate rows with unique idempotency keys; a background job calls
  Razorpay, and webhooks/reconciliation finalize status. Failed refunds become
  open reconciliation issues.
- `Idempotency-Key` protects client-facing create/cancel/waitlist requests.
- A scheduled reconciliation job compares our ledger with Razorpay and records
  `reconciliation_runs`/`reconciliation_issues`.

**Alternatives.** Confirm on the browser callback only (unsafe); process webhooks
without persistence (lost events on crash); call gateway APIs inside long
database transactions (lock contention); rely on the gateway dashboard as the
source of truth (no local invariants).

**Consequences.** More tables and jobs, but each failure mode has a clear path.
Tests can run deterministically with a fake gateway adapter while still testing
signature and payload handling; a documented sandbox smoke test verifies the real
adapter in Stage 7.

---

## ADR-009: Waitlist offers are held reservations, matched FIFO and atomically with release

**Context.** When a booked slot is cancelled, waitlisted players should get a
fair chance to take it. Two players must not both be offered the same slot, and
a direct booking must not slip in between cancellation and the offer.

**Decision.** A waitlist entry targets one canonical slot. When an active claim
is released (cancellation, hold expiry, declined/expired offer), the release and
the offer are performed in one transaction: the old row becomes terminal, the
first `WAITING` entry (ordered by `created_at, id`) gets a new `HELD` reservation
at the current price with `hold_expires_at = now() + WAITLIST_OFFER_TTL_MINUTES`,
and the entry becomes `OFFERED`. Accepting means paying through the normal
payment flow; declining or expiry releases the slot to the next waiting entry.

**Alternatives.** Notify waitlisted players without holding the slot (first to
click wins; can be unfair and race-prone); a separate offer table with its own
overlap logic (duplicates the reservation constraint); longest-waiting-first
without FIFO tie-breaking (needs a deterministic order anyway).

**Consequences.** Offers automatically inherit all payment, hold-expiry, and
late-payment handling. Offer holds temporarily reduce public availability, which
is intended. The waitlist entry keeps sub-minute queue semantics; `position` in
API responses is informational.

---

## ADR-010: Transactional outbox plus BullMQ for emails and reminders

**Context.** Confirmation emails, cancellation notices, waitlist offers and
reminders must not be lost if the process crashes after committing a booking, and
emails must not be sent for transactions that later roll back. Reminders happen
hours in the future.

**Decision.** Write notification intents into `outbox_messages` in the same
transaction as the business change, with a unique `dedupe_key` and optional
`scheduled_for`. A dispatcher enqueues due rows into BullMQ (Redis); workers send
emails over SMTP and mark rows `SENT`/`FAILED`. Reminder rows are scheduled at
confirmation, cancelled with the booking, and re-checked by the worker. Redis is
used for queue execution and rate limits; Postgres holds the durable work.

**Alternatives.** Send emails directly inside the request/transaction (slow,
loses notifications on crash, sends on rollback); enqueue a BullMQ job directly
without an outbox (commit/enqueue is not atomic); a cron-only mailer (no retry
backoff or concurrency control).

**Consequences.** At-least-once delivery; a rare duplicate is possible if SMTP
accepts a message and the worker crashes before marking it sent. Additional
dispatcher and recovery logic is needed, but it is small and testable. The email
provider is pluggable through SMTP; Mailpit captures mail locally.

---

## ADR-011: Append-only audit log enforced by a database trigger

**Context.** Admins need to review sensitive actions (owner approvals, role
changes, refund/admin operations). If application bugs or future endpoints can
update or delete audit rows, the log loses evidentiary value.

**Decision.** `audit_logs` has no update/delete API, and a `BEFORE UPDATE OR
DELETE` trigger raises SQLSTATE `55000` for every row. The actor's role is
snapshotted; `actor_user_id` is nullable for system actions and uses
`ON DELETE RESTRICT` because users are deactivated, never deleted. Metadata is
denylisted for secrets.

**Alternatives.** Application-only discipline (weaker); a separate append-only
file/log service (overkill here); event sourcing for the whole domain (far more
complexity than needed).

**Consequences.** Mistakes cannot be edited away; corrections must be recorded
as new audit entries. Retention/archival is future work. `TRUNCATE` is still
possible for a database owner, so production privileges must not grant it to the
application role.

---

## ADR-012: Stage 2 auth, approval, and rate-limit implementation choices

**Context.** Stage 2 turns the Stage 1 contract for auth, roles, owner approval,
and the audit log into running code. The choices below fill gaps the Stage 1
documents left open.

**Decision.**

- **Passwords:** Argon2id with OWASP's minimum parameters (19 MiB memory, 2
  iterations, 1 lane). Unknown emails are verified against a dummy hash with the
  same parameters so a failed login takes similar time whether or not the
  account exists. Public registration accepts only `fullName`, `email`,
  `password` (strict schema), so `role` can never be set by a request.
- **Session rotation:** a 32-byte random token (base64url) is sent in the cookie;
  SHA-256 of it is stored. Register/login revoke any session token already
  presented in the request cookie inside the same transaction that creates the
  new session. Roles and active status are read from `users` on every request.
- **Failed-login lockout:** counted in Redis per normalized email
  (`rl:login_fail:<email>`, 5 failures per 15 minutes from the first failure),
  checked before the password hash is verified, and cleared on success. It is a
  deliberate lockout: while locked, even the correct password receives `429`
  with `Retry-After`. The per-IP limiter (10/min on register+login) is the first
  line of defense; the email key also slows distributed guessing against one
  account. Redis being down makes auth/write routes fail closed with `503`.
- **Rate limiting:** one Redis Lua script does `INCR` + `EXPIRE` on first hit
  (fixed window starting at first request) and returns count and TTL. The global
  per-IP limiter (300/min) fails closed for unsafe methods and `/auth/*`, and
  fails open for read-only routes. Admin routes add 120/min per admin user. The
  Stage 4 webhook route will need its own limiter and is already exempt from the
  Origin check.
- **Admin accounts:** created/reset only by `npm run seed:admin`
  (`ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_FULL_NAME`). If the email exists with
  a non-admin role the script refuses rather than promoting it.
- **Owner applications and decision:** submission locks the applicant's user row
  and rejects non-`PLAYER` roles; the partial unique index is the backstop.
  Approval/rejection locks the application row then the applicant's user row,
  guards on `PENDING`, and writes the state change, audit rows, and outbox email
  row in one transaction. Concurrent decisions produce one `200` and one `409
  ALREADY_PROCESSED`.
- **Audit metadata:** scrubbed on write and again on read with a key denylist
  (`password`, `passwd`, `secret`, `token`, `cookie`, `authorization`,
  `signature`, `api_key`, case-insensitive substring match). Audit `id`
  (`bigint`) is returned as a JSON number; this is safe for realistic row counts
  and is a documented limitation below 2^53.
- **Emails:** approval/rejection only inserts `outbox_messages` rows with
  deterministic `dedupe_key`s; the dispatcher and SMTP worker arrive in Stage 5,
  so rows remain `PENDING` until then.

**Consequences.** Redis joins Postgres as a dependency for login and any write
traffic (by design, fail closed), while public reads and health live checks still
work during a Redis outage. The per-email lockout lets someone who knows an email
address lock that account out for 15 minutes; this is an accepted trade-off for
Stage 2 and could later be softened with progressive delays or CAPTCHA. The
outbox rows written now must be drained by the Stage 5 worker rather than a
one-off script, because `dedupe_key` makes re-insertion a no-op.

---

## ADR-013: Stage 3 turfs, schedules, slots, and hold creation

**Context.** Stage 3 turns the Stage 1 contract for turfs, schedules, public
availability, owner blocks, and hold creation into code. The schema from
migration `0001_init.sql` was already in place; no new migration was needed. The
choices below record how the implementation handles time, concurrency, and
idempotency.

**Decision.**

- **Time library and IANA validation:** Luxon converts local minutes to UTC
  instants. A timezone is accepted only when `IANAZone.isValidZone` is true and
  the string is `UTC`, `GMT`, or contains `/`; fixed-offset strings such as
  `+05:30` are rejected so a turf always stores a named zone whose DST rules
  apply. Times are `HH:mm` (`00:00`–`23:59`); closing time also accepts `24:00`
  (minute 1440). Overnight windows (`closesAt <= opensAt`) are rejected.
- **DST-safe slot grid:** for a local date, each window on that weekday produces
  starts at `opensAt + k * slotMinutes` while a full slot fits before `closesAt`.
  Instants are computed as `startOf('day').plus({ minutes })` in the turf zone,
  then converted to UTC. Boundaries therefore advance by exact elapsed minutes on
  DST transition days, so generated slots are contiguous and always have positive
  length (spring-forward `02:00` becomes `03:00`; fall-back produces the 25-hour
  day's slots without a gap). Slots are priced by their local start minute in
  `[startsAtMinute, endsAtMinute)` of the matching weekday's peak rule.
- **Availability is derived, not stored:** public availability regenerates the
  slot grid for each requested local date and marks each slot `PAST`
  (`start_at <= now()`), else `BLOCKED`/`BOOKED`/`HELD` if an
  `active_reservations` row overlaps it, else `AVAILABLE`. That view excludes
  expired-but-unswept holds (`hold_expires_at <= now()`), so a lapsed hold reads
  as available immediately; `canJoinWaitlist` is true only for future `HELD` or
  `BOOKED` slots. No player, booking, or payment identity is included.
- **Hold creation transaction (`POST /bookings`):**
  1. Validate the `Idempotency-Key` header (8–255 printable non-space ASCII;
     missing/invalid → `400 VALIDATION_ERROR` with `details.fields` path
     `Idempotency-Key`) and the strict body (`turfId`, `startAt` ending in `Z`).
  2. In one transaction, insert the `idempotency_keys` row (`IN_PROGRESS`) or
     detect an existing record. The request hash is SHA-256 of the canonical JSON
     (keys sorted) of the validated body.
  3. Lock the turf row `FOR SHARE`, so schedule/publish edits and block creation
     (which take `FOR UPDATE`) serialize against hold creation while holds on the
     same turf proceed in parallel. Check `ACTIVE` and that `startAt` is an exact
     canonical future slot, else `422 INVALID_SLOT` (unknown turf → `404`).
  4. Expire stale `HELD` rows overlapping only the target slot and mark their
     unpaid `CREATED`/`PENDING` payments `CLOSED`.
  5. Insert `HELD` with `hold_expires_at = now() + HOLD_TTL_SECONDS` and the
     price/breakdown snapshot, insert one payment row in `CREATED`, reload the
     DTO, store the `201` response on the idempotency row, and commit.
  6. A `23P01` exclusion violation on `reservations_no_overlap` maps to
     `409 SLOT_UNAVAILABLE`. Any error rolls the whole transaction back,
     including the idempotency row, so the client may retry the same key.
- **Idempotency semantics:** completed records replay the stored status and body
  for the same key and body hash; a different hash → `422
  IDEMPOTENCY_KEY_REUSED`; a concurrent duplicate blocks on the primary-key
  insert until the first transaction finishes and then replays it; a committed
  `IN_PROGRESS` row (not produced by normal code, tested directly) → `409
  REQUEST_IN_PROGRESS`; records older than 24 hours are reset and treated as
  fresh. The limiter `rl:bookings_create:<userId>` allows 20/min per user and
  fails closed if Redis is unavailable.
- **Owner edits and concurrency guards:** PATCH applies only fields whose value
  actually changed and audits the changed field names; status follows `DRAFT →
  ACTIVE ↔ INACTIVE` (`DRAFT → INACTIVE`, `INACTIVE → DRAFT`, and `ACTIVE →
  DRAFT` are `409 INVALID_TURF_STATE`), timezone changes require `DRAFT`, and publishing
  requires at least one window that fits the slot length. Changing `slotMinutes`
  or `cancellationCutoffHours` is checked under the turf row lock against
  future `HELD`/`CONFIRMED` bookings and open `WAITING`/`OFFERED` waitlist
  entries (`409 TURF_HAS_ACTIVE_BOOKINGS`). Every window must be at least one
  slot long (`400 VALIDATION_ERROR`). Opening hours and peak prices are replaced
  in transactions that audit `opening_hours.replaced` / `peak_prices.replaced`;
  replacing hours cancels `WAITING` waitlist entries whose slot is no longer on
  the new canonical grid while leaving `OFFERED` entries and all reservations
  untouched. Existing holds keep their price snapshots.
- **Owner blocks:** a block is one `OWNER_BLOCK`/`BLOCKED` reservation covering
  `[00:00 startDate, 00:00 day-after-endDate)` in the turf timezone. Creation
  locks the turf `FOR UPDATE`, expires stale holds overlapping the range first
  (an expired-but-unswept hold must not block a day, mirroring hold creation),
  cancels `WAITING` waitlist entries inside the range, and relies on the
  exclusion constraint to return `409 BLOCK_CONFLICT` for overlap with an active
  hold, booking, or block. Block-list filters may be supplied as `from`, `to`,
  or both (both are capped at 366 days). Deleting a block removes the row
  (freeing the time immediately) and audits `owner_block.deleted`.
- **Read models and access:** `GET /bookings` lists only the caller's bookings
  (`start_at DESC, id DESC`, `scope`/`status` filters, pagination);
  `GET /bookings/:id` is visible to the booking's player, the turf owner, or an
  admin, and owner/admin views include `player: { id, fullName, email }`. All
  other callers receive `404` so existence is not revealed. Every owner route
  filters by `owner_id`, so another owner also sees `404`; a non-owner role gets
  `403`.
- **Deferred to Stage 4:** `GET /owner/turfs/:id/bookings`, owner/player
  cancellation endpoints, payment orders, verification, webhooks, refunds, and
  waitlist endpoints remain as specified in `docs/api.md` for Stage 4/5. Stage 3
  writes no outbox email rows.

**Consequences.** Hold creation and block creation remain correct under
concurrency without relying on Redis: the exclusion constraint is the final
authority, and row locks order schedule edits against bookings. The `FOR SHARE`
lock on the turf row is held for the short hold-creation transaction; there are
no external calls inside it. Availability reads use the `active_reservations`
view, which intentionally treats expired holds as free before they are swept;
the stale rows are expired lazily by the next hold or block write on that range
(a periodic expiry sweeper became a Stage 4 DB-polling worker; see ADR-014).
Tested DST behavior relies on Luxon and the IANA database shipped with Node's
ICU data; a runtime with a trimmed timezone database could reject uncommon
zones.

---

## ADR-014: Stage 4 payments, refunds, webhooks, waitlist, and reconciliation

**Context.** Stage 4 turns the Stage 1 contract for payments, refunds, webhooks,
cancellations, waitlists, owner booking history, and reconciliation into code.
It also corrects three Stage 1 contract assumptions that did not match the real
gateway API (Orders idempotency, refund idempotency header, and colon-free
refund keys) and one Stage 3 choice (stale-hold expiry was in the same
transaction as the hold). Migration
`0002_stage4_reconciliation_issues.sql` makes `reconciliation_issues.run_id`
nullable, adds `resolution_note`, and adds the `REFUND_FAILED` issue type.

**Decision.**

- **Gateway adapter and fake gateway:** one `PaymentGateway` interface
  (`createOrder`, `fetchOrderByReceipt`, `fetchPayment`, `listOrderPayments`,
  `createRefund`, `fetchRefund`, `listPayments`, `listRefunds`) with a native
  `fetch` Razorpay adapter (Basic auth, 10 s timeout, server-side REST only; no
  Razorpay SDK) and an in-memory fake for tests and local smoke. `PAYMENT_GATEWAY`
  selects `razorpay` (default) or `fake`; `fake` is rejected when
  `NODE_ENV=production`, and `razorpay` requires key id/secret (webhook secret
  too in production). `createApp(deps)` accepts an injected gateway; when omitted
  it builds one from config. The fake reports `provider: 'razorpay'` so tests
  exercise the same reconciliation code path. Fake order/payment/refund ids
  include a random per-process tag (`order_fake_<tag>_<n>`, etc.) so a persistent
  local dev database never collides with ids from an earlier server run.
- **Orders API idempotency (corrects ADR-001 / ADR-008):** Razorpay Orders has
  no documented `X-Idempotency-Key` header. `receipt = payments.id` (the local
  payment UUID) is the idempotency key. A duplicate create with the same receipt
  is answered with 400/409, and the adapter recovers the existing order via
  `GET /orders?receipt=...`. `provider_order_id` remains unique in the database.
  Notes sent with the order carry the real `paymentId`, `reservationId`,
  `turfId`, and `playerId`.
- **Payment-order endpoint:** `POST /bookings/:id/payment-order` is player-only
  (other callers get `404`), limited to 20/min per user
  (`rl:bookings_payment_order:<userId>`). A `PENDING` payment returns its stored
  order without calling the gateway. Otherwise the Orders call happens
  **outside** any database transaction; the returned id is persisted in a
  transaction that locks turf (`FOR UPDATE`) → reservation → payment and
  re-checks that the hold is still valid. A gateway failure or unexpected
  response returns `502 PAYMENT_GATEWAY_ERROR` (`details.retryable: true`) and
  leaves the payment `CREATED`; a hold that expired or was finalized while the
  call was in flight returns `409 HOLD_EXPIRED` or `409 ALREADY_PROCESSED`
  (`details: { bookingId, bookingStatus, paymentStatus }`).
- **Verification and webhooks converge on `applyCapture`:** checkout verify,
  `payment.captured`/`order.paid` webhooks, and reconciliation all call one
  routine that locks turf → reservation → payment and decides confirmability:
  `kind = BOOKING`, `HELD`, `now() < hold_expires_at`, `now() < start_at`,
  payment `PENDING`, and gateway payment captured with matching order id,
  amount, and currency. Anything else is `UNALLOCATED` plus a full `LATE_PAYMENT`
  refund obligation. Duplicate provider payment ids are no-ops; a second gateway
  payment for a finalized order opens a `MISSING_LOCAL_PAYMENT` issue with
  reason `second_gateway_payment_for_order`; field mismatches open
  `AMOUNT_MISMATCH`/`PAYMENT_STATUS_MISMATCH` issues and never confirm.
  Verification checks the Checkout HMAC (`orderId|paymentId`, constant time)
  before trusting the request; a non-captured gateway payment returns `202` with
  the actual local state and `refund: null`.
- **Webhook route placement and inbox:** `POST /api/v1/webhooks/razorpay` is
  mounted before the global rate limiter, Origin check, and JSON parser. It has
  its own raw-body parser (`express.raw`, 256 KB), and a dedicated fail-open
  600/min per-IP limiter (`rl:webhook_razorpay:<ip>`). Signature verification
  (HMAC-SHA256 over raw bytes) happens before any DB write; invalid signature →
  `401 INVALID_WEBHOOK_SIGNATURE`. Event id is payload `id` first, then
  `X-Razorpay-Event-Id`. Verified events are stored in `webhook_events`; a row
  already `PROCESSED`/`IGNORED` returns 200, while `RECEIVED`/`FAILED` or a
  `PROCESSING` row older than 5 minutes is reclaimed and retried with attempts
  incremented. Processing failures mark the row `FAILED` with `last_error` and
  return 500. `payment.failed` records failure fields only and never releases
  the hold; unknown events are stored `IGNORED`.
- **Refunds:** refunds are full-refund-only. Outbound idempotency keys are
  colon-free (`[A-Za-z0-9_-]`, 10–200 chars) because Razorpay's
  `X-Refund-Idempotency` header does not accept arbitrary punctuation:
  `player_cancel_<reservationId>`, `owner_cancel_<reservationId>`,
  `late_capture_<paymentId>`, `retry_<failedRefundId>_<uuid>`. This supersedes
  the colon-form examples in the Stage 1 API draft. Refund creation
  (`createRefundObligationInTx`) locks the payment row, rejects uncaptured
  payments and non-failed refund sums exceeding the captured amount with
  `409 REFUND_NOT_ALLOWED`, and inserts under the same lock.
- **Refund executor semantics:** the executor claims `PENDING` rows and
  `PROCESSING` rows without a `provider_refund_id`. The gateway refund call is
  outside the transaction. A timeout/unknown outcome keeps the row `PROCESSING`
  with `last_error` and later ticks retry with the same key (the gateway
  deduplicates to one refund). A definite gateway rejection (4xx except
  408/429) marks it `FAILED`, opens a deduplicated `REFUND_FAILED` issue
  (`provider_ref` = `local:<refundId>` when no gateway id exists), writes
  `refund_failed` outbox and audit rows. A gateway response that does not match
  payment id/amount/currency opens `REFUND_STATUS_MISMATCH` and leaves the row
  retryable. Admin retry creates a new `PENDING` row/key and keeps the failed
  row; a `SUCCEEDED` refund is never downgraded.
- **Database-polling workers instead of BullMQ until Stage 5:** `server.ts`
  starts three interval workers (`startBackgroundWorkers`): refund executor
  (`REFUND_WORKER_INTERVAL_MS`, default 5 s), expiry sweeper
  (`EXPIRY_SWEEPER_INTERVAL_SECONDS`, default 30 s), and reconciliation
  scheduler/runner (`RECONCILIATION_INTERVAL_MINUTES` default 15,
  `RECONCILIATION_WINDOW_HOURS` default 24, `RECONCILIATION_POLL_INTERVAL_MS`
  default 5 s). Ticks do not overlap, timers are unref'd, and `createApp()`
  starts none, so tests invoke worker ticks directly and worker behavior is
  deterministic. Outbox rows are written in the same transactions as the
  business change but stay `PENDING`; the outbox dispatcher, BullMQ/SMTP email
  worker, and reminders delivery remain Stage 5. Adding Redis/BullMQ later will
  not change API contracts.
- **Reconciliation engine:** the scheduler creates a `RUNNING` run only when
  none is running, guarded by `pg_advisory_xact_lock(hashtext(
  'turfbook_reconciliation_schedule'))`. The runner claims a run with
  `pg_try_advisory_lock(hashtext('turfbook_reconciliation_run'),
  hashtext(runId))`, marks it `FAILED` with `error_message` on exception, first
  sweeps expired holds (limit 500) and retries up to 50 `RECEIVED`/`FAILED`
  webhook events, then compares local non-terminal and window records with the
  gateway. It applies missed captures through `applyCapture` (propagating the
  run id), closes stale unpaid orders/payments as `CLOSED` with a
  `STALE_PENDING` issue, syncs refund states, and records
  `MISSING_LOCAL_PAYMENT`, `PAYMENT_STATUS_MISMATCH`, `AMOUNT_MISMATCH`,
  `MISSING_LOCAL_REFUND`, `REFUND_STATUS_MISMATCH`, `STALE_PENDING`, and
  `REFUND_FAILED` issues. Open issues dedupe per `(type, provider_ref)`; later
  runs refresh the open row and relink `run_id`. `paymentsChecked`/
  `refundsChecked` include gateway-only records; `issuesFound` counts distinct
  open issues touched. Re-processing a completed run is idempotent.
- **Admin P1 endpoints:** all sit under the admin role guard and shared admin
  limiter. `POST /admin/reconciliation/runs` hardcodes provider `razorpay`,
  creates a `RUNNING` run, and returns `202 { runId, status }` (no BullMQ
  enqueue). Issues list supports `status` filter and pagination. Issue PATCH is
  `OPEN`-only (`409 ALREADY_PROCESSED` with `details: { issueId, status }`
  afterwards), note trimmed 1–1000 chars, audit `reconciliation_issue.resolved`.
  Refund retry is `FAILED`-only (`422 REFUND_NOT_RETRYABLE` with
  `details: { refundId, status }`), audit `refund.retry_requested`, returns `202`
  with the new refund DTO.
- **Cancellations, waitlist, and owner bookings:** player cancel
  (`POST /bookings/:id/cancel`) and owner cancel
  (`POST /owner/bookings/:id/cancel`, reason required 1–500 chars) share a
  10/min per-user limiter (`rl:bookings_cancel:<userId>`), require
  `Idempotency-Key`, and refuse slots that have started (`409
  BOOKING_STARTED`). Player cancel refunds in full when database time is
  `<= start_at - cancellation_cutoff_hours`; owner cancel always refunds a paid
  booking. Unpaid payments close with no refund. Capture and cancellation
  serialize on the reservation/turf locks. Waitlist `POST /waitlist` and
  `DELETE /waitlist/:id` share a 20/min per-user limiter
  (`rl:waitlist_write:<userId>`); join locks turf `FOR SHARE` then active slot
  claims `FOR SHARE` so it cannot race a release into an orphan `WAITING` row;
  decline, expiry, late capture, and cancellation all use the same release/
  next-offer helper (`waitlist_offer:<entryId>` outbox). `GET /waitlist/me`
  projects a stale expired offer as `EXPIRED` in the response without mutating
  rows or offering the slot. `GET /owner/turfs/:id/bookings` supports local date
  ranges (both or neither, max 366 days), status filter, and pagination.
- **Committed stale-hold expiry pre-step (revises ADR-013):** hold creation and
  block creation expire overlapping stale holds in a separate committed
  transaction before the main transaction. If the later insert hits the
  exclusion constraint (`409 SLOT_UNAVAILABLE` / `409 BLOCK_CONFLICT`), the
  expiry and any waitlist offer it created remain; the main transaction's work
  rolls back. Idempotent replay of an unexpired hold key skips the pre-step.

**Consequences.** Every payment correctness path (verify, webhook, retry,
reconciliation) shares one lock order and one state transition routine, so race
outcomes are limited to confirm-vs-cancel serialization. Refund execution cannot
lose work on a crash because the queue is the `refunds` table itself. Until
Stage 5, outbox delivery, reminders, owner stats, waitlist UI, and the React
frontend are absent; real Razorpay checkout requires test keys in `.env`, while
the fake gateway plus signed simulated webhooks verify the same behavior
locally. Database polling is simple and adequate at portfolio scale; BullMQ can
replace polling in Stage 5 without changing API responses.

---

## ADR-015: Stage 4b frontend — plain React SPA, server-authoritative data, server-clock holds

**Context.** The Stage 4 API exposes the full `/api/v1` contract, but there
were no browser screens. Real players and owners need usable flows before wider
features (waitlist UI, email, dashboards, admin reconciliation UI) are worth
building. The frontend should stay small, typed, easy to review, and completely
subordinate to the API's domain rules so it cannot drift from server time
zones, slot grids, pricing, or authorization.

**Decision.**

- **Stack and structure:** React 19 + TypeScript (strict, `noUnusedLocals`,
  `noUnusedParameters`) + Vite 8 + React Router 7. Runtime dependencies are only
  `react`, `react-dom`, and `react-router-dom`; there is no UI kit, CSS
  framework, global state library, or data-fetching library. All styles live in
  one hand-written `web/src/styles.css` with CSS custom properties. Routes in
  `App.tsx` share a `Layout`; `ProtectedRoute` redirects signed-out users to
  `/login?next=...` and blocks wrong-role pages with a friendly panel, but the
  API remains the only security authority.
- **Same-origin dev setup:** Vite listens strictly on port 5173 and proxies
  `/api` to `http://localhost:3000` with `changeOrigin: false`. The browser calls
  relative `/api/v1/...` URLs, keeps `Origin: http://localhost:5173` matching
  `APP_ORIGIN`, and sends the HttpOnly session cookie with same-origin
  `credentials: 'include'` fetches. No CORS relaxation is needed.
  `AuthProvider` restores the session via `GET /auth/me` on load and updates it
  after login, register, logout, and explicit refreshes.
- **API is the source of truth:** slot times, local date labels, the turf's IANA
  time zone, availability statuses, prices, pagination, and validation messages
  all come from the API. The browser formats integer paise as INR and converts
  rupee inputs to paise, but does not generate slots or calculate prices.
  `ApiError` preserves the server's `code`, `message`, `details`, `requestId`,
  and `Retry-After`; `errorMessage()` appends field-level validation details.
- **Server-clock countdowns:** the API already sends `X-Server-Time` on every
  response. `api()` records the offset between that header and the browser
  clock, and `serverNow()` drives the hold countdown hook. A skewed client clock
  therefore cannot make a hold look valid longer than the server allows. When
  the countdown reaches zero, the booking page refreshes once after a short
  delay so expiry/status changes become visible.
- **Idempotent client mutations:** hold creation generates a UUID
  `Idempotency-Key` per chosen slot and reuses it when retrying the same slot
  after a network error (the key is cleared after any server response for a
  different request outcome). Cancellations send a fresh key per request.
- **Payments in the browser:** pressing **Pay** calls
  `POST /bookings/:id/payment-order`, and only then loads the Razorpay Checkout
  script (`https://checkout.razorpay.com/v1/checkout.js`) on demand. Checkout
  opens with the server's `razorpayKeyId`, order id, amount, currency, prefill,
  and booking note. Fake-gateway orders (`order_fake_...`) can never open
  Checkout because the fake gateway has no browser SDK; the UI shows a clear
  warning. A missing key id shows a configuration error. The signed Checkout
  response is sent to `/payments/razorpay/verify`; the UI reports confirmed,
  late/unallocated-with-refund, uncaptured (`202`), `PAYMENT_NOT_VERIFIED`,
  `PAYMENT_GATEWAY_ERROR`, `payment.failed`, and dismissed-Checkout outcomes,
  then refreshes the booking. Nothing is marked confirmed client-side.
- **Owner and admin screens:** the owner studio covers details/status, weekly
  hours, peak prices, blocked dates, and bookings with cancellation. Schedule
  editors compose full-replacement payloads for the existing `PUT` endpoints.
  The admin screen lists/filters applications, approves after confirmation,
  rejects with a prompted reason, and filters/inspects the audit log. Known
  conflict errors such as `BLOCK_CONFLICT`, `BOOKING_STARTED`, and
  `BOOKING_NOT_CANCELLABLE` are shown next to the action and refresh relevant
  state.
- **Responsive, dependency-free styling:** breakpoints at 1020, 920, 680, and
  520 px collapse grids, scroll the nav and wide tables, and stack forms and
  schedule rows. Focus-visible outlines and `prefers-reduced-motion` are
  respected. No external fonts or images are required.

**Alternatives considered.** A component kit (MUI, Chakra, shadcn) or
Tailwind was rejected for this stage to keep the dependency surface and
toolchain small; TanStack Query/Redux were rejected because each screen needs
only a handful of requests and explicit refresh after actions. Storing tokens
in `localStorage` with JWTs was rejected because it conflicts with the existing
HttpOnly cookie sessions and adds XSS exposure. Client-side slot generation or
price math was rejected to avoid duplicating time-zone/DST/pricing rules.
Enabling CORS instead of the Vite proxy was rejected because same-origin
proxying keeps Origin checks strict and mirrors a reverse-proxy deployment.
Polling or websockets for live updates were deferred; Stage 4b refreshes on
user action and after key events.

**Consequences.** The frontend stays small (44 build modules; about 106 KB
gzipped JS) and cannot easily diverge from API rules. The trade-off is manual
refreshing in a few places: an approved owner presses **Refresh status** in the
owner hub, and asynchronous webhook-driven status changes (refund settlement,
late captures) appear after a refresh or reload. Those are acceptable for Stage
4b and can be improved with polling in Stage 5. Because real Razorpay keys and
a public webhook tunnel are not configured yet, the browser payment wiring was
verified only against mocked `payment-order`/`verify` responses and a mocked
Checkout script; the real API booking stayed `HELD`. The one-off Playwright
browser smoke lives outside the repo until the automated E2E suite in Stage 7.
Waitlist UI, owner stats, admin reconciliation UI, and deeper mobile/accessibility
polish remain Stages 5–6; final visual polish and deployment follow later.

---

## ADR-016: Stage 5 email delivery, waitlist UI, owner stats, and reconciliation console

**Context.** Stage 4 wrote `outbox_messages` rows inside domain transactions but
nothing delivered them; the partner portal, waitlist, and reconciliation
contracts existed only as API targets or admin endpoints with no browser
surface. Stage 5 closes the operational loop for real players, owners, and the
operator: customers receive confirmations, reminders, cancellation/refund
notices, and waitlist offers by email; owners can see collections, refunds, and
occupancy; players can manage waitlist entries and pay for offers; admins can
watch reconciliation runs, triage issues, and retry failed refunds. Tests must
still avoid starting timers or background workers via `createApp()`.

**Decision.**

- **Outbox stays the durable queue; BullMQ is the transport.** The dispatcher
  tick first recovers stale claims, then claims due `PENDING` rows with
  `FOR UPDATE SKIP LOCKED`, marks them `ENQUEUED`, commits, and adds a BullMQ
  job to queue `outbox-emails` with deterministic id `outbox-<uuid>`
  (`outboxJobId()`; BullMQ reserves `:` for legacy job ids). Failed enqueueing
  resets the row to `PENDING`. BullMQ job options carry the attempt budget and
  exponential backoff (`OUTBOX_MAX_ATTEMPTS=5`, `OUTBOX_RETRY_BACKOFF_MS=5000`).
  A Redis flush cannot lose mail because the outbox table remains the source of
  truth and the dispatcher re-discovers `PENDING`/stale rows.
- **SMTP worker with explicit failure semantics.** A nodemailer transport sends
  mail (`Mailpit` at `localhost:1025` in development; `SMTP_HOST` and
  `EMAIL_FROM` are required in production). The worker claims an `ENQUEUED` row
  as `PROCESSING`, renders and sends, and marks `SENT`. Transient failures put
  the row back to `ENQUEUED` with `attempts`/`last_error` and throw so BullMQ
  retries with backoff; `createOutboxWorker` derives `maxAttempts` from
  `job.opts.attempts` so the database's terminal `FAILED` transition happens on
  the same final attempt as BullMQ's budget. Malformed templates or payloads are
  terminal `FAILED` immediately without retrying. The dispatcher recovers
  `ENQUEUED` rows past `OUTBOX_ENQUEUED_STALE_SECONDS` (default 120 s) and
  `PROCESSING` rows past `OUTBOX_CLAIM_TIMEOUT_SECONDS` (default 300 s); a
  retried stalled job may also reclaim a stale `PROCESSING` row. Migration
  `0003_stage5_email_delivery.sql` adds `outbox_stale_processing_idx` for that
  recovery query. Delivery is at-least-once: a crash after SMTP acceptance but
  before marking `SENT` can duplicate an email.
- **Reminders are re-validated at send time.** Confirmation inserts
  `booking_reminder_24h`/`booking_reminder_2h` rows only when the reminder time
  is still in the future. Cancellation calls `cancelRemindersForBooking()` in
  the same transaction to mark `PENDING`/`ENQUEUED` reminders `CANCELLED`; the
  worker also re-checks in the database that the booking is still `CONFIRMED`
  and `start_at > now()` immediately before sending and cancels the row
  otherwise. The `booking_cancelled` template reads the optional nested
  `refund` block (cancellation payloads have no top-level amount/currency) and
  renders a no-refund message when nothing was captured.
- **Waitlist DTO and UI.** `WaitlistEntryDto` gains an additive `turf: { id,
  name, city, timezone }` object on `POST /waitlist` and `GET /waitlist/me` so
  cards can link to the turf without per-entry fetches. Turf detail pages show
  a **Join waitlist** button on qualifying slots, reuse one idempotency key per
  slot across retries, redirect signed-out users to `/login?next=...`, and map
  `409 SLOT_AVAILABLE`, `409 ALREADY_WAITLISTED`, `409 ALREADY_HAS_SLOT`, and
  `422 WAITLIST_NOT_ALLOWED` to explicit messages. `/waitlist` shows each entry's
  status/position/offer, uses the existing `X-Server-Time` offset for the
  countdown, projects an expired offer to `EXPIRED` client-side and triggers one
  silent refresh, links **Pay & confirm** to `/bookings/:offer.bookingId`, and
  withdraws or declines through `DELETE /waitlist/:id` with a confirmation
  dialog.
- **Owner stats as a SQL ledger view.** `GET /owner/turfs/:id/stats?from&to`
  takes inclusive local dates in the turf timezone (default: current local month
  from the database clock; 366-day maximum; `400 VALIDATION_ERROR` on invalid
  input). It sums `PAID` payments for `BOOKING` reservations starting in the
  range, groups refunds into succeeded/pending(`PENDING`+`PROCESSING`)/failed,
  sets `netEarningsMinor = grossCollectedMinor - refundedMinor`, counts
  `CONFIRMED` bookings for `bookedSlots`, and generates `scheduledSlots` from the
  turf's current schedule for every date in the range;
  `occupancyPercent = round(bookedSlots / scheduledSlots * 100, 1)` (0 when no
  scheduled slots). A DRAFT turf is visible to its owner; another owner's or an
  unknown turf returns 404. The owner UI's **Earnings & occupancy** tab
  validates the same range rules, displays the API figures and occupancy bar,
  and labels them explicitly as a test-mode ledger, not settled payouts.
- **Admin reconciliation console.** The admin page has tabs for applications,
  reconciliation, and audit. The reconciliation tab defaults to `OPEN` issues
  with pagination, expands `details` as JSON, resolves or ignores an issue with
  an optional note (max 1000 chars) and confirms the action, retries a
  `REFUND_FAILED` issue behind a confirmation dialog, and triggers
  `POST /admin/reconciliation/runs` then polls `GET /admin/reconciliation/runs/:id`
  every 900 ms (up to 60 attempts) before refreshing the list. The UI never
  flips payment/refund state locally; issues remain the operator's audit trail.

**Alternatives considered.** Sending email inline in the API request (rejected:
slow responses, lost mail on SMTP failure, and no retry); putting the only copy
of a pending email in Redis/BullMQ (rejected: a Redis loss would drop
notifications; outbox rows remain durable in Postgres, and the dispatcher
recovers stale claims); a separate worker process/service (deferred: one
process is simpler for a portfolio deployment, and `server.ts` already isolates
the worker boundary for a later split); server-only expiry projection for
waitlist offers (rejected as the only mechanism: client projection with the
server-clock offset plus a silent refresh gives immediate UI feedback while the
sweeper performs the authoritative transition); computing stats in the browser
or storing pre-aggregated counters (rejected: SQL over the ledger is simpler and
cannot drift, and portfolio-scale data does not need rollups); auto-retrying a
failed refund directly from the console without an explicit admin action
(rejected: creating a new refund row stays an intentional, confirmed operation
that preserves the failed row for history).

**Consequences.** The local stack now demonstrates the full loop: booking →
payment webhook → confirmation/reminder emails in Mailpit → cancellation/refund
notices → waitlist offer email and payment → owner stats → admin reconciliation
triage and retry. At-least-once email delivery can occasionally duplicate a
message; the `booking_cancelled` template bug that stranded historical dev DB
rows in `FAILED` is fixed for new rows, but historical `FAILED` rows remain in
place as dev artifacts. The fake payment gateway keeps no durable order state,
so a payment captured only through a simulated signed webhook is absent at the
gateway and reconciliation correctly opens `PAYMENT_STATUS_MISMATCH` for it;
this is a test-mode limitation, not a production behavior. Owner stats are a
test-mode ledger: no gateway fees, taxes, or payouts are modelled, historical
ranges use the current schedule, and owner blocks are not subtracted from
scheduled slots. The admin poller gives up waiting after about 54 seconds and
leaves manual refresh available. Real Razorpay test-mode checkout and webhook
delivery still require user-supplied test keys and a public HTTPS tunnel.
Build size after Stage 5 (measured): web `tsc --noEmit` + Vite build succeeded
with 45 modules, JS 382.80 kB (gzip 112.38 kB), CSS 35.40 kB (gzip 8.20 kB).

---

## ADR-017: Stage 6 accessibility and mobile polish with native browser primitives

**Context.** The Stage 4b/5 React app worked end to end but still had desktop-first
gaps: destructive confirmations used `window.confirm`/`window.prompt`, inline
confirmations dropped focus, tabs were mouse-only button rows without tab
semantics, wide tables had no labelled keyboard-focusable scroll region, there
was no skip link or per-route document title, route changes did not move focus,
placeholders and past slots failed contrast checks, controls were often below
44 px on phones, and the mobile header hid navigation links in a horizontal
scroller. The stage had to fix these without adding a UI dependency or changing
the API contract.

**Decision.**

- **Use native `<dialog>` for decision dialogs.** A shared `Dialog` component
  calls `showModal()` and relies on the browser for the top layer, inert
  background, and Escape behavior. It adds `aria-modal`, `aria-labelledby`,
  optional `aria-describedby`, body scroll locking, a `busy` guard so Escape and
  backdrop clicks cannot close an in-flight request, and explicit focus
  restoration to the trigger or `main#main-content` when the trigger unmounts.
  Initial focus order is explicit `[data-autofocus]` (safe cancel-style action or
  the reason textarea where that is the task) → first field → the dialog itself.
  It replaces `window.prompt` for owner-application rejection and
  `window.confirm` for approve, retry failed refund, remove blocked date,
  withdraw from waitlist, and decline an offer. No `window.confirm`/`prompt`/
  `alert` calls remain in `web/src`.
- **Keep inline confirmations inline, but manage their focus.** Booking detail
  cancellation, owner booking cancellation in Manage → Bookings, and the admin
  resolve/ignore form stay in context rather than becoming dialogs. Each is a
  `role="group"` labelled by its heading; opening moves focus to the heading or
  reason/note field, cancelling returns focus to the trigger, and success focuses
  main when the trigger disappears. The admin action row stays mounted with the
  `hidden` attribute while the inline form is open so the original trigger DOM
  node survives and can receive focus on cancel; after a successful resolve the
  trigger ref is cleared and focus falls back to main because the refreshed list
  removes that issue's actions.
- **Shared tab and table primitives in `ui.tsx`.** `TabList`/`TabPanel` implement
  roving `tabIndex`, Left/Right wrapping, Home/End, `aria-selected`,
  `aria-controls`, and panels labelled by their tab. `TableWrap` exposes a
  labelled `role="region"` with `tabIndex={0}`, a small-screen swipe hint,
  captions and `scope="col"` headers on each table, and an explicit ArrowLeft/
  ArrowRight handler that scrolls the region when the region itself is focused
  (browsers do not reliably scroll an overflow container from arrow keys alone).
- **Focus, landmarks, and titles.** `Layout` renders a skip link before the
  header, `main#main-content` (`tabIndex={-1}`), and moves focus to main and
  scrolls to top only after client-side pathname changes (not the initial load).
  `useDocumentTitle` sets `<title> · TurfBook` per route. `EmptyState` uses `h2`,
  `SectionHeader` takes a `titleId`, headings are ordered under one `h1` per
  audit page, and `html` uses `scroll-padding-top` for the sticky header.
- **Visible focus and contrast tokens.** Global `:focus-visible` is a 3 px solid
  `--green-700` ring with 2 px offset; keyboard-focused inputs add a second ring
  and a darker border. New `--control-line: #7a8f83` gives form-control borders
  3.45:1 on white; placeholders move to `#63766c` (4.84:1), past/blocked slot
  text to `#55655c` on `#eff2f0` (5.48:1), and invalid controls get a danger
  border via `aria-invalid`. Existing reduced-motion handling is kept.
- **Mobile/touch tokens.** At ≤920 px the header navigation wraps every link
  instead of scrolling horizontally; at ≤680 px the header becomes static, the
  table hint appears, dialog actions stack full-width at ≤520 px, long IDs wrap,
  and dialogs are capped at `min(540px, 100vw - 2rem)` wide and
  `calc(100dvh - 2rem)` tall. Under `max-width: 680px` or `pointer: coarse`,
  buttons, tabs, nav links, icon/alert close buttons, form controls, textareas,
  and checkbox pills get a 44 px minimum height, and form controls use 16 px text
  to avoid mobile browser zoom.
- **No new runtime dependency.** The patterns are local React components/hooks
  plus CSS; `package.json` is unchanged. This keeps the hand-written CSS
  architecture of ADR-015 and avoids pulling a component/focus-trap library in
  for six interaction patterns.

**Alternatives considered.** A headless component library plus a focus-trap
library (rejected: new dependencies and styling refactor for little gain; native
`<dialog>` already supplies the top layer, inert background, and Escape);
replacing inline confirmations with dialogs (rejected: the inline confirmation
preserves surrounding booking/reconciliation context and is already close to
where the user is looking); leaving `window.confirm` and only restyling buttons
(rejected: no accessible description, no safe default focus control, and
inconsistent keyboard/busy behavior); horizontal-scrolling mobile navigation
(rejected: hides links and is hard to discover with a keyboard or screen
reader); CSS-only contrast fixes without semantic changes (rejected: they would
not fix focus loss, tab semantics, or table region labelling); adding axe-core
or Pa11y to `web/` in this stage (deferred: the stage was scoped to
dependency-free fixes plus an outside-repo Playwright structural/DOM audit; a
committed automated accessibility check can be added with the Stage 7 E2E suite
or Stage 8 CI).

**Consequences.** The UI now works with keyboard-only navigation, exposes proper
tab/dialog/table semantics to assistive technology, and fits 360/390 px screens
without page overflow or hidden navigation. Measured after Stage 6: web
`tsc --noEmit` + Vite build clean with **47 modules**, JS 391.82 kB (gzip
115.10 kB), CSS 38.42 kB (gzip 8.84 kB); the dedicated Playwright accessibility
+ mobile smoke passed **273/273 checks** with no page errors. Limits: this is
automated browser/DOM verification, not manual screen-reader or real-device
testing, not an exhaustive WCAG 2.1 AA audit, and does not cover 200%/400% zoom
or forced-colors mode. Restoring focus for dialogs and inline forms relies on
the trigger still existing or on the documented `main` fallback; if a future
screen removes a trigger without providing that fallback, focus would fall to
`body`. The skip link initial focus, table arrow-key handler, and tab wrap
behavior are covered by the outside-repo smoke script; the script should move
into the repo with Stage 7's E2E tests.

## ADR-018: Stage 7 query/slot optimization, isolated load harness, concurrency races, and committed mobile E2E

**Context.** Requirements §5.3/§5.5 ask for E2E coverage of the main player,
owner, and admin journeys on a mobile viewport, a 100-concurrent-request
same-slot booking test, concurrent pay/cancel and waitlist races, duplicate
webhook coverage, and load tests before/after real optimizations with the
environment and limits reported honestly. Before this stage the API suite had
140 tests across 15 files against real Postgres/Redis, browser checks lived
outside the repo, and no load numbers existed. Stage 6 also suspected but could
not fully automate a mobile table overflow because `isMobile` emulation reports
an expanding `window.innerWidth` when content overflows.

**Decision.**

- **Optimize what the baseline measured, not guesses.** The baseline profile
  showed repeated queries and slot-generation CPU rather than missing indexes,
  so no indexes were added. Changes: `generateDaySlots` resolves the local day
  start once per date and derives slot/peak boundaries by adding elapsed
  milliseconds (Luxon keeps it DST-safe) with inline peak lookup; date-only
  helpers (`isValidLocalDate`, `addDays`, `daysBetweenInclusive`,
  `weekdayOfLocalDate`) use pure UTC calendar math; one JSON query
  (`loadScheduleRowsForTurfs`) loads hours + peak rules for many turfs and
  removes the per-turf N+1 on list/detail; the public list uses
  `count(*) OVER()` and falls back to a separate count only for empty pages;
  availability loads `turf + now()` in one query and opening hours + peaks +
  claims in one JSON query, then matches claims with a chronological pointer
  sweep; booking hold creation and its stale-hold pre-step each combine
  `turf + now()`. Adding indexes without evidence was rejected as write-cost
  without measured benefit.
- **Dedicated, self-verifying load harness.** `api/src/scripts/load-test.ts`
  (`npm run load:test`) derives a `*_load_test` database from
  `TEST_DATABASE_URL` and Redis DB 3 from `TEST_REDIS_URL` (also overridable
  with `LOAD_DATABASE_URL`/`LOAD_REDIS_URL`/`LOAD_PORT`), migrates, seeds a
  deterministic dataset (60 active + 4 inactive turfs, 400 players/sessions,
  900 confirmed claims, 400 hold slots), and spawns the compiled
  `dist/server.js` on port 3200 with `NODE_ENV=test`, `PAYMENT_GATEWAY=fake`,
  `TRUST_PROXY=true`, and long worker intervals so background jobs do not run
  during scenarios. Each scenario runs a 100-request warmup then fixed counts
  (list 1500 @ 50 concurrent, detail 1500 @ 50, availability 7 days 1000 @ 50,
  `POST /bookings` 400 @ 20 with distinct players/slots and per-worker
  `X-Forwarded-For` client IPs so per-IP rate limits are not the bottleneck).
  Any response other than the expected status fails the run, and a post-write
  DB check expects `reservations=1300` and `payments=400`.
- **Measured result (local loopback, one laptop, 2026-12-31).** Baseline →
  after: list p95 100.2 → 67.7 ms (RPS 650.9 → 1096.3), detail p95 104.8 →
  61.1 ms (630.0 → 980.8 RPS), availability p95 1122.9 → 118.8 ms (50.6 →
  457.7 RPS), hold creation p95 310.2 → 148.1 ms (83.8 → 177.5 RPS). All
  expected statuses and DB row counts matched. A synthetic slot-generation
  microbenchmark (1000 seven-day weeks, 77,000 slots) went from 21.33 to
  1.174 ms/week (~18×) — not a request-level metric. Environment: win32
  10.0.26300 x64, 16 logical CPUs (AMD Ryzen 7 5800H), 13.9 GiB RAM, Node
  v24.14.0, PostgreSQL 17.12 and Redis 7 in Docker on the same machine, no
  TLS/reverse proxy, synthetic data, sequential scenarios, fake gateway.
  Requirements §5.3 p95 targets are targets, not proof for the future deployed
  demo; they must be re-measured on that deployment.
- **Concurrency races use real DB transactions and direct session seeding.**
  `tests/bookings-concurrency.test.ts` seeds 100 distinct users + hashed
  sessions directly (avoiding 100 Argon2 logins) and races
  `POST /bookings` for one slot: exactly 1× 201, 99× 409 `SLOT_UNAVAILABLE`,
  zero 5xx/429, one `HELD` booking/payment (100000 paise)/completed idempotency
  key. `tests/waitlist-concurrency.test.ts` covers 24 concurrent joins
  (positions 1..24, duplicate wave 409, same-player double-key race → 201+409
  via the partial unique index), five concurrent expiry sweeps (one offer),
  three concurrent declines (next waiter offered once), and a pay-vs-decline
  race over two rounds: either payment wins (`CONFIRMED`/`PAID`,
  `FULFILLED`, next waiter stays `WAITING`) or decline wins (`DECLINED`, next
  waiter `OFFERED` with a fresh `HELD` hold/payment, late capture recorded
  `UNALLOCATED` with one full `PENDING` refund) — never both, never 5xx, and
  always exactly one active reservation on the slot. Duplicate webhooks,
  capture-vs-cancel, two-player hold races, and waitlist FIFO/expiry paths
  remain covered by the existing suites (now 17 files / 144 tests).
- **Committed Playwright mobile E2E in `e2e/`.** A separate package
  (`@playwright/test` 1.66.1, one worker, serial) drives a 390×844 context
  (`isMobile`, `hasTouch`, `deviceScaleFactor: 2`) using the system Edge
  channel (Chrome via `E2E_BROWSER_CHANNEL=chrome`). `global-setup.ts` derives
  a `<base>_e2e` DB from `TEST_DATABASE_URL` and Redis DB 2 from
  `TEST_REDIS_URL`, migrates it, starts the E2E API on `127.0.0.1:3100` and
  Vite on `localhost:5273` (with `VITE_DEV_PORT` / `VITE_API_PROXY_TARGET`
  overrides added to `web/vite.config.ts`), and kills both on teardown. Every
  test resets through `POST /api/v1/__e2e__/reset` (truncate app tables, flush
  Redis DB 2, reset fake gateway, reseed admin) and never touches dev data.
  Specs cover player (register/browse/filter/open/hold/mock-Checkout pay/
  cancel + refund, waitlist join/offer/pay, withdraw/decline), owner (apply →
  approve → draft/publish/edit/hours/peaks/blocks/stats → bookings filter/owner
  cancel + full refund), and admin (approve/reject with reason validation,
  reconciliation run via UI + worker control route + polling, audit filters,
  role cross-checks). Each journey also asserts mobile layout: no horizontal
  document overflow (measured against `document.documentElement.clientWidth`,
  because in mobile emulation `window.innerWidth` expands with overflowing
  content and hides the bug), 44 px minimum touch targets, 16 px form text,
  and in-viewport navigation.
- **Test-only server and control routes live outside the production app.**
  `api/src/scripts/e2e-server.ts` refuses to boot unless `NODE_ENV=test`, the
  DB name ends `_e2e`, the Redis DB is non-zero, and `RAZORPAY_KEY_SECRET` is
  set. It mounts `/api/v1/__e2e__` (`reset`, `payments/capture`,
  `reconciliation/process`, `refunds/process`) on the outer Express app before
  `createApp`, so production code never imports or registers them. It uses the
  fake gateway with an `order_e2e_` prefix (the page's fake-gateway guard blocks
  only `order_fake_*`) and starts no workers/timers; tests invoke workers
  explicitly. A Playwright route serves a mock `checkout.js`; its Pay action
  calls the capture control route through the Vite proxy and feeds the returned
  HMAC signature to the success handler, so the real browser → Vite proxy →
  `/payments/razorpay/verify` → `applyCapture` path runs with real Origin
  checks (`http://localhost:5273` matches `APP_ORIGIN`; API fixtures call
  `http://127.0.0.1:3100` with that Origin, and Vite proxies with
  `changeOrigin: false`).
- **Fix the real mobile overflow the suite exposed.** `position: absolute`
  `.sr-only` spans inside the non-positioned `.table-wrap` escaped the
  horizontal scroll container, extended document `scrollWidth` on the manage
  Bookings/Blocked-dates tabs, and panned the visual viewport when Playwright
  clicked a last-column action. `.table-wrap { position: relative; }` clips
  them inside the table region (CSS 38.42 → 38.44 kB); layout assertions
  measure `clientWidth` and Playwright auto-scrolls the region link into view.

**Alternatives considered.** Mocking `/payments/razorpay/verify` in the
browser (rejected: would skip signature verification and `applyCapture`);
mounting E2E control routes in `createApp` (rejected: test code in the
production bundle); running E2E against the dev DB / Redis DB 0 (rejected: data
loss risk); using Playwright's bundled browser download (not needed: the
developer machine already has Edge via system channel, keeping installs
smaller); adding indexes pre-emptively (rejected: baseline showed query/CPU
cost, not missing indexes); adding a JS load-test dependency such as k6/autocannon
(rejected for this stage: a small built-in `http` harness with expected-status
and DB-row verification avoids another runtime/tool dependency and is
reproducible with `npm run load:test`).

**Consequences.** The suite now has 17 test files / 144 API tests, 6 passing
mobile E2E tests (32.8s), and measured before/after load results. The E2E
suite is serial and Chromium/Edge-only, uses mocked Checkout + test-only
control routes, and is not visual regression or manual accessibility testing.
Load measurements are local loopback on one machine, not deployed-demo
numbers; real Razorpay test-mode checkout and live webhook delivery still
require user test keys in `.env` and a public HTTPS tunnel. No CI runs these
suites yet (Stage 8).

## ADR-019: Stage 8 observability, encrypted backups, production Compose stack, and CI/CD workflows

**Context.** Requirements §5.4 asks for structured request logs, liveness and
readiness probes, metrics and alert-worthy signals for webhook failures, open
reconciliation issues, failed refunds, hold-expiry backlog, and outbox backlog,
encrypted daily Postgres backups with a documented restore drill, Redis treated
as reconstructible, and RPO ≤24 h / RTO ≤1 h as goals until a drill is recorded.
The project had JSON logs and health endpoints, but no route template in logs,
no `/metrics`, no operator check, no backup scripts, no production images or
Compose stack, and no CI workflows. The repository still has no git commits or
remote, and no hosting credentials, so the production stack could only be
verified locally and the workflows could not be executed on GitHub.

**Decision.**

- **Low-cardinality request logs and Prometheus metrics without new runtime
  dependencies.** `requestContext` logs one JSON line per finished response
  with `requestId`, `userId` only when authenticated, `method`, `route`, raw
  `path` without query string, `status`, and rounded `durationMs`;
  `X-Request-Id` / `X-Server-Time` stay on responses. `routeLabel` uses the
  matched Express route template plus a segment-count prefix recovered from the
  raw path (Express unwinds `req.baseUrl` before the `finish` event) and never
  copies parameter values into the label; invalid-id requests still get
  `/api/v1/turfs/:id`, unmatched URLs collapse to `unmatched`, UUIDs in route
  paths collapse to `:id`. `GET /metrics` sits outside `/api/v1` and the rate
  limiter, returns Prometheus text `0.0.4`, optionally requires a constant-time
  bearer `METRICS_TOKEN`, and is not proxied by nginx. The registry is a small
  in-process Map-based counter/histogram (5 ms … 10 s buckets) plus process
  uptime/RSS; no Prometheus client library was added.
- **Database-backed operational signals and one shared threshold evaluator.**
  `collectOperationalSignals` runs one SQL round trip (2 s timeout on scrape)
  for: webhook `FAILED` rows, stale `RECEIVED`/`PROCESSING` webhook rows older
  than 5 minutes, `OPEN` reconciliation issues, `FAILED` refunds, expired
  `HELD` reservations awaiting the sweeper, due/in-flight outbox rows (future
  reminders excluded), terminal `FAILED` outbox rows, and age of the oldest
  overdue/in-flight outbox row. If the query fails, `/metrics` still returns
  HTTP 200 with `turfbook_db_up 0` and omits the DB gauges so Prometheus can
  alert. `npm run ops:check` prints the same signals/thresholds/alerts as JSON
  and exits `1` on a breach; thresholds are `OPS_MAX_*` env vars (defaults:
  `0` for error/backlog counts except outbox backlog `100` and oldest overdue
  `600` seconds).
- **Prometheus scrape config and rules in the repo, no Alertmanager yet.**
  `deploy/prometheus/prometheus.yml` scrapes `api:3000/metrics` every 15 s and
  loads `deploy/prometheus/alerts.yml` with 10 alert rules (API down, metrics DB
  unavailable, failed webhooks, stale webhooks, open reconciliation issues,
  failed refunds, hold-expiry backlog, outbox backlog, stalled outbox, outbox
  failures). Prometheus is an optional `monitoring` Compose profile bound to
  `127.0.0.1:9090`; without Alertmanager there is no paging receiver.
- **Dependency-free streaming AES-256-GCM encrypted backups.**
  `api/src/scripts/backup-postgres.ts` streams `pg_dump --format=custom
  --no-owner --no-privileges --compress=6` stdout directly through AES-256-GCM
  into `<db>-<UTC timestamp>.dump.enc` (never writes a plaintext dump), using
  magic `TURFBACKUP1\n` as GCM AAD, a random 12-byte IV, and the 16-byte auth
  tag. `BACKUP_ENCRYPTION_KEY` accepts exactly 32 bytes as 64 hex chars or
  base64, is never written or printed, and a wrong/tampered key or ciphertext
  fails authentication with no plaintext left behind. A sibling
  `.manifest.json` records SHA-256 of the encrypted file, bytes, database,
  `pg_dump` version, applied migration filenames, and timings; both files are
  mode `0600` in a `0700` directory. Retention prunes encrypted backups older
  than `BACKUP_RETENTION_DAYS` (default 14) after a successful run. The Compose
  `backup` loop runs once at start and then every
  `BACKUP_INTERVAL_SECONDS` (default 86400).
- **Restore drill against a scratch database.**
  `api/src/scripts/restore-drill.ts` picks the latest backup (or `--backup`),
  verifies the manifest SHA-256 when present, authenticates/decrypts with GCM,
  creates `<db>_restore_drill_<stamp>`, restores with `pg_restore --no-owner
  --no-privileges --exit-on-error`, verifies `schema_migrations` matches the
  manifest, checks the `reservations_no_overlap` exclusion constraint and
  `audit_logs_no_update_delete` trigger exist, reads row counts for key tables,
  drops the scratch DB with `WITH (FORCE)`, and prints a JSON report with
  timings and backup age. It never touches the live database; the manual
  cutover procedure is documented but was not executed.
- **Measured drills (2026-12-31, local Windows).** Host dev-DB drill: 175,975-byte
  encrypted backup in 644 ms; restore drill 2,299 ms total (decrypt 11 ms,
  create 210 ms, restore 1,713 ms, verify 63 ms, drop 258 ms), 3 migrations
  verified, constraints present, scratch DB dropped. Production Compose stack
  drill against seeded `turf_booking`: on-demand backup 71,306 bytes in 368 ms;
  restore drill **1,126 ms total** (decrypt 11 ms, create 114 ms, restore
  852 ms, verify 62 ms, drop 47 ms), backup age 3 s, manifest verified, 3
  migrations, both critical schema objects, `users=1`, scratch DB dropped;
  wrong-key run exited `1` with a GCM authentication error and no plaintext.
  A synthetic 30-day-old backup was pruned while recent files stayed.
- **Redis remains reconstructible, never the source of truth.** Postgres holds
  sessions, idempotency records, reservations, payments, refunds, outbox rows,
  and webhooks; Redis holds only rate-limit counters/lockouts and the BullMQ
  `outbox-emails` queue. On Redis loss the dispatcher's `recoverStaleOutbox`
  (15 s default) re-adds stale `ENQUEUED` rows after 120 s and stale
  `PROCESSING` rows after 300 s with deterministic `outbox-<uuid>` job ids from
  Postgres rows; rate-limit counters reset temporarily. No AOF/RDB restore is
  required for correctness.
- **Production images and Compose stack.** `api/Dockerfile` builds from the
  repo root so `db/migrations` are copied, runs the runtime as non-root `node`
  with PostgreSQL 17 client tools, sets `MIGRATIONS_DIR`, and health-checks
  `/health/ready`. `web/Dockerfile` + `web/nginx.conf` serve the Vite bundle
  with SPA fallback, `/healthz`, and an `/api/` proxy that preserves the
  browser `Origin` (for the API Origin check) and forwards `X-Request-Id` /
  forwarded headers; `/metrics` and the API port are not exposed through nginx.
  `docker-compose.prod.yml` has `postgres`, `redis`, one-shot `migrate`
  (`service_completed_successfully`), `api` (internal port 3000), `web`
  (published `WEB_PORT` default 8080), `mailpit` (loopback UI 8026),
  `backup` (daily loop on a named volume), and optional `prometheus` (loopback
  9090). `migrate` and `backup` disable the inherited API healthcheck because
  they do not run the HTTP server. `.env.production.example` documents the
  required env; production config validation still rejects `PAYMENT_GATEWAY=fake`
  and requires `APP_ORIGIN`, Razorpay test keys/webhook secret (when
  `PAYMENT_GATEWAY=razorpay`; amended by ADR-021), and SMTP config.
  Session cookies remain `HttpOnly; Secure; SameSite=Lax`, so a non-local
  deployment needs HTTPS termination in front of `web:8080` and
  `APP_ORIGIN` set to that origin. Off-host backup copy is documented as manual.
- **Local stack verification.** With a git-ignored `.env.production` using
  random local secrets and placeholder Razorpay values, Compose config
  validated, `turfbook-api:stage8-local` and `turfbook-web:stage8-local` built,
  `migrate` applied 0001–0003, API/web/postgres/redis reached healthy, admin
  was seeded, and `ops:check` returned `ok: true`. Through nginx:
  `/healthz` 200, `/` 200 with the app title, SPA fallback 200,
  `/api/v1/turfs` 200 with `X-Request-Id`, admin login 200 with
  `HttpOnly; Secure; SameSite=Lax` cookie, `/api/v1/auth/me` 200 `ADMIN`, bad
  Origin logout 403, logout 204, subsequent `/auth/me` 401. API JSON logs
  showed `requestId`, `userId`, route template, status, and duration; internal
  `/metrics` returned 200 text/plain; `promtool check config` passed (1 rule
  file, 10 rules); Prometheus reported target `turfbook-api` `up` scraping
  `http://api:3000/metrics` with `turfbook_db_up 1`. `.env.production`,
  volumes, and the stack were removed after verification.
- **CI/CD workflows and platform-aware E2E browser.** `.github/workflows/ci.yml`
  runs API typecheck/tests/build against Postgres 17 + Redis 7 services, web
  typecheck/build, the 6-test Playwright E2E suite with bundled Chromium and
  `--with-deps chromium`, and Docker Compose config + API/web image builds.
  `e2e/playwright.config.ts` defaults to system Edge only on Windows and
  bundled Chromium on Linux/CI, overridable with `E2E_BROWSER_CHANNEL`.
  `.github/workflows/publish.yml` pushes `ghcr.io/<lowercase-owner>/turfbook-api`
  and `turfbook-web` on `v*` tags or manual dispatch using `GITHUB_TOKEN` and
  `docker/metadata-action` / `docker/build-push-action`.
- **Final local checks.** API: typecheck clean, build clean, `npm test` → 19
  files / 152 tests passed (observability 5 tests including token auth and a
  route-label test asserting scanner paths never appear; backup crypto 3
  tests). Web: typecheck clean, build clean (47 modules; CSS 38.44 kB / 8.84 kB
  gzip; JS 391.82 kB / 115.10 kB gzip). E2E: typecheck clean, `npx playwright
  test` → 6 passed (36.6s) on the configured Windows Edge channel after the
  config change.

**Alternatives considered.** Adding a logging/metrics framework (Pino,
prom-client, OpenTelemetry) and a log shipper (rejected for this stage: JSON
logger and a tiny in-process registry keep dependencies zero and meet §5.4;
a real deployment would add a collector/aggregator). Making `/metrics` public
through nginx or admin-session-protected (rejected: Prometheus scrapes from the
private network; optional bearer token is simpler and works for any scraper).
Exposing `DATABASE_URL` directly in Compose (rejected: values are composed from
required URL-safe password vars so one source of env stays authoritative).
Using `pg_dump | gpg` (rejected: host-dependent GPG setup on Windows; Node
`crypto` AES-GCM is cross-platform and streams end to end). Storing plaintext
dumps or deriving AES-GCM nonces from a counter (rejected: plaintext defeats
encryption at rest; random 12-byte IVs are standard). Automatically uploading
backups off-host in Stage 8 (deferred: no storage credentials/target chosen;
documented as manual and called out as an RPO limitation). Treating Redis
persistence as durable state (rejected: Postgres outbox re-enqueue/recovery
already makes queue loss recoverable). Multi-replica/Kubernetes deployment or
Alertmanager paging (out of scope for a single-host portfolio demo; noted
limitations).

**Consequences.** Requirements §5.4 now has code, local verification, and a
runbook (`docs/operations.md`), and the API suite grew to 19 files / 152 tests
with 6 passing E2E tests. Honest limits: in-process HTTP counters/histograms
reset on restart and are per-process; DB gauges are queried on every scrape;
there is no log aggregator, Alertmanager notification path, WAL/PITR, or
automatic off-host backup copy. The ≤24 h RPO is a schedule target only if the
backup container/host stays up; the ~1.1 s restore drill on a 71 KB local
database is not a fresh-host RTO ≤1 h demonstration at production scale, and
the manual live-database swap procedure was not executed. At the time this ADR
was written, GitHub Actions, GHCR publish, Linux Playwright/Chromium execution,
and hosted deployment had **not** run because there was no commit/remote or
hosting credentials; real Razorpay test-mode checkout/live webhooks still need
user keys and a public HTTPS tunnel. One full Windows test run launched in
parallel with web/build checks crashed two Vitest worker forks; isolated reruns
passed all 152 tests, and CI runs the suites sequentially.

**Addendum (2026-12-31, published to GitHub).** The repository was committed
and pushed to <https://github.com/dhruvsingh895/turfbook> (public), superseding
the "no commit/remote" status above. GitHub Actions CI run `53019542695` on
`16efc98` passed all four jobs: API typecheck + 152 tests + build on Postgres 17
and Redis 7 services; web typecheck + build; the 6 mobile E2E tests on Linux
bundled Chromium; and Docker Compose config validation + API/web image builds.
Linux CI exposed and we fixed two issues that Windows Edge had masked: the
admin application card grid track overflowed by 2 px under Linux fallback fonts
(`grid-template-columns: minmax(0, 1fr)`, `min-width: 0`, non-shrinking badge,
`overflow-wrap: anywhere` on the applicant line), and the admin E2E test
asserted the transient "reconciliation waiting" line that the page's immediate
status poll could replace (it now waits for the `202` create response and the
stable `RUNNING` summary). The admin spec had its pending applicant emails
lengthened with unbreakable local parts so the wrap regression is caught on any
font metric; local reruns passed admin 3/3 (`--repeat-each=3`) and the full
suite 6/6 (48.9s), with CSS now 38.60 kB / 8.88 kB gzip. Publish workflow
dispatch `53019783157` built and pushed `ghcr.io/dhruvsingh895/turfbook-api` and
`ghcr.io/dhruvsingh895/turfbook-web` (`latest` + short-SHA tags); both were
pulled anonymously and run locally with Compose. A Cloudflare Quick Tunnel then
exposed the stack over public HTTPS, and `/healthz`, `/`, `/api/v1/turfs`, SPA
fallback, admin login (`HttpOnly; Secure; SameSite=Lax` cookie), `/auth/me`
`ADMIN`, bad-Origin logout 403, logout 204, post-logout 401, and `ops:check`
`ok: true` all passed through the tunnel.

**Follow-up addendum (2027-01-01).** After the addendum was pushed as `a7d1976`,
the Linux E2E job failed in the player search test: React Router commits
`setSearchParams` navigations in a transition, so the URL-mirroring effect in
`BrowsePage` could reset controlled search inputs after the user had typed the
next query, and the test's first post-search card assertion passed on the
pre-filter list. `065aa67` marks filter params applied by the form itself so the
URL catch-up no longer overwrites the draft inputs, and makes the test wait for
the filtered and empty `/api/v1/turfs` responses. Local reruns passed the full
suite 6/6 (45.5s) and the player spec 3/3 (`--repeat-each=3`); CI run
`53096281712` on `065aa67` passed all four jobs, with web JS at 392.01 kB /
115.17 kB gzip. Permanent cloud hosting with a domain/TLS, real Razorpay test
keys + live webhook, off-host backups, and production-volume restore/load
measurements remain pending for Stage 9; the tunnel is temporary and served from
the dev PC.

## ADR-020: Public demo on Render's free tier with a single-container image

**Context.** Stage 9 asked for a public HTTPS demo anyone can use. Railway
rejected creating a new project for the account, and the Render workspace
already used its one free Key Value instance for another project. Render's free
web service allows one Docker service, expires its free Postgres 30 days after
creation (14-day upgrade grace, then deletion), sleeps after ~15 minutes idle,
and blocks outbound SMTP on ports 25/465/587. Real Razorpay test keys were not
provided for the hosted demo.

**Decision.** Deploy one Render free Docker Web Service (`turfbook`,
`srv-dcrm7cfb9u1s73b1nnr0`, region `oregon`, repo `dhruvsingh895/turfbook`
branch `main`) at <https://turfbook-ycdr.onrender.com> with a Render free
Postgres 17 (`turfbook-db`, `dpg-dcrm6l2vcj2c73fo18sg-a`, `turf_booking_8542`).
`deploy/render/Dockerfile` combines the Node 24 API build, the Vite web bundle
served by nginx on `$PORT`, loopback Redis (in-memory, 64 MB), and loopback
Mailpit (capture only). `deploy/render/entrypoint.sh` starts the helpers, runs
idempotent migrations and `seed-admin.js`, waits for the API `/health/ready`,
then starts nginx; it derives `APP_ORIGIN` from `RENDER_EXTERNAL_URL` if unset,
and any child exit stops the container so Render restarts it. Helper logs are
discarded and Mailpit readiness is awaited because Render's platform probes
loopback ports with HTTP and caused protocol-error log floods. Placeholder
non-empty Razorpay values satisfy production config validation while no real
payments are made. External Postgres access is allowlisted to `0.0.0.0/0` so
local `ops:check` can connect over TLS with `sslmode=require`; the app uses the
internal URL.

**Alternatives rejected.** A separate Render Key Value service (workspace's
free instance already used), external managed Redis (more credentials and
network dependence for ephemeral rate-limit/queue state), an external SMTP
provider (no credentials; outbound SMTP is blocked on free services anyway),
and a paid host (user chose the free tier).

**Consequences.** The site is publicly usable over HTTPS with seeded demo
accounts and three turfs, and local + hosted verification passed (health, SPA
assets/fallback, public API, three role logins with `HttpOnly; Secure;
SameSite=Lax` cookies, wrong-Origin 403, and `ops:check` with `ok: true` and
all signals zero). Honest limits: the web service sleeps after ~15 min idle
(~1 min cold start); free Postgres expires `2027-01-31 08:27 UTC` (disposable
demo data); container disk/Redis/Mailpit are ephemeral; email is captured, not
delivered; paid checkout/webhooks fail with placeholder Razorpay keys; free
tier has 0.1 CPU / 512 MB RAM and no backups/SSH/one-off jobs; `/metrics` is
not public; no custom domain; the API-created service did not auto-deploy one
follow-up push (`bde4e65`), so deploys may need a dashboard/API trigger or
reconnecting the GitHub integration; deployed-host load measurements and a
fresh-host restore drill remain unexecuted. Amended by ADR-021: the public demo
now runs `PAYMENT_GATEWAY=demo` (clearly labelled simulated payments/refunds),
so checkout/webhooks no longer fail with placeholder Razorpay keys, while real
Razorpay test-mode checkout/webhooks remain unverified.

## ADR-021: Database-backed simulated demo gateway for keyless payment demos

**Context.** The Render public demo booted with placeholder Razorpay env values
to satisfy production validation, but `POST /bookings/:id/payment-order` called
Razorpay with those placeholders and failed with `401 BAD_REQUEST_ERROR`,
surfacing as `502 PAYMENT_GATEWAY_ERROR` ("Could not create a payment order.
Please try again."). No real Razorpay test keys were available, and the `fake`
gateway is intentionally rejected in production and is in-memory only.

**Decision.** Add `PAYMENT_GATEWAY=demo`, a third mode alongside `razorpay` and
`fake`. `DemoPaymentGateway(pool)` is database-backed, reports
`provider = 'demo'`, derives deterministic ids (`order_demo_<localPaymentId>`,
`pay_demo_<localPaymentId>`, `rfnd_demo_<localRefundId>`), and never contacts an
external provider. `PaymentOrderDto` adds `provider` and `simulated`; the
booking page uses them to render a clearly labelled demo panel ("Demo mode -
Simulated payment / No real money") that calls a new authenticated player-only
`POST /payments/demo/confirm` (strict `{ orderId }`, rate limited 20/min per
user, enabled only when the active gateway is demo, ownership-checked).
Confirmation synthesizes a captured payment and reuses `applyCapture`, so
idempotency, late-capture `UNALLOCATED` + `LATE_PAYMENT` refund, outbox/audit,
and admin reconciliation behavior stay shared with the Razorpay/webhook paths.
The demo gateway serves its read/refund contract from the local ledger and
reports refunds as processed immediately when the refund worker runs. Admin and
scheduled reconciliation runs use the configured gateway's provider (`demo`).
Production validation allows `demo` without Razorpay keys, still rejects
`fake`, and still requires Razorpay keys/webhook secret when
`PAYMENT_GATEWAY=razorpay`.

**Alternatives rejected.** Running `fake` in production (explicitly forbidden
and in-memory, so state would vanish across restarts/worker boundaries),
leaving placeholder Razorpay keys (payments remain broken), bypassing payments
only in the UI (inconsistent server state and untestable refunds), or requiring
real Razorpay keys for the public portfolio demo (unavailable).

**Consequences.** The hosted demo can exercise booking -> simulated payment ->
confirmation -> cancellation -> refund -> reconciliation with no external
credentials, and no real money can move because `demo` never calls Razorpay. It
is explicitly not a payment integration: Razorpay test-mode order creation,
Checkout, and signed webhooks remain unverified live until
`PAYMENT_GATEWAY=razorpay` with real test keys/webhook secret is configured and
tested. Payments/refunds labelled `demo` are simulated ledger entries; switching
providers does not convert old rows, so pending demo orders stop being
confirmable after switching away from `demo` (and pending Razorpay refunds
would fail under the demo gateway). Tests cover production config validation,
demo order creation/idempotency, confirm ownership/validation/disablement, late
capture + refund settlement, cancellation refund settlement, and reconciliation
provider/zero issues without needing external keys.

**Live verification (2027-01-01).** CI run `53117601617` on `ce55672` passed all
four jobs, including API 21 files / 162 tests, web typecheck/build, E2E 6/6, and
Docker builds. Render deploys `dep-dcrmsoajnfac739cmin0` and final
`dep-dcrmvbnlk1mc73ajtddg` on `ce55672` went live with `PAYMENT_GATEWAY=demo`;
the final deploy also removed the three placeholder Razorpay env variables.
Against <https://turfbook-ycdr.onrender.com>: `/healthz` 200 `ok`; a player hold
returned repeated `order_demo_<paymentId>` orders with `provider: "demo"`,
`simulated: true`, and empty `razorpayKeyId`; repeated demo confirm returned
`CONFIRMED`/`PAID`; cancellation produced a `PENDING` refund the worker settled
as `SUCCEEDED`; the DB ledger showed `payments.provider = 'demo'`,
`pay_demo_<paymentId>`, and `rfnd_demo_<refundId>`; an admin reconciliation run
recorded provider `demo`, status `COMPLETED`, 0 issues and 0 open issues; and
headless mobile Edge displayed the simulated payment panel ("No real money will
be charged.") and success message ("Simulated payment complete — your booking
is confirmed. No real money was charged."). All verification bookings were
cancelled, with confirmed ones refunded through the demo gateway.
