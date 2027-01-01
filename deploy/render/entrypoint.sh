#!/usr/bin/env bash
# Starts TurfBook inside the single Render free Web Service container:
#   1. loopback Redis (rate limits + BullMQ)
#   2. loopback Mailpit (SMTP capture)
#   3. idempotent database migrations + admin seed
#   4. API on loopback:3000
#   5. nginx on 0.0.0.0:$PORT once the API is ready
# Any unexpected child exit stops the container so Render can restart it.
set -Eeuo pipefail

log() {
  printf '[turfbook] %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

WEB_PORT="${PORT:-10000}"
API_PORT="${API_PORT:-3000}"
REDIS_PID=""
MAILPIT_PID=""
API_PID=""
NGINX_PID=""

export NODE_ENV="${NODE_ENV:-production}"
export MIGRATIONS_DIR="${MIGRATIONS_DIR:-/app/db/migrations}"
export REDIS_URL="${REDIS_URL:-redis://127.0.0.1:6379/0}"
export SMTP_HOST="${SMTP_HOST:-127.0.0.1}"
export SMTP_PORT="${SMTP_PORT:-1025}"
export SMTP_SECURE="${SMTP_SECURE:-false}"
export EMAIL_FROM="${EMAIL_FROM:-bookings@turf.local}"

# Render sets RENDER_EXTERNAL_URL to the service's public HTTPS origin. Use it
# when APP_ORIGIN is not set explicitly (e.g. after attaching a custom domain,
# set APP_ORIGIN explicitly in the Render dashboard).
if [[ -z "${APP_ORIGIN:-}" && -n "${RENDER_EXTERNAL_URL:-}" ]]; then
  export APP_ORIGIN="${RENDER_EXTERNAL_URL}"
fi
if [[ -z "${APP_ORIGIN:-}" ]]; then
  log "APP_ORIGIN is required when RENDER_EXTERNAL_URL is not set."
  exit 1
fi
if [[ -z "${DATABASE_URL:-}" ]]; then
  log "DATABASE_URL is required."
  exit 1
fi
if [[ -z "${ADMIN_EMAIL:-}" || -z "${ADMIN_PASSWORD:-}" ]]; then
  log "ADMIN_EMAIL and ADMIN_PASSWORD are required to seed the initial admin."
  exit 1
fi

ALL_PIDS=()
cleanup() {
  trap - TERM INT
  log "stopping child processes"
  for pid in "${ALL_PIDS[@]}"; do
    kill -TERM "$pid" 2>/dev/null || true
  done
  local alive
  for _ in $(seq 1 50); do
    alive=0
    for pid in "${ALL_PIDS[@]}"; do
      if kill -0 "$pid" 2>/dev/null; then
        alive=1
      fi
    done
    if [[ "$alive" -eq 0 ]]; then
      break
    fi
    sleep 0.2
  done
  for pid in "${ALL_PIDS[@]}"; do
    kill -KILL "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
}

on_signal() {
  log "received $1; shutting down"
  cleanup
  exit 0
}
trap 'on_signal TERM' TERM
trap 'on_signal INT' INT

wait_for_http() {
  local name="$1"
  local url="$2"
  local attempts="$3"
  local pid="${4:-}"
  local i
  for ((i = 1; i <= attempts; i += 1)); do
    if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then
      return 0
    fi
    if [[ -n "$pid" ]] && ! kill -0 "$pid" 2>/dev/null; then
      log "$name exited before becoming ready."
      return 1
    fi
    sleep 0.5
  done
  log "$name did not become ready at $url within $((attempts / 2))s."
  return 1
}

log "starting TurfBook web=$WEB_PORT api=127.0.0.1:$API_PORT origin=$APP_ORIGIN"

# 1. Loopback Redis. State is intentionally ephemeral: sessions live in Postgres
#    and the outbox is durable in Postgres, so a restart only resets rate-limit
#    counters and any queued BullMQ retries (which the dispatcher recovers).
#    Helper logs go to /dev/null: Render's platform probes loopback ports with
#    HTTP, which makes Redis/Mailpit log protocol warnings several times a second.
redis-server \
  --bind 127.0.0.1 \
  --port 6379 \
  --save "" \
  --appendonly no \
  --dir /tmp \
  --maxmemory 64mb \
  --maxmemory-policy noeviction \
  --logfile /dev/null &
REDIS_PID=$!
ALL_PIDS+=("$REDIS_PID")
redis_ready=0
for _ in $(seq 1 60); do
  if redis-cli -h 127.0.0.1 -p 6379 ping 2>/dev/null | grep -q PONG; then
    redis_ready=1
    break
  fi
  if ! kill -0 "$REDIS_PID" 2>/dev/null; then
    log "redis exited during startup."
    exit 1
  fi
  sleep 0.25
done
if [[ "$redis_ready" -ne 1 ]]; then
  log "redis did not become ready."
  exit 1
fi
log "redis ready"

# 2. Loopback Mailpit. Captured mail is discarded when the container restarts.
mailpit \
  --smtp 127.0.0.1:1025 \
  --listen 127.0.0.1:8025 \
  --database /tmp/mailpit.db \
  --max 100 \
  --disable-version-check \
  --quiet >/dev/null 2>&1 &
MAILPIT_PID=$!
ALL_PIDS+=("$MAILPIT_PID")
wait_for_http "Mailpit" "http://127.0.0.1:8025/readyz" 40 "$MAILPIT_PID"
log "mailpit ready"

# 3. Migrations + admin seed. Both are idempotent; retry briefly in case the
#    managed Postgres is still accepting connections after a cold start.
migrated=0
for attempt in $(seq 1 6); do
  if node dist/scripts/migrate-cli.js; then
    migrated=1
    break
  fi
  log "migration attempt $attempt failed; retrying in 3s"
  sleep 3
done
if [[ "$migrated" -ne 1 ]]; then
  log "database migrations failed."
  exit 1
fi
node dist/scripts/seed-admin.js

# 4. API on loopback (Render's public $PORT is reserved for nginx).
PORT="$API_PORT" node dist/server.js &
API_PID=$!
ALL_PIDS+=("$API_PID")
wait_for_http "API" "http://127.0.0.1:${API_PORT}/health/ready" 120 "$API_PID"
log "api ready"

# 5. Public nginx gateway on $PORT. Starting it only after the API is ready
#    keeps Render's health check from passing while migrations/startup run.
sed "s/__WEB_PORT__/${WEB_PORT}/g" /etc/turfbook/nginx.conf.template > /etc/nginx/conf.d/turfbook.conf
nginx -t
nginx -g 'daemon off;' &
NGINX_PID=$!
ALL_PIDS+=("$NGINX_PID")
wait_for_http "nginx" "http://127.0.0.1:${WEB_PORT}/healthz" 40 "$NGINX_PID"
log "ready on port $WEB_PORT"

# Supervise: if any long-running process exits, tear the rest down and let
# Render restart the service.
set +e
wait -n "$REDIS_PID" "$MAILPIT_PID" "$API_PID" "$NGINX_PID"
exit_code=$?
set -e
log "a required process exited unexpectedly (status $exit_code); stopping container"
cleanup
exit 1
