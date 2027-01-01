# Operations runbook (Stage 8)

This guide covers observability, alerts, backups and restore drills, the
production Docker Compose stack, and CI/CD for TurfBook. It records what was
verified locally on 2026-12-31, the GitHub CI and GHCR results from 2026-12-31
to 2027-01-01, and what still requires a hosting provider.

## 1. Local development vs production stack

- `docker-compose.yml` — development only: Postgres 17 on host port **5434**,
  Redis 7 on **6379**, Mailpit SMTP **1025** and web inbox **8025**.
- `docker-compose.prod.yml` — production/demo stack. Only the web gateway
  (`WEB_PORT`, default `8080`) is published on all interfaces. Postgres, Redis,
  and the API (`expose: 3000`) are reachable only on the Compose network.
  Mailpit's web UI (`127.0.0.1:8026`) and Prometheus (`127.0.0.1:9090` with the
  `monitoring` profile) bind to loopback only.
- Host ports are configurable in `.env.production`; keep `POSTGRES_PASSWORD`,
  `REDIS_PASSWORD` URL-safe (for example 48 hex characters) because Compose
  interpolates them into `DATABASE_URL` and `REDIS_URL`.

## 2. JSON logs, health checks, and metrics

### Request logs

Every finished request logs one JSON line to stdout (warn/error lines go to
stderr) with:

```json
{"requestId":"...","userId":"...","method":"GET","route":"/api/v1/auth/me","path":"/api/v1/auth/me","status":200,"durationMs":9.5,"level":"info","time":"2026-12-31T04:22:30.002Z","message":"http.request"}
```

- `requestId` is the valid incoming `X-Request-Id` or a generated `req_<uuid>`;
  it is returned on every response with `X-Request-Id` and `X-Server-Time`.
- `userId` is present only for authenticated requests (logged after auth
  middleware sets the user).
- `route` is the low-cardinality route template (for example
  `/api/v1/turfs/:id`); unmatched routes collapse to `unmatched`. Raw path
  parameter values (including invalid/scanner UUIDs) are not copied into
  `route`. `path` is the raw path without the query string.
- The existing logger redacts sensitive keys (`password`, `token`, `secret`,
  `authorization`, `cookie`, etc.) case-insensitively and recursively.
- API containers use Docker's `json-file` driver with `max-size: 10m` and
  `max-file: 3`. Logs are **not** shipped to an external aggregator.

### Health endpoints

- `GET /health/live` — process liveness (no dependencies).
- `GET /health/ready` — Postgres `SELECT 1` and Redis `PING`, each with a 2 s
  timeout; returns `503` if either fails. The API image healthcheck and Compose
  `api` healthcheck use `/health/ready`.
- `GET /healthz` on the web gateway (nginx) returns `200 ok` for the static
  site/proxy container; use it for the web container health.

### Prometheus metrics (`GET /metrics`)

Lives outside `/api/v1`, is not rate limited, and is **not proxied by nginx**.
Prometheus scrapes `http://api:3000/metrics` over the private Compose network.
If `METRICS_TOKEN` is set, requests require
`Authorization: Bearer <token>` (constant-time comparison) and return `401`
otherwise; configure the same credentials in `prometheus.yml` before enabling
it. `.env.production.example` leaves it unset for the internal-only scrape.

Exposed metrics (Prometheus text format `0.0.4`):

| Metric | Type | Meaning |
|---|---|---|
| `turfbook_http_requests_total{method,route,status}` | counter | Finished responses since process start |
| `turfbook_http_request_duration_seconds{method,route}` | histogram | Response latency buckets: 5 ms … 10 s, `+Inf`, sum, count |
| `turfbook_process_uptime_seconds` | gauge | Node process uptime |
| `turfbook_process_resident_memory_bytes` | gauge | RSS |
| `turfbook_db_up` | gauge | `1` if operational signals were read from Postgres, else `0` |
| `turfbook_webhook_failed_events` | gauge | `webhook_events.status = 'FAILED'` |
| `turfbook_webhook_stale_events` | gauge | `RECEIVED`/`PROCESSING` older than 5 minutes |
| `turfbook_reconciliation_open_issues` | gauge | `reconciliation_issues.status = 'OPEN'` |
| `turfbook_refunds_failed` | gauge | `refunds.status = 'FAILED'` |
| `turfbook_hold_expiry_backlog` | gauge | `HELD` reservations with `hold_expires_at <= now()` |
| `turfbook_outbox_backlog` | gauge | Due `PENDING` rows plus `ENQUEUED`/`PROCESSING` rows (future reminders excluded) |
| `turfbook_outbox_failed` | gauge | Terminal `FAILED` outbox rows |
| `turfbook_outbox_oldest_pending_seconds` | gauge | Age of the most overdue due/in-flight outbox row (`0` when none) |

The HTTP counters/histograms are **in-process** (reset on restart, one series set
per replica) and deliberately small. The operational gauges are queried from
Postgres on every scrape in one SQL round trip with a 2 s timeout; if the query
fails, `turfbook_db_up` is `0` and the DB gauges are omitted. A single API
process is assumed; multiple replicas would each expose their own process-local
HTTP metrics.

### `ops:check`

`npm run ops:check` (from `api/`) prints a JSON report with the same signals,
thresholds, and alerts, and exits `1` when any threshold is exceeded. It reads
`OPS_DATABASE_URL` or `DATABASE_URL` (and the repo-root `.env` for local runs).
Default thresholds match the Prometheus rules; override with
`OPS_MAX_WEBHOOK_FAILED`, `OPS_MAX_WEBHOOK_STALE`, `OPS_MAX_OPEN_ISSUES`,
`OPS_MAX_FAILED_REFUNDS`, `OPS_MAX_HOLD_BACKLOG`, `OPS_MAX_OUTBOX_BACKLOG`,
`OPS_MAX_OUTBOX_FAILED`, `OPS_MAX_OUTBOX_OLDEST_SECONDS`.

In the production container:

```powershell
docker compose --env-file .env.production -f docker-compose.prod.yml exec -T api node dist/scripts/ops-check.js
```

### Prometheus and alert rules

Start Prometheus with the optional profile:

```powershell
docker compose --env-file .env.production -f docker-compose.prod.yml --profile monitoring up -d prometheus
```

Files:

- `deploy/prometheus/prometheus.yml` — scrapes `api:3000/metrics` every 15 s.
- `deploy/prometheus/alerts.yml` — 10 alert rules, loaded by Prometheus.

| Alert | Signal / threshold | For | Severity |
|---|---|---|---|
| `TurfBookApiDown` | `up{job="turfbook-api"} == 0` | 1m | critical |
| `TurfBookMetricsDatabaseUnavailable` | `turfbook_db_up == 0` | 1m | critical |
| `TurfBookWebhookFailures` | `turfbook_webhook_failed_events > 0` | 1m | warning |
| `TurfBookStaleWebhooks` | `turfbook_webhook_stale_events > 0` | 5m | warning |
| `TurfBookOpenReconciliationIssues` | `turfbook_reconciliation_open_issues > 0` | 15m | warning |
| `TurfBookFailedRefunds` | `turfbook_refunds_failed > 0` | 1m | critical |
| `TurfBookHoldExpiryBacklog` | `turfbook_hold_expiry_backlog > 0` | 2m | warning |
| `TurfBookOutboxBacklog` | `turfbook_outbox_backlog > 100` | 10m | warning |
| `TurfBookOutboxStalled` | `turfbook_outbox_oldest_pending_seconds > 600` | 5m | warning |
| `TurfBookOutboxFailures` | `turfbook_outbox_failed > 0` | 5m | warning |

**Limits:** there is no Alertmanager or paging/email receiver wired up yet.
Rules are evaluated inside Prometheus and visible in its UI/API
(`http://127.0.0.1:9090/alerts`). `promtool` validated the config and all 10
rules, and Prometheus scraped the API successfully in local verification, but a
real incident firing an alert end to end was not exercised (the signal SQL and
threshold evaluation are covered by API tests).

## 3. Backups, encryption, and restore drill

### Design

- Scripts: `api/src/scripts/backup-postgres.ts` (`npm run backup:db`) and
  `api/src/scripts/restore-drill.ts` (`npm run restore:drill`), built to
  `api/dist/scripts/*.js` for containers. The API image installs PostgreSQL 17
  client tools (`pg_dump`, `pg_restore`, `psql`).
- Backup runs `pg_dump --format=custom --no-owner --no-privileges --compress=6`
  and streams stdout directly through **AES-256-GCM** into
  `<db>-<UTC timestamp>.dump.enc`. The unencrypted dump is never written to
  disk. File format: 12-byte magic `TURFBACKUP1\n` (also GCM AAD) + random
  12-byte IV + ciphertext + 16-byte GCM authentication tag. SHA-256 of the
  complete encrypted file is recorded in a sibling `.manifest.json` together
  with byte size, database name, `pg_dump` version, applied migration filenames,
  and timing. File and manifest are created mode `0600`, and the backup
  directory mode `0700`.
- Key: `BACKUP_ENCRYPTION_KEY`, supplied as 64 hex characters or base64 for
  exactly 32 bytes. The key is never written to the backup/manifest and is never
  printed in errors. **Keep an off-host copy of the key** — losing it makes every
  backup unrecoverable, and storing it only beside the backups defeats
  encryption.
- Retention: after a successful new backup, `.dump.enc` files (and matching
  manifests) older than `BACKUP_RETENTION_DAYS` (default `14`) are pruned.
- Daily schedule: the `backup` Compose service loops
  `backup → sleep BACKUP_INTERVAL_SECONDS` (default `86400`, i.e. 24 hours).
  It runs once immediately on container start, then daily. Failed runs log to
  stderr and retry at the next interval. The volume `backups_data` is mounted at
  `/backups`.
- **Off-host copy is manual.** Backups live on the Docker volume; copy encrypted
  files plus manifests to storage outside the host and keep the key separately
  (for example `docker compose ... cp backup:/backups/<file>.dump.enc .` while
  the container is running, or mount an external backup volume). This is not
  automated in Stage 8.

### Restore drill

```powershell
# Inside the production stack (latest encrypted backup in /backups)
docker compose --env-file .env.production -f docker-compose.prod.yml run --rm --no-deps --entrypoint node backup dist/scripts/restore-drill.js

# Locally (after `npm run db:migrate` / backup) from api/
npm run backup:db
npm run restore:drill
# or target a specific file:
npm run restore:drill -- --backup ..\backups\<file>.dump.enc
```

The drill:

1. Picks the latest `*.dump.enc` (or `--backup <file>`), verifies its SHA-256
   against the manifest when present, and authenticates/decrypts the file with
   GCM. A wrong key, tampered ciphertext/tag, bad magic, or truncated file
   fails and leaves no plaintext behind.
2. Creates a temporary scratch database (`<db>_restore_drill_<stamp>`) on the
   target server, restores the decrypted dump with `pg_restore --no-owner
   --no-privileges --exit-on-error`, and verifies:
   - restored `schema_migrations` filenames match the manifest;
   - the `reservations_no_overlap` exclusion constraint and
     `audit_logs_no_update_delete` trigger exist;
   - row counts for `users`, `turfs`, `reservations`, `payments`, `refunds`,
     `waitlist_entries`, `outbox_messages`, `webhook_events`,
     `reconciliation_issues`, and `audit_logs` are readable.
3. Drops the scratch database with `WITH (FORCE)` and prints a JSON report with
   timings, backup age, migration list, table counts, and constraint checks.
   The scratch database requires `CREATE DATABASE` privilege on the target
   server (the Compose `postgres` superuser has it; point
   `RESTORE_ADMIN_DATABASE_URL` at an admin connection otherwise).

### Measured local drill (2026-12-31)

Run against the local production Compose stack (Windows, Docker Desktop, Node
24, Postgres 17, `turf_booking` with 3 migrations and the seeded admin account):

- Backup: **71,306 bytes** encrypted in **368 ms**; file mode `0600`; manifest
  SHA-256 verified; retention test pruned a synthetic 30-day-old backup and its
  manifest while keeping recent ones.
- Restore drill: **1,126 ms total** (decrypt 11 ms, create DB 114 ms,
  `pg_restore` 852 ms, verify 62 ms, drop 47 ms); backup age 3 s at start;
  3 migrations matched; both critical schema objects present; scratch database
  dropped; verified table counts included `users=1`.
- Wrong-key drill: failed with a GCM authentication error and exit code `1`;
  no plaintext output file was left.
- Earlier local host run against the dev database (176 KB encrypted dump, 72
  users/18 turfs): backup 644 ms, restore drill 2,299 ms total. Results depend
  heavily on database size and host disk; these are tiny local databases.

### RPO/RTO status and honest limits

- **RPO goal ≤ 24 hours:** the daily loop plus immediate first run is configured
  for one backup per 24 hours, and the drill backup was 3 seconds old. This is
  schedule coverage, not a guarantee: if the `backup` container is stopped or
  the host is lost between runs, up to 24 hours of writes can be lost. There is
  no WAL archiving/PITR and no automatic off-host upload.
- **RTO goal ≤ 1 hour:** the logical restore drill completed in ~1.1 s on a tiny
  local database. This demonstrates the backup is decryptable/restorable and the
  scripts work, **not** that a fresh-host recovery (provision host, restore
  volume, pull images, configure TLS/DNS, restore DB, verify) finishes within
  an hour at production data volumes. That end-to-end drill on a deployed host
  remains to be done in Stage 9.
- **Redis is reconstructible:** Redis holds only rate-limit counters/lockouts
  and the BullMQ `outbox-emails` queue. Sessions, idempotency records, outbox
  rows, payments, refunds, and reservations are all in Postgres. On Redis loss,
  the outbox dispatcher (`recoverStaleOutbox`, every 15 s by default) re-adds
  stale `ENQUEUED` rows after `OUTBOX_ENQUEUED_STALE_SECONDS` (120 s) and stale
  `PROCESSING` rows after `OUTBOX_CLAIM_TIMEOUT_SECONDS` (300 s) using
  deterministic `outbox-<uuid>` job ids, so queued email is not permanently
  lost. Rate-limit counters reset (temporary relaxation, not data loss).

### Manual restore procedure (disaster recovery)

The drill never touches the live database. For a real restore, use a new
database and swap to it so the old data remains available for rollback:

1. Stop writers (leave Postgres, Redis, and backup running):
   ```powershell
   docker compose --env-file .env.production -f docker-compose.prod.yml stop api web
   ```
2. Create a new empty target database using the backup container's `psql`:
   ```powershell
   docker compose --env-file .env.production -f docker-compose.prod.yml exec -T backup sh -c 'ADMIN_URL="${DATABASE_URL%/*}/postgres"; psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -c "CREATE DATABASE turf_booking_restored;"'
   ```
   (Drop it first with `WITH (FORCE)` only if you are repeating the restore.)
3. Decrypt the desired backup (pick the filename from `ls /backups`; the snippet
   picks the newest lexicographically, which matches the UTC timestamp names):
   ```powershell
   docker compose --env-file .env.production -f docker-compose.prod.yml exec -T backup node -e "const fs=require('node:fs');const f=require('./dist/backup/format.js');const dir='/backups';const names=fs.readdirSync(dir).filter(n=>n.endsWith('.dump.enc')).sort();if(!names.length)throw new Error('no backups');const src=dir+'/'+names[names.length-1];f.decryptBackupFile(src,'/tmp/restore.dump',f.parseEncryptionKey(process.env.BACKUP_ENCRYPTION_KEY)).then(()=>console.log('decrypted '+src)).catch(e=>{console.error(e.message);process.exit(1);});"
   ```
4. Restore and verify into the new database, then remove the temporary dump:
   ```powershell
   docker compose --env-file .env.production -f docker-compose.prod.yml exec -T backup sh -c 'RESTORE_URL="${DATABASE_URL%/*}/turf_booking_restored"; pg_restore --no-owner --no-privileges --exit-on-error --dbname="$RESTORE_URL" /tmp/restore.dump && psql "$RESTORE_URL" -c "SELECT filename FROM schema_migrations ORDER BY filename;" -c "SELECT count(*) AS users FROM users;" && rm -f /tmp/restore.dump'
   ```
5. Cut over: change `POSTGRES_DB=turf_booking_restored` in `.env.production`
   and recreate the app containers on the existing Postgres data directory (the
   original database stays intact as rollback):
   ```powershell
   docker compose --env-file .env.production -f docker-compose.prod.yml up -d --no-deps --force-recreate api web backup
   ```
   With the monitoring profile running, Prometheus only needs the API container
   recreated (it is).
6. Verify `GET /health/ready` through the API container, the public site/API,
   and `node dist/scripts/ops-check.js`. If an old Redis queue contains jobs for
   old outbox IDs, the dispatcher's stale recovery and Postgres re-checks keep
   delivery safe; flushing Redis is also acceptable because it holds no durable
   business state.

## 4. Production Compose stack

### Files

- `api/Dockerfile` — multi-stage Node 24 build; runtime runs as non-root `node`,
  includes Postgres 17 client tools, `MIGRATIONS_DIR=/app/db/migrations`, and a
  `/health/ready` healthcheck. Build context is the repo root so `db/migrations`
  is included.
- `web/Dockerfile` + `web/nginx.conf` — builds the Vite bundle, serves it with
  nginx on port 8080, SPA fallback to `/index.html`, `/healthz`, and proxies
  `/api/` to `http://api:3000` with `Host`, `X-Real-IP`, `X-Forwarded-For`,
  `X-Forwarded-Proto`, and nginx-generated `X-Request-Id`. The browser's
  `Origin` header passes through unchanged so the API's Origin check compares
  against `APP_ORIGIN`. The API port and `/metrics` are not exposed through
  nginx.
- `docker-compose.prod.yml` — `postgres`, `redis`, one-shot `migrate`, `api`,
  `web`, `mailpit`, `backup`, and optional `prometheus` (`monitoring` profile).
  `api` waits for `migrate` to complete successfully; `backup` and `web` wait for
  migrations/api readiness. Only `web` publishes a non-loopback port.
- `.env.production.example` — copy to `.env.production` (git-ignored) and fill
  in real values. `.dockerignore` keeps env files, node_modules, tests, docs, and
  web sources out of the API build context.
- `deploy/prometheus/` — scrape config and alert rules.

### First run locally / on a Docker host

```powershell
Copy-Item .env.production.example .env.production
# Edit .env.production: set URL-safe Postgres/Redis passwords, APP_ORIGIN to the
# public origin (for local verification: http://localhost:8080), payments
# (`PAYMENT_GATEWAY=demo` for keyless simulated payments, or `razorpay` with real
# test keys), SMTP or bundled Mailpit, admin credentials, and BACKUP_ENCRYPTION_KEY.
docker compose --env-file .env.production -f docker-compose.prod.yml up -d --build
docker compose --env-file .env.production -f docker-compose.prod.yml run --rm api node dist/scripts/seed-admin.js
docker compose --env-file .env.production -f docker-compose.prod.yml ps
```

- Production config validation rejects `PAYMENT_GATEWAY=fake`, missing
  `APP_ORIGIN`, missing Razorpay keys/webhook secret when
  `PAYMENT_GATEWAY=razorpay`, and missing `SMTP_HOST` / `EMAIL_FROM`.
  `PAYMENT_GATEWAY=demo` is allowed in production without Razorpay keys and
  uses the clearly labelled simulated demo gateway (no external calls, no real
  money). Local verification used placeholder Razorpay test strings because no
  live payment calls were made.
- `mailpit` is the default bundled SMTP sink for the demo: Mailpit SMTP is at
  `mailpit:1025` on the private network, and its web inbox is at
  `http://127.0.0.1:8026` on the host. For real email, set `SMTP_HOST` /
  `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` (credentials together or neither) in
  `.env.production` to a real provider.
- Session cookies are `HttpOnly; Secure; SameSite=Lax` in production
  (`NODE_ENV=production`). Browsers accept `Secure` cookies on `http://localhost`,
  but any non-local deployment must be served over HTTPS (terminate TLS at a
  reverse proxy or cloud load balancer in front of `web:8080`) and set
  `APP_ORIGIN` to that public HTTPS origin. `TRUST_PROXY=true` assumes exactly
  one trusted reverse proxy (nginx).
- Only expose ports 80/443 publicly; leave 8080/internal ports closed except
  through the TLS proxy. Do not publish Postgres (5432), Redis (6379), or the
  API (3000).

Verified locally: Compose config validation; API and web image builds; stack
startup; `migrate` applied all 3 migrations; admin seeded with
`node dist/scripts/seed-admin.js`; `/healthz`, SPA fallback, `/api/v1/turfs`
through nginx; admin login through nginx (Origin enforced: bad Origin → `403`),
`/api/v1/auth/me` authenticated, logout `204`, subsequent `/me` `401`; JSON
logs with `route` and `userId`; internal `/metrics` 200; `ops:check`
`ok: true`; backup + retention + restore drill; `promtool` config/rule
validation (10 rules) and Prometheus scrape target `up` with
`turfbook_db_up 1`.

The manual live-database swap in section 3 is a documented procedure and has
**not** been executed end to end; the verified drill restores into a scratch
database.

## 5. CI/CD workflows

Committed under `.github/workflows/` and run on GitHub in
<https://github.com/dhruvsingh895/turfbook>:

- `ci.yml` — on push to `main` and pull requests:
  - **api:** Node 24, `npm ci`, typecheck, `npm test` against Postgres 17 and
    Redis 7 service containers (`TEST_DATABASE_URL` → `turf_booking_test`,
    `TEST_REDIS_URL` → DB 1), build.
  - **web:** `npm ci`, typecheck, build.
  - **e2e:** installs api/web/e2e dependencies, installs Playwright Chromium
    with `--with-deps`, typechecks, runs the 6 mobile E2E tests against
    Postgres/Redis services using the bundled Chromium on Linux, and uploads
    `e2e/test-results` on failure. `e2e/playwright.config.ts` defaults to
    `msedge` only on Windows; Linux/CI uses bundled Chromium (override with
    `E2E_BROWSER_CHANNEL`).
  - **docker:** copies `.env.production.example` to `.env.production`, runs
    `docker compose config --quiet`, builds the production API and web images
    from Compose, and builds the Render all-in-one image from
    `deploy/render/Dockerfile` (build only, no push).
- `publish.yml` — on `v*` tags or manual dispatch: logs in to GHCR with
  `GITHUB_TOKEN` (`packages: write`), computes a lowercase `ghcr.io/<owner>`
  prefix, builds/pushes `turfbook-api` and `turfbook-web` with tag, short SHA,
  and `latest` (default branch only) tags via `docker/metadata-action` and
  `docker/build-push-action`.

To deploy published images, set `API_IMAGE=ghcr.io/<owner>/turfbook-api:<tag>`
and `WEB_IMAGE=ghcr.io/<owner>/turfbook-web:<tag>` in `.env.production`, and use
`docker compose ... pull api web && docker compose ... up -d` instead of
`--build`.

**Verified on GitHub (2026-12-31 to 2027-01-01):** CI run `53019542695` on
`16efc98` passed all four jobs on `ubuntu-latest` (API: typecheck, 152 tests
against Postgres 17 + Redis 7, build; web: typecheck + build; mobile E2E: 6
tests with bundled Chromium on Linux; docker: Compose config + API/web image
builds). Two issues surfaced only on Linux and were fixed: the admin
application card grid track overflowed by 2 px under Linux fallback fonts
(fixed with `grid-template-columns: minmax(0, 1fr)`, `min-width: 0`, a
non-shrinking badge, and wrapping applicant text), and the admin E2E test
asserted a transient "reconciliation waiting" line that the immediate status
poll could replace (now waits for the `202` create response and the stable
`RUNNING` summary before processing the run). Publish workflow dispatch
`53019783157` built and pushed `ghcr.io/dhruvsingh895/turfbook-api` and
`ghcr.io/dhruvsingh895/turfbook-web` (`latest` + short-SHA tags); the images
were pulled anonymously and started with Compose.

A later docs commit (`a7d1976`) exposed a third Linux timing race in the player
E2E test: React Router commits `setSearchParams` navigations in a transition,
so the URL-to-input mirroring effect in `BrowsePage` could overwrite text typed
right after a search, and the test's first post-search assertion passed on the
pre-filter list. `065aa67` suppresses URL mirroring for filter params the form
applied itself and makes the test wait for the filtered and empty
`/api/v1/turfs` responses. Local reruns passed the full E2E suite 6/6 (45.5s)
and the player spec 3/3 with `--repeat-each=3`; CI run `53096281712` on
`065aa67` passed all four jobs.

**Render free-tier live demo (2027-01-01).** The Render deployment commits
`a10a3fe` (CI run `53113148718`), `bde4e65` (CI run `53113501903`), and
`ce55672` (CI run `53117601617`, API 21 files / 162 tests, web build, E2E 6/6,
Docker builds) passed all four CI jobs, including the Render image build in the
docker job. See section 6.

**Not yet verified:** a permanent paid host with a custom domain/TLS, a durable
database beyond Render free Postgres's 30-day expiry, real Razorpay test-mode
checkout/live webhooks (the public demo uses the simulated demo gateway
verified live instead), off-host backups, and production-volume restore/load
measurements. The live demo is the Render free-tier service described in
section 6; the local Compose stack was previously exposed only through a
temporary Cloudflare Quick Tunnel.

## 6. Render free-tier hosted demo

**Live URL:** <https://turfbook-ycdr.onrender.com>

- **Render resources:** project `TurfBook`, environment `production`; free web
  service `turfbook` (`srv-dcrm7cfb9u1s73b1nnr0`, Docker runtime, region
  `oregon`, health check `/healthz`, repo `dhruvsingh895/turfbook`, branch
  `main`, auto-deploy trigger `commit`); free Postgres 17 `turfbook-db`
  (`dpg-dcrm6l2vcj2c73fo18sg-a`, database `turf_booking_8542`, user `turf`,
  created `2027-01-01T08:27:00Z`, expires `2027-01-31T08:27:00Z`). The
  workspace's existing free Key Value (`redis`) and other Render services were
  left untouched.
- **Single-container image (`deploy/render/`):**
  - `Dockerfile` builds the API (Node 24) and Vite web bundle into one
    `node:24-bookworm-slim` runtime with nginx, `redis-server`, and Mailpit
    `v1.35.1`, exposing Render's `$PORT` (default `10000`).
  - `entrypoint.sh` starts loopback Redis (`127.0.0.1:6379`, in-memory, 64 MB
    cap), loopback Mailpit (SMTP `127.0.0.1:1025`, web/readyz
    `127.0.0.1:8025`), runs idempotent `migrate-cli.js` then `seed-admin.js`,
    starts the API on `127.0.0.1:3000` and waits for `/health/ready`, renders
    `nginx.conf.template`, and starts nginx on `0.0.0.0:$PORT`. Any child exit
    stops the container so Render restarts it; helper logs go to `/dev/null`
    because Render probes loopback ports with HTTP and previously caused
    repeated Mailpit/Redis protocol-error logs.
  - `nginx.conf.template` serves the Vite bundle with SPA fallback, long-lived
    cache headers for hashed assets, `/healthz`, and proxies `/api/` to
    loopback:3000. The API port and `/metrics` are not publicly exposed.
  - If `APP_ORIGIN` is unset, the entrypoint derives it from Render's
    `RENDER_EXTERNAL_URL`; set `APP_ORIGIN` explicitly after attaching a custom
    domain.
- **Render env:** `NODE_ENV=production`,
  `APP_ORIGIN=https://turfbook-ycdr.onrender.com`, internal `DATABASE_URL`,
  `REDIS_URL=redis://127.0.0.1:6379/0`, `TRUST_PROXY=true`, `LOG_LEVEL=info`,
  `PAYMENT_GATEWAY=demo` (clearly labelled simulated demo gateway; no Razorpay
  keys required), `SMTP_HOST=127.0.0.1`, `SMTP_PORT=1025`, `SMTP_SECURE=false`,
  `EMAIL_FROM=bookings@turf.local`, `ADMIN_EMAIL=admin@turf.local`, a random
  28-character `ADMIN_PASSWORD`, and `ADMIN_FULL_NAME=TurfBook Admin`. Secrets
  are only in Render env and local temp files, never committed; the three
  placeholder Razorpay variables were removed once demo mode was enabled,
  leaving 14 env variables.
- **Payment mode on Render:** `PAYMENT_GATEWAY=demo` uses the database-backed
  simulated gateway (`order_demo_<paymentId>`, `pay_demo_<paymentId>`,
  `rfnd_demo_<refundId>`); no card/UPI details are collected, no external
  gateway is contacted, and no real money moves. Admin and scheduled
  reconciliation runs record provider `demo`; simulated refunds created by
  cancellation or late capture settle as `SUCCEEDED` on the next refund-worker
  tick. Switching to real Razorpay test mode requires setting
  `PAYMENT_GATEWAY=razorpay` plus real test keys and webhook secret in Render
  and redeploying.
- **Deploying updates:** push to `main`; if Render does not auto-deploy, trigger
  it from the dashboard or via the Render API:
  `POST https://api.render.com/v1/services/srv-dcrm7cfb9u1s73b1nnr0/deploys`
  with a Render API key. Follow-up pushes (`bde4e65`, `0a5d8da`, `ce55672`) did
  not auto-deploy during setup and were deployed via the API; `autoDeployTrigger:
  commit` is set on the service, so reconnecting the GitHub integration in the
  dashboard is the durable fix if auto-deploy stays silent. Migrations and the
  admin seed run on every boot and preserve existing Postgres data.
- **Local pre-deploy verification:** `docker build -f deploy/render/Dockerfile
  -t turfbook-render:local .` built a ~110 MB image; against a local throwaway
  Postgres DB `/healthz` 200 `ok`, `/` 200, `/login` SPA 200, `/api/v1/turfs`
  200, admin login cookie `HttpOnly; Secure; SameSite=Lax`, wrong-Origin login
  403, malformed JSON 400, deep route 200, missing asset 404, and the three
  seeded demo turfs all worked.
- **Hosted verification (2027-01-01, observed):** deploys
  `dep-dcrm7cnb9u1s73b1np80` (`a10a3fe`) and `dep-dcrm96nb9u1s73b1uhs0`
  (`bde4e65`) went live. Through the public URL: `/healthz` 200 `ok` (server
  `cloudflare`); index 200 with title `TurfBook — Book local sports turfs`;
  hashed JS/CSS assets 200 (`max-age=31536000`); SPA `/browse` and `/login`
  200 HTML; missing asset 404; `/api/v1/turfs` 200 with 3 turfs and detail 200;
  unauthenticated `/api/v1/auth/me` 401; wrong-Origin login 403. Admin, owner,
  and player logins all returned 200 with `HttpOnly; Secure; SameSite=Lax`
  cookies and `/auth/me` returned `ADMIN`/`OWNER`/`PLAYER`; admin listed the
  approved owner application; owner listed 3 ACTIVE turfs. Headless Edge opened
  the public site (3 cards) and logged in all three roles through `/login`.
  `npm run ops:check` over Render's external Postgres URL (TLS `sslmode=require`;
  `ipAllowList` set to `0.0.0.0/0` for external tooling) exited 0 with
  `ok: true` and all signals zero. Later deploys `dep-dcrmsoajnfac739cmin0` and
  final `dep-dcrmvbnlk1mc73ajtddg` on `ce55672` went live with
  `PAYMENT_GATEWAY=demo`; the final deploy also removed the placeholder
  Razorpay variables. CI run `53117601617` on `ce55672` passed all four jobs.
- **Simulated demo payment verification (2027-01-01, final deploy
  `dep-dcrmvbnlk1mc73ajtddg`):** `/healthz` 200 `ok`; player login cookie
  `HttpOnly; Secure; SameSite=Lax`; held booking -> repeated payment-order calls
  returned the same `order_demo_<paymentId>` with `provider: "demo"`,
  `simulated: true`, empty `razorpayKeyId`; repeated demo confirm returned
  `CONFIRMED`/`PAID`; cancel returned `CANCELLED` with a `PENDING` refund that
  the worker settled as `SUCCEEDED`; DB ledger showed `payments.provider =
  'demo'`, `pay_demo_<paymentId>`, and `rfnd_demo_<refundId>`; headless mobile
  Edge showed the `DEMO MODE · SIMULATED PAYMENT` panel ("No real money will be
  charged.") and, after clicking **Simulate successful payment**, "Simulated
  payment complete — your booking is confirmed. No real money was charged.";
  admin reconciliation returned provider `demo`, status `COMPLETED`, 0 issues,
  and 0 open issues. All verification bookings were cancelled (confirmed ones
  refunded through the demo gateway).
- **Demo data:** owner `demo.owner@turfbook.local` and player
  `demo.player@turfbook.local` (password `TurfbookDemo!2026`), admin
  `admin@turf.local` (password in Render env, not committed); turfs PlayZone
  Arena (Pune), SmashPoint Badminton Club (Bengaluru), Hoops & Turf Sports Park
  (Mumbai), all ACTIVE.
- **Free-tier caveats:** 0.1 CPU / 512 MB RAM web service; sleeps after ~15 min
  idle (next request can take ~1 minute); 1 GB Postgres with no backups, expires
  `2027-01-31 08:27 UTC` with a 14-day upgrade grace before deletion; ephemeral
  container filesystem and in-memory Redis; outbound SMTP 25/465/587 blocked,
  so Mailpit captures mail that is never delivered; the public demo uses
  `PAYMENT_GATEWAY=demo` (simulated payments/refunds, no Razorpay Checkout or
  webhooks); `/metrics` is not exposed publicly; no custom domain or SSH/one-off
  jobs.

### Permanent-host deployment checklist (still open)

1. Push the repository to GitHub and confirm CI passes (done: public repo at
   `dhruvsingh895/turfbook`, CI green, GHCR images published).
2. Provision a durable Docker host (or VM) with a custom domain and HTTPS
   termination in front of `web:8080`, or upgrade Render to a paid always-on
   service + non-expiring Postgres with a custom domain.
3. Create `.env.production` from `.env.production.example` with strong secrets,
   the public HTTPS `APP_ORIGIN`, real Razorpay test keys + webhook URL/secret,
   real SMTP provider (or Mailpit for demo), admin seed credentials, and a
   32-byte `BACKUP_ENCRYPTION_KEY` whose copy is stored off-host.
4. Pull the GHCR images (or build on the host) and start with the monitoring
   profile.
5. Seed the admin once, verify `/health/ready` internally and the public
   site/API/metrics scrape, then enable Razorpay's webhook to
   `https://<domain>/api/v1/webhooks/razorpay`.
6. Copy encrypted backups off-host on a schedule and run the restore drill
   against the deployed stack; record the measured backup size, age, and restore
   time in the README.
7. Re-run load/concurrency checks against the deployed URL for Stage 9 numbers
   (Stage 7 numbers are local loopback only).
