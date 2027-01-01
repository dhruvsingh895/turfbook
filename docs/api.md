# API design — TurfBook

Status: implemented through Stage 5 (backend + React frontend).
Implemented and tested: Stage 2 (auth, sessions, owner applications, admin
approval, audit log), Stage 3 (public turfs and availability, owner turf
management, opening hours, peak prices, owner blocks, hold creation,
own-booking reads), Stage 4 backend (Razorpay test-mode payment orders and
checkout verification, signed webhook inbox, refunds and retry, player/owner
cancellations, waitlist join/list/decline and offers, owner bookings list and
cancel, reconciliation runs/issues, and background expiry/refund/reconciliation
workers), Stage 4b frontend (React SPA for the player, owner, and admin flows),
and Stage 5 (transactional email delivery/reminders through the outbox and
BullMQ + SMTP, waitlist UI, owner earnings/occupancy stats, and the admin
reconciliation console). Outbox rows written by domain transactions are
delivered asynchronously by the email worker; email is never sent inline in an
API request. Base path: `/api/v1`. Content type: `application/json`. Anything
marked **P1** is an ops convenience added with reconciliation; it is not
required for the basic demo.

---

## 1. Conventions

| Topic | Rule |
|---|---|
| JSON casing | `camelCase` |
| Timestamps | ISO-8601 UTC with `Z`, e.g. `2030-01-07T04:30:00.000Z` |
| Local dates | `YYYY-MM-DD`, interpreted in the turf's timezone unless stated |
| Local times | `HH:mm` 24-hour, e.g. `18:30` |
| Money | Integer minor units in fields ending `Minor` (`100000` = ₹1,000.00) plus `currency: "INR"` |
| IDs | UUID strings |
| Single resource | `{ "data": { ... } }` |
| List | `{ "data": [ ... ], "pagination": { "page": 1, "limit": 20, "total": 42, "totalPages": 3 } }` |
| Error | `{ "error": { "code": "SLOT_UNAVAILABLE", "message": "...", "details": {}, "requestId": "..." } }` |
| Pagination | `page` (default 1), `limit` (default 20, max 100) |
| Request id | `X-Request-Id` echoed if supplied (8–100 chars of `A-Z a-z 0-9 . _ -`), otherwise generated as `req_<uuid>`; returned on every response and in logs |
| Server time | `X-Server-Time` (ISO-8601 UTC) is returned on every response, including errors, for hold countdowns |
| Body size | JSON bodies limited to 100 KB |
| Unknown fields | Request bodies use strict schemas: unknown properties (for example `role` on register) are rejected with `400 VALIDATION_ERROR` |
| Origin | Production frontend and API share one origin (Express serves the built React app or sits behind the same reverse proxy). Vite proxies `/api` to Express in development. |

`GET /health/live` returns 200 if the process is alive. `GET /health/ready`
checks Postgres (`SELECT 1`) and Redis (`PING`) and returns 200 or 503. Health
routes are outside `/api/v1` and are not rate limited.

---

## 2. Authentication and sessions

- On register/login the API creates a random 256-bit session token and sets the
  cookie `turf_session` with `HttpOnly`, `Path=/`, `SameSite=Lax`, and `Secure`
  in production. The database stores only SHA-256(token) in `sessions.token_hash`.
- Default session lifetime is `SESSION_TTL_HOURS=168` (7 days). Every login creates
  a new session, and if the request already carried a `turf_session` cookie that
  session is revoked in the same transaction (no session fixation). Logout sets
  `revoked_at` and clears the cookie.
- Every session-authenticated request loads the user and rejects inactive users or
  revoked/expired sessions with `401 UNAUTHENTICATED`. `last_seen_at` is refreshed
  at most once every 5 minutes (best effort, not awaited).
- **CSRF:** all browser-facing unsafe methods (`POST`, `PUT`, `PATCH`, `DELETE`),
  including register/login/logout and whether or not a valid session is present,
  must carry an `Origin` header matching `APP_ORIGIN`. If `Origin` is absent, a
  same-origin `Referer` may be used; otherwise reject with `403 FORBIDDEN`.
  The Razorpay webhook route is exempt because it is authenticated by signature
  and never reads cookies.
- **No roles in tokens/cookies.** The role is read from `users` on each request,
  so an owner approval or deactivation takes effect immediately.
- Public signup cannot choose a role. Admin accounts are created with a seed CLI.

### Authorization levels used below

| Label | Meaning |
|---|---|
| Public | No session required |
| Auth | Valid active session; any role |
| Player | Auth; resource must belong to the caller (ownership check) |
| Owner | Auth with `role = OWNER`; resource's `turf.owner_id` must equal caller id |
| Admin | Auth with `role = ADMIN` |

A caller who is not allowed to know a resource exists receives `404 NOT_FOUND`
rather than `403` (for example, a player reading another player's booking, or an
owner editing another owner's turf). Missing/wrong role on a non-resource route
(e.g. player calling an owner-only endpoint) returns `403 FORBIDDEN`.

---

## 3. Idempotency

`Idempotency-Key` is **required** on:

- `POST /bookings`
- `POST /bookings/:id/cancel`
- `POST /owner/bookings/:id/cancel`
- `POST /waitlist`

Header rules: 8–255 printable ASCII characters without spaces (`0x21`–`0x7E`).
A missing or malformed header returns `400 VALIDATION_ERROR` with
`details.fields = [{ "path": "Idempotency-Key", "message": "…" }]`. Generate a
new UUID per logical action on the client; reuse the same key when retrying that
action after a timeout or network error.

Behavior (stored in `idempotency_keys`, keyed by user + route scope + key):

| Situation | Response |
|---|---|
| First request completes | Normal response; status/body stored with the business change |
| Same key, same body, completed, within 24h | Exact stored status and body are replayed; no new side effects |
| Same key, different body hash | `422 IDEMPOTENCY_KEY_REUSED` |
| Concurrent duplicate while first is in progress | First commits; duplicate replays the completed response. If a stale `IN_PROGRESS` row is observed, `409 REQUEST_IN_PROGRESS` |
| First request fails validation or rolls back | Idempotency row is rolled back with it; the client may retry with the same key |
| Same key after the 24-hour retention window (`expires_at`) | Treated as a fresh request and the record is reset |

The request hash is SHA-256 of the canonical JSON of the validated request body
(object keys sorted, no `undefined` values). Business-rule errors detected inside
the transaction (for example `404`/`422`/`409` for the turf or slot) also roll
back the idempotency row, so the same key can be retried once the request is
fixed.

Some endpoints are naturally idempotent without the header:

- `POST /bookings/:id/payment-order` — one payment row per reservation; a
  `PENDING` payment returns its stored Razorpay order, and order creation uses
  the payment id as the Razorpay receipt plus a unique `provider_order_id` (see
  8.6).
- `POST /admin/owner-applications/:id/approve|reject` — state guard (`PENDING`
  only); a second decision returns `409 ALREADY_PROCESSED`.
- `DELETE /waitlist/:id` — terminal states are returned unchanged.
- Razorpay webhooks — deduplicated by provider event id.

---

## 4. Rate limiting

Initial configurable defaults (also in [requirements.md](requirements.md#52-rate-limits-initial-defaults-configurable)):

| Scope | Key | Limit |
|---|---|---|
| All `/api/v1` | IP | 300/min |
| `POST /auth/register`, `POST /auth/login` | IP | 10/min |
| Failed logins | normalized email | 5 failures / 15 min, then temporary block |
| `POST /bookings` | user | 20/min |
| `POST /bookings/:id/payment-order` | user | 20/min |
| `POST /payments/demo/confirm` | user | 20/min |
| Cancel endpoints | user | 10/min |
| Waitlist writes | user | 20/min |
| Admin routes | admin user | 120/min |
| `POST /webhooks/razorpay` | IP | 600/min |

Counters live in Redis (atomic fixed window that starts at the first request in
the window). Limited routes return `RateLimit-Limit`, `RateLimit-Remaining`, and
`RateLimit-Reset` (seconds until reset); a limited request returns `429
RATE_LIMITED` with `Retry-After`. The failed-login counter is stored separately
per normalized email for 15 minutes from the first failure and is cleared by a
successful login; while an account is locked, even the correct password gets
`429 RATE_LIMITED`. Auth and write routes return `503 SERVICE_UNAVAILABLE` if
Redis is unavailable; read-only public routes may continue.

Redis keys: `rl:global_ip:<ip>`, `rl:auth_ip:<ip>`, `rl:admin:<userId>`,
`rl:bookings_create:<userId>`, `rl:bookings_payment_order:<userId>`,
`rl:payments_demo_confirm:<userId>`,
`rl:bookings_cancel:<userId>` (shared by player and owner cancel),
`rl:waitlist_write:<userId>` (shared by join and delete),
`rl:webhook_razorpay:<ip>`, and `rl:login_fail:<normalized email>`. Client IPs
are taken from the socket unless `TRUST_PROXY=true` is set for one trusted
reverse proxy in front of the API. Public `GET /turfs*` reads use only the
global per-IP limiter, which fails open when Redis is unavailable; the webhook
limiter also fails open. Auth, booking, payment-order, demo confirmation,
cancel, waitlist, and admin limiters fail closed.

---

## 5. Errors

```json
{
  "error": {
    "code": "SLOT_UNAVAILABLE",
    "message": "This slot is no longer available.",
    "details": { "turfId": "…", "startAt": "…" },
    "requestId": "req_01J…"
  }
}
```

`message` is safe to show to a user; `details` is optional structured context.
Validation errors use `code: "VALIDATION_ERROR"` and put field issues in
`details.fields` (for example `[{ "path": "startAt", "message": "Invalid datetime" }]`).

| HTTP | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | Malformed JSON or invalid input |
| 400 | `PAYMENT_NOT_VERIFIED` | Checkout signature failed or the payment/order does not match the local payment |
| 401 | `UNAUTHENTICATED` | Missing/expired/revoked session |
| 401 | `INVALID_CREDENTIALS` | Wrong email or password (generic message) |
| 401 | `INVALID_WEBHOOK_SIGNATURE` | Razorpay webhook signature failed |
| 403 | `FORBIDDEN` | Wrong role, bad/missing Origin on a cookie-auth mutation |
| 404 | `NOT_FOUND` | Resource missing or not visible to the caller |
| 409 | `EMAIL_TAKEN` | Registering an existing email |
| 409 | `ROLE_NOT_ELIGIBLE` | Owner application from an owner/admin |
| 409 | `APPLICATION_PENDING` | A pending owner application already exists |
| 409 | `ALREADY_OWNER` | Approving an application whose user is already an owner |
| 409 | `ALREADY_PROCESSED` | Resource is already in a conflicting processed state (owner application decision, already-paid/confirmed payment order, closed reconciliation issue) |
| 409 | `SLOT_UNAVAILABLE` | Slot has an active hold/booking/block at insert time |
| 409 | `SLOT_AVAILABLE` | Waitlist requested for a currently bookable slot |
| 409 | `ALREADY_HAS_SLOT` | Waitlist requested for a slot the caller already holds or has booked |
| 409 | `ALREADY_WAITLISTED` | Open waitlist entry already exists for this player and slot |
| 409 | `HOLD_EXPIRED` | Payment order requested for a non-active/expired/unpaid-closed hold |
| 409 | `BOOKING_STARTED` | Cancelling a booking whose slot has already started |
| 409 | `BOOKING_NOT_CANCELLABLE` | Cancelling a booking in a state that cannot be cancelled |
| 409 | `REFUND_NOT_ALLOWED` | Refund would exceed the captured payment amount, or the payment is not captured |
| 409 | `BLOCK_CONFLICT` | Owner block overlaps an active hold/booking or another block |
| 409 | `TURF_HAS_ACTIVE_BOOKINGS` | Changing slot length/cutoff while future bookings/waitlist exist |
| 409 | `INVALID_TURF_STATE` | Disallowed status transition for a turf |
| 409 | `REQUEST_IN_PROGRESS` | Stale concurrent idempotency record |
| 413 | `PAYLOAD_TOO_LARGE` | JSON body exceeds 100 KB |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Unsupported request encoding or charset |
| 422 | `INVALID_SLOT` | Not a canonical future slot of an active turf (or past) |
| 422 | `IDEMPOTENCY_KEY_REUSED` | Idempotency key reused with a different body |
| 422 | `WAITLIST_NOT_ALLOWED` | Waitlist requested for a blocked/unscheduled/past slot |
| 422 | `REFUND_NOT_RETRYABLE` | Refund is not in a retryable failed state (`details: { refundId, status }`) |
| 429 | `RATE_LIMITED` | Limit exceeded; see `Retry-After` |
| 500 | `INTERNAL_ERROR` | Unexpected server error (no internals leaked) |
| 502 | `PAYMENT_GATEWAY_ERROR` | Payment gateway (Razorpay) unavailable or returned an error |
| 503 | `SERVICE_UNAVAILABLE` | Redis/DB dependency unavailable for a required operation |

---

## 6. Core JSON shapes

### User

```json
{
  "id": "3f0c…",
  "email": "asha@example.com",
  "fullName": "Asha Rao",
  "phone": null,
  "role": "PLAYER",
  "isActive": true,
  "createdAt": "2026-12-28T09:00:00.000Z"
}
```

### Turf (owner / detail shape)

```json
{
  "id": "a1b2…",
  "ownerId": "9c8d…",
  "name": "Green Field Turf",
  "description": "Floodlit 5-a-side turf near the metro.",
  "address": "12 FC Road, Shivajinagar",
  "city": "Pune",
  "sports": ["football", "cricket"],
  "timezone": "Asia/Kolkata",
  "slotMinutes": 60,
  "currency": "INR",
  "basePriceMinor": 100000,
  "cancellationCutoffHours": 24,
  "status": "ACTIVE",
  "openingHours": [
    { "weekday": 1, "opensAt": "06:00", "closesAt": "10:00" },
    { "weekday": 1, "opensAt": "18:00", "closesAt": "23:00" }
  ],
  "peakPrices": [
    { "id": "77aa…", "weekday": 1, "startsAt": "18:00", "endsAt": "22:00", "priceMinor": 150000 }
  ],
  "createdAt": "2026-12-28T09:10:00.000Z",
  "updatedAt": "2026-12-28T09:10:00.000Z"
}
```

Public list items omit `openingHours`, `peakPrices`, `address`, `description`, and
`status` (they are always `ACTIVE`) but include `id`, `name`, `city`, `sports`,
`timezone`, `slotMinutes`, `basePriceMinor`, `currency`, `cancellationCutoffHours`.

### Booking (player view)

```json
{
  "id": "b1c2…",
  "turfId": "a1b2…",
  "turf": { "id": "a1b2…", "name": "Green Field Turf", "city": "Pune", "timezone": "Asia/Kolkata" },
  "playerId": "3f0c…",
  "status": "HELD",
  "startAt": "2030-01-07T04:30:00.000Z",
  "endAt": "2030-01-07T05:30:00.000Z",
  "holdExpiresAt": "2026-12-28T09:20:00.000Z",
  "currency": "INR",
  "amountMinor": 100000,
  "priceBreakdown": [{ "peak": false, "priceMinor": 100000 }],
  "payment": {
    "id": "d4e5…",
    "status": "PENDING",
    "amountMinor": 100000,
    "currency": "INR",
    "paidAt": null
  },
  "refunds": [],
  "cancelledAt": null,
  "cancellationReason": null,
  "createdAt": "2026-12-28T09:10:00.000Z",
  "updatedAt": "2026-12-28T09:10:00.000Z"
}
```

`holdExpiresAt` is non-null only when `status = "HELD"`. Booking status is one of
`HELD`, `CONFIRMED`, `CANCELLED`, `EXPIRED`; payment status is one of `CREATED`,
`PENDING`, `PAID`, `UNALLOCATED`, `CLOSED`; refund status is one of `PENDING`,
`PROCESSING`, `SUCCEEDED`, `FAILED`. Owner views add
`player: { id, fullName, email }`. Refund objects are
`{ id, amountMinor, status, reason, processedAt, createdAt }`; refund reasons are
`PLAYER_CANCELLED`, `OWNER_CANCELLED`, `LATE_PAYMENT`, `DUPLICATE_PAYMENT`,
`ADMIN_ACTION`.

### Owner block

```json
{
  "id": "e6f7…",
  "turfId": "a1b2…",
  "startDate": "2027-01-15",
  "endDate": "2027-01-16",
  "startAt": "2027-01-14T18:30:00.000Z",
  "endAt": "2027-01-16T18:30:00.000Z",
  "note": "Turf maintenance",
  "createdAt": "2026-12-28T09:30:00.000Z"
}
```

`startDate`/`endDate` are local calendar dates in the turf timezone, both
inclusive (block covers from 00:00 on `startDate` to 24:00 on `endDate`; `startAt`
/ `endAt` are the corresponding UTC instants).

### Waitlist entry

```json
{
  "id": "f8a9…",
  "turfId": "a1b2…",
  "startAt": "2030-01-07T04:30:00.000Z",
  "endAt": "2030-01-07T05:30:00.000Z",
  "status": "OFFERED",
  "position": 1,
  "offer": {
    "bookingId": "b9d0…",
    "holdExpiresAt": "2026-12-28T09:45:00.000Z",
    "amountMinor": 150000,
    "currency": "INR"
  },
  "createdAt": "2026-12-28T09:00:00.000Z",
  "updatedAt": "2026-12-28T09:31:00.000Z",
  "turf": {
    "id": "a1b2…",
    "name": "Greenfield Turf",
    "city": "Pune",
    "timezone": "Asia/Kolkata"
  }
}
```

`offer` is non-null only for `OFFERED` entries. `position` is the 1-based FIFO
position among `WAITING` entries for the same slot (null for non-waiting
entries) and is informational only. `turf` is an additive Stage 5 field
returned by both `POST /waitlist` and `GET /waitlist/me`, so the UI can label
entries and link to `/turfs/:id` without a per-entry turf fetch.

---

## 7. Endpoint index

### Auth

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/auth/register` | Public | Create PLAYER account and session |
| POST | `/auth/login` | Public | Start session |
| POST | `/auth/logout` | Cookie (idempotent) | Revoke current session if present, clear cookie |
| GET | `/auth/me` | Auth | Current user + latest owner application |

### Owner applications and admin

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/owner-applications` | Player | Apply to become an owner |
| GET | `/owner-applications/me` | Auth | Own application history |
| GET | `/admin/owner-applications` | Admin | List/filter applications |
| POST | `/admin/owner-applications/:id/approve` | Admin | Approve pending application |
| POST | `/admin/owner-applications/:id/reject` | Admin | Reject pending application |
| GET | `/admin/audit-logs` | Admin | Read audit log |

### Public turfs and availability

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/turfs` | Public | Search ACTIVE turfs |
| GET | `/turfs/:id` | Public | ACTIVE turf detail |
| GET | `/turfs/:id/availability` | Public | Slots for a local date range |

### Owner

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/owner/turfs` | Owner | Create DRAFT turf |
| GET | `/owner/turfs` | Owner | List own turfs |
| GET | `/owner/turfs/:id` | Owner | Own turf detail |
| PATCH | `/owner/turfs/:id` | Owner | Update core fields / publish / deactivate |
| PUT | `/owner/turfs/:id/opening-hours` | Owner | Replace weekly hours |
| PUT | `/owner/turfs/:id/peak-prices` | Owner | Replace peak rules |
| GET | `/owner/turfs/:id/blocks` | Owner | List owner blocks |
| POST | `/owner/turfs/:id/blocks` | Owner | Block whole local days |
| DELETE | `/owner/blocks/:id` | Owner | Remove a block |
| GET | `/owner/turfs/:id/bookings` | Owner | Bookings on own turf |
| POST | `/owner/bookings/:id/cancel` | Owner | Cancel booking with full refund |
| GET | `/owner/turfs/:id/stats` | Owner | Earnings and occupancy for a local-date range |

### Player bookings, payments, waitlist

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/bookings` | Auth | Create hold (`Idempotency-Key` required) |
| GET | `/bookings` | Auth | Own bookings |
| GET | `/bookings/:id` | Auth | Booking detail (owner of booking, turf owner, or admin) |
| POST | `/bookings/:id/cancel` | Auth | Cancel own booking (`Idempotency-Key` required) |
| POST | `/bookings/:id/payment-order` | Auth | Create/reuse a gateway order (Razorpay or simulated demo) and return checkout data |
| POST | `/payments/razorpay/verify` | Auth | Verify Checkout result, apply capture (Razorpay mode only) |
| POST | `/payments/demo/confirm` | Auth | Complete a simulated demo payment (`demo` mode only) |
| POST | `/waitlist` | Auth | Join waitlist (`Idempotency-Key` required) |
| GET | `/waitlist/me` | Auth | Own waitlist entries |
| DELETE | `/waitlist/:id` | Auth | Withdraw or decline an offer |

### Webhooks and P1 operations

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/webhooks/razorpay` | Signature | Razorpay webhook inbox |
| GET | `/admin/reconciliation/issues` | Admin (P1) | List reconciliation issues |
| POST | `/admin/reconciliation/runs` | Admin (P1) | Trigger a reconciliation run (202) |
| GET | `/admin/reconciliation/runs/:id` | Admin (P1) | Check run status |
| POST | `/admin/refunds/:id/retry` | Admin (P1) | Retry a `FAILED` refund with a new idempotency key |
| PATCH | `/admin/reconciliation/issues/:id` | Admin (P1) | Mark issue resolved/ignored |

---

## 8. Endpoint details

### 8.1 Auth

**`POST /auth/register`**

```json
{ "fullName": "Asha Rao", "email": "Asha@Example.com", "password": "correct horse battery staple" }
```

- `email` is trimmed and lowercased; `fullName` 2–100 chars; password 12–128 chars.
- Creates `PLAYER`, a session, and sets the cookie. Returns `201 { "data": { "user": {…} } }`.
- Errors: `400 VALIDATION_ERROR`, `409 EMAIL_TAKEN`, `429 RATE_LIMITED`.

**`POST /auth/login`**

Body `{ "email": "...", "password": "..." }`. Returns `200 { "data": { "user": {…} } }`
with a new session cookie. Wrong email or password → `401 INVALID_CREDENTIALS`
with the same message for both cases. Five failed attempts for an account within
15 minutes temporarily block further attempts (`429 RATE_LIMITED`).

**`POST /auth/logout`** — Origin-checked, idempotent. If a valid session cookie
is present, revokes it (`revoked_at = now()`); always clears the cookie and
returns `204`, even when the session was missing or already expired.

**`GET /auth/me`**

```json
{
  "data": {
    "user": {
      "id": "…", "email": "…", "fullName": "…", "phone": null,
      "role": "PLAYER", "isActive": true, "createdAt": "…"
    },
    "ownerApplication": {
      "id": "…", "userId": "…", "businessName": "Asha Sports",
      "contactPhone": "+91 90000 00001", "note": "Two turfs in Kothrud",
      "status": "PENDING", "rejectionReason": null, "reviewedByUserId": null,
      "createdAt": "…", "reviewedAt": null, "updatedAt": "…"
    }
  }
}
```

`ownerApplication` is the latest application (newest `created_at`, then `id`) or
`null`. Owner application objects have this full shape everywhere they appear.

### 8.2 Owner applications

**`POST /owner-applications`** — Auth; only `PLAYER`.

```json
{ "businessName": "Asha Sports", "contactPhone": "+91 90000 00001", "note": "Two turfs in Kothrud" }
```

Returns `201 { "data": { "id": "…", "status": "PENDING", … } }` with the full
application shape. `businessName` 2–120 chars, `contactPhone` 5–30 chars
(7–15 digits), `note` optional up to 1000 chars (blank becomes `null`).
Errors: `400 VALIDATION_ERROR`, `401 UNAUTHENTICATED`, `409 APPLICATION_PENDING`
(already pending), `409 ROLE_NOT_ELIGIBLE` (owner/admin), `403 FORBIDDEN` (bad
Origin), `429`, `503`. The user row is locked for the check and insert, so two
concurrent submissions yield one `201` and one `409 APPLICATION_PENDING`.

**`GET /owner-applications/me`** — Auth. Returns own applications newest first:
`{ "data": [ … ] }`, no pagination (typically 0–3 rows).

### 8.3 Admin owner approvals and audit

**`GET /admin/owner-applications?status=PENDING&page=1&limit=20`** — Admin.
`status` optional (`PENDING`, `APPROVED`, `REJECTED`); newest first. Items include
`applicant: { id, email, fullName }` and `reviewedBy: { id, email, fullName } | null`.

**`POST /admin/owner-applications/:id/approve`** — Admin. Body `{ "note": "optional" }`
or `{}`. Transaction: lock application; require `PENDING` (else `409
ALREADY_PROCESSED`); ensure user is not already admin/owner (else `409
ALREADY_OWNER`); set `APPROVED`, reviewer, timestamp; set `users.role = 'OWNER'`;
insert `owner_application.approved` and `user.role_changed` audit rows; insert an
approval email outbox row. Returns `200 { "data": { application, user: { id,
email, role: "OWNER" } } }` where `application` is the admin shape (with
`applicant` and `reviewedBy`). Optional `note` up to 500 chars is trimmed and
stored in the audit metadata. Errors: `400 VALIDATION_ERROR` (bad UUID, unknown
field), `401`, `403`, `404 NOT_FOUND`, `409 ALREADY_PROCESSED`, `409
ALREADY_OWNER`. Concurrent approvals are serialized by the row lock: the loser
gets `409 ALREADY_PROCESSED` and writes nothing.

**`POST /admin/owner-applications/:id/reject`** — Admin. Body
`{ "reason": "Please add a valid business address" }` (required, non-empty after
trimming, max 500 chars). Same locking/state rules; sets `REJECTED`, reason,
reviewer, timestamp; audit (`owner_application.rejected`) + outbox email. User
stays `PLAYER` and may re-apply. Response shape is the same `{ application, user }`
with `user.role = "PLAYER"`.

**`GET /admin/audit-logs`** — Admin. Query: `actorUserId` (UUID), `action`
(exact), `entityType`, `entityId`, `from`, `to` (ISO-8601 with `Z` or offset;
`to` may not be before `from`), `page`, `limit`. Newest first (`created_at DESC,
id DESC`). Stored metadata is re-scrubbed of credential-like keys before it is
returned. Response items:

```json
{
  "id": 142,
  "actor": { "id": "…", "email": "admin@example.com", "fullName": "Admin User" },
  "actorRole": "ADMIN",
  "action": "owner_application.approved",
  "entityType": "owner_application",
  "entityId": "…",
  "metadata": { "note": "checked documents", "applicantUserId": "…" },
  "ipAddress": "203.0.113.10",
  "userAgent": "Mozilla/5.0 …",
  "createdAt": "2026-12-28T09:40:00.000Z"
}
```

### 8.4 Public turfs

**`GET /turfs?city=Pune&sport=football&q=green&page=1&limit=20`** — Public.
Only `ACTIVE` turfs. `city` matches case-insensitively (trimmed equality);
`sport` matches an element of `sports` (lowercase token); `q` optional
case-insensitive name/city substring. Sorted by `name, id`. Returns summary items
(see section 6) and pagination.

**`GET /turfs/:id`** — Public for `ACTIVE` turfs; returns the full turf shape.
`DRAFT`/`INACTIVE` returns `404` to the public (owner/admin use the owner
endpoint).

**`GET /turfs/:id/availability?from=2027-01-04&to=2027-01-10`** — Public.

- `from` and `to` are local dates in the turf timezone (`YYYY-MM-DD`, must be
  real calendar dates), inclusive; default `from = today` (in the turf
  timezone), `to = from + 6 days`; both required if either is present. Range may
  not exceed 14 days or end before today. `to >= from`. Violations return `400
  VALIDATION_ERROR` with field paths `from`/`to`; an unknown or non-`ACTIVE`
  turf returns `404 NOT_FOUND`.
- For each local date, generate the slot grid and return every slot with status:
  - `AVAILABLE` — no active claim and not blocked and starts in the future;
  - `HELD` — an unexpired hold (including a waitlist offer hold);
  - `BOOKED` — a confirmed booking;
  - `BLOCKED` — an owner block covers any part of the slot;
  - `PAST` — `start_at <= now()`.
- No player or booking identities are exposed. `canJoinWaitlist` is `true` only
  for `HELD` or `BOOKED` slots that are future (caller must log in to join).
- Price shown is the current quote (base or peak) and may differ from older
  bookings.

```json
{
  "data": {
    "turfId": "a1b2…",
    "timezone": "Asia/Kolkata",
    "from": "2027-01-04",
    "to": "2027-01-10",
    "days": [
      {
        "date": "2027-01-04",
        "weekday": 1,
        "slots": [
          {
            "startAt": "2027-01-04T00:30:00.000Z",
            "endAt": "2027-01-04T01:30:00.000Z",
            "localStart": "06:00",
            "localEnd": "07:00",
            "priceMinor": 100000,
            "isPeak": false,
            "status": "AVAILABLE",
            "canJoinWaitlist": false
          }
        ]
      }
    ]
  }
}
```

### 8.5 Owner turf management

All routes here require `OWNER` and ownership of the turf unless noted.

**`POST /owner/turfs`**

```json
{
  "name": "Green Field Turf",
  "description": "Floodlit 5-a-side turf near the metro.",
  "address": "12 FC Road, Shivajinagar",
  "city": "Pune",
  "sports": ["football", "cricket"],
  "timezone": "Asia/Kolkata",
  "slotMinutes": 60,
  "basePriceMinor": 100000,
  "cancellationCutoffHours": 24,
  "openingHours": [
    { "weekday": 1, "opensAt": "06:00", "closesAt": "10:00" },
    { "weekday": 1, "opensAt": "18:00", "closesAt": "23:00" }
  ],
  "peakPrices": [
    { "weekday": 1, "startsAt": "18:00", "endsAt": "22:00", "priceMinor": 150000 }
  ]
}
```

- `openingHours` must contain at least one window; `peakPrices` may be `[]`.
- Sports are trimmed lowercase tokens from an allowed list
  (`football`, `cricket`, `badminton`, `tennis`, `basketball`, `volleyball`,
  `pickleball`, `futsal`; extendable in code).
- Validation rejects overlapping windows/peak rules, invalid `HH:mm`, end ≤ start,
  non-positive/non-integer prices, invalid IANA timezone, slot length not in
  15–240 or not divisible by 15, cutoff outside 0–168, and any opening window
  shorter than `slotMinutes`.
- `opensAt` accepts `00:00`–`23:59`; `closesAt` accepts `00:00`–`24:00`
  (`24:00` means the end of the local day). Windows that cross midnight are
  rejected. `timezone` must be a named IANA zone (`UTC`, `GMT`, or names
  containing `/`); fixed-offset strings such as `+05:30` are rejected.
- `peakPrices` entries in responses carry an `id` in addition to `weekday`,
  `startsAt`, `endsAt`, and `priceMinor`.
- Creates the turf as `DRAFT` (`status` is not accepted here; use PATCH to
  publish). Returns `201` with the full turf. Audit: `turf.created`.

**`GET /owner/turfs`** — own turfs, newest first, full config:
`{ "data": [ Turf… ] }` (no pagination; an owner typically has a handful of
turfs). **`GET /owner/turfs/:id`** — full config; another owner's turf is `404`.

**`PATCH /owner/turfs/:id`** — any subset of:
`name`, `description`, `address`, `city`, `sports`, `timezone`, `slotMinutes`,
`basePriceMinor`, `cancellationCutoffHours`, `status`.
Rules:

- `timezone` may change only while the turf is `DRAFT` (otherwise `409
  INVALID_TURF_STATE`).
- `slotMinutes` or `cancellationCutoffHours` may change only when there are no
  future `HELD`/`CONFIRMED` bookings and no open (`WAITING`/`OFFERED`) waitlist
  entries on the turf; otherwise `409 TURF_HAS_ACTIVE_BOOKINGS`. No-op patches
  with the same value are allowed. A new `slotMinutes` must still fit every
  existing opening window, otherwise `400 VALIDATION_ERROR` with field path
  `slotMinutes`. The check runs under a lock on the turf row, so it serializes
  with concurrent hold creation.
- `status`: `DRAFT → ACTIVE` (requires at least one opening window that fits
  `slotMinutes`; otherwise `409 INVALID_TURF_STATE`), `ACTIVE → INACTIVE`,
  `INACTIVE → ACTIVE`. `ACTIVE → DRAFT`, `DRAFT → INACTIVE`, and
  `INACTIVE → DRAFT` are rejected with `409 INVALID_TURF_STATE`. A patch that
  changes nothing is a `200` no-op and writes no audit row.
- Opening hours and peak prices are **not** changed here (`400 VALIDATION_ERROR` if
  present); use the PUT endpoints.
- Audit: `turf.updated` and/or `turf.status_changed`; `turf.updated` metadata
  lists only the fields whose value actually changed (for example
  `{ "changedFields": ["name", "basePriceMinor"] }`), and `turf.status_changed`
  records `{ "from", "to" }`. Returns updated full turf.

**`PUT /owner/turfs/:id/opening-hours`**

```json
{ "windows": [ { "weekday": 1, "opensAt": "06:00", "closesAt": "10:00" } ] }
```

Replaces all windows in one transaction. At least one window; no overlaps per
weekday; every window must be at least `slotMinutes` long (`400
VALIDATION_ERROR`, field path `windows.<index>.closesAt`). `WAITING` waitlist
entries whose slot is no longer generated are marked `CANCELLED`; `OFFERED`
holds remain valid, and the release path makes no further offer if the slot no
longer exists. Existing reservations are not modified. Returns the updated full
turf. Audit: `opening_hours.replaced` with `{ windowCount,
cancelledWaitlistEntries }`.

**`PUT /owner/turfs/:id/peak-prices`**

```json
{ "rules": [ { "weekday": 1, "startsAt": "18:00", "endsAt": "22:00", "priceMinor": 150000 } ] }
```

Replaces all peak rules (`[]` clears them). No overlaps per weekday. New quotes
use the new rules; existing holds/bookings keep snapshots. Returns the updated
full turf (rules with their new `id`s). Audit: `peak_prices.replaced` with
`{ ruleCount }`.

**Blocks**

- `GET /owner/turfs/:id/blocks?from=2027-01-01&to=2027-01-31` — optional local
  date filters; returns active owner blocks (`data: [OwnerBlock…]`) ordered by
  `startAt, id`. Either `from` or `to` may be supplied alone: `from` keeps blocks
  ending after the start of that local day, `to` keeps blocks starting before
  the end of that local day. When both are supplied the range may not exceed 366
  days and `to >= from` (`400 VALIDATION_ERROR`).
- `POST /owner/turfs/:id/blocks`

```json
{ "startDate": "2027-01-15", "endDate": "2027-01-16", "note": "Turf maintenance" }
```

  Dates are local, inclusive, `endDate >= startDate`, range at most 366 days.
  First, stale holds (`hold_expires_at <= now()`) overlapping the range are
  expired in a separate **committed** step (closing their unpaid payments and
  running the waitlist release rule, which may create an offer hold). Then the
  service locks the turf row, converts the local dates to UTC `[00:00 startDate,
  00:00 day after endDate)` in the turf timezone, and inserts one `OWNER_BLOCK`
  reservation; `WAITING` waitlist entries inside the block are marked
  `CANCELLED` in the same transaction (they cannot be offered blocked time). If
  any active reservation (hold, confirmed booking, or offer hold) overlaps, the
  request returns `409 BLOCK_CONFLICT` and the block insert and waitlist
  cancellations roll back — but the earlier stale-hold expiry (and any offer it
  created) is not rolled back. Audit: `owner_block.created`. Returns `201` with
  the block.
- `DELETE /owner/blocks/:id` — deletes the block row after ownership check;
  returns `204`. Audit: `owner_block.deleted`. The time becomes bookable again.
  Deleting an already-removed block returns `404`.

**Owner bookings**

- `GET /owner/turfs/:id/bookings?from=2027-01-01&to=2027-01-31&status=CONFIRMED&page=1&limit=20`
  — Owner; bookings (`kind = BOOKING`) on own turf whose `start_at` falls in the
  local date range (inclusive local dates; provide both `from` and `to` or
  neither; default: current local month; max 366 days). Optional `status` filter
  (`HELD`, `CONFIRMED`, `CANCELLED`, `EXPIRED`). Newest `start_at` first
  (`start_at DESC, id DESC`). Items include player `{ id, fullName, email }`,
  payment summary, and refunds. Another owner's or unknown turf → `404`; invalid
  query combinations (only one of `from`/`to`, `to < from`, > 366 days, bad
  status) → `400 VALIDATION_ERROR`.
- `POST /owner/bookings/:id/cancel` — Owner; `Idempotency-Key` required; body
  `{ "reason": "Turf flooded" }` (`reason` required, non-empty after trim, max
  500 chars; strict body). Rate limited to 10/min per user (shared limiter with
  the player cancel route).
  - Allowed for `HELD` (before expiry) or `CONFIRMED` bookings on the caller's
    turf whose `start_at > now()`; otherwise `409 BOOKING_STARTED` or `409
    BOOKING_NOT_CANCELLABLE`. Another owner's or unknown booking → `404`;
    non-owner role → `403`.
  - Locks turf → reservation → payment. Sets `CANCELLED` with
    `cancelled_by_user_id` and reason `OWNER_CANCELLED`; closes an unpaid
    `CREATED`/`PENDING` payment (no refund); if the payment is `PAID`, creates a
    full refund (`OWNER_CANCELLED`) with key `owner_cancel_<bookingId>`. Any
    capture arriving later for a closed/unpaid payment becomes `UNALLOCATED` and
    is refunded.
  - Releases the slot and runs the waitlist offer step in the same transaction.
  - Outbox row: cancellation email to the player (`booking_cancelled:<id>`).
    Audit: `booking.cancelled` (actor owner) and `refund.created` when a refund
    is created.
  - Response: `200 { "data": { "booking": {…}, "refund": {…} | null } }` where
    `booking` includes `player`. Repeated calls (including with a new
    idempotency key) return the existing cancellation state and latest refund if
    any, and never create a second refund or another offer.

**Stats**

`GET /owner/turfs/:id/stats?from=2027-01-01&to=2027-01-31` — local dates,
inclusive; default current local month; max 366 days.

```json
{
  "data": {
    "turfId": "a1b2…",
    "from": "2027-01-01",
    "to": "2027-01-31",
    "timezone": "Asia/Kolkata",
    "currency": "INR",
    "grossCollectedMinor": 2500000,
    "refundedMinor": 100000,
    "refundPendingMinor": 0,
    "refundFailedMinor": 0,
    "netEarningsMinor": 2400000,
    "bookedSlots": 20,
    "scheduledSlots": 60,
    "occupancyPercent": 33.3
  }
}
```

Definitions are in [requirements.md](requirements.md#29-owner-dashboard).
The range is interpreted as inclusive local calendar days in the turf's
`timezone` (`[00:00 on from, 24:00 on to)` converted to UTC). Both parameters
are omitted to default to the current local month in the turf timezone; sending
only one, `to < from`, a non-calendar date, or a range longer than 366 days
returns `400 VALIDATION_ERROR`.

- `grossCollectedMinor` — sum of `PAID` payments whose `BOOKING` reservation
  starts inside the range.
- `refundedMinor` — sum of `SUCCEEDED` refunds attached to those payments;
  `refundPendingMinor` sums their `PENDING` + `PROCESSING` refunds;
  `refundFailedMinor` sums their `FAILED` refunds.
- `netEarningsMinor = grossCollectedMinor - refundedMinor`. Failed and pending
  refunds are reported separately and are not subtracted; this is a test-mode
  ledger and does not model gateway fees, taxes, or payouts.
- `bookedSlots` — `CONFIRMED` bookings whose reservation starts inside the
  range.
- `scheduledSlots` — canonical slots generated from the turf's **current**
  opening hours, slot length, and peak rules for every date in the range.
  Historical ranges therefore use the current schedule; owner blocks are not
  subtracted from `scheduledSlots`.
- `occupancyPercent = round(bookedSlots / scheduledSlots * 100, 1)`; `0` when
  `scheduledSlots` is 0.

Same role/ownership checks as the other owner routes: 404 for another owner's
or unknown turf; a DRAFT turf owned by the caller is visible to its owner.

### 8.6 Bookings and payment orders

**`POST /bookings`** — Auth; `Idempotency-Key` required.

```json
{ "turfId": "a1b2…", "startAt": "2027-01-04T00:30:00.000Z" }
```

- Server validates: turf is `ACTIVE`; `startAt` is a canonical future slot start
  (exact UTC instant) of that turf; computes the slot price; inserts the `HELD`
  reservation (`hold_expires_at = now() + HOLD_TTL_SECONDS`) and a `CREATED`
  payment row in one transaction. Before that transaction, stale holds
  overlapping only the target slot are expired in a separate **committed** step
  (which may create a waitlist offer hold for the next waiting player); a replay
  of an unexpired `Idempotency-Key` skips that pre-step.
- Returns `201`:

```json
{
  "data": {
    "booking": { "id": "b1c2…", "status": "HELD", "startAt": "…", "endAt": "…",
                 "holdExpiresAt": "2026-12-28T09:20:00.000Z",
                 "amountMinor": 100000, "currency": "INR",
                 "priceBreakdown": [{ "peak": false, "priceMinor": 100000 }] },
    "payment": { "id": "d4e5…", "status": "CREATED", "amountMinor": 100000, "currency": "INR" }
  }
}
```

- The response carries the full player-view Booking object in `data.booking`
  (with `payment` nested) and repeats the payment summary as `data.payment`; the
  payment status is `CREATED` until `POST /bookings/:id/payment-order` is called.
  The `player` field is omitted from the player view.
- Errors: `400 VALIDATION_ERROR` (bad/missing `Idempotency-Key`, malformed
  `startAt` or body, unknown fields), `401 UNAUTHENTICATED`, `404 NOT_FOUND`
  (unknown turf), `422 INVALID_SLOT` (not a canonical/future slot, turf not
  active), `409 SLOT_UNAVAILABLE` with `details: { turfId, startAt }` (including
  when the slot was released to a waitlisted player instead), `422
  IDEMPOTENCY_KEY_REUSED`, `409 REQUEST_IN_PROGRESS`, `429 RATE_LIMITED`
  (20/min per user), `503 SERVICE_UNAVAILABLE` (Redis down; limiter fails
  closed).
- Failed requests (any 4xx above) roll back the main transaction completely,
  including the idempotency record, so the same key may be reused once the
  request is fixed or retried. The separate stale-hold expiry pre-step (if it
  ran) is not rolled back.
- Stale-hold expiry only touches holds overlapping the requested slot; expired
  holds on other slots stay `HELD` until the periodic sweeper or another targeted
  write expires them. Because the expiry step commits separately, its changes
  (and any waitlist offer it creates) survive when the direct hold loses the
  exclusion constraint and returns `409 SLOT_UNAVAILABLE`. Turf row locks make
  hold creation serialize with publish/schedule edits and block creation.

**`GET /bookings?scope=all&status=CONFIRMED&page=1&limit=20`** — Auth. Own
bookings only; `scope` = `all` (default), `upcoming` (future `HELD`/`CONFIRMED`),
`past` (started, expired, or cancelled). `status` optional. `start_at DESC, id DESC`.
Each item includes payment/refund summaries.

**`GET /bookings/:id`** — Auth. Allowed for the booking's player, the owner of the
booking's turf, or an admin; everyone else gets `404`. Includes turf summary,
price breakdown, payment, refunds, and cancellation metadata. Owner/admin views
also include player `{ id, fullName, email }`.

**`POST /bookings/:id/payment-order`** — Auth; only the booking's player
(otherwise `404`); rate limited to 20/min per user. The booking must be
`kind = BOOKING`, `status = HELD`, `hold_expires_at > now()`, and
`start_at > now()`; a past/expired/cancelled booking or a `CLOSED` payment
returns `409 HOLD_EXPIRED`. A booking that is already `CONFIRMED`, or a payment
that is `PAID`/`UNALLOCATED`, returns `409 ALREADY_PROCESSED` with
`details: { bookingId, bookingStatus, paymentStatus }`.

- The active gateway is selected by server config (`PAYMENT_GATEWAY`):
  `razorpay` calls the real Razorpay test-mode Orders API; `demo` uses a
  database-backed simulated gateway that never contacts an external provider
  and never moves money, returning the deterministic order id
  `order_demo_<localPaymentId>`. Responses include `provider` (`"razorpay"` or
  `"demo"`) and `simulated` (`true` only in demo mode) so the web app can show a
  clearly labelled simulated payment panel instead of Razorpay Checkout.
- If the payment row is `CREATED`, the API calls the configured gateway
  outside any database transaction:
  - `amount = payments.amount_minor`, `currency = "INR"`, `receipt = payments.id`
    (the local payment UUID). Razorpay's Orders API has no documented
    `X-Idempotency-Key` header, so the receipt is our idempotency key: a
    duplicate receipt request returns 400/409 and is recovered with
    `GET /orders?receipt=...` (see ADR-014).
  - `notes = { paymentId, reservationId, turfId, playerId }` (the real turf id).
  - On a gateway error or an unexpected gateway response, the payment stays
    `CREATED` and the request returns `502 PAYMENT_GATEWAY_ERROR` with
    `details: { retryable: true }`; a retry calls the Orders API again with the
    same receipt.
  - The returned order id is persisted in a transaction that locks the turf row
    `FOR UPDATE`, then the reservation, then the payment (`FOR UPDATE`), and
    re-checks that the hold is still payable before moving the payment to
    `PENDING` and saving the unique `provider_order_id`. If the hold expired or
    was cancelled while the gateway call was in flight, the order id is not
    attached and the request returns `409 HOLD_EXPIRED` or `409
    ALREADY_PROCESSED`.
- If the payment is already `PENDING`, skip the gateway call and return the
  existing order (subject to the same hold-validity check).
- Response `200`:

```json
{
  "data": {
    "bookingId": "b1c2…",
    "provider": "razorpay",
    "simulated": false,
    "razorpayOrderId": "order_TEST123",
    "razorpayKeyId": "rzp_test_xxxxxxxx",
    "amountMinor": 100000,
    "currency": "INR",
    "holdExpiresAt": "2026-12-28T09:20:00.000Z",
    "prefill": { "name": "Asha Rao", "email": "asha@example.com" }
  }
}
```

**`POST /payments/razorpay/verify`** — Auth; the logged-in player must own the
booking tied to the order (any other caller gets `404`). Strict body:

```json
{
  "razorpayOrderId": "order_TEST123",
  "razorpayPaymentId": "pay_TEST123",
  "razorpaySignature": "hex-hmac"
}
```

Server steps:

1. Find the local payment by `provider_order_id`; verify it belongs to the
   caller's reservation (else `404 NOT_FOUND`).
2. Verify Checkout signature:
   `HMAC_SHA256(razorpayOrderId + "|" + razorpayPaymentId, RAZORPAY_KEY_SECRET)`
   equals `razorpaySignature` (constant-time compare). Invalid → `400
   PAYMENT_NOT_VERIFIED`; nothing changes.
3. Fetch the payment from Razorpay (`GET /v1/payments/:id`); require
   `id === razorpayPaymentId`, `order_id === razorpayOrderId`,
   `amount === amount_minor`, and `currency === "INR"`. Unknown payment → `400
   PAYMENT_NOT_VERIFIED`; gateway transport failure → `502
   PAYMENT_GATEWAY_ERROR`. If the gateway payment fields do not match, the
   anomaly is recorded as an open reconciliation issue (`AMOUNT_MISMATCH` or
   `PAYMENT_STATUS_MISMATCH`); the booking is not confirmed and the request
   returns `400 PAYMENT_NOT_VERIFIED`.
4. If the gateway payment status is not `captured` (for example `authorized`),
   return `202` with the **actual local** `bookingStatus`, `paymentStatus`, and
   `refund: null`, and do not confirm. (The webhook or reconciliation will
   finish it.)
5. Call `applyCapture` (same logic as webhooks) with `providerPaymentId`,
   `paidAt`, and the gateway payment; return `200`:

```json
{
  "data": {
    "bookingId": "b1c2…",
    "bookingStatus": "CONFIRMED",
    "paymentStatus": "PAID",
    "refund": null
  }
}
```

Possible `200` outcomes after a verified capture:

- normal: `bookingStatus: "CONFIRMED"`, `paymentStatus: "PAID"`, `refund: null`;
- duplicate (the webhook already confirmed it): the same confirmed state, no new
  side effects;
- late/unallocated: `bookingStatus` is `EXPIRED`/`CANCELLED` (or `CONFIRMED` if
  that state was already reached by another payment), `paymentStatus:
  "UNALLOCATED"`, `refund: { id, status: "PENDING", amountMinor, reason }` for
  late captures. The frontend should show a clear "payment received after hold
  expired; refund initiated" message and refresh the booking.

> Note: checkout signature verification proves the callback came from a checkout
> we created; it does not replace fetching the payment from Razorpay or the signed
> webhook. All three paths converge on `applyCapture`, which enforces the state
> and amount checks under row locks.

When the active gateway is not `razorpay` (for example `demo`), this endpoint
returns `404 NOT_FOUND` and changes nothing.

**`POST /payments/demo/confirm`** - Auth; available only when the active gateway
is `demo` (otherwise `404 NOT_FOUND`). Rate limited to 20/min per user. Strict
body:

```json
{ "orderId": "order_demo_..." }
```

Server steps:

1. Find the local payment by `provider_order_id`; it must belong to the caller's
   booking and have `payments.provider = 'demo'` (else `404 NOT_FOUND`).
2. Synthesize a captured demo payment (`pay_demo_<localPaymentId>`) and call the
   shared `applyCapture` transaction with `source: 'demo'`. No external gateway
   is contacted and no real money moves; the UI labels this flow as simulated.
3. Return `200` with the same shape as `/payments/razorpay/verify`: normally
   `bookingStatus: "CONFIRMED"`, `paymentStatus: "PAID"`, `refund: null`.
   Repeated calls are idempotent. If the hold already expired or the booking was
   cancelled, the result is `paymentStatus: "UNALLOCATED"` with a full
   `LATE_PAYMENT` refund (`status: "PENDING"`) handled by the refund worker;
   in demo mode the demo gateway settles that refund immediately as `SUCCEEDED`
   on the next worker tick.

**`POST /bookings/:id/cancel`** — Auth; booking's player (others get `404`);
`Idempotency-Key` required. Rate limited to 10/min per user (shared limiter with
the owner cancel route).

- Allowed: own `HELD` booking before expiry, or own `CONFIRMED` booking with
  `start_at > now()`. Already `CANCELLED` (including with a new key) replays the
  current state and does not create a new refund or another waitlist offer.
  Other states → `409 BOOKING_NOT_CANCELLABLE`; `start_at <= now()` → `409
  BOOKING_STARTED`.
- Transaction: lock turf → reservation → payment. Set the reservation
  `CANCELLED` (`cancelled_by_user_id = caller`, `cancellation_reason =
  PLAYER_CANCELLED`, or `PLAYER_CANCELLED_NO_REFUND` when a confirmed paid
  booking is cancelled after the cutoff); close an unpaid `CREATED`/`PENDING`
  payment (`CLOSED`). If the payment is `PAID` and the booking is `CONFIRMED`:
  - if `now() <= start_at - cancellation_cutoff_hours` (using the turf cutoff
    read under the turf lock): create a full refund (`PENDING`, reason
    `PLAYER_CANCELLED`, idempotency key `player_cancel_<bookingId>`);
  - otherwise no refund.
  A `HELD` cancellation never refunds (its payment is unpaid or closed; a
  capture arriving later takes the unallocated/auto-refund path).
- Release slot + next waitlist offer in the same transaction. Outbox row:
  `booking_cancelled:<bookingId>` to the player (with refund details if any).
  Audit: `booking.cancelled` (and `refund.created` if a refund row was created).
  Refunds are executed asynchronously by the background refund worker, not
  inside the request.
- Response `200`:

```json
{
  "data": {
    "booking": { "id": "b1c2…", "status": "CANCELLED", "cancelledAt": "…", "cancellationReason": "PLAYER_CANCELLED" },
    "refundEligible": true,
    "refund": { "id": "…", "amountMinor": 100000, "status": "PENDING", "reason": "PLAYER_CANCELLED" }
  }
}
```

`refund` is `null` and `refundEligible` is `false` when nothing was captured or
the cutoff has passed (for an already-cancelled booking, `refund` is the latest
refund row if one exists and `refundEligible` is true only in that case).

### 8.7 Waitlist

**`POST /waitlist`** — Auth; `Idempotency-Key` required; rate limited to 20/min
per user (shared limiter with `DELETE /waitlist/:id`).

```json
{ "turfId": "a1b2…", "startAt": "2027-01-04T00:30:00.000Z" }
```

- Locks the turf row `FOR SHARE` and the active claims on the slot `FOR SHARE`
  so a concurrent cancellation/release cannot leave a `WAITING` entry behind for
  a slot that became free without an offer.
- Validates turf `ACTIVE`; `startAt` is a canonical future slot; the slot is
  currently active (`HELD` or `CONFIRMED`). If the slot is available → `409
  SLOT_AVAILABLE` with `details: { turfId, startAt }`; if blocked, outside the
  schedule, or in the past → `422 WAITLIST_NOT_ALLOWED`; if the caller already
  has the active hold/booking for this slot → `409 ALREADY_HAS_SLOT`; if the
  caller already has an open entry → `409 ALREADY_WAITLISTED` (assuming the key
  is different; the same key replays).
- Inserts a `WAITING` row and returns `201` with the entry shape (position =
  count of earlier waiting entries for the exact same slot + 1; informational).
- A waitlist entry does not hold the slot.

**`GET /waitlist/me?page=1&limit=20`** — Auth. Own entries, newest first, each
with computed `position` (for `WAITING`, null otherwise) and `offer` info (for
`OFFERED`). An `OFFERED` entry whose `offer_expires_at <= now()` is projected as
`EXPIRED` in the response (with `offer: null`) without mutating the row and
without creating the next offer; the periodic expiry sweeper (and the release
pipeline) performs the real transition and offers the slot to the next waiting
player.

**`DELETE /waitlist/:id`** — Auth; entry owner (others get `404`).

- `WAITING` → `CANCELLED` (slot unaffected).
- `OFFERED` → `DECLINED`; the linked offer hold is cancelled (`CANCELLED`,
  reason `WAITLIST_DECLINED`, `cancelled_by_user_id = caller`), its unpaid
  payment is closed, and the next `WAITING` entry is offered in the same
  transaction. A late capture after this becomes unallocated and is refunded. If
  the offer hold was already confirmed by a payment that won the race, the entry
  becomes `FULFILLED` instead.
- Terminal states (`EXPIRED`, `DECLINED`, `CANCELLED`, `FULFILLED`) are returned
  unchanged with `200` (idempotent); no new offer is made for a terminal entry.
- Locks turf → offer reservation → waitlist entry.

**Accepting an offer:** the client uses `POST /bookings/:offer.bookingId/payment-order`
with the normal session, completes Razorpay Checkout, and calls
`POST /payments/razorpay/verify`. The webhook path is identical. On confirmation
the waitlist entry becomes `FULFILLED`.

### 8.8 Razorpay webhook

**`POST /webhooks/razorpay`** — No cookie auth, no Origin check. Mounted before
the global rate limiter, JSON parser, and JSON body-size limit: it has its own
fail-open 600/min per-IP limiter (`rl:webhook_razorpay:<ip>`) and reads the raw
request body (`express.raw`, 256 KB limit) for signature verification.

Headers used:

- `X-Razorpay-Signature` — hex HMAC-SHA256 of the raw request body using
  `RAZORPAY_WEBHOOK_SECRET`.
- `X-Razorpay-Event-Id` — used as the event id only when the JSON payload has no
  top-level `id`; payload `id` wins.
- `X-Razorpay-Event-Attempt` — attempt number (informational).

Processing:

1. If signature is missing/invalid → `401 INVALID_WEBHOOK_SIGNATURE`, no DB
   write.
2. Parse the JSON body; a malformed payload, missing event id (both payload `id`
   and `X-Razorpay-Event-Id`), or missing `event` → `400 VALIDATION_ERROR`, no DB
   write.
3. Insert the verified event into `webhook_events` keyed by
   `(provider='razorpay', provider_event_id)` with status `RECEIVED`, then claim
   it as `PROCESSING` (`attempts` increments). If the existing row is already
   `PROCESSED` or `IGNORED` → return `200 { "received": true }` without further
   side effects. A duplicate row still `RECEIVED` or `FAILED` is reclaimed and
   retried; a row stuck in `PROCESSING` is reclaimable only after 5 minutes.
4. Handle idempotently inside a transaction:

| Event | Action |
|---|---|
| `payment.captured`, `order.paid` | Extract the payment entity and order id. For `order.paid` without an embedded payment entity, fetch the order's payments from the gateway first. Call `applyCapture`; both events for the same payment are idempotent through `provider_payment_id`. A malformed payment entity opens a `PAYMENT_STATUS_MISMATCH` issue instead of confirming. |
| `payment.failed` | Record `last_failure_code`/`last_failure_reason` on the matching `CREATED`/`PENDING` payment if any; do not close the order, release the hold, or cancel the booking. Mark event `PROCESSED`. |
| `refund.processed` | Match the local refund by `provider_refund_id`, then the `notes.refundId` sent when creating the refund, then a single open local refund on the same gateway payment with the exact amount/currency; require payment id, amount, and currency to match. Set `SUCCEEDED` with `processed_at`; outbox `refund_succeeded:<refundId>`; audit. If no unique match exists, open a `MISSING_LOCAL_REFUND`/`REFUND_STATUS_MISMATCH` issue and never flip a refund. |
| `refund.failed` | Same matching. Set `FAILED` with the error; open a `REFUND_FAILED` issue (`provider_ref` = gateway refund id, or `local:<refundId>` when none exists); outbox `refund_failed:<refundId>`; audit. A later `refund.processed` for the same refund can still mark it `SUCCEEDED`; a `SUCCEEDED` refund is never downgraded. |
| Anything else | Store event as `IGNORED`; return 200. |

5. Commit state changes and event status (`PROCESSED` or `IGNORED`) in the same
   transaction; return `200 { "received": true }`.
6. On a transient processing failure (for example a gateway lookup error while
   handling `order.paid`), record the event row as `FAILED` with `last_error`
   and return `500 INTERNAL_ERROR` so Razorpay retries. Redelivering the same
   event id reclaims the `FAILED` row and retries it; the reconciliation worker
   also retries `RECEIVED`/`FAILED` events.

Unknown order ids, mismatched amounts/currencies, second gateway payments for an
already-finalized order, and refund webhooks that cannot be matched to one local
refund never cause a confirmation or status flip; they open reconciliation
issues (deduplicated per open `(type, provider_ref)`) and are left for
reconciliation/operations.

---

## 9. Core payment sequence (happy path)

```mermaid
sequenceDiagram
    autonumber
    participant P as Player (browser)
    participant A as Express API
    participant DB as PostgreSQL
    participant R as Razorpay (test)
    participant W as Background workers (DB polling)

    P->>A: POST /bookings {turfId, startAt} + Idempotency-Key
    A->>DB: committed pre-step: expire stale holds on the slot
    A->>DB: TX: idempotency row, insert HELD + payment CREATED
    DB-->>A: committed
    A-->>P: 201 hold (holdExpiresAt = now + 10 min)

    P->>A: POST /bookings/:id/payment-order
    A->>R: POST /orders (amount paise, currency INR, receipt = paymentId)
    R-->>A: order_id
    A->>DB: TX (turf -> reservation -> payment locks): re-check hold, payment PENDING, save provider_order_id
    A-->>P: order_id, key_id, holdExpiresAt

    P->>R: Razorpay Checkout (test UPI/card)
    R-->>P: payment_id, order_id, signature
    R->>A: POST /webhooks/razorpay (payment.captured)
    A->>DB: verify raw-body signature, store and claim event in webhook_events
    A->>DB: TX: applyCapture (turf -> reservation -> payment locks; check hold/start/amount)
    A->>DB: reservation CONFIRMED, payment PAID, outbox rows, audit, event PROCESSED
    A-->>R: 200 received

    P->>A: POST /payments/razorpay/verify {…}
    A->>R: GET /payments/:id
    R-->>A: captured, amount/order match
    A->>DB: TX: applyCapture (no-op if webhook already confirmed)
    A-->>P: 200 CONFIRMED / PAID (or 202 if not captured yet)

    W->>DB: expire stale holds, execute PENDING refunds, run reconciliation, retry webhook rows
    W-->>R: refund create/fetch and reconciliation list/fetch calls (outside DB transactions)
    W->>DB: update refunds, reservations, reconciliation runs/issues
```

The background workers run inside the API process and are started only by
`server.ts`; `createApp()` does not start timers or BullMQ workers, so tests
call worker ticks and the outbox dispatcher/processor directly. Refund
execution, hold expiry, reconciliation, and webhook retries use database-backed
polling with advisory locks. Email delivery is different: the outbox
dispatcher claims due `PENDING` rows and enqueues them into the BullMQ queue
`outbox-emails` under deterministic job id `outbox-<outboxId>`; the worker
renders the template and sends over SMTP, retrying transient failures with
exponential backoff until the configured attempt budget is exhausted.

Outbox topics written inside domain transactions (the API never sends email
inline):

| Topic | Written by |
|---|---|
| `booking_confirmed` | `applyCapture` when a payment confirms a booking |
| `booking_reminder_24h`, `booking_reminder_2h` | `applyCapture` (scheduled); cancelled in the DB if the booking is later cancelled |
| `booking_cancelled` | Player/owner cancellation |
| `payment_unallocated` | `applyCapture` when a payment arrives after the hold expired/was closed |
| `waitlist_offer` | Cancellation/release offering the slot to the next waiting player |
| `refund_succeeded`, `refund_failed` | Refund state transitions (refund executor, refund webhooks, admin retry) |
| `owner_application_approved`, `owner_application_rejected` | Admin approve/reject |

Reminders are re-checked against the database immediately before sending
(`CONFIRMED` and `start_at > now()`); malformed templates/payloads fail
terminally without retrying. Delivery is at-least-once, so a duplicate email is
possible after a crash between SMTP acceptance and marking the outbox row
`SENT`. In local development emails go to Mailpit (`SMTP_HOST=localhost`,
`SMTP_PORT=1025`, web UI `http://localhost:8025`).

Cancellation + waitlist offer happens inside one transaction as described in
[database.md](database.md#43-releasing-a-slot-and-making-the-next-waitlist-offer);
a late capture follows the unallocated/auto-refund branch of `applyCapture`.

---

## 10. P1 operations endpoints (reconciliation and failed refunds)

These support Stage 4/5 operations and the admin audit story; the React admin
UI exposes them in the **Reconciliation** tab (list/filter, inspect details JSON,
run reconciliation and poll to completion, resolve/ignore with an optional note,
and retry a failed refund). All require `ADMIN` and share the admin rate limit
(120/min per admin user).

- **`GET /admin/reconciliation/issues?status=OPEN&page=1&limit=20`** — newest
  first (`created_at DESC, id DESC`). `status` optional (`OPEN`, `RESOLVED`,
  `IGNORED`). Items:

  ```json
  {
    "id": "…",
    "runId": "… | null",
    "type": "REFUND_FAILED",
    "providerRef": "rfnd_…",
    "paymentId": "… | null",
    "refundId": "… | null",
    "status": "OPEN",
    "details": { },
    "note": null,
    "resolvedByUserId": null,
    "resolvedAt": null,
    "createdAt": "…",
    "updatedAt": "…"
  }
  ```

  `runId` is null for issues opened outside a reconciliation run (webhook,
  refund executor, admin retry); later runs refresh the open issue and link the
  latest `runId`. Issue types: `MISSING_LOCAL_PAYMENT`,
  `PAYMENT_STATUS_MISMATCH`, `MISSING_LOCAL_REFUND`, `REFUND_STATUS_MISMATCH`,
  `STALE_PENDING`, `AMOUNT_MISMATCH`, `REFUND_FAILED`; an open issue is unique
  per `(type, providerRef)`.
- **`POST /admin/reconciliation/runs`** — creates a `RUNNING` run for the
  active gateway's provider (`razorpay` or `demo`) over a rolling window
  (`RECONCILIATION_WINDOW_HOURS`, default 24h) plus all non-terminal local
  records. No request body is required. Returns
  `202 { "data": { "runId": "…", "status": "RUNNING" } }`. The run is executed
  asynchronously by the background reconciliation poller (database polling with
  an advisory lock; BullMQ is used only for the email queue); the `POST` does
  not wait for gateway calls.
- **`GET /admin/reconciliation/runs/:id`** — run summary: `id`, `provider`,
  `status` (`RUNNING`, `COMPLETED`, `FAILED`), `windowStart`, `windowEnd`,
  `paymentsChecked`, `refundsChecked`, `issuesFound` (count of distinct issues
  touched by the run), `startedAt`, `finishedAt`, `errorMessage`. Unknown run →
  `404`; bad UUID → `400`.
- **`POST /admin/refunds/:id/retry`** — allowed only when the refund status is
  `FAILED`; otherwise `422 REFUND_NOT_RETRYABLE` with
  `details: { refundId, status }`. Unknown refund → `404`. No body. Locks the
  payment row then the refund row, checks that the non-failed refund sum would
  not exceed the captured payment amount (otherwise `409 REFUND_NOT_ALLOWED`),
  and creates a new `PENDING` refund row for the same payment, amount, and reason
  with a new idempotency key `retry_<oldRefundId>_<uuid>`. The failed row stays
  `FAILED` for history. Audits `refund.retry_requested` (`previousRefundId`,
  `paymentId`, `bookingId`, `amountMinor`, `reason`). Returns `202` with the new
  refund DTO; the refund executor picks it up on its next tick.
- **`PATCH /admin/reconciliation/issues/:id`** — strict body
  `{ "status": "RESOLVED" | "IGNORED", "note": "optional, non-blank, max 1000" }`.
  Only `OPEN` issues can be closed; a closed issue returns `409
  ALREADY_PROCESSED` with `details: { issueId, status }`; unknown → `404`. Sets
  status, `note`, `resolvedByUserId`, `resolvedAt`, and audits
  `reconciliation_issue.resolved`. Returns the updated issue.

---

## 11. Frontend integration notes

- **API client:** `fetch` or axios with `credentials: "include"` (same-origin
  cookie). Never store session tokens in `localStorage`.
- **CSRF:** same-origin requests automatically include the `Origin` header in
  modern browsers. If the frontend is served from a different origin in
  development, use the Vite proxy so the browser sees one origin.
- **Idempotency:** generate `crypto.randomUUID()` when the user starts a booking,
  cancellation, or waitlist action; reuse it for automatic/manual retries of that
  same action; generate a new key for a new action.
- **Razorpay Checkout:** load `https://checkout.razorpay.com/v1/checkout.js` in
  test mode using the returned `razorpayOrderId` and `razorpayKeyId`. The handler
  posts the three checkout fields to `/payments/razorpay/verify`; success is only
  shown after the API confirms (or shows "payment processing" for a 202). No card
  data is handled by our code.
- **Simulated demo payments:** when `POST /bookings/:id/payment-order` returns
  `provider: "demo"` and `simulated: true`, do not load Razorpay Checkout. Show a
  clearly labelled "Demo mode - Simulated payment / No real money" panel and call
  `POST /payments/demo/confirm` with `{ "orderId": razorpayOrderId }`; the
  response uses the same shape as `/payments/razorpay/verify` (including late
  captures turning into `UNALLOCATED` with a `LATE_PAYMENT` refund). No card,
  UPI, or bank details are collected.
- **Time display:** every booking/slot carries UTC instants; render in the turf's
  `timezone` (and optionally show the viewer's local time as a secondary hint).
  Never compute slot start times in the browser; use the availability endpoint.
- **Holds:** show a countdown from `holdExpiresAt` using server time (return an
  `X-Server-Time` header or include `serverTime` in booking responses) and stop
  offering payment when the hold expires; handle late-payment responses
  gracefully.
- **Owner dashboard:** send local `from`/`to` dates; label money as test-mode
  earnings, not settled payouts. Validate `to >= from` and at most 366 days
  client-side before calling `GET /owner/turfs/:id/stats` (the API validates
  the same rules).
- **Waitlist UI:** `GET /waitlist/me` projects expired offers as `EXPIRED` in
  the response without mutating them; the next offer is created by the expiry
  sweeper/release pipeline. Show a server-clock countdown from
  `offer.holdExpiresAt`; an offer is paid through the normal booking payment
  endpoints using `offer.bookingId`.
- **Transactional email:** not part of the REST contract. Producers write
  outbox rows in the same DB transaction as the state change; the background
  dispatcher/worker delivers them via SMTP. In local development inspect
  Mailpit at `http://localhost:8025`.

---

## 12. Versioning

The URL prefix `/api/v1` is versioned. Additive fields may be introduced within
`v1`; removing or changing the meaning of fields requires `/api/v2`. Request and
response examples in this document are the reference for the Stage 2–5
implementation and tests (including the additive `turf` object on waitlist
entries, the owner stats endpoint, and the admin reconciliation endpoints).
Transactional email delivery is asynchronous and not part of the REST contract.
