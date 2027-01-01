# TurfBook — sports turf booking system

[![CI](https://github.com/dhruvsingh895/turfbook/actions/workflows/ci.yml/badge.svg)](https://github.com/dhruvsingh895/turfbook/actions/workflows/ci.yml)
[![Publish container images](https://github.com/dhruvsingh895/turfbook/actions/workflows/publish.yml/badge.svg)](https://github.com/dhruvsingh895/turfbook/actions/workflows/publish.yml)

Repository: [github.com/dhruvsingh895/turfbook](https://github.com/dhruvsingh895/turfbook)

A portfolio project building a real-world booking platform for local sports
turfs: players find and book slots, pay in test mode, cancel, and join waitlists;
owners manage turfs, schedules, peak pricing, and blocked dates and see earnings
and occupancy; admins approve owners and review an audit log.

> **Status: Stage 8 implemented and a public demo is live on Render's free tier at [turfbook-ycdr.onrender.com](https://turfbook-ycdr.onrender.com); GitHub CI is green and API/web images are published to GHCR.** The API (`api/`) handles player signup/login with server-side sessions, owner applications and admin approval, owner turf management (schedules, peak pricing, blocked dates), public search and availability, booking holds protected by a PostgreSQL exclusion constraint and idempotency keys, Razorpay test-mode payment orders and checkout verification (or the clearly labelled simulated demo payment flow), signature-verified webhooks, player/owner cancellations with full refunds, FIFO waitlist offers, background refund/expiry/reconciliation workers, transactional email delivery through the outbox + BullMQ + SMTP worker, and owner earnings/occupancy stats. The React app (`web/`) adds signup/login, owner application and approval screens, turf search, availability, hold creation and waitlist joining, the player waitlist page with server-clock offer countdowns, bookings with a server-clock hold countdown and Razorpay Checkout or clearly labelled simulated demo payment wiring, cancellations, an owner studio (details, hours, peak prices, blocked dates, bookings, earnings & occupancy), and an admin console (approvals, reconciliation issues/runs/retry, audit log). Local email is captured by Mailpit. Stage 7 adds a committed mobile-viewport Playwright E2E suite (`e2e/`) for player, owner, and admin journeys against an isolated `_e2e` database and Redis DB 2, a 100-player same-slot booking race and waitlist concurrency tests, and a reproducible load harness (`npm run load:test`) with before/after measurements (availability p95 1122.9 ms -> 118.8 ms, booking hold p95 310.2 ms -> 148.1 ms, list/detail p95 100.2/104.8 ms -> 67.7/61.1 ms). Stage 8 adds JSON request logs with route templates and user ids, `/metrics` plus `npm run ops:check` operational signals, Prometheus alert rules, AES-256-GCM encrypted Postgres backups with a documented restore drill, a production Compose stack (`docker-compose.prod.yml`) with API/web images, and GitHub Actions CI/publish workflows. The repository is published at [github.com/dhruvsingh895/turfbook](https://github.com/dhruvsingh895/turfbook): CI is green on GitHub (API tests, web build, Linux Chromium E2E, Docker Compose builds) and the publish workflow has pushed the API and web images to GHCR (`ghcr.io/dhruvsingh895/turfbook-api`, `ghcr.io/dhruvsingh895/turfbook-web`). The Render demo is a temporary free-tier showcase (it sleeps after ~15 min idle and its free Postgres expires 2027-01-31), not permanent production hosting; the local production stack has also been verified from the published GHCR images. The public Render demo runs a clearly labelled **simulated demo gateway** (`PAYMENT_GATEWAY=demo`), so the full booking, payment, cancellation, and refund flow works without Razorpay keys and no real money moves; the Razorpay path remains **test mode** only. API, concurrency, load, and E2E checks use the fake gateway with signed simulated captures/webhooks and a mocked Razorpay Checkout script (the real `/payments/razorpay/verify` path still runs); real Razorpay test-mode checkout and live webhook delivery still need real Razorpay test keys and a public HTTPS webhook URL.

## Live demo (Render free tier)

**Open the site:** <https://turfbook-ycdr.onrender.com>

| Role | Email | Password |
|---|---|---|
| Owner | `demo.owner@turfbook.local` | `TurfbookDemo!2026` |
| Player | `demo.player@turfbook.local` | `TurfbookDemo!2026` |
| Admin | `admin@turf.local` | set via Render env `ADMIN_PASSWORD` (not committed) |

Seeded demo turfs: **PlayZone Arena** (Kothrud, Pune; football + cricket),
**SmashPoint Badminton Club** (Indiranagar, Bengaluru; badminton), and
**Hoops & Turf Sports Park** (Bandra West, Mumbai; basketball + football).

**What works publicly:** browsing/search, signup/login for all roles, owner
application + admin approval, owner turf/hours/pricing/blocked-date management,
player booking holds, the clearly labelled simulated demo payment flow (no card
or UPI details, no real money), cancellations with simulated refunds, waitlist
(email links are captured by the in-container Mailpit, not delivered), and
admin console screens including reconciliation. The three demo accounts above
are seeded through the real API.

**Verified simulated payment flow (2027-01-01):** on the live Render site a
player hold produced a `provider: "demo"` / `simulated: true` order
`order_demo_<paymentId>`; the labelled simulated payment panel confirmed it to
`CONFIRMED`/`PAID` (idempotent replay); cancellation created a refund that the
background worker settled as `SUCCEEDED` with stored `rfnd_demo_<refundId>`; and
an admin reconciliation run recorded provider `demo` with 0 issues. No real
money moved.

**Honest free-tier limits (read before sharing widely):**

- **Sleep:** Render's free web service spins down after about 15 minutes without
  traffic; the next visit can take up to about a minute to wake.
- **Database expiry:** Render's free Postgres was created on 2027-01-01 and
  **expires on 2027-01-31 at 08:27 UTC**. After expiry Render allows a 14-day
  upgrade grace window before deletion. Treat it as disposable demo data, not
  durable storage; upgrade the Postgres plan or migrate to a persistent database
  before then.
- **Payments are simulated in the public demo:** the Render service runs
  `PAYMENT_GATEWAY=demo`, a clearly labelled database-backed simulated gateway
  (no card/UPI details, no external provider call, no real money, no Razorpay
  webhooks). Real Razorpay test-mode Checkout order creation and webhooks need
  `PAYMENT_GATEWAY=razorpay` plus real test keys, a webhook secret/URL, and a
  redeploy.
- **Email is not delivered:** Render free services block outbound SMTP, so the
  container runs Mailpit on loopback and captures mail in memory/ephemeral disk.
  Verification/reset/booking emails are not sent to real inboxes and captured
  mail disappears on restart.
- **Ephemeral local state:** the container filesystem and loopback Redis reset
  on restart. Sessions, bookings, users, and outbox rows persist in Postgres;
  rate-limit counters and queued BullMQ retries recover from Postgres or reset.
- **Free tier resources:** 0.1 CPU / 512 MB RAM for the web service, 1 GB for
  Postgres, no SSH/one-off jobs, no backups, no permanent custom domain.
- **Deploys:** the service is linked to `main` in this repository, but the
  API-created service did not auto-deploy follow-up pushes during setup
  (including `ce55672`), so trigger deploys through the Render dashboard/API
  (or reconnect its GitHub integration) after pushing.

## Stack

| Layer | Choice |
|---|---|
| Frontend | React 19 + TypeScript + Vite + React Router; hand-written CSS and a small typed `fetch` wrapper (no UI, state, or data-fetching libraries) |
| API | Node.js 24 + Express 5 + TypeScript (strict) |
| Database | PostgreSQL 17 |
| Queue / rate limits | Redis 7 for rate limits/lockouts and the BullMQ `outbox-emails` queue; refund/expiry/reconciliation workers poll PostgreSQL |
| Payments | Razorpay test mode (India, INR) behind a `PaymentGateway` adapter; database-backed simulated `demo` gateway for keyless public demos; in-memory `fake` gateway for tests/local smoke |
| Email | Transactional outbox written in domain transactions → BullMQ dispatcher/worker → SMTP (nodemailer); Mailpit locally |
| Observability | JSON request logs (request id, user id when authenticated, route template, status, duration); `/health/live`, `/health/ready`; Prometheus `/metrics` + DB-backed operational signals; `npm run ops:check`; optional Prometheus profile with 10 alert rules |
| Backups | Daily streaming `pg_dump` encrypted with AES-256-GCM + SHA-256 manifest, retention, and a scratch-database restore drill (`npm run backup:db`, `npm run restore:drill`) |
| Hosted demo | Render free Web Service (Docker, Oregon) running `deploy/render/Dockerfile` (API + nginx web + loopback Redis + loopback Mailpit) plus a Render free Postgres 17; live at <https://turfbook-ycdr.onrender.com> (free-tier sleep + 30-day database expiry caveats above) |
| Production / CI | `docker-compose.prod.yml` (API image, nginx web gateway, Postgres, Redis, backup loop, Mailpit, optional Prometheus); GitHub Actions `ci.yml` (green on GitHub; also builds the Render image) and GHCR `publish.yml` (API/web images published) |
| Local infrastructure | Dev Compose stack (`docker-compose.yml`: Postgres 17 on 5434, Redis 7 on 6379, Mailpit on 1025/8025) |
| Tests | Vitest unit + integration against real Postgres/Redis (21 files, 162 tests, including the 100-request same-slot race, waitlist concurrency, simulated demo payments, observability, and backup crypto); committed Playwright mobile E2E (`e2e/`, 6 tests; Edge on Windows, bundled Chromium on Linux/CI); reproducible load harness (`npm run load:test`) |

## Repository layout

```text
.
├── README.md
├── docker-compose.yml          # Postgres 17 + Redis 7 + Mailpit for local development
├── docker-compose.prod.yml     # production/demo stack: migrate, api, web, postgres, redis, backup, mailpit, optional prometheus
├── .env.example                # Placeholder dev configuration (never commit .env)
├── .env.production.example     # Production env template (copy to git-ignored .env.production)
├── .dockerignore               # root build context exclusions (api + Render images)
├── .github/workflows/          # ci.yml (API, web, E2E, docker) + publish.yml (GHCR images)
├── deploy/render/              # Render all-in-one Dockerfile, entrypoint, nginx template
├── deploy/prometheus/          # prometheus.yml scrape config + alerts.yml (10 rules)
├── docs/
│   ├── requirements.md         # Scope, rules, invariants, NFRs, edge cases
│   ├── database.md             # ERD, constraints, concurrency walkthroughs
│   ├── api.md                  # REST contract, errors, auth, payment flows
│   ├── operations.md           # Stage 8 logs, health, metrics, alerts, backups/restore, production stack, CI/CD
│   └── decisions.md            # Architecture decision records (ADRs)
├── db/
│   ├── migrations/
│   │   ├── 0001_init.sql                          # Initial schema (PostgreSQL 17)
│   │   ├── 0002_stage4_reconciliation_issues.sql  # Nullable run_id, resolution_note, REFUND_FAILED
│   │   └── 0003_stage5_email_delivery.sql         # Partial index for stale outbox PROCESSING claims
│   └── tests/0001_constraints_test.sql            # Rollback-only schema checks
├── api/
│   ├── Dockerfile              # Multi-stage production API image (root context, non-root, PG 17 client tools, migrations)
│   ├── package.json
│   ├── tsconfig.json / tsconfig.build.json
│   ├── vitest.config.mts
│   ├── src/
│   │   ├── server.ts           # HTTP listener, background workers + outbox dispatcher/email worker, graceful shutdown
│   │   ├── workers.ts          # Refund executor, expiry sweeper, reconciliation, outbox dispatcher, BullMQ email worker
│   │   ├── app.ts              # Express app: middleware, routers, error handler (no workers)
│   │   ├── config.ts           # zod-validated environment config
│   │   ├── logger.ts           # JSON logs with secret redaction
│   │   ├── redis.ts
│   │   ├── db/                 # pool, migration runner, pg error helpers
│   │   ├── domain/             # shared DTO types
│   │   ├── http/               # errors, validation, middleware, error handler
│   │   ├── routes/             # health, metrics, auth, owner-applications, admin, turfs, owner, bookings, payments, waitlist
│   │   ├── observability/      # Prometheus registry/route labels + SQL operational signals
│   │   ├── backup/             # AES-256-GCM encrypted backup format
│   │   ├── services/           # auth, approvals, audit, outbox, time, slots, turfs, bookings, idempotency,
│   │   │                       # payments, payment gateways (Razorpay/fake), webhooks, refunds, cancellations,
│   │   │                       # waitlist, reconciliation, reconciliation issues, mailer, email templates,
│   │   │                       # email outbox/queue (BullMQ), owner stats
│   │   └── scripts/            # migrate-cli, seed-admin, e2e-server (test-only control routes), load-test,
│   │                           # ops-check, backup-postgres, restore-drill
│   └── tests/                  # unit + integration tests against real Postgres + Redis (21 files, 162 tests)
├── e2e/
│   ├── package.json / playwright.config.ts / global-setup.ts   # mobile 390x844 Playwright suite, isolated _e2e DB + Redis DB 2
│   ├── support/                # env, API fixtures/seeding, mobile layout checks, mocked Razorpay Checkout, UI helpers
│   └── tests/                  # player.spec.ts, owner.spec.ts, admin.spec.ts
└── web/
    ├── package.json
    ├── Dockerfile / nginx.conf # production static image + /api proxy gateway
    ├── vite.config.ts          # port 5173; proxies /api to http://localhost:3000 (VITE_DEV_PORT / VITE_API_PROXY_TARGET overrides)
    ├── index.html
    └── src/
        ├── main.tsx            # React root, BrowserRouter, AuthProvider
        ├── App.tsx             # all routes and role guards
        ├── auth.tsx            # session restore, login/register/logout/refresh
        ├── types.ts            # DTOs mirroring API responses
        ├── styles.css          # design tokens, hand-written components, responsive layout
        ├── lib/                # api client, formatters, countdown hook, Razorpay loader, navigation helper, useDocumentTitle
        ├── components/         # layout, ProtectedRoute, UI primitives (Dialog, tabs, table region), schedule editors
        └── pages/              # browse, turf detail, auth, bookings, waitlist, owner studio, admin, 404
```

## Quick start

Prerequisites: Docker Desktop (running), Node.js 24, and PowerShell. The compose
file publishes Postgres on host port **5434** and Redis on **6379**, chosen to
avoid local PostgreSQL services on 5432/5433, plus **Mailpit** on **1025**
(SMTP) and **8025** (web inbox at `http://localhost:8025`).

```powershell
Copy-Item .env.example .env     # then fill in real local values (never commit .env)
docker compose up -d

cd api
npm install
npm run db:migrate              # applies db/migrations/*.sql, records schema_migrations
npm run seed:admin              # creates ADMIN_EMAIL from .env (password is never printed)
npm run dev                     # http://localhost:3000, reloads on change
```

Then, in a second PowerShell window (keep the API running on port 3000):

```powershell
cd web
npm install
npm run dev                     # http://localhost:5173
```

Open `http://localhost:5173`. Vite proxies `/api` to `http://localhost:3000`
with `changeOrigin: false`, so the browser's `Origin` stays
`http://localhost:5173` (matching `APP_ORIGIN` in `.env`) and no CORS setup is
needed. The frontend needs no extra environment variables; if you change `PORT`
in `.env`, update the proxy target in `web/vite.config.ts`.

What to set in `.env` (see `.env.example` for the full annotated list):

- `POSTGRES_PASSWORD`, plus the same password inside `DATABASE_URL` and `TEST_DATABASE_URL`.
- `ADMIN_EMAIL`, `ADMIN_PASSWORD` (12–128 characters), `ADMIN_FULL_NAME` for `npm run seed:admin`.
- `TEST_DATABASE_URL` and `TEST_REDIS_URL` for the API test suite (`*_test` DB, Redis DB 1), the E2E suite (derives `*_e2e`, Redis DB 2) and the load harness (derives `*_load_test`, Redis DB 3).
- `APP_ORIGIN` (default `http://localhost:5173`) — the only browser origin allowed
  to call mutating endpoints. Keep `TRUST_PROXY=false` locally.
- Payments: `PAYMENT_GATEWAY=razorpay` (the `.env.example` default) with
  `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET` for
  real test-mode checkout. For a clickable local or production demo without
  keys set `PAYMENT_GATEWAY=demo`: it is a clearly labelled, database-backed
  simulated gateway with no external calls and no real money (used by the
  Render demo). `PAYMENT_GATEWAY=fake` is an in-memory gateway for local
  smoke/tests and is rejected when `NODE_ENV=production`.
- Optional background worker intervals: `REFUND_WORKER_INTERVAL_MS` (default
  `5000`), `EXPIRY_SWEEPER_INTERVAL_SECONDS` (`30`),
  `RECONCILIATION_INTERVAL_MINUTES` (`15`), `RECONCILIATION_WINDOW_HOURS` (`24`),
  `RECONCILIATION_POLL_INTERVAL_MS` (`5000`), plus `HOLD_TTL_SECONDS` (`600`)
  and `WAITLIST_OFFER_TTL_MINUTES` (`15`).
- Email (Stage 5): `SMTP_HOST` (`localhost` for Mailpit), `SMTP_PORT` (`1025`),
  `SMTP_SECURE` (`false`), optional `SMTP_USER` + `SMTP_PASS` (provide both
  together or neither), `EMAIL_FROM` (`bookings@turf.local`). `SMTP_HOST` and
  `EMAIL_FROM` are required when `NODE_ENV=production`. Outbox worker tuning:
  `OUTBOX_DISPATCH_INTERVAL_MS` (`15000`), `OUTBOX_ENQUEUED_STALE_SECONDS`
  (`120`), `OUTBOX_CLAIM_TIMEOUT_SECONDS` (`300`), `OUTBOX_MAX_ATTEMPTS` (`5`),
  `OUTBOX_RETRY_BACKOFF_MS` (`5000`), `OUTBOX_WORKER_CONCURRENCY` (`5`).
- Observability (Stage 8): optional `METRICS_TOKEN` makes `GET /metrics` require
  `Authorization: Bearer <token>`; leave it unset for internal-only scraping.
  The `OPS_MAX_*` variables tune `npm run ops:check` thresholds (defaults match
  the Prometheus alerts; see `.env.example` and `docs/operations.md`).
- Backups (Stage 8, local scripts only): `BACKUP_ENCRYPTION_KEY` (32 bytes as 64
  hex chars or base64; keep an off-host copy), optional `BACKUP_DIR`
  (`./backups`), `BACKUP_RETENTION_DAYS` (`14`), `BACKUP_DATABASE_URL` /
  `RESTORE_DATABASE_URL` overrides, and `PG_DUMP_BIN` / `PG_RESTORE_BIN` if the
  client tools are not on `PATH`. Not read by the API server;
  `docker-compose.prod.yml` sets these through `.env.production` and its
  `backup` service.

Notes:

- `npm run db:migrate` is idempotent; a second run reports
  `No pending migrations (3 already applied).` It stores each file's SHA-256 in
  `schema_migrations` and refuses to continue if an applied file was edited.
  Existing Stage 4 databases just need `npm run db:migrate` to apply
  `0003_stage5_email_delivery.sql`.
- If you created the database during Stage 1 by piping `0001_init.sql` into
  `psql`, it has no `schema_migrations` row. Run `docker compose down -v` once
  (deletes local dev data), then `docker compose up -d` and `npm run db:migrate`.
- `npm run build` then `npm start` runs the compiled server (`node dist/server.js`),
  including the background refund executor, expiry sweeper, reconciliation
  workers, outbox dispatcher, and BullMQ email worker. `createApp` in tests does
  not start timers or queue workers.
- To click through the full payment and refund UI without Razorpay keys, start
  the API with `PAYMENT_GATEWAY=demo` (for example
  `$env:PAYMENT_GATEWAY = 'demo'; npm run dev`). The booking page shows a clearly
  labelled simulated payment panel (no card/UPI details, no real money), confirms
  the booking through the same capture transaction, and simulated refunds settle
  on the next refund-worker tick. `PAYMENT_GATEWAY=fake` remains for tests/local
  smoke and shows a warning that it cannot open Razorpay Checkout. Emails
  written to the outbox are delivered to Mailpit (open `http://localhost:8025`
  to read them) provided the API is running with `SMTP_HOST=localhost` and
  `SMTP_PORT=1025` (the defaults). With `PAYMENT_GATEWAY=razorpay` and empty
  keys, the payment-order call fails with `502 PAYMENT_GATEWAY_ERROR`, which the
  booking page displays. Real Checkout needs test keys in `.env` and an API
  restart.
- Frontend checks from `web/`: `npm run typecheck` and `npm run build`. The build
  outputs `web/dist` (47 modules; CSS 38.84 kB / 8.92 kB gzipped, JS 394.28 kB /
  115.70 kB gzipped); the Stage 8 production image (`web/Dockerfile` +
  `web/nginx.conf`) serves it through nginx with SPA fallback and `/api/` proxy.
  `npm run preview` serves it on port 4173 without the `/api` proxy, so use
  `npm run dev` for local full-stack work or the production stack below.
- Email is asynchronous: an API action that queues an email returns before SMTP
  delivery; the dispatcher (every `OUTBOX_DISPATCH_INTERVAL_MS`, default 15 s)
  picks up due rows, so allow a few seconds and click **Refresh** in Mailpit.
  The outbox is durable in Postgres, so stopping the API with pending rows does
  not lose mail; delivery resumes on restart.
- For real Razorpay test-mode checkout, add test keys to `.env` and expose
  `POST /api/v1/webhooks/razorpay` through a temporary public HTTPS URL on port
  443 (Razorpay requires it for webhooks); the webhook secret must match the
  Razorpay dashboard. Never paste keys or secrets into chat or commit `.env`.
- **Automated browser E2E:** from `e2e/`, run `npm install` once, then `npm test`
  (or `npx playwright test`). It needs the repo-root `.env` with
  `TEST_DATABASE_URL`, `TEST_REDIS_URL`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD`, the
  `api/` and `web/` dependencies installed, and a browser: Windows defaults to
  the locally installed Microsoft Edge (`channel: 'msedge'`); Linux/CI defaults
  to Playwright's bundled Chromium; set `E2E_BROWSER_CHANNEL` (for example
  `chrome` or `chromium`) to override. Global setup creates/migrates a
  `<base>_e2e` database, uses Redis DB 2, starts the E2E API on `127.0.0.1:3100`
  and Vite on `localhost:5273`, and stops both on teardown. It never touches the
  dev database or Redis DB 0.
- **Load harness:** from `api/` after `npm run build`, run `npm run load:test`.
  It derives `<base>_load_test` from `TEST_DATABASE_URL`, uses Redis DB 3, spawns
  the compiled `dist/server.js` on port 3200 with the fake gateway and long
  worker intervals, seeds a deterministic dataset, checks every response status
  and post-run DB row counts, and exits non-zero on any mismatch. Results and
  limits are in [How Stage 7 behaves](#how-stage-7-behaves-e2e-concurrency-load).
- **Production/demo stack (Stage 8):** `docker-compose.prod.yml` is separate from
  the dev stack. Copy `.env.production.example` to git-ignored `.env.production`,
  set real secrets and `APP_ORIGIN` (`http://localhost:8080` for local Docker
  verification), then run `docker compose --env-file .env.production -f
  docker-compose.prod.yml up -d --build`, seed the admin once with
  `docker compose --env-file .env.production -f docker-compose.prod.yml run --rm api node dist/scripts/seed-admin.js`,
  and open `http://localhost:8080`. Only port 8080 (nginx web gateway) is
  published on all interfaces; Postgres, Redis, and API stay on the private
  network; Mailpit UI and optional Prometheus (`--profile monitoring`) bind to
  loopback. See
  [How Stage 8 behaves](#how-stage-8-behaves-observability-backups-deployment-cicd)
  and [docs/operations.md](docs/operations.md).
- **Backups and restore drill locally:** from `api/` with `BACKUP_ENCRYPTION_KEY`
  plus `DATABASE_URL` in `.env`, run `npm run backup:db`, then
  `npm run restore:drill` (or `-- --backup <file>`). Backups are written to
  `backups/` (git-ignored) by default; point `BACKUP_DIR` elsewhere if preferred.
  The drill creates and drops a scratch `*_restore_drill_*` database and never
  touches the live DB.
- **Operations check locally:** `npm run ops:check` from `api/` prints a JSON
  report and exits `1` if any signal exceeds its threshold (reads
  `OPS_DATABASE_URL` or `DATABASE_URL`).
- `GET /health/live` and `GET /health/ready` (checks Postgres and Redis) and the
  Prometheus `GET /metrics` endpoint sit outside `/api/v1` and are not rate
  limited; `/metrics` is not proxied by nginx (set `METRICS_TOKEN` to require a
  bearer token). The webhook route is also advanced before the global rate
  limiter and JSON parser (see below).

## API endpoints implemented so far

Base path `/api/v1`. JSON in and out; full contract in [docs/api.md](docs/api.md).

### Stage 2 — auth, owner approval, admin

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/auth/register` | Public | Create a PLAYER account and session |
| POST | `/auth/login` | Public | Start a session (rotates any existing session cookie) |
| POST | `/auth/logout` | Cookie, idempotent | Revoke the session if present, clear cookie, always `204` |
| GET | `/auth/me` | Any signed-in user | Current user + latest owner application |
| POST | `/owner-applications` | Player | Apply to become an owner |
| GET | `/owner-applications/me` | Any signed-in user | Own application history |
| GET | `/admin/owner-applications` | Admin | List/filter applications (`status`, pagination) |
| POST | `/admin/owner-applications/:id/approve` | Admin | Approve a pending application, promote to OWNER |
| POST | `/admin/owner-applications/:id/reject` | Admin | Reject with a required reason, stays PLAYER |
| GET | `/admin/audit-logs` | Admin | Filter and page the append-only audit log |

### Stage 3 — turfs, availability, holds

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/turfs` | Public | Browse `ACTIVE` turfs (`city`, `sport`, `q`, pagination) |
| GET | `/turfs/:id` | Public | Full config of an `ACTIVE` turf |
| GET | `/turfs/:id/availability` | Public | Generated slots with status, price, waitlist flag (up to 14 days) |
| POST | `/owner/turfs` | Owner | Create a `DRAFT` turf with weekly hours and peak prices |
| GET | `/owner/turfs` | Owner | List own turfs with full config |
| GET | `/owner/turfs/:id` | Owner | Read own turf (another owner gets `404`) |
| PATCH | `/owner/turfs/:id` | Owner | Edit fields, publish `ACTIVE`, or deactivate/resume |
| PUT | `/owner/turfs/:id/opening-hours` | Owner | Replace all weekly opening windows |
| PUT | `/owner/turfs/:id/peak-prices` | Owner | Replace all peak-price rules (`[]` clears) |
| GET | `/owner/turfs/:id/blocks` | Owner | List own blocks (optional `from`/`to` local dates) |
| POST | `/owner/turfs/:id/blocks` | Owner | Block an inclusive local date range (up to 366 days) |
| DELETE | `/owner/blocks/:id` | Owner | Delete a block; returns `204` |
| POST | `/bookings` | Signed-in + `Idempotency-Key` | Create a 10-minute `HELD` booking and `CREATED` payment row |
| GET | `/bookings` | Signed-in | Own bookings (`scope`, `status`, pagination) |
| GET | `/bookings/:id` | Booking's player, turf owner, or admin | Booking detail; others get `404` |

### Stage 4 — payments, refunds, webhooks, cancellations, waitlist, reconciliation

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/bookings/:id/payment-order` | Booking's player | Create/reuse a gateway order (Razorpay or simulated demo) for a held booking |
| POST | `/payments/razorpay/verify` | Signed-in player | Verify Razorpay Checkout signature and apply the capture (`200`/`202`; Razorpay mode only) |
| POST | `/payments/demo/confirm` | Signed-in player | Complete a simulated demo payment (`200`; demo mode only) |
| POST | `/webhooks/razorpay` | Razorpay HMAC signature | Raw-body webhook inbox + processing (`payment.captured`, `order.paid`, `payment.failed`, `refund.*`) |
| POST | `/bookings/:id/cancel` | Booking's player + `Idempotency-Key` | Cancel, refund per cutoff, release slot and offer next waiter |
| GET | `/waitlist/me` | Signed-in | Own waitlist entries with FIFO position and any active offer |
| POST | `/waitlist` | Signed-in + `Idempotency-Key` | Join the waitlist for a held/booked canonical slot |
| DELETE | `/waitlist/:id` | Entry's player | Withdraw `WAITING` or decline `OFFERED`; pass the offer on |
| GET | `/owner/turfs/:id/bookings` | Owner | Bookings in a local date range with player, payment, and refunds |
| POST | `/owner/bookings/:id/cancel` | Owner + `Idempotency-Key` | Cancel with a required reason; paid bookings refund in full |
| POST | `/admin/reconciliation/runs` | Admin | Start a reconciliation run (`202`, runs asynchronously) |
| GET | `/admin/reconciliation/runs/:id` | Admin | Run status, counts, and error |
| GET | `/admin/reconciliation/issues` | Admin | List/filter/paginate reconciliation issues |
| PATCH | `/admin/reconciliation/issues/:id` | Admin | Resolve or ignore an `OPEN` issue with an optional note |
| POST | `/admin/refunds/:id/retry` | Admin | Retry a `FAILED` refund as a new `PENDING` row (`202`) |

### Stage 5 — owner stats, email delivery, and UI support

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/owner/turfs/:id/stats` | Owner | Earnings and occupancy for inclusive local dates (`from`/`to`, default current local month, max 366 days) |
| GET | `/waitlist/me` | Signed-in | Now includes an additive `turf: { id, name, city, timezone }` object on each entry |
| POST | `/waitlist` | Signed-in + `Idempotency-Key` | Response now includes the same additive `turf` object |

Email delivery has no public API: domain transactions write `outbox_messages`
rows and the dispatcher/BullMQ worker/SMTP transport deliver them
asynchronously (10 topics: owner application approved/rejected, booking
confirmed, 24 h and 2 h reminders, booking cancelled, waitlist offer, payment
unallocated, refund succeeded, refund failed). In local development all mail is
caught by Mailpit at `http://localhost:8025`.

### Stage 8 — operations

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/metrics` | Optional bearer `METRICS_TOKEN` | Prometheus text metrics outside `/api/v1`; not proxied by nginx |

`GET /health/live`, `GET /health/ready`, and `GET /metrics` are operational
endpoints outside the `/api/v1` base path. `npm run ops:check` prints the same
database-backed signals as JSON. Full tables and thresholds are in
[docs/operations.md](docs/operations.md).

## Frontend (Stages 4b–6)

The React app in `web/` is a single-page app backed entirely by the `/api/v1`
API. It uses React 19, TypeScript (strict), React Router, and one hand-written
stylesheet (`src/styles.css`); there is no UI kit, global state library, or data
fetching library.

| Route | Access | What it does |
|---|---|---|
| `/` | Public | Search/browse active turfs by text, city, and sport; filters live in the URL; paginated |
| `/turfs/:id` | Public | Turf details, opening hours, and day-by-day availability; signed-out players are sent to login before holding a slot or joining a waitlist |
| `/login`, `/register` | Public | Session login/registration; `next` returns the player to the page they came from |
| `/bookings` | Signed-in | "Upcoming" and "Past & cancelled" tabs with a status filter |
| `/bookings/:id` | Signed-in (player/owner/admin access enforced by the API) | Reservation summary, server-clock hold countdown, Pay with Razorpay Checkout or the clearly labelled simulated demo panel, cancellation and refund status |
| `/waitlist` | Signed-in | Own waitlist entries with status, FIFO position, server-clock offer countdown, Pay & confirm link, decline and withdraw actions |
| `/owner` | Signed-in | Owner application form/status for players; turf list and "Create turf" for owners |
| `/owner/turfs/new` | OWNER | Create a `DRAFT` turf with weekly opening hours and peak prices (defaults filled in) |
| `/owner/turfs/:id` | OWNER | Tabs for details/status (publish, deactivate, reactivate), hours & pricing, blocked dates, bookings with owner cancellation, and **Earnings & occupancy** stats |
| `/admin` | ADMIN | Tabs for owner applications (approve/reject), **Reconciliation** (run + poll, issues, resolve/ignore, retry failed refunds), and the filterable audit log with expandable JSON metadata |
| `*` | Public | 404 page |

How it behaves:

- **API is the source of truth:** slot times, time zone, prices, availability,
  pagination, and validation errors all come from the API. Money is sent and
  stored in integer paise and formatted as INR in the browser; rupee inputs are
  converted to paise before sending. Times are shown in each turf's IANA zone.
  No slot grid or price calculation is duplicated in the frontend.
- **Sessions and roles:** `AuthProvider` restores the session with
  `GET /auth/me` on page load and after login. Cookies ride on same-origin
  `fetch` requests (`credentials: 'include'`). `ProtectedRoute` redirects
  signed-out users to `/login?next=...` and shows a "needs a different account
  role" panel when a player opens an owner/admin route; the API still enforces
  every authorization and ownership rule independently.
- **Server-clock countdowns:** the API client reads `X-Server-Time` from every
  response, computes an offset, and exposes `serverNow()`. Hold countdowns use
  that clock so a skewed browser clock does not misreport the remaining hold
  time. When the countdown reaches zero the page refreshes the booking once.
- **Idempotent mutations:** hold creation reuses the same `Idempotency-Key` if
  the user retries the same slot after a network error; cancellations send a
  fresh key with each request.
- **Payment flow:** **Pay** calls `POST /bookings/:id/payment-order`. When the
  response has `provider: "demo"` / `simulated: true`, the page shows a clearly
  labelled "Demo mode - Simulated payment / No real money" panel, explains that
  no card/UPI details are needed, and confirms via `POST /payments/demo/confirm`
  with the same success/late-refund/error handling. In Razorpay mode it loads
  the Razorpay Checkout script on demand, opens Checkout with the server order,
  and sends the signed result to `POST /payments/razorpay/verify`. It handles
  confirmed, late/unallocated-with-refund, uncaptured (`202`), invalid
  verification, gateway error, `payment.failed`, and dismissed Checkout states.
  When the API uses the fake gateway (`order_fake_...`), the page shows a clear
  warning instead of opening Checkout; a missing key id shows a setup error.
  `HOLD_EXPIRED` and `ALREADY_PROCESSED` responses refresh the booking.
- **Owner studio:** creates a draft with default hours (06:00–23:00 daily),
  seven peak rules (18:00–22:00, ₹1,500), 60-minute slots, a ₹1,000 base price,
  a 24-hour cutoff, and `Asia/Kolkata`. Owners can edit details, replace weekly
  hours and peak rules, publish/deactivate/reactivate, block or unblock local
  date ranges, filter bookings, and cancel with a required reason. Server errors
  such as `BLOCK_CONFLICT` or `BOOKING_STARTED` are surfaced next to the action.
- **Stage 5 UI additions:**
  - **Waitlist:** slots where `canJoinWaitlist` is true show a **Join waitlist**
    button. Signed-out visitors are redirected to `/login?next=/turfs/:id`; the
    same per-slot idempotency key is reused across retries and the page maps
    `409 SLOT_AVAILABLE`, `409 ALREADY_WAITLISTED`, `409 ALREADY_HAS_SLOT`, and
    `422 WAITLIST_NOT_ALLOWED` to explicit messages. `/waitlist` (linked as
    **Waitlist** in the signed-in header) renders each entry's status, queue
    position, and offer countdown from the server clock; a past-due local offer
    is projected to `EXPIRED` and triggers a silent refresh; **Pay & confirm**
    opens `/bookings/:offer.bookingId`; decline and withdraw confirm first.
  - **Owner earnings & occupancy:** the **Earnings & occupancy** tab on a turf's
    manage page defaults to the current local month in the turf timezone,
    validates both dates, `to >= from`, and the 366-day maximum, then displays
    the API's gross collected, refunds (succeeded/pending/failed), net earnings,
    booked slots, scheduled slots, and occupancy bar. A persistent note labels
    these as a test-mode ledger, not settled payouts; **This month** resets the
    range.
  - **Admin reconciliation:** the admin page heading is now "Approvals,
    reconciliation & audit" with tabs for applications, reconciliation, and
    audit. The reconciliation tab defaults to `OPEN` issues, paginates, expands
    issue `details` as JSON, resolves or ignores an issue with an optional note
    (up to 1000 characters), retries `REFUND_FAILED` issues after a confirmation
    explaining that a new `PENDING` refund row is created while the failed row
    stays for history, and runs reconciliation on demand by polling
    `GET /admin/reconciliation/runs/:id` every 900 ms (up to 60 attempts) before
    refreshing the issue list. It never flips payment/refund state directly.
- **Stage 6 UI additions:** a skip link and `main#main-content` landmark with
  focus moved on client-side route changes, per-route document titles, native
  `<dialog>` confirmations (approve/reject owner applications, retry failed
  refunds, remove blocked dates, withdraw/decline waitlist entries), focus
  management for inline confirmations (player/owner cancellation and admin
  resolve/ignore), keyboard-operable tabs with roving tabindex, labelled
  keyboard-scrollable table regions with captions and column scopes, stronger
  focus rings, accessible form hints/errors, wrapping mobile navigation, and
  44 px touch targets. See [How Stage 6 behaves](#how-stage-6-behaves-accessibility--mobile).
- **Stage 8 operations additions:** JSON request logs now include a
  low-cardinality route template and user id; `/metrics` exposes process/HTTP
  metrics plus database-backed operational gauges; Prometheus alert rules,
  encrypted backups/restore drill, a production Compose stack, and CI/publish
  workflows are in the repo, CI is green on GitHub, and GHCR images are
  published. A public Stage 9 demo is live on Render's free tier at
  <https://turfbook-ycdr.onrender.com> (see [Live demo](#live-demo-render-free-tier));
  the local Compose stack was also verified from the published GHCR images.
  Free-tier sleep/database expiry, real Razorpay test-mode keys/webhooks (the
  public demo instead uses the clearly labelled simulated demo gateway), and
  custom-domain permanent hosting remain limitations; manual screen-reader,
  real-device, and real Razorpay test-mode checkout testing have also not been
  done yet (see Stage 6/7 limitations).

## How Stage 4 behaves

- **Payment order (`POST /bookings/:id/payment-order`):** only the booking's
  player may call it (others get `404`); limited to 20/min per user. The
  response includes `provider` (`razorpay` or `demo`) and `simulated`; in demo
  mode the deterministic order id is `order_demo_<paymentId>` and no external
  gateway is called. A `PENDING`
  payment returns its existing order; a `CREATED` payment calls the gateway
  outside any DB transaction, then persists the order under turf → reservation →
  payment locks only if the hold is still valid. Gateway failure returns
  `502 PAYMENT_GATEWAY_ERROR` and leaves the payment `CREATED`, so retrying is
  safe. Already paid/unallocated/confirmed payments return
  `409 ALREADY_PROCESSED` with `{ bookingId, bookingStatus, paymentStatus }`;
  `CLOSED` or expired holds return `409 HOLD_EXPIRED`. The Razorpay order
  `receipt` is the local payment UUID (Razorpay has no order idempotency header;
  duplicates are recovered through the receipt), and refunds use
  colon-free `X-Refund-Idempotency` keys.
- **Checkout verification (`POST /payments/razorpay/verify`):** checks the
  Checkout signature `HMAC-SHA256(orderId|paymentId)` in constant time, fetches
  the payment from the gateway, and requires matching order, amount, currency,
  and `captured` status. A bad signature, foreign payment/order, unknown
  payment, or field mismatch returns `400 PAYMENT_NOT_VERIFIED`; field
  mismatches also open a reconciliation issue without confirming. A valid but
  uncaptured payment returns `202` with the actual local booking/payment status
  and `refund: null`. Gateway lookup failures return `502 PAYMENT_GATEWAY_ERROR`.
  Verification, webhooks, and reconciliation all converge on the same
  `applyCapture` routine.
- **Simulated demo confirmation (`POST /payments/demo/confirm`):** available
  only when the active gateway is `demo` (otherwise `404 NOT_FOUND`) and limited
  to 20/min per user. The strict body is `{ "orderId": "order_demo_..." }`; the
  order must belong to the caller and have `provider = 'demo'`. It feeds a
  synthetic captured payment (`pay_demo_<paymentId>`) into the same
  `applyCapture` transaction with source `demo`, returns the same shape as
  Razorpay verification (and `404` for foreign/unknown/non-demo orders), and is
  idempotent. Expired/cancelled holds become `UNALLOCATED` with a full
  `LATE_PAYMENT` refund. The DB-backed demo gateway's deterministic refund ids
  are `rfnd_demo_<refundId>` and refunds settle as `SUCCEEDED` on the next
  refund-worker tick; admin/scheduled reconciliation runs record provider
  `demo`.
- **Capture (`applyCapture`):** locks turf → reservation → payment. A duplicate
  provider payment id on a `PAID`/`UNALLOCATED` payment is a no-op returning
  existing state. A payment confirms the booking only when it is a `BOOKING`
  still `HELD` with an unexpired hold, the slot has not started, and the local
  payment is `PENDING`; that sets the reservation `CONFIRMED`, payment `PAID`,
  marks a linked waitlist entry `FULFILLED`, and writes confirmation/reminder
  outbox rows plus an audit entry. Any other capture becomes `UNALLOCATED` with
  one automatic full `LATE_PAYMENT` refund; a non-confirmable `HELD` reservation
  becomes `EXPIRED`, an expired offer entry becomes `EXPIRED`, and the next
  waitlist entry is offered in the same transaction. A second gateway payment
  for an already-finalized order opens a `MISSING_LOCAL_PAYMENT` issue and never
  confirms or refunds automatically.
- **Webhooks (`POST /api/v1/webhooks/razorpay`):** mounted before the global
  limiter, Origin check, and JSON parser; uses a raw-body parser (256 KB limit)
  and a fail-open `600/min` per-IP limiter. `X-Razorpay-Signature` is verified
  over the exact raw bytes; missing/invalid signatures return
  `401 INVALID_WEBHOOK_SIGNATURE` and store nothing. Structurally invalid events
  return `400`. Verified events are stored once per `(provider, event id)` where
  the id comes from the payload `id` then `X-Razorpay-Event-Id`; duplicates of
  `PROCESSED`/`IGNORED` events return `200`. Processing failures are recorded as
  `FAILED` and return `500`; redelivery or the reconciliation retry loop reclaims
  `FAILED`/`RECEIVED` rows, and a `PROCESSING` row older than 5 minutes is
  reclaimable. Handled events: `payment.captured`, `order.paid` (fetches the
  order's payments if the entity is absent), `payment.failed` (records the
  failure only; does not release the hold), `refund.processed`,
  `refund.failed`; unknown types are stored `IGNORED`. Unknown orders/refunds or
  mismatched amounts never confirm or flip state; they open reconciliation
  issues.
- **Cancellations:** `POST /bookings/:id/cancel` (player) and
  `POST /owner/bookings/:id/cancel` (owner, requires a 1–500 char reason) both
  require `Idempotency-Key` and share a 10/min per-user limiter. A shared
  release helper marks the reservation terminal and creates the next FIFO
  waitlist offer (a `HELD` reservation + `CREATED` payment, 15-minute TTL) in
  the same transaction. Cancelling an unpaid `HELD` booking closes its payment
  with no refund. A player cancelling a paid `CONFIRMED` booking at or before
  `start_at - cancellationCutoffHours` (database time) gets a full refund;
  inside the cutoff there is no refund. Owner cancellations always refund paid
  bookings in full. Already-cancelled bookings return existing state and never
  create a second refund; started slots return `409 BOOKING_STARTED`. Capture
  and cancel serialize on the reservation row.
- **Refunds:** full refunds only. Local ledger guards keep non-failed refunds
  from exceeding the captured amount. Idempotency keys are
  `player_cancel_<bookingId>`, `owner_cancel_<bookingId>`,
  `late_capture_<paymentId>`, and `retry_<failedRefundId>_<uuid>`. The refund
  executor claims `PENDING` refunds (and `PROCESSING` rows with no provider id),
  calls the gateway outside the DB transaction, stores the provider refund id,
  and marks the result: `SUCCEEDED` on accepted/processed, `FAILED` with a
  `REFUND_FAILED` issue on a definite rejection, or keeps `PROCESSING` with the
  same idempotency key on timeout/unknown outcomes. A `SUCCEEDED` refund is
  never downgraded (late conflicts open `REFUND_STATUS_MISMATCH` issues). Admin
  retry only accepts `FAILED` refunds (`409`/`422` otherwise), creates a new
  `PENDING` row with a fresh key, and enforces the paid-amount sum guard.
- **Waitlist:** joining requires a future, canonical, unblocked slot with an
  active `HELD` or `CONFIRMED` booking, and locks the turf `FOR SHARE` before
  active claims `FOR SHARE`, so a join racing a cancellation cannot be orphaned.
  Errors: `409 SLOT_AVAILABLE`, `422 WAITLIST_NOT_ALLOWED`,
  `409 ALREADY_HAS_SLOT`, `409 ALREADY_WAITLISTED`.
  Positions are FIFO by `(created_at, id)`. `GET /waitlist/me` projects a stale
  `OFFERED` entry as `EXPIRED` in the response without mutating rows or making
  offers. `DELETE /waitlist/:id` marks `WAITING → CANCELLED`; for `OFFERED` it
  marks `DECLINED`, cancels the offer hold, and offers the next entry in the
  same transaction. Deleting a terminal entry is an idempotent `200`; another
  player's entry is `404`. Waitlist writes are limited to 20/min per user across
  join and withdraw.
- **Owner bookings:** `GET /owner/turfs/:id/bookings` takes optional `from`/`to`
  local dates (both or neither; defaults to the turf's current local month),
  optional `status`, and pagination. Each row includes the player, payment, and
  refunds. Another owner gets `404`; a player gets `403`.
- **Background workers (DB-polling):** started only by
  `server.ts` (`startBackgroundWorkers`), not `createApp`; ticks guard against
  overlap and shut down cleanly. Email delivery uses the BullMQ outbox pipeline
  described under [How Stage 5 behaves](#how-stage-5-behaves). The refund
  executor ticks every
  `REFUND_WORKER_INTERVAL_MS`; the expiry sweeper every
  `EXPIRY_SWEEPER_INTERVAL_SECONDS` (expires stale `HELD` reservations and
  offers, cancels `WAITING` entries whose slot started or whose turf is no
  longer `ACTIVE`, and creates next offers). The reconciliation scheduler starts
  at most one `RUNNING` run (advisory xact lock) every
  `RECONCILIATION_INTERVAL_MINUTES`; the runner marks a crash/failure as
  `FAILED`, retries up to 50 unprocessed webhook events first, sweeps expiry,
  closes expired unpaid orders, recovers missed captures, updates refunds from
  the gateway, detects gateway-only or mismatched records, and opens deduped
  issues per `(type, provider_ref)`. Run results report `paymentsChecked`,
  `refundsChecked`, and `issuesFound`.
- **Admin reconciliation tools:** list/filter/paginate issues; resolve/ignore an
  `OPEN` issue with an optional 1–1000 char note (re-processing returns
  `409 ALREADY_PROCESSED`); start and poll runs; retry a `FAILED` refund.
  Actions write audit rows (`reconciliation_issue.resolved`,
  `refund.retry_requested`). Admin routes remain 120/min per admin.
- **Outbox emails:** domain transactions write `PENDING` rows for confirmations,
  24h/2h reminders, cancellations, waitlist offers, refund outcomes, and
  unallocated payments. The Stage 5 dispatcher/worker delivers them (see below).

## How Stage 5 behaves

- **Email pipeline (outbox → BullMQ → SMTP):** the outbox table stays the
  durable source of truth; Redis/BullMQ is only the transport. Every dispatcher
  tick (`OUTBOX_DISPATCH_INTERVAL_MS`, default 15 s) first recovers stale rows —
  `ENQUEUED` older than `OUTBOX_ENQUEUED_STALE_SECONDS` (120 s) and `PROCESSING`
  older than `OUTBOX_CLAIM_TIMEOUT_SECONDS` (300 s) — then claims due `PENDING`
  rows with `FOR UPDATE SKIP LOCKED`, marks them `ENQUEUED`, and adds jobs to
  the `outbox-emails` queue with deterministic id `outbox-<uuid>`. A failed
  enqueue resets the row to `PENDING`. The BullMQ worker (`nodemailer`,
  concurrency `OUTBOX_WORKER_CONCURRENCY` default 5) claims a row as
  `PROCESSING`, renders the template, sends, and marks `SENT`; transient SMTP
  failures go back to `ENQUEUED` with the error recorded and are retried by
  BullMQ with exponential backoff (`OUTBOX_RETRY_BACKOFF_MS` default 5000 ms)
  up to `OUTBOX_MAX_ATTEMPTS` (default 5), after which the row is terminal
  `FAILED`. Malformed templates/payloads are terminal `FAILED` immediately
  without retrying. Delivery is **at-least-once**: a crash after SMTP
  acceptance but before marking `SENT` can produce a duplicate email.
- **Templates and topics:** 10 HTML+text templates rendered from the outbox
  payload: `owner_application_approved`, `owner_application_rejected`,
  `booking_confirmed`, `booking_reminder_24h`, `booking_reminder_2h`,
  `booking_cancelled`, `waitlist_offer`, `payment_unallocated`,
  `refund_succeeded`, `refund_failed`. `booking_cancelled` handles both paid
  cancellations (optional nested `refund` block) and unpaid cancellations
  ("No payment was captured…"). Reminder rows are only inserted when their send
  time is still in the future; cancelling a booking marks its pending/enqueued
  reminders `CANCELLED` in the same transaction, and the worker re-checks
  `CONFIRMED` + `start_at > now()` in the database immediately before sending
  (cancelling the row instead of sending if the booking changed).
- **Waitlist API and UI:** `POST /waitlist` and `GET /waitlist/me` now include
  an additive `turf: { id, name, city, timezone }` object (Stage 5) so cards and
  links work without extra fetches. The turf page shows **Join waitlist** on
  slots where availability reports `canJoinWaitlist`; signed-out visitors go to
  `/login?next=/turfs/:id`; the browser reuses one `Idempotency-Key` per slot
  for retries and handles `SLOT_AVAILABLE`, `ALREADY_WAITLISTED`,
  `ALREADY_HAS_SLOT`, and `WAITLIST_NOT_ALLOWED` with specific messages.
  `/waitlist` lists the player's entries, shows FIFO position, uses the
  server-clock offset for the offer countdown, projects an expired offer to
  `EXPIRED` client-side and triggers one silent refresh, links **Pay & confirm**
  to `/bookings/:offer.bookingId`, and confirms before declining an offer or
  withdrawing a waiting entry.
- **Owner stats (`GET /owner/turfs/:id/stats`):** `from`/`to` are inclusive
  local dates in the turf timezone; omit both for the current local month; the
  range is capped at 366 days; one-sided/inverted/invalid dates return
  `400 VALIDATION_ERROR`. `grossCollectedMinor` sums `PAID` payments for
  `BOOKING` reservations starting in the range; `refundedMinor`,
  `refundPendingMinor` (`PENDING`+`PROCESSING`), and `refundFailedMinor`
  (`FAILED`) sum that payment's refunds; `netEarningsMinor = gross − refunded`;
  `bookedSlots` counts `CONFIRMED` bookings starting in the range;
  `scheduledSlots` is generated from the turf's **current** schedule for every
  date in the range; `occupancyPercent = round(bookedSlots / scheduledSlots *
  100, 1)` (0 when no scheduled slots). Another owner's or unknown turf is
  `404`; a DRAFT turf is visible to its owner. The tab defaults to the current
  month, enforces the same date rules client-side, and labels everything as a
  **test-mode ledger, not settled payouts** (no gateway fees, taxes, or
  payouts; owner blocks are not subtracted; past ranges use the current
  schedule).
- **Admin reconciliation console:** the admin page has three tabs — owner
  applications, reconciliation, and audit log. Reconciliation defaults to `OPEN`
  issues with pagination and expandable `details` JSON; **Resolve**/**Ignore**
  open an inline form with an optional note (max 1000 chars) and confirmation;
  **Retry failed refund** asks for confirmation, then calls
  `POST /admin/refunds/:id/retry` (new `PENDING` refund row, old `FAILED` row
  kept for history). **Run reconciliation now** creates a `RUNNING` run and
  polls `GET /admin/reconciliation/runs/:id` every 900 ms (up to 60 attempts),
  shows the summary counts, and refreshes the issue list. The UI never changes
  payment/refund state locally.
- **Stage 5 limitations (honest):** with `PAYMENT_GATEWAY=fake`, a payment
  captured only through a simulated signed webhook is not in the fake gateway's
  in-memory ledger, so the next reconciliation run correctly opens a
  `PAYMENT_STATUS_MISMATCH` issue for it; that is expected test-mode behavior.
  Real Razorpay test-mode checkout and live webhook delivery still require test
  keys in `.env` and a public HTTPS tunnel. The dev database retains historical
  `FAILED` outbox rows from before the `booking_cancelled` template fix and
  unsent future-dated reminder rows; they are dev artifacts, not new failures.
  Stage 5's Playwright smoke lived outside the repo; it has since been
  superseded by the committed Stage 7 `e2e/` suite.

## How Stage 6 behaves (accessibility & mobile)

- **Semantics, landmarks, and titles:** `Layout` renders a "Skip to main content"
  link as the first focusable element, a labelled main navigation, `main#main-content`
  (`tabIndex={-1}`), and a footer. Every route sets its own document title
  (`<title> · TurfBook`) through `useDocumentTitle`; `html` gets
  `scroll-padding-top` for the sticky header. On client-side pathname changes the
  app scrolls to the top and moves focus to `main#main-content`; the initial load
  does not steal focus. `EmptyState` uses `h2`, `SectionHeader` accepts a
  `titleId`, the Turf detail availability section is labelled by its actual
  heading, and the owner studio's card titles are `h3` under its single `h1`.
- **Native dialogs for decisions:** the shared `Dialog` component wraps the
  browser's native `<dialog>` (`showModal()`), so the top layer, inert
  background, and Escape behavior come from the browser rather than a custom
  focus-trap library. It adds `aria-modal`, `aria-labelledby`,
  `aria-describedby`, body scroll locking, a `busy` guard on Escape/backdrop
  close, and explicit focus restoration to the trigger (or
  `main#main-content` when the trigger was removed). Initial focus goes to an
  explicit `[data-autofocus]` safe action (Cancel / Keep waiting / Keep block /
  Keep failed refund), else the first field (reject reason textarea), else the
  dialog. Used for: approving/rejecting owner applications, retrying a failed
  refund, removing a blocked date, withdrawing from the waitlist, and declining
  a waitlist offer. No `window.confirm`, `window.prompt`, or `window.alert` calls
  remain in `web/src`.
- **Inline confirmations keep focus in place:** player booking cancellation
  (`BookingDetailPage`), owner booking cancellation (`ManageTurfPage`), and the
  admin resolve/ignore form (`AdminPage`) remain inline so the user keeps the
  surrounding context, but each is a labelled `role="group"`: opening moves
  focus to the confirmation heading or reason/note field, closing returns focus
  to the trigger (or main if the trigger disappears), and a successful action
  focuses main. The admin action buttons stay mounted but `hidden` while the
  inline form is open so the original trigger can receive focus when the form
  closes.
- **Tabs with keyboard semantics:** shared `TabList`/`TabPanel` primitives
  (`My bookings` scope tabs, owner turf management tabs, admin sections) use
  `role="tablist"`, `role="tab"`, `role="tabpanel"`, roving `tabIndex` (only the
  selected tab is in the tab order), `aria-selected`, `aria-controls` on the
  selected tab, and `aria-labelledby` on the active panel. Left/Right arrows
  move and wrap selection, Home/End jump to the first/last tab, and clicking
  still works.
- **Tables as labelled scroll regions:** `TableWrap` exposes a focusable
  `role="region"` with an `aria-label`, a visually hidden caption, `scope="col"`
  headers, and an `sr-only` Actions header. At 680 px and below a visible hint
  tells touch users they can swipe; when the region itself has focus,
  Left/Right arrows scroll it horizontally by 60% of its width (minimum 48 px)
  because desktop browsers do not reliably scroll overflow containers from
  arrow keys alone.
- **Focus visibility and contrast:** global `:focus-visible` is a 3 px solid
  `--green-700` ring with 2 px offset; inputs add a second ring and a darker
  border on keyboard focus. Form control borders use `--control-line: #7a8f83`
  (3.45:1 on white), placeholders `#63766c` (4.84:1 on white), muted copy
  `#5b6b63` (5.63:1 on white), and past/blocked slot text `#55655c` (5.48:1 on
  `#eff2f0`). The existing `prefers-reduced-motion` rule is retained. These are
  spot-checked values, not a claim that every colour pair has been audited.
- **Forms and live status:** every visible control has a label (or an
  `aria-label`); the registration password hint and owner-cancel counter are
  wired with `aria-describedby`; stats date errors set `aria-invalid="true"` and
  `aria-describedby` to the `role="alert"` message; an empty admin rejection
  reason refocuses the textarea; hold/offer countdowns use `role="timer"`; slot
  buttons announce action, time, price, peak pricing, and waitlist/held state.
- **Mobile layout and touch:** at 920 px and below the header navigation wraps
  onto multiple lines so every link stays visible (no hidden horizontal
  scroll); at 680 px and below the header is static rather than sticky. At
  680 px or on coarse pointers, buttons, tabs, nav links, icon/alert close
  buttons, text inputs/selects/textareas, and checkbox pills get a 44 px minimum
  height and form controls use 16 px text to avoid mobile zoom. Dialogs are at
  most `540px` wide or `100vw - 2rem`, at most `100dvh - 2rem` tall, and stack
  their action buttons full-width at 520 px and below. Long IDs/titles wrap
  inside detail lists and cards on narrow screens.
- **No new runtime dependency:** dialogs, tabs, table regions, focus helpers, and
  title management are small local components/hooks in `web/src`; CSS remains a
  single hand-written stylesheet. This keeps the bundle close to Stage 5 (see
  measured build size below) and avoids introducing a component library for
  six interactive patterns.
- **Stage 6 limitations (honest):** verification is automated DOM/browser
  checks, not a manual screen-reader session (NVDA, JAWS, VoiceOver, TalkBack)
  and not real-device testing. It is not a full WCAG 2.1 AA audit: contrast was
  spot-checked on selected pairs, and 200%/400% zoom reflow, forced-colors/high
  contrast mode, and every page state were not exhaustively tested. The
  Playwright smoke script lived outside the repo and has since been superseded
  by the committed Stage 7 `e2e/` suite; `web/` still has no lint/unit-test
  script.

## How Stage 7 behaves (E2E, concurrency, load)

### Mobile E2E suite (`e2e/`)

- **Stack and isolation:** Playwright Test 1.66.1 in its own package, one worker,
  serial; every test starts with `POST /api/v1/__e2e__/reset` (truncates app
  tables, flushes Redis DB 2, resets the fake gateway, reseeds the admin).
  `global-setup.ts` creates/migrates a dedicated `<base>_e2e` database derived
  from `TEST_DATABASE_URL`, uses Redis DB 2 derived from `TEST_REDIS_URL`, starts
  the E2E API on `127.0.0.1:3100` and Vite on `localhost:5273`, and stops both on
  teardown. Dev data (dev DB and Redis DB 0) is never touched.
- **Mobile context and layout checks:** 390×844 viewport with `isMobile`,
  `hasTouch`, `deviceScaleFactor: 2`, system Edge on Windows by default and
  bundled Chromium on Linux/CI (`E2E_BROWSER_CHANNEL` overrides). `expectMobileLayout` runs on browse,
  turf detail, booking detail (held/confirmed/cancelled), My bookings, waitlist
  (waiting/offered/declined + dialog), owner application/studio/new turf/manage
  tabs, and admin tabs; it checks no document/body horizontal overflow, 44 px
  minimum touch targets, 16 px form text, and in-viewport navigation. It measures
  against `document.documentElement.clientWidth` because in mobile emulation
  `window.innerWidth` grows with overflowing content and can hide a real overflow.
- **E2E-only API server:** `api/src/scripts/e2e-server.ts` is never imported by
  production `server.ts`. It refuses to boot unless `NODE_ENV=test`, the database
  name ends `_e2e`, Redis selects a non-zero DB, and `RAZORPAY_KEY_SECRET` is
  set. It mounts `/api/v1/__e2e__` control routes (`reset`, `payments/capture`,
  `reconciliation/process`, `refunds/process`) on the outer Express app before
  `createApp` so they are test-only and bypass the production Origin middleware,
  then mounts the real app. It uses the fake gateway with the `order_e2e_` order
  prefix and starts no background workers or timers; tests run reconciliation and
  refund workers explicitly through the control routes.
- **Checkout mock with a real verify call:** a Playwright context route replaces
  `https://checkout.razorpay.com/v1/checkout.js` with a mock Checkout. Its Pay
  action calls `POST /api/v1/__e2e__/payments/capture` through the Vite proxy;
  the control route captures the fake-gateway order and returns the HMAC-SHA256
  signature `${orderId}|${paymentId}`; the mock then invokes the Checkout
  success handler, so the real UI posts to `/payments/razorpay/verify` and the
  real signature verification and `applyCapture` path run. The page's
  fake-gateway guard blocks only `order_fake_` orders, so `order_e2e_` orders
  proceed. The browser and fixtures use `http://localhost:5273` as the Origin
  (matching `APP_ORIGIN`), so production Origin checks still run; API fixtures
  call `http://127.0.0.1:3100` directly with that Origin header and Vite proxies
  browser `/api` requests to `127.0.0.1:3100` with `changeOrigin: false`.
- **Journeys covered:**
  - `player.spec.ts`: register, search/filter/clear, open turf, request a day's
    slots, hold, mocked Checkout → pay → confirmed, cancel with full refund
    (Pending), Upcoming vs Past & cancelled tabs; waitlist join → holder cancels
    → offer with countdown → Pay & confirm → `FULFILLED`; withdraw and decline
    flows (dialogs) with the slot returning to `AVAILABLE`.
  - `owner.spec.ts`: apply → admin approves via API → Refresh → create draft
    with default schedule → publish → edit details → save opening hours and peak
    prices → add/keep/remove blocked date dialog → earnings/occupancy stats →
    owner studio card; filter bookings by local date → owner cancel with reason
    → full PENDING refund (API cross-check: CANCELLED, OWNER_CANCELLED, PAID
    payment, one refund).
  - `admin.spec.ts`: approve and reject owner applications through native dialogs
    (empty reject reason validation), status filter, reconciliation run from the
    UI + worker control route + polling to the completed summary, audit-log
    action filters, and API checks that approval promoted to OWNER while
    rejection stayed PLAYER.
- **Mobile layout bug found and fixed:** the E2E layout check exposed that
  absolutely positioned `.sr-only` captions/headers inside the horizontally
  scrollable `.table-wrap` escaped the scroll container (no positioned ancestor)
  and widened the document at 390 px on the manage Bookings/Blocked dates tabs.
  `.table-wrap` now has `position: relative`, so the hidden text clips inside the
  table region instead of creating page overflow.

### Concurrency tests (`api/tests/`)

- `tests/bookings-concurrency.test.ts`: 100 distinct seeded players/sessions
  (inserted directly into `users`/`sessions`, avoiding 100 Argon2 logins) race
  `POST /api/v1/bookings` for one slot. Result: exactly **1× 201**, **99× 409
  `SLOT_UNAVAILABLE`**, zero 5xx/429; one `HELD` booking, one `CREATED` payment
  for 100000 paise, one `COMPLETED` idempotency key.
- `tests/waitlist-concurrency.test.ts`: 24 distinct players join the same held
  slot concurrently → 24× 201 with unique FIFO positions 1..24; a duplicate wave
  → 409 `ALREADY_WAITLISTED`; the same player's two distinct-key joins race →
  one 201 + one 409 with one open row (partial unique index
  `waitlist_one_open_per_player_slot`); five concurrent expiry sweeps → one
  expired hold, one offer, no duplicate outbox; three concurrent declines of one
  offer → all 200, exactly one advances to the next waiter with a fresh hold and
  payment and the old offer is `CANCELLED`/`CLOSED`; pay-vs-decline race on an
  offer (two rounds) → payment wins (`CONFIRMED`/`PAID`, entry `FULFILLED`, next
  waiter stays `WAITING`) or decline wins (entry `DECLINED`, next waiter
  `OFFERED` with a new `HELD` hold/payment, late capture recorded `UNALLOCATED`
  with one PENDING full refund), never both, never 5xx, and always exactly one
  active reservation on the slot.
- Existing suites continue to cover the two-player hold race, capture racing a
  cancel, duplicate webhooks, and waitlist FIFO/decline/expiry/fulfil paths.

### Load harness and measured optimization

- **Harness:** `api/src/scripts/load-test.ts` (`npm run load:test`) derives a
  dedicated `*_load_test` database from `TEST_DATABASE_URL` and Redis DB 3 from
  `TEST_REDIS_URL` (`LOAD_DATABASE_URL`, `LOAD_REDIS_URL`, `LOAD_PORT`
  overrides), migrates, seeds a deterministic dataset (60 active + 4 inactive
  turfs, 400 players/sessions, 900 confirmed claims, 400 hold slots), and spawns
  the compiled `dist/server.js` on port 3200 with `NODE_ENV=test`,
  `PAYMENT_GATEWAY=fake`, `TRUST_PROXY=true`, and long worker intervals so
  background jobs do not run during the scenarios. Each scenario runs a
  100-request warmup then fixed counts: list 1500 @ 50 concurrent, detail 1500 @
  50, availability 7 days 1000 @ 50, POST `/bookings` 400 @ 20 with distinct
  players/slots and per-worker `X-Forwarded-For` simulated IPs (so the per-IP
  rate limit is not what is measured). Any response other than the expected
  status fails the run; a post-write DB check expects reservations=1300 and
  payments=400.
- **Optimizations made after the baseline:** slot generation resolves the local
  day start once per date and adds elapsed milliseconds (DST-safe via Luxon)
  instead of re-resolving boundaries per slot, with inline peak lookup;
  date-only helpers use UTC calendar math; one JSON schedule query loads opening
  hours + peaks for many turfs (removes per-turf N+1); public list uses
  `count(*) OVER()` and only runs a separate count for empty pages; availability
  loads turf+`now()` in one query and hours/peaks/claims in one JSON query and
  matches claims with a chronological pointer sweep; booking hold creation and
  its stale-hold pre-step combine turf+`now()`. **No indexes were added** — the
  baseline pointed to repeated queries and slot-generation CPU, not missing
  indexes, and adding indexes without evidence would add write cost.
- **Measured results (local Windows, 2026-12-31; both runs passed expected-status
  and DB row-count checks):** environment was win32 10.0.26300 x64, 16 logical
  CPUs (AMD Ryzen 7 5800H), 13.9 GiB RAM, Node v24.14.0, PostgreSQL 17.12 in
  Docker on the same machine, Redis DB 3, DB `turf_booking_load_test`, API port
  3200.

| Scenario | Conc. | Baseline RPS | Baseline p50 / p95 / p99 / max ms | After RPS | After p50 / p95 / p99 / max ms |
|---|---:|---:|---|---:|---|
| GET `/turfs?limit=12&page=1` | 50 | 650.9 | 72.6 / 100.2 / 124.6 / 145.0 | 1096.3 | 41.4 / 67.7 / 71.5 / 83.8 |
| GET `/turfs/:id` | 50 | 630.0 | 76.7 / 104.8 / 113.0 / 118.2 | 980.8 | 49.7 / 61.1 / 68.7 / 78.9 |
| GET `/turfs/:id/availability` (7 days) | 50 | 50.6 | 961.3 / 1122.9 / 1435.2 / 1689.2 | 457.7 | 108.4 / 118.8 / 127.0 / 138.5 |
| POST `/bookings` (hold creation) | 20 | 83.8 | 229.3 / 310.2 / 374.2 / 418.8 | 177.5 | 105.4 / 148.1 / 176.9 / 205.1 |

  All 1500 list, 1500 detail, and 1000 availability requests returned 200; all
  400 holds returned 201. A separate synthetic slot-generation microbenchmark
  (1000 seven-day weeks, 77,000 slots) improved from 21.33 ms/week to 1.174
  ms/week (~18×); it is not a request-level measurement.
- **Limits (honest):** these are local loopback measurements on one laptop with
  one API process and one Postgres container, no TLS/reverse proxy, sequential
  scenarios, synthetic data (60 active turfs), and no real Razorpay calls.
  Requirements §5.3's numbers (<300 ms p95 GETs at 50 users; <500 ms p95 booking
  DB work; zero oversells; <1% 5xx) are targets, not automatically deployment
  results — they were met in this local harness, but the live Render free-tier
  demo (0.1 CPU / 512 MB RAM) has not been load-tested separately. E2E still
  uses a mocked Razorpay Checkout script, the fake gateway, and test-only
  control routes, runs only on Chromium/Edge, and is not visual-regression or
  manual accessibility testing. Real test-mode checkout and live webhook
  delivery remain pending real Razorpay test keys (in `.env` locally or Render
  env for the hosted demo) and a public HTTPS webhook URL.

## How Stage 8 behaves (observability, backups, deployment, CI/CD)

### Request logs and health

- Every finished request writes one JSON line with `requestId` (valid client
  `X-Request-Id` or generated `req_<uuid>`), `userId` when authenticated,
  `method`, `route`, raw `path` (no query string), `status`, `durationMs`, plus
  `level`, `time`, and `message`. `X-Request-Id` and `X-Server-Time` are on every
  response.
- `route` is a low-cardinality template: matched routes use the Express route
  template with the mount prefix recovered by segment count (Express unwinds
  `req.baseUrl` before `finish`), for example `/api/v1/turfs/:id`; unmatched
  paths collapse to `unmatched`. Raw parameter values (including invalid/scanner
  paths) are never copied into the label. A test asserts that
  `/api/v1/turfs/not-a-uuid-scanner-path` produces a `:id` `400` series without
  leaking the raw path. The existing logger redacts credential-like keys
  (`password`, `token`, `secret`, `cookie`, `authorization`, `signature`,
  `api_key`) recursively.
- `/health/live` is process liveness; `/health/ready` runs Postgres `SELECT 1`
  and Redis `PING` with 2 s timeouts and returns `503` if either fails. The API
  and Compose healthchecks use `/health/ready`; nginx exposes `/healthz` for the
  static web container.
- API containers write JSON logs to Docker's `json-file` driver capped at
  `10m × 3`; there is **no log shipper/aggregator**.

### Metrics, signals, and alerts

`GET /metrics` lives outside `/api/v1`, is not rate limited, and is **not proxied
by nginx**. In Compose, Prometheus scrapes `http://api:3000/metrics` over the
private network. If `METRICS_TOKEN` is set, `Authorization: Bearer <token>` is
required (constant-time compare, `401` otherwise); it is unset by default
because the API port is not published.

- **In-process HTTP metrics:** `turfbook_http_requests_total{method,route,status}`
  and `turfbook_http_request_duration_seconds{method,route}` histogram (5 ms …
  10 s, `+Inf`, sum, count), plus `turfbook_process_uptime_seconds` and
  `turfbook_process_resident_memory_bytes`. These reset on restart and are
  per-process; there is no dependency such as `prom-client`.
- **Database-backed operational gauges:** queried from Postgres in one SQL round
  trip per scrape with a 2 s timeout (future reminders excluded from backlog):
  `turfbook_webhook_failed_events`, `turfbook_webhook_stale_events` (older than
  5 minutes), `turfbook_reconciliation_open_issues`, `turfbook_refunds_failed`,
  `turfbook_hold_expiry_backlog`, `turfbook_outbox_backlog`,
  `turfbook_outbox_failed`, and `turfbook_outbox_oldest_pending_seconds`. If the
  query fails, `/metrics` still returns `200` with `turfbook_db_up 0` and omits
  the DB gauges so Prometheus can alert.
- **`npm run ops:check`:** prints a JSON report of the same signals, thresholds,
  and alerts and exits `1` when any threshold is exceeded. Defaults: `0` for
  webhook/reconciliation/refund/hold/outbox-failure counts, outbox backlog `100`,
  oldest overdue outbox `600` s; override with `OPS_MAX_*` env vars. In Compose:
  `docker compose ... exec -T api node dist/scripts/ops-check.js`.
- **Prometheus rules:** `deploy/prometheus/prometheus.yml` scrapes every 15 s
  and loads 10 rules in `alerts.yml`: `TurfBookApiDown`,
  `TurfBookMetricsDatabaseUnavailable`, `TurfBookWebhookFailures`,
  `TurfBookStaleWebhooks`, `TurfBookOpenReconciliationIssues`,
  `TurfBookFailedRefunds`, `TurfBookHoldExpiryBacklog`, `TurfBookOutboxBacklog`,
  `TurfBookOutboxStalled`, `TurfBookOutboxFailures` (with `for:` durations from
  1m to 15m; thresholds are in `docs/operations.md`). Prometheus runs under the
  optional `monitoring` profile bound to `127.0.0.1:9090`. There is no
  Alertmanager or paging receiver yet; rules are evaluated and visible in
  Prometheus only.
- **Local verification:** `promtool check config` passed (1 rule file, 10
  rules); with the stack up Prometheus reported target `turfbook-api` `up`
  scraping `http://api:3000/metrics`, 10 loaded alerts, and
  `turfbook_db_up 1`. `ops:check` in the API container returned `ok: true`
  with all-zero signals. Signal SQL and thresholds are unit/integration tested,
  but a real alert firing end to end was not exercised.

### Encrypted backups and restore drill

- **Format and key handling:** `npm run backup:db` (and the Compose `backup`
  service) streams `pg_dump --format=custom --no-owner --no-privileges
  --compress=6` stdout directly through AES-256-GCM into
  `<db>-<UTC timestamp>.dump.enc`; the plaintext dump is never written to disk.
  Layout: magic `TURFBACKUP1\n` (also GCM AAD), random 12-byte IV, ciphertext,
  16-byte GCM tag. `BACKUP_ENCRYPTION_KEY` must decode to exactly 32 bytes (64
  hex chars or base64), is never written to disk or printed, and a wrong key,
  tampered ciphertext/tag, or bad magic fails authentication. Files create mode
  `0600` in a `0700` directory.
- **Manifest and retention:** a sibling `.manifest.json` records SHA-256 of the
  encrypted file, bytes, database, `pg_dump` version, applied migration
  filenames, and timings. After a successful backup, encrypted files older than
  `BACKUP_RETENTION_DAYS` (default 14) are pruned. The Compose `backup` loop
  runs once at start and then sleeps `BACKUP_INTERVAL_SECONDS` (default 86400,
  i.e. daily); failed runs retry next interval. **Off-host copy is manual**
  (copy encrypted files + manifests to storage outside the host, keep the key
  separately); it is not automated in Stage 8.
- **Restore drill:** `npm run restore:drill` (or `node
  dist/scripts/restore-drill.js` in the container) picks the latest backup (or
  `--backup <file>`), verifies the manifest SHA-256, decrypts, creates a
  scratch `<db>_restore_drill_<stamp>` database, runs `pg_restore --no-owner
  --no-privileges --exit-on-error`, checks `schema_migrations` against the
  manifest, checks the `reservations_no_overlap` exclusion constraint and
  `audit_logs_no_update_delete` trigger exist, reads row counts for the main
  tables, drops the scratch database `WITH (FORCE)`, and prints a JSON report
  with timings and backup age. It never touches the live database; the manual
  live-database swap procedure in `docs/operations.md` was documented but not
  executed.
- **Measured local drills (2026-12-31, small local databases):**

| Run | Backup | Restore drill | Checks |
|---|---|---|---|
| Host dev DB (`turf_booking`, 72 users, 18 turfs) | 175,975 bytes, 644 ms | 2,299 ms total (decrypt 11, create 210, restore 1,713, verify 63, drop 258) | 3 migrations, constraints present, scratch dropped |
| Production Compose stack (`turf_booking`, seeded admin) | 71,306 bytes, 368 ms; synthetic 30-day-old backup pruned | **1,126 ms total** (decrypt 11, create 114, restore 852, verify 62, drop 47) | backup age 3 s, manifest verified, 3 migrations, constraints present, `users=1`, scratch dropped |
| Wrong key (Compose) | — | failed with `Unsupported state or unable to authenticate data`, exit `1` | no plaintext output left |

- **RPO/RTO honesty:** the daily schedule plus immediate first backup targets
  RPO ≤ 24 hours, but if the backup container or host is lost between runs up to
  24 hours of writes can be lost (there is no WAL/PITR). The ~1.1 s restore on
  a 71 KB local database proves encryption, decryption, restore, and checks
  work; it is **not** a fresh-host RTO ≤ 1 hour demonstration at production
  volume. That end-to-end drill has not been run on the Render demo, which has
  no off-host backup schedule and uses an expiring free Postgres.
- **Redis is reconstructible:** Postgres is the source of truth for sessions,
  idempotency, reservations, payments, refunds, outbox rows, and webhooks.
  Redis holds only rate-limit/lockout counters and the BullMQ `outbox-emails`
  queue. On Redis loss, `recoverStaleOutbox` (15 s dispatcher tick) re-adds
  stale `ENQUEUED` rows after 120 s and stale `PROCESSING` rows after 300 s
  using deterministic `outbox-<uuid>` job ids from Postgres, so queued email is
  not permanently lost; rate-limit counters reset temporarily. No AOF/RDB
  restore is needed for correctness (though Compose enables Redis AOF anyway).

### Production Compose stack and deployment

- `docker-compose.prod.yml` runs `postgres` (17-alpine, internal 5432), `redis`
  (7-alpine, internal 6379), one-shot `migrate` (`service_completed_successfully`
  before API/web/backup), `api` (internal `expose: 3000`), `web` (nginx on
  published `WEB_PORT` default 8080), `mailpit` (SMTP on the private network,
  web UI loopback `127.0.0.1:8026`), `backup` (daily loop on `backups_data`
  volume), and optional `prometheus` (`--profile monitoring`, loopback 9090).
  Only the web gateway is published on all interfaces. `migrate` and `backup`
  disable the API image healthcheck because they do not run the HTTP server.
- **API image (`api/Dockerfile`):** builds from repo root so `db/migrations` is
  included; multi-stage Node 24 build; runtime runs as non-root `node`, installs
  PostgreSQL 17 client tools, sets `MIGRATIONS_DIR=/app/db/migrations`, and
  health-checks `/health/ready`. Root `.dockerignore` excludes e2e, env files,
  node_modules, dist, docs, compose files, and README; `web/` stays in the root
  context for the Render all-in-one image, while `api/Dockerfile` copies only
  `api/` and `db/migrations/`.
- **Web image (`web/Dockerfile` + `web/nginx.conf`):** builds the Vite bundle,
  serves it with SPA fallback to `/index.html`, `/healthz`, and proxies `/api/`
  to `http://api:3000` preserving `Host`, `X-Real-IP`, `X-Forwarded-For`,
  `X-Forwarded-Proto`, nginx `X-Request-Id`, and the browser's `Origin` (so the
  API Origin check still applies). `/metrics` and port 3000 are not exposed
  through nginx.
- **Production config:** `NODE_ENV=production` requires `APP_ORIGIN`,
  `SMTP_HOST`/`EMAIL_FROM`, and Razorpay test keys + webhook secret when
  `PAYMENT_GATEWAY=razorpay`; `PAYMENT_GATEWAY=demo` is accepted without
  Razorpay keys (simulated payments) and `PAYMENT_GATEWAY=fake` is rejected.
  Session cookies are `HttpOnly; Secure; SameSite=Lax`,
  so a non-local deployment must terminate HTTPS in front of `web:8080` and set
  `APP_ORIGIN` to that public HTTPS origin. Only expose 80/443 publicly; do not
  publish 5432, 6379, or 3000.
- **Local stack verification (2026-12-31):** with a git-ignored `.env.production`
  using random local secrets and placeholder Razorpay values, Compose config
  validated; `turfbook-api:stage8-local` and `turfbook-web:stage8-local` built;
  `migrate` applied 0001–0003; API/web/postgres/redis were healthy; admin was
  seeded; `ops:check` returned `ok: true`. Through nginx at
  `http://localhost:8080`: `/healthz` 200 `ok`, `/` 200 with the TurfBook title,
  SPA fallback `/some/client/route` 200, `/api/v1/turfs` 200 with `X-Request-Id`;
  Node `fetch` login 200 with `Set-Cookie: ... HttpOnly; Secure; SameSite=Lax`;
  `/api/v1/auth/me` 200 `ADMIN`; logout with a bad Origin 403; logout 204;
  `/auth/me` after logout 401. API logs showed `requestId`, `userId` on the
  authenticated call, `route`, `status`, `durationMs`. Internal `/metrics`
  returned `200 text/plain; version=0.0.4`, route-normalized counters,
  `turfbook_db_up 1`, and zero-valued gauges. `.env.production`, the stack, and
  volumes were removed after verification.
- **Published to GitHub; hosted on Render free tier:** the source is at
  <https://github.com/dhruvsingh895/turfbook>. CI run `53019542695` on `16efc98`
  passed all four jobs on GitHub-hosted Ubuntu (API 152 tests, web
  typecheck/build, Linux bundled-Chromium E2E 6/6, Docker Compose config/build),
  and CI run `53096281712` on `065aa67` also passed all four jobs after fixing
  the browse-search timing race described below. Publish run `53019783157`
  pushed `ghcr.io/dhruvsingh895/turfbook-api` and
  `ghcr.io/dhruvsingh895/turfbook-web` (`latest` + short-SHA tags). The local
  production stack was then started from those GHCR images (no local build)
  and verified through a temporary Cloudflare Quick Tunnel HTTPS URL:
  `/healthz`, `/`, `/api/v1/turfs`, and the SPA fallback all returned 200;
  admin login returned an `HttpOnly; Secure; SameSite=Lax` cookie; `/auth/me`
  returned `ADMIN`; bad-Origin logout returned 403; logout returned 204;
  post-logout `/auth/me` returned 401; and `ops:check` returned `ok: true` with
  all-zero signals. The tunnel was an ephemeral URL served from the local PC,
  not a permanent host. On 2027-01-01 a public demo was deployed at
  <https://turfbook-ycdr.onrender.com> on Render's free tier (details below);
  real Razorpay test keys + webhook, a custom domain, off-host backups, and
  production-volume restore/load measurements remain pending.

### Render free-tier demo deployment (2027-01-01)

- **Live URL:** <https://turfbook-ycdr.onrender.com>. Render shows project
  `TurfBook` (environment `production`), free web service `turfbook`
  (`srv-dcrm7cfb9u1s73b1nnr0`, Docker, Oregon, `healthCheckPath: /healthz`,
  repo `dhruvsingh895/turfbook`, branch `main`), and free Postgres 17
  `turfbook-db` (`dpg-dcrm6l2vcj2c73fo18sg-a`, database `turf_booking_8542`,
  region oregon, expires `2027-01-31T08:27:00Z`). Existing Render services and
  the workspace's existing free Key Value (`redis`) were left untouched.
- **Single-container design (`deploy/render/`):** the workspace's one free Key
  Value was already used and free Render services cannot reach outbound SMTP
  ports 25/465/587, so `deploy/render/Dockerfile` builds API + web into one
  `node:24-bookworm-slim` runtime with nginx, `redis-server`, and Mailpit
  v1.35.1 (`mailpit` static Linux amd64 binary). `deploy/render/entrypoint.sh`
  starts loopback-only Redis (`127.0.0.1:6379`, in-memory, 64 MB cap) and
  Mailpit (`smtp 127.0.0.1:1025`, UI/readyz `127.0.0.1:8025`), runs
  `node dist/scripts/migrate-cli.js` then `node dist/scripts/seed-admin.js`
  (idempotent; migrations 0001–0003 applied on first boot), starts the API on
  `127.0.0.1:3000` and waits for `/health/ready`, then renders
  `deploy/render/nginx.conf.template` and starts nginx on `0.0.0.0:$PORT`
  (Render default 10000) serving the Vite bundle, SPA fallback, `/healthz`, and
  an `/api/` proxy to loopback. Any child exit tears the container down so
  Render restarts it; SIGTERM triggers graceful shutdown. Helper logs go to
  `/dev/null` because Render's platform probes loopback ports with HTTP and
  made Mailpit/Redis log protocol errors several times a second.
- **Render env vars:** `NODE_ENV=production`,
  `APP_ORIGIN=https://turfbook-ycdr.onrender.com`, internal `DATABASE_URL`
  (Render Postgres), `REDIS_URL=redis://127.0.0.1:6379/0`,
  `TRUST_PROXY=true`, `LOG_LEVEL=info`, `PAYMENT_GATEWAY=demo` (clearly
  labelled simulated payments; no Razorpay keys required; switch to
  `razorpay` with real test keys/webhook secret when available),
  `SMTP_HOST=127.0.0.1`, `SMTP_PORT=1025`, `SMTP_SECURE=false`,
  `EMAIL_FROM=bookings@turf.local`, `ADMIN_EMAIL=admin@turf.local`, a random
  28-character `ADMIN_PASSWORD`, and `ADMIN_FULL_NAME=TurfBook Admin`. Secrets
  live only in Render env/temp local files and are not committed. The
  entrypoint falls back to `RENDER_EXTERNAL_URL` when `APP_ORIGIN` is unset
  (set `APP_ORIGIN` explicitly after attaching a custom domain). Render
  Postgres external access was enabled (`ipAllowList: 0.0.0.0/0`) so local
  `ops:check` can connect over TLS; the app uses the internal URL.
- **Local verification before deploy:** `docker build -f deploy/render/Dockerfile
  -t turfbook-render:local .` built a 109.6 MB image; running it against a
  throwaway local Postgres DB produced `/healthz` 200 `ok`, `/` 200, `/login`
  SPA fallback 200, `/api/v1/turfs` 200, admin login cookie
  `HttpOnly; Secure; SameSite=Lax`, wrong-Origin login 403, malformed JSON 400,
  deep route 200 HTML, missing asset 404, and three seeded demo turfs.
- **Hosted verification (2027-01-01, observed):** deploy
  `dep-dcrm7cnb9u1s73b1np80` on `a10a3fe` went live; a follow-up deploy
  `dep-dcrm96nb9u1s73b1uhs0` on `bde4e65` went live after a manual API trigger
  (`autoDeployTrigger: commit` is set on the service, but the follow-up push
  did not auto-trigger during this setup; trigger deploys via the API/dashboard
  or reconnect its GitHub integration). Through the public HTTPS URL:
  `/healthz` 200 `ok` (server `cloudflare`), index 200 with title
  `TurfBook — Book local sports turfs`, hashed JS/CSS assets 200 with
  `max-age=31536000`, SPA fallback `/browse` and `/login` 200 HTML, missing
  asset 404, `/api/v1/turfs` 200 with the three turfs, turf detail 200, and
  bad-Origin login 403. Admin/owner/player logins returned 200 and
  `Secure; HttpOnly; SameSite=Lax` cookies; `/auth/me` returned
  ADMIN/OWNER/PLAYER; admin saw the approved owner application; owner listed
  all three ACTIVE turfs. Headless Microsoft Edge opened the public site
  (`Find sports turfs · TurfBook`, three turf cards) and logged in all three
  roles through `/login` with session cookies `httpOnly: true, secure: true,
  sameSite: Lax`. `npm run ops:check` against Render Postgres (external URL +
  `sslmode=require`) exited `0` with `ok: true` and all signals zero. CI run
  `53113501903` on `bde4e65` passed all four jobs including the new Render
  image build in the docker job. Later deploys `dep-dcrmsoajnfac739cmin0` and
  final `dep-dcrmvbnlk1mc73ajtddg` on `ce55672` went live with
  `PAYMENT_GATEWAY=demo`; the final deploy also removed the placeholder
  Razorpay variables from Render env. CI run `53117601617` on `ce55672` passed
  all four jobs (API 21 files / 162 tests, web typecheck/build, E2E 6/6,
  Docker builds including the Render image).
- **Simulated demo payment verification (2027-01-01, observed on final deploy
  `dep-dcrmvbnlk1mc73ajtddg`):** `/healthz` 200 `ok`; player login returned a
  `turf_session` cookie with `HttpOnly; Secure; SameSite=Lax`; a held booking
  returned the same `order_demo_<paymentId>` on repeated payment-order calls
  with `provider: "demo"`, `simulated: true`, `razorpayKeyId: ""`; repeated
  `POST /payments/demo/confirm` returned `CONFIRMED`/`PAID`; cancellation
  returned `CANCELLED` with a `PENDING` refund that the background worker
  settled as `SUCCEEDED`; the Postgres ledger showed `payments.provider =
  'demo'`, `pay_demo_<paymentId>`, and `rfnd_demo_<refundId>`; an admin
  reconciliation run recorded provider `demo`, status `COMPLETED`, 0 issues,
  and 0 open issues. Headless mobile Edge opened a held booking, clicked
  **Pay ₹900 securely**, saw the `DEMO MODE · SIMULATED PAYMENT` panel ("No
  real money will be charged.", "No card, UPI, or bank details are needed."),
  clicked **Simulate successful payment**, and saw "Simulated payment
  complete — your booking is confirmed. No real money was charged." The
  deployed bundle `/assets/index-C_gHT10m.js` included the demo strings. All
  verification bookings were cancelled (confirmed ones refunded via the demo
  gateway).
- **Free-tier limitations:** the web service sleeps after about 15 minutes
  idle (next request can take about a minute); free Postgres expires
  `2027-01-31 08:27 UTC` with a 14-day upgrade grace before deletion;
  the public demo runs the clearly labelled simulated demo gateway
  (`PAYMENT_GATEWAY=demo`) so real Razorpay Checkout/webhooks are not exercised
  there; email stays in in-container Mailpit; container disk/Redis are
  ephemeral; no Render
  backups/SSH/one-off jobs; no custom domain; no off-host backup schedule or
  production-volume restore drill.

### CI/CD workflows

- `.github/workflows/ci.yml` (push to `main`, pull requests): **api** (Node 24,
  `npm ci`, typecheck, `npm test` against Postgres 17 + Redis 7 services
  creating `turf_booking_test`/DB 1, build); **web** (`npm ci`, typecheck,
  build); **e2e** (installs api/web/e2e deps, installs Playwright Chromium with
  `--with-deps chromium`, typechecks, runs the 6 mobile tests with bundled
  Chromium against Postgres/Redis services, uploads `e2e/test-results` on
  failure); **docker** (copies `.env.production.example` to `.env.production`,
  runs `docker compose config --quiet`, builds the API and web images, and
  builds the Render all-in-one image from `deploy/render/Dockerfile` without
  pushing). `e2e/playwright.config.ts` now defaults to `msedge` only on Windows
  and bundled Chromium elsewhere, overridable with `E2E_BROWSER_CHANNEL`.
- `.github/workflows/publish.yml` (on `v*` tags or manual dispatch): logs in to
  GHCR with `GITHUB_TOKEN` (`packages: write`), lowercases the owner prefix,
  builds/pushes `ghcr.io/<owner>/turfbook-api` and `turfbook-web` with tag,
  short SHA, and `latest` (default branch) tags via `docker/metadata-action`
  and `docker/build-push-action`. Hosts can then set `API_IMAGE` / `WEB_IMAGE`
  to those tags and pull instead of building.
- **Verified on GitHub (2026-12-31 to 2027-01-01):** CI run `53019542695` on
  `16efc98` passed the API, web, Linux Chromium E2E, and Docker jobs. The first
  Linux runs surfaced two issues that Windows Edge had masked: the admin
  application card grid track overflowed by 2 px under Linux fallback fonts
  (fixed with `grid-template-columns: minmax(0, 1fr)`, `min-width: 0`, a
  non-shrinking badge, and wrapping applicant text in `.admin-card-head`), and
  the admin E2E asserted a transient "reconciliation waiting" line that the
  immediate status poll could replace (the test now waits for the `202` create
  response and the stable `RUNNING` summary before processing the run). Local
  reruns after both fixes passed the admin spec 3/3 (repeated) and the full E2E
  suite 6/6 (48.9s). A later docs commit (`a7d1976`) exposed a third Linux
  timing race in the player E2E: React Router commits `setSearchParams`
  navigations in a transition, so the URL-to-input sync effect in `BrowsePage`
  could overwrite text typed right after a search, and the test's first
  post-search card assertion passed on the pre-filter list. `065aa67` suppresses
  URL mirroring for filter params the form applied itself and makes the test
  wait for the filtered and empty `/api/v1/turfs` responses. Local reruns passed
  the full E2E suite 6/6 (45.5s) and the player spec 3/3 with
  `--repeat-each=3`; CI run `53096281712` on `065aa67` passed all four jobs.
  Render deployment commits `a10a3fe` (CI run `53113148718`) and `bde4e65`
  (CI run `53113501903`) also passed all four jobs, including the Render image
  build in the docker job.
- **GHCR publish verified:** manual dispatch `53019783157` built and pushed
  `ghcr.io/dhruvsingh895/turfbook-api` and `ghcr.io/dhruvsingh895/turfbook-web`
  (`latest` + short-SHA tags); both were pulled anonymously and run locally
  with Compose. The Render demo deploys from source with its own
  `deploy/render/Dockerfile`, not from GHCR; a permanent custom-domain/paid
  host is still not configured.

### Stage 8 limitations (honest)

- HTTP counters/histograms are in-process (reset on restart, per replica); DB
  gauges are queried on every scrape. No log shipper/aggregator, no
  Alertmanager/paging, no WAL/PITR, no automatic off-host backup copy.
- RPO ≤ 24 h is a schedule target, not a guarantee; the local restore drill is
  ~1 s on a tiny DB and does not demonstrate a fresh-host RTO ≤ 1 h at
  production scale; the manual live-DB restore/cutover procedure was not run.
- The local production stack used placeholder Razorpay test values and made no
  external gateway calls; the public Render demo now runs the clearly labelled
  simulated demo gateway (`PAYMENT_GATEWAY=demo`) for booking/payment/refund
  flows. Real Razorpay test-mode Checkout/webhooks remain unverified and still
  need real test keys + webhook secret and a public HTTPS webhook URL. Mailpit
  is the bundled demo SMTP sink (in-container on Render), not real email
  delivery (set real SMTP vars to switch).
- GitHub Actions CI, Linux Playwright/Chromium, GHCR image publishing, and the
  Render public HTTPS demo are verified. A permanent paid host with a custom
  domain/TLS, durable database beyond the free 30-day Postgres expiry, and
  off-host backups are not configured; the Render free web service sleeps after
  ~15 min idle.
- During local verification, one full Windows API test run launched in parallel
  with web/build checks crashed two Vitest worker forks; isolated reruns passed
  all 152 tests. CI runs API tests in their own job, and local sequential runs
  passed.

## How Stage 3 behaves

- **Times and slots:** instants are stored in UTC (`timestamptz`); each turf has
  a named IANA timezone (fixed offsets such as `+05:30` are rejected). For a
  local date, each opening window generates starts at `opensAt + k * slotMinutes`
  while a full slot fits before `closesAt`; windows must be at least one slot
  long and cannot cross midnight (`24:00` is accepted as end of day). Slot
  boundaries advance by exact elapsed minutes through Luxon, so DST transition
  days remain contiguous. Peak pricing applies when the slot's local start lies
  in `[startsAt, endsAt)` for that weekday; otherwise the base price applies.
- **Turf lifecycle:** new turfs are `DRAFT`. `DRAFT → ACTIVE ↔ INACTIVE` is
  allowed; publishing requires at least one opening window that fits
  `slotMinutes`. Timezone changes are draft-only. Changing `slotMinutes` or
  `cancellationCutoffHours` is refused with `409 TURF_HAS_ACTIVE_BOOKINGS` while
  future `HELD`/`CONFIRMED` bookings or open (`WAITING`/`OFFERED`) waitlist
  entries exist. Price changes are always allowed for future quotes and never
  alter existing holds/bookings, which keep their `amount_minor` and
  `price_breakdown` snapshot.
- **Opening hours and peak prices:** both are replaced atomically via `PUT`.
  Replacing hours cancels `WAITING` waitlist entries whose slot is no longer on
  the new grid. Owner edits lock the turf row (`FOR UPDATE`), serializing with
  hold creation (`FOR SHARE`).
- **Availability:** computed, never stored. Each slot is `PAST`, `BLOCKED`,
  `BOOKED`, `HELD`, or `AVAILABLE`; expired holds already read as free through
  the `active_reservations` view, and the expiry sweeper marks them `EXPIRED` in
  the background. `canJoinWaitlist` is true only for future `HELD`/`BOOKED`
  slots. Responses contain no player, booking, or payment identities.
- **Hold creation (`POST /bookings`):** validates the `Idempotency-Key` header
  (8–255 printable non-space ASCII) and strict body (`turfId`, UTC `startAt`),
  and confirms the turf is `ACTIVE` and `startAt` is an exact future slot.
  Stale holds overlapping only that slot are expired in a committed pre-step
  transaction before the main transaction (closing their unpaid `CREATED`/
  `PENDING` payments and linked waitlist offers, and offering the next waiter);
  the pre-step is skipped when an unexpired idempotency key already exists. The
  main transaction locks the turf `FOR SHARE` and inserts a `HELD` reservation
  (`hold_expires_at = now() + HOLD_TTL_SECONDS`, default 600 s) and a `CREATED`
  payment snapshot. The `reservations_no_overlap` exclusion constraint is the
  final authority: an overlap raises `23P01` and becomes `409 SLOT_UNAVAILABLE`.
  Two players racing for the same slot produce exactly one `201` and one `409`;
  if the request fails after the pre-step, the stale-hold expiry remains
  committed (an offer created there survives the failed hold).
- **Idempotency:** the key row is written in the same transaction as the hold,
  so a failed request rolls back completely and the client may retry with the
  same key. Replays with the same body return the stored `201` body without new
  rows; the same key with a different body is `422 IDEMPOTENCY_KEY_REUSED`; a
  committed stale `IN_PROGRESS` row is `409 REQUEST_IN_PROGRESS`; records older
  than 24 hours are treated as fresh. Concurrent duplicate requests block on the
  key insert and then replay the committed response.
- **Owner blocks:** local inclusive dates become one UTC `OWNER_BLOCK`/`BLOCKED`
  reservation from `00:00 startDate` to `00:00` after `endDate` in the turf
  zone. Creation first expires stale holds overlapping the range in a committed
  pre-step, then locks the turf row, cancels `WAITING` entries inside it, and
  inserts the block; any active hold, booking, or block overlapping it yields
  `409 BLOCK_CONFLICT`. As with holds, stale-hold expiry and any offer created
  by the pre-step remain committed if the block itself conflicts. Deleting a
  block immediately frees the time.
- **Reads and access:** `GET /bookings` returns only the caller's own bookings
  (`startAt DESC, id DESC`). `GET /bookings/:id` is visible to the booking's
  player, the turf's owner, or an admin; owner/admin views add
  `player: { id, fullName, email }`. All other callers receive `404`. Owner
  routes require role `OWNER` (`403` for players) and scope every query by
  `owner_id` (`404` for another owner's turf or block).
- **Rate limits and audit:** `POST /bookings` allows 20/min per user
  (`rl:bookings_create:<userId>`, fails closed if Redis is down). Public
  `GET /turfs*` routes use only the global per-IP limiter (fails open when Redis
  is down). Audit actions: `turf.created`, `turf.updated`,
  `turf.status_changed`, `opening_hours.replaced`, `peak_prices.replaced`,
  `owner_block.created`, `owner_block.deleted`. Stage 3 writes no outbox emails.
- **Stage 7 additions:** a committed mobile E2E suite (`e2e/`), concurrency
  tests, a load harness, query/slot-generation optimizations, and a mobile CSS
  fix. See [How Stage 7 behaves](#how-stage-7-behaves-e2e-concurrency-load).
- **Stage 8 additions:** observability (`/metrics`, `ops:check`, JSON logs with
  route templates/user ids), encrypted backups and restore drill, the production
  Compose stack, and CI/publish workflows; see
  [How Stage 8 behaves](#how-stage-8-behaves-observability-backups-deployment-cicd).
- **Stage 9 partial:** a public demo is live at
  <https://turfbook-ycdr.onrender.com> on Render's free tier, with seeded demo
  accounts/turfs described under [Live demo](#live-demo-render-free-tier).
  Still open for permanent hosting: a custom domain/paid durable host, durable
  Postgres beyond the free 30-day expiry, real Razorpay test keys + public
  webhook (the public demo uses the simulated demo gateway), off-host backups,
  and production-volume restore/load measurements.
  Stages 2–7
  features (including owner stats, email delivery, waitlist UI, admin
  reconciliation screens, the Stage 6 accessibility/mobile pass, and Stage 7
  E2E/concurrency/load coverage) are implemented and described above;
  `docs/api.md` remains the full contract. The React screens are in `web/`.

## Stage 2 behavior in brief

How auth, approvals, and admin behave:

- **Passwords:** Argon2id (19 MiB, 2 iterations, 1 lane). Unknown emails are
  checked against a dummy hash so failed logins take similar time. Wrong
  password, unknown email, and inactive account all return the same
  `401 INVALID_CREDENTIALS`.
- **Sessions:** 32 random bytes in an `HttpOnly; SameSite=Lax; Path=/` cookie
  (`Secure` in production), 7-day default TTL. Only SHA-256 of the token is
  stored in `sessions`. Login/register revoke any session cookie already sent
  with the request. Roles and active status are read from `users` on every
  request, so an approval or deactivation applies immediately to existing
  sessions.
- **Public signup cannot pick a role:** request bodies use strict schemas, so an
  unexpected `role` field is a `400 VALIDATION_ERROR`. Admins exist only via
  `npm run seed:admin`; the script refuses to promote an existing non-admin email.
- **CSRF / Origin:** every unsafe method (`POST`/`PUT`/`PATCH`/`DELETE`),
  including register/login/logout, must send `Origin` matching `APP_ORIGIN`
  (same-origin `Referer` is accepted only when `Origin` is absent); otherwise
  `403 FORBIDDEN`. `/webhooks/*` routes are exempt because they are authenticated
  by the gateway's HMAC signature instead of a cookie/Origin.
- **Rate limits (Redis):** global 300/min per IP (fails closed on writes and
  `/auth/*`, fails open on read-only routes); register + login 10/min per IP;
  5 failed logins per account per 15 minutes, then `429 RATE_LIMITED` with
  `Retry-After` even for the correct password; admin routes 120/min per admin.
  If Redis is down, auth, writes, and admin routes return `503`; public reads
  and health live checks still work.
- **Approval transaction:** locks the application row then the applicant's user
  row, requires `PENDING` (else `409 ALREADY_PROCESSED`), sets `APPROVED`,
  promotes `PLAYER → OWNER`, writes audit rows (`owner_application.approved`,
  `user.role_changed`) and one outbox email row (`owner_application_approved:<id>`)
  atomically. Concurrent approvals yield one `200` and one `409`. Rejection
  requires a non-empty reason and writes `owner_application.rejected` + outbox
  email; the player may re-apply.
- **Audit log:** append-only (`owner_application.submitted` is written on
  submission); credential-like metadata keys are redacted on write and on read;
  newest first, filterable by actor, action, entity, and time range.
- **Outbox emails:** rows are queued in `outbox_messages` with `status = PENDING`
  inside the approval/rejection transaction and delivered asynchronously by the
  Stage 5 dispatcher/BullMQ/SMTP worker (see [How Stage 5 behaves](#how-stage-5-behaves)).
- **Errors:** `{ "error": { "code", "message", "details"?, "requestId" } }`.
  Every response carries `X-Request-Id` and `X-Server-Time`; request logs are
  one-line JSON with sensitive keys redacted.

## Try it by hand

With the API running (`npm run dev`) and the admin seeded, run this from the
repository root in PowerShell. It reads `ADMIN_EMAIL` / `ADMIN_PASSWORD` from
`.env` without printing them, and registers a fresh player each run.

```powershell
$origin = 'http://localhost:5173'          # must match APP_ORIGIN in .env
$api = 'http://localhost:3000/api/v1'

# 1) Register a player (the session cookie is kept in $player)
$player = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$email = "player-$([guid]::NewGuid().ToString('N').Substring(0,8))@example.com"
$body = @{ fullName = 'Asha Rao'; email = $email; password = 'correct horse battery staple' } | ConvertTo-Json
(Invoke-RestMethod -Method Post "$api/auth/register" -WebSession $player -Headers @{ Origin = $origin } -ContentType 'application/json' -Body $body).data.user

# 2) Submit an owner application
$apply = @{ businessName = 'Asha Sports'; contactPhone = '+91 90000 00001'; note = 'Two turfs in Kothrud' } | ConvertTo-Json
$application = (Invoke-RestMethod -Method Post "$api/owner-applications" -WebSession $player -Headers @{ Origin = $origin } -ContentType 'application/json' -Body $apply).data
$application.id

# 3) Log in as the seeded admin
$envMap = @{}
Get-Content .env | ForEach-Object { if ($_ -match '^([A-Z0-9_]+)=(.*)$') { $envMap[$Matches[1]] = $Matches[2] } }
$admin = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$login = @{ email = $envMap['ADMIN_EMAIL']; password = $envMap['ADMIN_PASSWORD'] } | ConvertTo-Json
(Invoke-RestMethod -Method Post "$api/auth/login" -WebSession $admin -Headers @{ Origin = $origin } -ContentType 'application/json' -Body $login).data.user

# 4) Admin approves the pending application
(Invoke-RestMethod -Method Post "$api/admin/owner-applications/$($application.id)/approve" -WebSession $admin -Headers @{ Origin = $origin } -ContentType 'application/json' -Body '{}').data.user

# 5) The player's existing session now reports OWNER; the audit log shows the change
(Invoke-RestMethod "$api/auth/me" -WebSession $player).data.user
(Invoke-RestMethod "$api/admin/audit-logs?limit=3" -WebSession $admin).data | Select-Object id, action, actorRole, entityType

# 6) Logout revokes the session
Invoke-RestMethod -Method Post "$api/auth/logout" -WebSession $player -Headers @{ Origin = $origin } | Out-Null
try { Invoke-RestMethod "$api/auth/me" -WebSession $player | Out-Null; 'unexpected: still signed in' } catch { "after logout: HTTP $([int]$_.Exception.Response.StatusCode)" }
```

Expected: the player is `PLAYER` at registration, the approval response and the
player's next `/auth/me` both show `OWNER`, the audit log lists
`user.role_changed` and `owner_application.approved` above the submission, and
the last line prints `after logout: HTTP 401`.

Quick negative checks worth trying:

- Repeat any `POST` above without `-Headers @{ Origin = $origin }` → `403 FORBIDDEN`.
- Call `GET /api/v1/admin/owner-applications` with `-WebSession $player` → `403 FORBIDDEN`.
- Call `POST /api/v1/owner-applications` twice in a row → `409 APPLICATION_PENDING`.

### Stage 3 extension (continue in the same PowerShell session)

Step 6 logged the owner out. Log back in first (the account is now an approved
`OWNER`), then register a second player, create and publish a turf, and place
and replay a hold.

```powershell
# Log the owner back in after step 6
$loginOwner = @{ email = $email; password = 'correct horse battery staple' } | ConvertTo-Json
(Invoke-RestMethod -Method Post "$api/auth/login" -WebSession $player -Headers @{ Origin = $origin } -ContentType 'application/json' -Body $loginOwner).data.user

# 7) Register a second player to book the owner's turf
$player2 = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$email2 = "player2-$([guid]::NewGuid().ToString('N').Substring(0,8))@example.com"
$body2 = @{ fullName = 'Bilal Khan'; email = $email2; password = 'correct horse battery staple' } | ConvertTo-Json
(Invoke-RestMethod -Method Post "$api/auth/register" -WebSession $player2 -Headers @{ Origin = $origin } -ContentType 'application/json' -Body $body2).data.user

# 8) The approved owner creates a DRAFT turf (open 06:00-23:00 daily, peak 18:00-22:00)
$days = 0..6
$turfBody = @{
  name = "Green Field $([guid]::NewGuid().ToString('N').Substring(0,6))"
  address = '12 FC Road, Shivajinagar'
  city = 'Pune'
  sports = @('football', 'cricket')
  timezone = 'Asia/Kolkata'
  slotMinutes = 60
  basePriceMinor = 100000
  cancellationCutoffHours = 24
  openingHours = @($days | ForEach-Object { @{ weekday = $_; opensAt = '06:00'; closesAt = '23:00' } })
  peakPrices = @($days | ForEach-Object { @{ weekday = $_; startsAt = '18:00'; endsAt = '22:00'; priceMinor = 150000 } })
} | ConvertTo-Json -Depth 6
$turf = (Invoke-RestMethod -Method Post "$api/owner/turfs" -WebSession $player -Headers @{ Origin = $origin } -ContentType 'application/json' -Body $turfBody).data
"turf $($turf.id): $($turf.status)"

# 9) Publish it, then read public availability for a date 7 days ahead (IST)
(Invoke-RestMethod -Method Patch "$api/owner/turfs/$($turf.id)" -WebSession $player -Headers @{ Origin = $origin } -ContentType 'application/json' -Body (@{ status = 'ACTIVE' } | ConvertTo-Json)).data.status
$date = (Get-Date).ToUniversalTime().AddHours(5.5).AddDays(7).ToString('yyyy-MM-dd')
$slots = (Invoke-RestMethod "$api/turfs/$($turf.id)/availability?from=$date&to=$date").data.days[0].slots
$slot = $slots | Where-Object { $_.localStart -eq '07:00' } | Select-Object -First 1
$slot | Select-Object startAt, localStart, priceMinor, status, canJoinWaitlist

# 10) Player 2 holds the slot; replaying the same key returns the same booking
$key = [guid]::NewGuid().ToString()
$holdBody = @{ turfId = $turf.id; startAt = $slot.startAt } | ConvertTo-Json
$headers = @{ Origin = $origin; 'Idempotency-Key' = $key }
$hold = (Invoke-RestMethod -Method Post "$api/bookings" -WebSession $player2 -Headers $headers -ContentType 'application/json' -Body $holdBody).data
$hold.booking | Select-Object id, status, startAt, endAt, amountMinor, holdExpiresAt
((Invoke-RestMethod -Method Post "$api/bookings" -WebSession $player2 -Headers $headers -ContentType 'application/json' -Body $holdBody).data.booking.id -eq $hold.booking.id)  # True

# 11) A new key for the same slot is 409, and availability now says HELD
$headers['Idempotency-Key'] = [guid]::NewGuid().ToString()
try { Invoke-RestMethod -Method Post "$api/bookings" -WebSession $player2 -Headers $headers -ContentType 'application/json' -Body $holdBody | Out-Null; 'unexpected: slot double-booked' } catch { "same slot, new key: HTTP $([int]$_.Exception.Response.StatusCode)" }
((Invoke-RestMethod "$api/turfs/$($turf.id)/availability?from=$date&to=$date").data.days[0].slots | Where-Object { $_.localStart -eq '07:00' }).status
```

Expected: the turf prints `DRAFT`, then `ACTIVE`; the 07:00 slot is `AVAILABLE`
at `100000` paise; the hold is `HELD` with `amountMinor 100000` and a
`holdExpiresAt` about 10 minutes ahead; the replay check prints `True`; the
duplicate attempt prints `same slot, new key: HTTP 409`; the final availability
status is `HELD` (checked within the 10-minute hold window).

These manual steps add players, an owner application, a turf with hours/peaks,
holds and payment rows, audit rows, and an outbox row to the dev database
(`turf_booking`).

## Tests

```powershell
cd api
npm run typecheck
npm test
```

- Tests run against **real PostgreSQL and Redis**. Vitest global setup creates
  the `turf_booking_test` database if missing (it must be named `*_test`) and
  applies migrations; each test starts from truncated tables and a flushed Redis
  DB 1. Your dev data in `turf_booking` and Redis DB 0 is not touched.
- Test files run serially because they share one database.
- `tests/auth.test.ts` — registration, Argon2id hash and salted session token
  storage, cookie flags, duplicate email, strict validation, Origin check,
  session rotation, 5-failure lockout, idempotent logout, deactivated users,
  forged/expired tokens.
- `tests/owner-applications.test.ts` — submission, duplicate-pending guard,
  role eligibility, admin-only listing with pagination/filter, approval and
  rejection effects, audit rows, outbox rows and dedupe keys, 404/400/409
  paths, concurrent approvals (one `200`, one `409`), concurrent submissions,
  audit-log filters and metadata scrubbing.
- `tests/security.test.ts` — per-IP register/login limiter, reusable limiter
  middleware, Origin/Referer edge cases, `X-Request-Id` / error envelope,
  malformed JSON, 100 KB body limit, Redis-down behavior (health 503, auth and
  write 503, unknown route still 404), security headers.
- `tests/time-slots.test.ts` — unit tests for UTC conversion, IST slot grids,
  `24:00` closing, DST spring-forward/fall-back continuity, peak quoting, and
  invalid timezone rejection (11 tests).
- `tests/turfs.test.ts` — owner turf create/read/update/publish validation and
  ownership, timezone draft-only rule, opening-hours and peak-price replacement
  (including waitlist cancellation and price snapshots), schedule-change guards,
  owner blocks/conflicts/filtering/deletion/stale-hold expiry, slot-length and
  cutoff protection, public list/search/pagination, availability statuses,
  waitlist flags, and no identity leaks (11 tests).
- `tests/bookings.test.ts` — hold creation shape and 600 s TTL, idempotent replay,
  body mismatch, `REQUEST_IN_PROGRESS`, expired idempotency records, rollback of
  failed requests, strict validation and canonical-slot eligibility, concurrent
  two-player slot race (one `201`, one `409`), concurrent duplicate same-key
  requests (all `201`, same booking), stale-hold expiry with payment closing,
  per-user rate limit, own-booking listing/filtering/pagination, and booking
  detail access for player/owner/admin/strangers (9 tests).
- `tests/payments.test.ts` — one gateway order per `PENDING` payment with replay,
  `CREATED` preserved on gateway error and retried, hidden/expired/paid/unknown
  booking handling, 20/min limiter, captured confirmation idempotent across
  repeats and double clicks, bad signature/foreign order/unknown payment
  rejection, `202` for uncaptured payments, amount-mismatch issue without
  confirming, and late capture → `UNALLOCATED` + one full `LATE_PAYMENT` refund
  (9 tests).
- `tests/webhooks.test.ts` — missing/invalid signatures rejected before any
  write, raw-byte signature verification, structurally invalid events store
  nothing, unknown event types stored `IGNORED` once, header event id fallback,
  `payment.captured` confirmation and duplicate `order.paid` ignored,
  `order.paid` payment lookup when the entity is absent, processing failure
  recorded `FAILED` with `500` and redelivery processed once, `payment.failed`
  recording only, unknown order/mismatched amount issues deduplicated without
  confirming, late capture expiry/refund/next offer, `refund.processed`
  idempotence, `refund.failed` issue without downgrading `SUCCEEDED`,
  `notes.refundId` refund matching, and mismatched/unknown refund issues without
  flipping state (15 tests).
- `tests/cancellations.test.ts` — refund at/before cutoff plus next FIFO waiter
  offered in the same tx, no refund inside cutoff, unpaid hold cancel closes
  payment without refund and releases the slot, late capture after hold cancel
  becomes `UNALLOCATED` with a full refund, capture racing a cancel never
  double-refunds, expired/started/foreign/unknown bookings rejected, owner cancel
  always refunds and includes player details, owner cancels unpaid hold and
  offers next waiter, reason/ownership/role validation, and the shared 10/min
  cancellation limiter (10 tests).
- `tests/waitlist.test.ts` — join rules (free, off-grid, inactive, blocked, own
  booking, duplicate), additive `turf` summary on entries, shared 20/min write
  limiter across join and withdraw, FIFO offers on cancellation, pass-on decline
  and fulfilment on payment, withdrawing `WAITING`/hidden foreign entries/no
  offer with no waiters, stale `OFFERED` projected `EXPIRED` without mutation
  then swept and passed on, and sweeper cancellation of `WAITING` entries for
  started slots or inactive turfs (6 tests).
- `tests/refunds.test.ts` — `PENDING` refund submitted once and provider id
  stored, definite rejection → `FAILED` with issue/outbox/audit and no more
  retries, unknown/timeout outcome kept `PROCESSING` and retried with the same
  idempotency key, gateway response mismatch → `REFUND_STATUS_MISMATCH` issue
  and retry, admin retry creating a new `PENDING` row with a fresh key and audit
  then running to `SUCCEEDED`, and retry rejections for non-failed/unknown
  refunds plus admin-only access (6 tests).
- `tests/reconciliation.test.ts` — create/lock/process/report runs via admin API,
  gateway failure marks a run `FAILED` while other runs continue, one run
  recovers missed/late captures, stale unpaid orders and unprocessed webhooks,
  refund sync + gateway-only record detection + deduplicated open issues across
  runs, and issue listing/pagination plus exactly-once resolve/ignore with audit
  (5 tests).
- `tests/owner-bookings.test.ts` — local date-range booking list with player
  details, filters and pagination; default current local month and query
  validation; `OWNER` role and turf ownership enforcement (3 tests).
- `tests/outbox-email.test.ts` — HTML-escaped rendering for all 10 topics via a
  12-case template table, unknown-topic/missing-field rejection,
  `REDIS_URL` connection parsing, BullMQ dispatcher (due-only enqueue,
  deterministic `outbox-<uuid>` ids, rollback to `PENDING` on enqueue failure,
  stale `ENQUEUED`/lost-job recovery without duplicating live jobs),
  `processOutboxMessage` (send once/SENT, transient failure back to ENQUEUED
  with attempts, terminal FAILED at the budget, malformed payload terminal
  FAILED without mailer call, already-sent/fresh-processing skips), real BullMQ
  worker end-to-end delivery/transient retry/final failure/stale `PROCESSING`
  reclaim, and reminder cancellation plus send-time `CONFIRMED`/`start_at`
  re-check (25 runtime tests including the 12-case table).
- `tests/owner-stats.test.ts` — gross/refund/pending/failed breakdown, net
  earnings, booked/scheduled slots and occupancy math for an owned turf; default
  current local month and current-schedule semantics; local-timezone date
  bucketing (not UTC); query validation and auth/role/ownership checks
  (4 tests).
- `tests/bookings-concurrency.test.ts` — 100 distinct seeded players/sessions
  race one slot through `POST /bookings`: 1× 201, 99× 409 `SLOT_UNAVAILABLE`,
  zero 5xx/429, one `HELD` reservation, one `CREATED` payment (100000 paise) and
  one `COMPLETED` idempotency key (1 test).
- `tests/waitlist-concurrency.test.ts` — 24 concurrent joins of one held slot
  (all 201, unique positions 1..24, duplicate wave 409, same-player double-key
  race 201+409), five concurrent expiry sweeps (one expired hold/offer, one
  outbox row), three concurrent declines (next waiter offered once), and a
  pay-vs-decline race on one offer over two rounds (either CONFIRMED/PAID/
  FULFILLED or DECLINED + next offer + UNALLOCATED late capture with one full
  PENDING refund, never both/5xx) (3 tests).
- `tests/observability.test.ts` — Prometheus HTTP counters/histograms and process
  metrics with route-normalized labels (missing UUID 404 and invalid-id 400
  both use `/api/v1/turfs/:id`; the raw scanner path never appears; unmatched
  404s collapse to `unmatched`), DB-backed signals for failed/stale webhooks,
  open reconciliation issues, failed refunds, expired holds, and due/in-flight/
  failed outbox rows (future reminders excluded), threshold evaluation, optional
  bearer token (`401` missing/wrong, `200` correct), and request log JSON with
  `requestId`, authenticated `userId`, route template, status, duration plus
  recursive secret redaction (5 tests).
- `tests/backup-crypto.test.ts` — 32-byte AES key parsing from base64/hex and
  invalid-key rejection; streaming custom-format dump round trip with magic/AAD
  verification and no plaintext `PGDMP` in the encrypted file; wrong key leaves
  no output; tampered ciphertext, tampered tag, and bad magic header rejected
  (3 tests).

### Stage 7 verification (verified 2026-12-31, local Windows)

Environment: Node v24.14.0, PostgreSQL 17.12 + Redis 7 + Mailpit in Docker on
the local machine (host ports 5434/6379/1025/8025), Microsoft Edge via system
channel, repo-root `.env` with test DB/Redis and admin variables (values not
shown). Web build and E2E ran on the final code; the final API suite includes
the waitlist pay-vs-decline race test.

```powershell
# API (from api/)
npm run typecheck
npm test                 # 17 test files, 144 tests passed
npm run build
npm run load:test        # fixed load scenarios + expected-status / DB-row checks

# Web (from web/)
npm run typecheck
npm run build

# E2E (from e2e/; starts its own API on 3100 and Vite on 5273)
npm install              # first time only
npm run typecheck
npm test                 # 6 tests passed on 390x844 mobile viewport
```

- **API suite:** `npm run typecheck` clean; `npm test` → **17 test files, 144
  tests passed**; `npm run build` clean. The suite is serial against the `*_test`
  database and flushes Redis DB 1.
- **Web:** `npm run typecheck` clean; `npm run build` clean (Vite 8.4.6, 47
  modules; `dist/index.html` 0.67 kB / 0.39 kB gzip; CSS 38.44 kB / 8.84 kB
  gzip; JS 391.82 kB / 115.10 kB gzip; built in 576 ms).
- **E2E:** `npm run typecheck` clean; `npm test` from `e2e/` → **6 passed
  (32.8s)**, one worker, on the configured 390×844 mobile context: `admin.spec.ts`
  (1 test), `owner.spec.ts` (2 tests), `player.spec.ts` (3 tests). Global setup
  created/migrated the isolated `_e2e` DB, started the E2E API (port 3100) and
  Vite (port 5273), and teardown returned both ports to free.
- **Load:** `npm run load:test` after `npm run build` → baseline and final
  metrics in the table in
  [How Stage 7 behaves](#how-stage-7-behaves-e2e-concurrency-load). Final run:
  list 1096.3 RPS / p95 67.7 ms, detail 980.8 RPS / p95 61.1 ms, availability
  457.7 RPS / p95 118.8 ms, holds 177.5 RPS / p95 148.1 ms; expected statuses
  only (200×1500 list, 200×1500 detail, 200×1000 availability, 201×400 holds)
  and post-write DB counts (reservations=1300, payments=400) matched.
- **Not exercised in Stage 7:** real Razorpay test-mode Checkout and live
  webhook delivery (test keys and a public HTTPS tunnel are not configured in
  `.env`); deployed/production load (measurements are local loopback); browsers
  other than Edge/Chromium; manual screen-reader or real-device testing; visual
  regression testing.

### Stage 8 verification (verified 2026-12-31, local Windows)

Environment: Node v24.14.0, Docker 29.6.2 / Compose v5.3.1, PostgreSQL 17, Redis
7, Prometheus v3.5.0, Windows 10.0.26300 x64; local dev containers on host ports
5434/6379/1025/8025. Final checks ran sequentially on the final code. The
Compose stack's git-ignored `.env.production`, containers, and volumes were
removed after verification.

```powershell
# API (from api/)
npm run typecheck
npm test                 # 19 test files, 152 tests passed
npm run build

# Web (from web/)
npm run typecheck
npm run build

# E2E (from e2e/; starts its own API on 3100 and Vite on 5273)
npm run typecheck
npx playwright test      # 6 passed (36.6s) with system Edge on Windows

# Production Compose stack (repo root; .env.production copied from .env.production.example)
docker compose --env-file .env.production -f docker-compose.prod.yml config --quiet
docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build
docker compose --env-file .env.production -f docker-compose.prod.yml run --rm api node dist/scripts/seed-admin.js
docker compose --env-file .env.production -f docker-compose.prod.yml exec -T api node dist/scripts/ops-check.js
docker compose --env-file .env.production -f docker-compose.prod.yml exec -T backup node dist/scripts/backup-postgres.js
docker compose --env-file .env.production -f docker-compose.prod.yml run --rm --no-deps --entrypoint node backup dist/scripts/restore-drill.js
docker compose --env-file .env.production -f docker-compose.prod.yml --profile monitoring up -d prometheus
docker compose --env-file .env.production -f docker-compose.prod.yml --profile monitoring exec -T prometheus promtool check config /etc/prometheus/prometheus.yml

# Local/dev-DB backup + drill (from api/; BACKUP_ENCRYPTION_KEY and DATABASE_URL in repo-root .env)
npm run backup:db
npm run restore:drill
```

- **API suite:** `npm run typecheck` clean; `npm test` → **19 test files, 152
  tests passed** (92.32s); `npm run build` clean. One earlier full run executed in
  parallel with web/build checks crashed two Windows Vitest worker forks
  (`cancellations.test.ts`, `outbox-email.test.ts`); isolated and sequential full
  reruns passed all 152 tests.
- **Web:** `npm run typecheck` clean; `npm run build` clean (Vite 8.4.6, 47
  modules; `dist/index.html` 0.67 kB / 0.39 kB gzip; CSS 38.44 kB / 8.84 kB
  gzip; JS 391.82 kB / 115.10 kB gzip; built in 453 ms).
- **E2E:** `npm run typecheck` clean; `npx playwright test` → **6 passed
  (36.6s)** after the platform-aware browser config change.
- **Production stack:** Compose config valid; API/web images built
  (`turfbook-api:stage8-local`, `turfbook-web:stage8-local`); `migrate` applied
  all 3 migrations; API/web/postgres/redis healthy; admin seeded; nginx checks
  (`/healthz`, `/`, SPA fallback, `/api/v1/turfs`) all 200; Node `fetch` login
  cookie flags, `/auth/me` 200 `ADMIN`, bad-Origin logout 403, logout 204,
  post-logout `/auth/me` 401; JSON logs showed `requestId`, `userId`, route,
  status, duration; `/metrics` 200 `text/plain` with route-normalized counters
  and `turfbook_db_up 1`; `ops:check` `ok: true`.
- **Backups/restore:** host dev DB 175,975 bytes in 644 ms, drill 2,299 ms;
  Compose seeded DB 71,306 bytes in 368 ms (retention pruned a synthetic
  30-day-old backup), drill **1,126 ms total**, backup age 3 s, manifest
  verified, 3 migrations, constraints verified, `users=1`, scratch dropped;
  wrong key exited `1` with a GCM authentication error and left no plaintext.
- **Prometheus:** `promtool check config` passed (1 rule file, 10 rules);
  Prometheus reported target `turfbook-api` `up` scraping
  `http://api:3000/metrics`, 10 loaded alert rules, and `turfbook_db_up 1`.
- **Follow-up on GitHub CI (2026-12-31 to 2027-01-01):** pushed to
  <https://github.com/dhruvsingh895/turfbook>. The first Linux Chromium run
  failed the admin applications mobile check (`docScrollWidth 392` vs allowed
  `391`) and the next run exposed a transient-state race in the admin
  reconciliation E2E test. Both were fixed (admin card CSS containment/wrapping
  and waiting for the `202` create response plus the stable `RUNNING` summary).
  Local reruns after the fixes: admin spec 3/3 with `--repeat-each=3`, full E2E
  6 passed (48.9s), web build clean (CSS 38.60 kB / 8.88 kB gzip, JS 391.82 kB
  / 115.10 kB gzip). GitHub CI run `53019542695` on `16efc98` passed all four
  jobs; publish run `53019783157` pushed both GHCR images. A later docs commit
  (`a7d1976`) failed the Linux player E2E on a third timing race: a pending
  React Router transition could reset the browse search input after typing, and
  the test asserted a card already visible before filtering. `065aa67` fixes
  the input sync and makes the test wait for the filtered/empty API responses;
  local reruns passed full E2E 6/6 (45.5s) and player 3/3 repeated, web JS is
  now 392.01 kB / 115.17 kB gzip, and CI run `53096281712` on `065aa67` passed
  all four jobs. The local production stack was then run from those GHCR images
  and verified publicly through a Cloudflare Quick Tunnel HTTPS URL with the
  checks listed above.
- **Not exercised in Stage 8/9:** permanent paid hosting with a custom
  domain/TLS (the Render demo uses a free `onrender.com` URL and free expiring
  Postgres), real Razorpay test-mode Checkout/live webhooks (the local
  production stack and Render demo use placeholder values and made no gateway
  calls), Alertmanager/alert notification delivery, manual live-database
  restore/cutover, and a fresh-host RTO ≤1 h drill at production data volume.

### Frontend, Stage 6 accessibility, and Stage 5 checks

From `web/`:

```powershell
npm run typecheck
npm run build
```

**Stage 6 verified on 2026-12-30 (local Windows, Node 24.14.0, Edge via
`playwright-core`, compiled API with `PAYMENT_GATEWAY=fake` on port 3000 and Vite
dev server on port 5173):**

- **Web build:** `npm run typecheck` clean; `npm run build` clean (Vite 8.4.6):
  **47 modules** transformed; `dist/index.html` 0.67 kB (gzip 0.39 kB), CSS
  **38.42 kB / 8.84 kB gzipped**, JS **391.82 kB / 115.10 kB gzipped**; built in
  317 ms.
- **Accessibility + mobile browser smoke:** a dedicated Playwright script passed
  **273/273 checks, 0 failed**, with **no page errors or unexpected console
  errors**. It drove keyboard and pointer flows and audited the live DOM on every
  check:
  - **Structure and semantics:** one visible `h1` per audited route with no
    heading-level jumps, unique IDs, all `aria-labelledby` /
    `aria-describedby` / `aria-controls` references resolved, header/main/footer
    landmarks, labelled navigation, a skip link, and an accessible name for every
    visible button, link, and form control. Covered: browse, login, register,
    404, owner application, admin (applications, reconciliation, audit), owner
    studio, new turf, manage turf (all five tabs), turf detail, booking detail
    (held and cancelled), waitlist (waiting, offered, declined, cancelled), and
    My bookings (upcoming and past). Document titles were checked on those
    routes (for example `Find sports turfs · TurfBook`,
    `Stage6 Turf … · TurfBook`, `Booking · Stage6 Turf … · TurfBook`,
    `… · Manage · TurfBook`, `Admin console · TurfBook`).
  - **Skip link and focus rings:** the skip link starts off-screen, is the first
    Tab stop, and Enter moves focus to `main#main-content`; SPA navigation also
    moves focus to main; keyboard-focused inputs/buttons/links show a 3 px solid
    outline, inputs also change border colour, and the focused table region
    shows its ring.
  - **Dialogs (native `<dialog>`):** admin reject (initial focus in the reason
    textarea, empty-reason validation refocuses it), admin approve, retry failed
    refund, owner remove blocked date, waitlist withdraw and decline, plus the
    mobile retry dialog. Each opened with the expected accessible title,
    description, and safe initial focus; Tab cycling never reached background
    content (the native modal briefly leaves `document.activeElement` on `body`
    at the browser's focus boundary between the last and first control), a
    forced focus attempt on the
    background brand failed because the background was inert, Escape closed the
    dialog and restored focus to its trigger, and successful actions focused
    main when the trigger disappeared. No native browser dialogs fired.
  - **Inline confirmations:** Booking detail cancel (focus to its labelled
    confirmation heading, `Keep booking` restores the trigger, confirmation
    focuses main), owner Manage bookings cancel on a real held booking (focus to
    reason textarea with hint, `Keep booking` restores row button), and admin
    resolve/ignore (focus to note textarea, Cancel restores the trigger button).
  - **Tabs:** My bookings scope, owner management, and admin section tablists
    expose roving `tabIndex`, `aria-selected`, `aria-controls`, and a labelled
    `tabpanel`; ArrowRight/ArrowLeft wrap, Home/End jump, and focus follows
    selection.
  - **Tables:** audit log, blocked dates, and owner bookings tables are labelled
    focusable regions with visually hidden captions, `scope="col"` headers, and
    named row actions. At 390 px the audit table is wider than its region, the
    swipe hint is visible, the region receives focus, and six ArrowRight presses
    scroll it horizontally.
  - **Waitlist, holds, and countdowns:** held/offer countdowns expose
    `role="timer"`; held-slot waitlist buttons expose an accessible name with
    action and slot status; withdraw, rejoin, offer, decline, and offer expiry
    paths were exercised through the new dialogs.
  - **Mobile 390×844 and 360×800:** no page horizontal overflow and no control
    under 44 px tall across public, player, owner, and admin pages (browse,
    login, register, turf detail, booking detail with cancel confirm, bookings,
    waitlist, owner studio, add-turf form, all five manage tabs, admin
    applications/reconciliation/resolve form/audit, retry dialog). All form
    controls had computed font-size ≥ 16 px. The signed-in navigation showed
    four links wrapped over multiple rows inside the viewport; the anonymous
    header was static; dialogs fit inside 390 px with 44 px action buttons.
  - **Contrast measured from computed browser styles:** placeholder on login
    input **4.84:1** (`rgb(99,118,108)` on white), muted copy **5.63:1**
    (`rgb(91,107,99)`), primary button **12.16:1** (white on
    `rgb(15,61,46)`), table header **5.30:1**, past slot text **5.48:1**
    (`rgb(85,101,92)` on `rgb(239,242,240)`), available slot status **6.44:1**,
    unselected tab text **11.06:1**, and the resting login input border
    **3.45:1** (`#7a8f83` on white). These are spot checks, not an exhaustive
    contrast audit.
  - **Artifacts:** 25 screenshots were saved outside the repo
    (`stage6-shots`). The smoke script lived outside the repo until it was
    superseded by the committed Stage 7 `e2e/` suite. No API/database files
    changed in Stage 6; the API test suite was last run in Stage 5 (15 files,
    140 tests passed) and was not re-run for this frontend-only stage.
- **Not exercised in Stage 6:** manual screen-reader testing, real phones/
  tablets, full WCAG 2.1 AA audit, 200%/400% zoom reflow, and forced-colors/
  high-contrast mode. The smoke run used Edge in headless mode; real
  Razorpay test-mode checkout/webhook delivery remains pending test keys as in
  Stage 5.

**Stage 5 verified on 2026-12-30 (local Windows, Node 24.14.0, Postgres 17,
Redis 7, Mailpit in Docker, Edge via `playwright-core`; its API results remain
current, and its frontend build/smoke results are superseded by Stage 6 above):**

- **API:** `npm run typecheck` clean; `npm test` → **15 test files, 140 tests
  passed**; `npm run build` clean.
- **Web:** `npm run typecheck` clean; `npm run build` clean (**45 modules**; CSS
  35.40 kB / 8.20 kB gzipped, JS 382.80 kB / 112.38 kB gzipped).
- **Browser smoke:** a Playwright script against the compiled API
  (`PAYMENT_GATEWAY=fake`, SMTP to Mailpit on `localhost:1025`, a local webhook
  secret, shortened worker intervals) and the Vite dev server (port 5173) passed
  **130/130 checks** with no page errors or unexpected console errors. Beyond
  the Stage 4b flows it verified: paid booking through a fake order + signed
  `payment.captured` webhook (duplicate delivery accepted idempotently) with a
  `Booking confirmed` email in Mailpit; waitlist CTA on a held slot, signed-out
  redirect to login, duplicate-join info alert, `/waitlist` `WAITING` card with
  position and turf link, withdraw → `CANCELLED`, rejoin; owner cancellation of
  the held slot → FIFO offer email, `OFFERED` card with live countdown, price,
  Pay & confirm link to the held booking, decline → `DECLINED`; a mocked past-due
  offer projecting `EXPIRED` with no actions and one silent refresh before the
  real entry returned; paid cancellation → `PENDING` refund → fake-gateway
  failure → `Refund needs attention` email + `FAILED` refund badge; owner stats
  tab (disclaimer, default local month, inverted-range and >366-day validation,
  14-day range with gross ₹1,000, refunded/failed breakdown, booked=1 →
  booked=0 after cancellation, occupancy formula and bar, This month reset);
  admin reconciliation tab (OPEN default, trigger run + poll to completion,
  expand details JSON, resolve a fresh `PAYMENT_STATUS_MISMATCH`, run again and
  ignore the reopened issue, confirm and retry the `REFUND_FAILED` issue, verify
  both refund attempts remain on the booking page); and 390 px overflow checks
  for waitlist, owner stats, and reconciliation. Mailpit held 11 messages for
  that run's users (approval, rejection, booking confirmed, waitlist offer,
  refund failed, cancellation notices). The fake gateway keeps no durable order
  state, so a payment captured only via a simulated webhook is absent at the
  gateway and reconciliation opens `PAYMENT_STATUS_MISMATCH` for it by design.
- **Not exercised:** real Razorpay test-mode Checkout and live Razorpay webhook
  delivery (test keys and a public HTTPS tunnel are not configured in `.env`);
  payment UI checkout wiring was exercised with mocked responses/script as in
  Stage 4b, while capture for Stage 5 flows used the fake gateway plus signed
  simulated webhooks. The smoke script lived outside the repo and was replaced
  by the committed Stage 7 `e2e/` suite.

**Stage 4b browser smoke (verified on 2026-12-30, superseded by the Stage 5
smoke above):** `npm run typecheck` clean; `npm run build` clean (44 modules;
CSS 31.47 kB, JS 355.56 kB / 105.56 kB gzipped). The Playwright browser smoke
against the compiled API (`PAYMENT_GATEWAY=fake` on port 3000) and the Vite dev
server (port 5173) passed **71/71 checks** with no page errors or unexpected
console errors. It covered anonymous browsing, protected-route redirects, 404,
registration/login/logout with `next` redirects, owner application, admin
approval and rejection with a reason, audit-log filtering and metadata
expansion, role guards, owner studio (create draft, publish, replace the draft
notice, edit and persist hours/peak prices, add/remove a blocked date, owner
bookings and cancellation), player search, availability, hold countdown,
fake-gateway warning, cancel-with-no-refund message, Upcoming/Past tabs and
status filter, a mocked Razorpay Checkout path (payment-order → Checkout open
with order/key/amount/prefill → verify payload → `payment.failed` → dismissed
Checkout), owner cancellation visible to the player, and 390 px mobile overflow
checks on home, turf detail, and login. Payment UI wiring used intercepted
`payment-order`/`verify` responses and a mocked `checkout.razorpay.com` script;
real Razorpay Checkout and live webhook delivery were **not** exercised because
test keys are not in `.env`.

**Stage 4 backend verified on 2026-12-29 (local Windows, Node 24.14.0, Postgres
17 and Redis 7 in Docker):** `npm run typecheck` clean; `npm test` → 13 test
files, 111 tests
passed (26 Stage 2 + 31 Stage 3 + 54 Stage 4); `npm run build` clean; compiled
server (`node dist/server.js`) Stage 4 smoke test → 63/63 checks passed with
`PAYMENT_GATEWAY=fake` and HMAC-signed simulated webhooks. The smoke covered
owner onboarding, turf publish, hold + payment-order create/replay and access
guards, verify signature guards, webhook signature/validation/dedupe, capture
confirmation and idempotence, waitlist FIFO join/offer/decline/pass-through,
offer payment fulfilment, player and owner cancellations with refunds, the refund
executor failing a refund against the fake ledger and a signed
`refund.processed` webhook recovering it to `SUCCEEDED`, owner bookings
list/filters/access, a reconciliation run with deduped issues and
resolve/ignore/audit, retry guards, and role checks. Real Razorpay test-mode
checkout was **not** run because test keys are not present in `.env` yet.
Earlier Stage 3 smoke: 51/51 checks passed. Load and performance numbers were
not measured in Stage 4; they were measured in Stage 7 (see above).

## Documentation

- [Requirements](docs/requirements.md) — actors, business rules, state machines,
  invariants, non-functional requirements, out-of-scope list, and edge cases.
- [Database design](docs/database.md) — why double booking is impossible at the
  database level, table reference, concurrency walkthroughs, webhooks, the
  outbox/BullMQ email pipeline, reconciliation, and the migration runner
  (including migrations `0002` and `0003`).
- [API design](docs/api.md) — endpoints, error codes, idempotency, rate limits,
  Razorpay checkout/webhook contract, payment sequence diagram, owner stats
  contract, outbox email topics, and the additive waitlist `turf` field.
- [Operations runbook](docs/operations.md) — Stage 8 JSON logs/health,
  `/metrics` and `ops:check`, Prometheus rules, encrypted backups and restore
  drill (measured results and RPO/RTO caveats), production Compose stack,
  Render free-tier demo operations/caveats, and CI/CD runbook.
- [Decisions](docs/decisions.md) — ADRs: Razorpay choice, single reservations
  table with exclusion constraint, one-booking-one-slot, strict hold expiry,
  sessions, money/time, payment reliability, waitlist offers, outbox, audit log,
  Stage 2 auth/approval/rate-limit choices (ADR-012), Stage 3 time/slot,
  hold-creation, idempotency, owner-edit, and block implementation choices
  (ADR-013), Stage 4 gateway adapter, Orders receipt usage, `applyCapture`,
  webhook route/inbox, refunds/executor, DB-polling workers, reconciliation
  engine and admin endpoints, cancellations/waitlist/owner bookings, and the
  revised committed stale-hold pre-step (ADR-014), Stage 4b frontend choices
  (ADR-015), Stage 5 email delivery via BullMQ, waitlist DTO/UI, owner
  stats ledger, and admin reconciliation console (ADR-016), and Stage 6
  accessibility/mobile choices using native `<dialog>`, shared tab/table
  primitives, focus/title management, contrast tokens, and 44 px touch targets
  (ADR-017), and Stage 7 query/slot optimizations, load-harness isolation,
  concurrency race coverage, committed mobile Playwright E2E harness, guarded
  test-only control routes, mocked Razorpay Checkout, and the mobile table
  overflow fix (ADR-018), and Stage 8 request logging/route labels, `/metrics`
  and SQL operational signals, Prometheus alert rules, AES-256-GCM streaming
  encrypted backups and restore drill, production Compose images/stack, Redis
  reconstruction, and platform-aware CI/publish workflows (ADR-019), and the
  Render free-tier single-container demo deployment and its limits (ADR-020).

## Core rules at a glance

- **No double or overlapping bookings:** PostgreSQL exclusion constraint
  `reservations_no_overlap` on `(turf_id, tstzrange(start_at, end_at, '[)'))`
  covering active `HELD`, `CONFIRMED`, and owner `BLOCKED` rows.
- **Slot grid:** one booking covers one canonical slot generated from the turf's
  weekly hours and `slotMinutes` in its IANA timezone; arbitrary start times or
  durations are rejected.
- **Expiring holds:** 10-minute default hold (`HOLD_TTL_SECONDS`); payment only
  confirms if the hold is still valid and the slot has not started. Stale holds
  are expired by a committed pre-step before overlapping hold/block writes and
  by the periodic expiry sweeper, which also advances waitlist offers.
- **Repeat-safe payments:** `Idempotency-Key` on client mutations, one payment per
  reservation, one order per payment (Razorpay receipt = local payment UUID),
  gateway refund idempotency keys, unique provider ids, a raw-body HMAC-verified
  webhook inbox keyed by event id, and one `applyCapture` routine shared by
  checkout verification, webhooks, and reconciliation.
- **Late payments and failed refunds:** late or unallocated captures become
  `UNALLOCATED` with an automatic full refund; the refund executor retries
  unknown outcomes with the same key, marks definite failures `FAILED` with a
  `REFUND_FAILED` issue, and never downgrades `SUCCEEDED`; admins can retry
  failed refunds, resolve/ignore deduplicated reconciliation issues, and trigger
  reconciliation runs.
- **Waitlist:** FIFO per exact slot; a released slot's next offer is created
  atomically as a `HELD` booking + `CREATED` payment with its own 15-minute TTL,
  so only one player can accept it. Declining an offer passes it to the next
  waiter in the same transaction.
- **Transactional email and reminders:** outbox rows are written in the same
  transaction as the business change and delivered asynchronously by the
  BullMQ dispatcher/worker over SMTP (Mailpit locally), with exponential retry
  up to a terminal `FAILED`, stale-claim recovery, and at-least-once delivery.
  Reminders are cancelled with the booking and re-checked against the database
  immediately before sending.
- **Owner earnings and occupancy:** computed from the payment/refund/reservation
  ledger for inclusive local dates in the turf timezone (default current month,
  max 366 days) and labelled as a test-mode ledger — no gateway fees, taxes, or
  payouts; `scheduledSlots` uses the current schedule.
- **Security:** Argon2id passwords, hashed opaque session tokens in HttpOnly
  cookies, Origin checks (webhooks exempt, HMAC-verified over raw bytes),
  server-side role + ownership checks, Redis rate limits (fail-closed for
  auth/writes/admin, fail-open for public reads and the webhook endpoint), UTC
  storage with IANA turf timezones.

## Roadmap

| Stage | Scope | Status |
|---|---|---|
| 1 | Requirements, database and API design | Done |
| 2 | Login, sessions, roles, owner applications and admin approval | Done |
| 3 | Turfs, schedules, slots, holds, booking protection | Done |
| 4 | Razorpay test payments, refunds, webhooks, reconciliation, cancellations, waitlist release hooks | Done (backend) |
| 4b | Basic working React frontend for auth, browse, book, pay, owner setup | Done |
| 5 | Waitlist UI, email dispatch/reminders, owner earnings/occupancy dashboard, admin reconciliation UI | Done |
| 6 | Mobile-friendly frontend polish and accessibility | Done |
| 7 | Unit, integration, E2E, 100-request concurrency test, load tests before/after optimisation | Done |
| 8 | CI/CD, logging, monitoring, backups, deployment | Done; GitHub CI green + GHCR images published; Render free-tier demo live |
| 9 | README with live demo, limited-access demo logins, fake data, architecture diagram, measured results, decisions, limitations | Live on Render free tier; permanent paid host/domain, real Razorpay keys/webhook, and deployed-host measurements pending |

Stage 7 load, concurrency, and performance measurements and the Stage 8
backup/restore drill were run locally and are reported in
[How Stage 7 behaves](#how-stage-7-behaves-e2e-concurrency-load) and
[How Stage 8 behaves](#how-stage-8-behaves-observability-backups-deployment-cicd).
The deployed-demo measurements required by Requirements §5.3, a permanent
paid public HTTPS deployment with a durable database, and the fresh-host
restore drill still need to be taken (the current demo is a free Render web
service with an expiring Postgres; see [Live demo](#live-demo-render-free-tier)).

## Payment gateway

Razorpay test mode was selected for India after comparing Razorpay, Cashfree,
PayU, and Stripe (Stripe signup is invite-only in India). The API talks to
Razorpay REST directly (no SDK) behind a `PaymentGateway` adapter.

- `PAYMENT_GATEWAY=razorpay` (the `.env.example` default) uses the real adapter
  and reads `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and
  `RAZORPAY_WEBHOOK_SECRET` from `.env`. If the keys are empty, gateway calls
  fail retryably with `502 PAYMENT_GATEWAY_ERROR`.
- `PAYMENT_GATEWAY=demo` is a clearly labelled, database-backed simulated
  gateway for keyless public demos (used by the Render deployment). Orders are
  deterministic `order_demo_<paymentId>`, captures are synthetic
  `pay_demo_<paymentId>` applied through the same `applyCapture` transaction by
  `POST /payments/demo/confirm`, and refunds are reported as immediate
  `SUCCEEDED` outcomes (`rfnd_demo_<refundId>`) on the next refund-worker tick.
  It never contacts an external provider and no real money moves; it is allowed
  in production. Admin/scheduled reconciliation runs use the active gateway's
  provider (`demo`).
- `PAYMENT_GATEWAY=fake` is for tests and local smoke runs without keys. It
  keeps an in-memory ledger and generates `order_fake_*`, `pay_fake_*`, and
  `rfnd_fake_*` ids tagged per process so a persistent dev database does not
  collide across restarts. It is rejected when `NODE_ENV=production`.
- Automated API tests, concurrency and load tests, the committed Stage 7 mobile
  E2E suite, and the earlier browser smoke runs use the fake gateway (plus
  HMAC-signed simulated webhooks where relevant). The browser Pay button loads
  Razorpay Checkout on demand, opens it with the server order and key id, then
  posts the signed result to `/payments/razorpay/verify`; when the API returns a
  demo order (`provider: "demo"`, `simulated: true`), the page instead shows a
  clearly labelled simulated payment panel and calls `/payments/demo/confirm`;
  when the API returns a fake `order_fake_*` order, the page shows a warning
  instead of trying to open Checkout. The Stage 7 E2E API uses the fake gateway with an `order_e2e_`
  prefix so the real verify route runs, and Playwright replaces the Checkout
  script with a mock whose success handler is fed a signature from the
  test-only `/api/v1/__e2e__/payments/capture` control route; that route exists
  only in `api/src/scripts/e2e-server.ts`, which refuses to start outside
  `NODE_ENV=test` with an `_e2e` database and non-zero Redis DB.
- **Real test-mode checkout is pending:** add Razorpay test keys to `.env`
  (never paste them into chat or commit `.env`) and expose
  `POST /api/v1/webhooks/razorpay` through a temporary public HTTPS tunnel,
  because Razorpay webhooks require a public URL on port 443. The Stage 4b/5
  payment UI and the Stage 7 E2E suite were exercised only with a mocked
  Checkout script (Stage 7 still runs the real signature-verification and
  `applyCapture` code) while webhook capture used signed simulated events
  against the fake gateway. Real Razorpay test-mode checkout and live webhook
  delivery have not been exercised yet in this workspace.
