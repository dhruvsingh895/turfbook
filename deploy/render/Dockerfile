# syntax=docker/dockerfile:1
#
# Single-container TurfBook image for Render's free Web Service tier.
# It bundles:
#   - the compiled Express API (Node 24)
#   - the static React/Vite build served by nginx (the public Render port)
#   - a loopback-only Redis for rate limits + BullMQ (free Render Key Value is
#     already used by another workspace resource, and sessions live in Postgres)
#   - a loopback-only Mailpit SMTP capture (free Render services cannot use
#     outbound SMTP, and the API's production config requires an SMTP host)
# PostgreSQL is Render's managed Postgres, reached over Render's private network.
# Build context: repository root.

FROM node:24-bookworm-slim AS api-deps
WORKDIR /app
COPY api/package.json api/package-lock.json ./
RUN npm ci

FROM api-deps AS api-build
COPY api/tsconfig.json api/tsconfig.build.json ./
COPY api/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine AS web-build
WORKDIR /app
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/tsconfig.json web/vite.config.ts web/index.html ./
COPY web/public ./public
COPY web/src ./src
RUN npm run build

FROM node:24-bookworm-slim AS runtime
ARG MAILPIT_VERSION=v1.35.1
RUN apt-get update \
  && apt-get install -y --no-install-recommends nginx redis-server ca-certificates curl \
  && curl -fsSL "https://github.com/axllent/mailpit/releases/download/${MAILPIT_VERSION}/mailpit-linux-amd64.tar.gz" \
    | tar -xz -C /usr/local/bin mailpit \
  && chmod +x /usr/local/bin/mailpit \
  && rm -f /etc/nginx/sites-enabled/default \
  && mkdir -p /etc/turfbook \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production \
  MIGRATIONS_DIR=/app/db/migrations

COPY --from=api-build /app/package.json /app/package-lock.json ./
COPY --from=api-build /app/node_modules ./node_modules
COPY --from=api-build /app/dist ./dist
COPY db/migrations ./db/migrations
COPY --from=web-build /app/dist /usr/share/nginx/html
COPY deploy/render/nginx.conf.template /etc/turfbook/nginx.conf.template
COPY deploy/render/entrypoint.sh /usr/local/bin/turfbook-entrypoint
RUN chmod +x /usr/local/bin/turfbook-entrypoint

# Render injects PORT (default 10000) for the public HTTP port; the API stays on
# loopback:3000, Redis on loopback:6379, and Mailpit SMTP on loopback:1025.
EXPOSE 10000
CMD ["/usr/local/bin/turfbook-entrypoint"]
