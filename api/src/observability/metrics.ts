import { timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import type { Pool } from 'pg';
import { collectOperationalSignals, type OperationalSignals } from './signals';

const DURATION_BUCKETS_SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const UUID_SEGMENT = /\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi;

interface DurationStats {
  count: number;
  sumSeconds: number;
  buckets: number[];
}

const requestCounts = new Map<string, number>();
const durationStats = new Map<string, DurationStats>();

/**
 * Derives a low-cardinality route label for logs and Prometheus metrics from
 * the matched Express route template (baseUrl + route.path), never from raw
 * URL segments. Invalid-id requests still get the template, matched routes
 * with UUIDs in the path collapse to `:id`, and unmatched paths
 * (404s/scanners) collapse to `unmatched` so arbitrary URLs cannot blow up
 * label cardinality.
 */
export function routeLabel(req: Request): string {
  if (!req.route) return 'unmatched';
  const routePath = typeof req.route.path === 'string' ? req.route.path : '/*';
  // Express unwinds req.baseUrl before the response 'finish' event fires, so
  // recover the mount prefix by dropping as many raw path segments as the
  // matched route template consumes. Parameter values are never copied into
  // the label; only the route template's literal segments and `:param` names.
  const requestPath = (req.originalUrl.split('?')[0] ?? '/').replace(/\/+$/, '') || '/';
  const requestSegments = requestPath.split('/').filter(Boolean);
  const routeSegments = routePath.split('/').filter(Boolean);
  const prefixSegments = requestSegments.slice(
    0,
    Math.max(0, requestSegments.length - routeSegments.length),
  );
  const combined = `/${[...prefixSegments, ...routeSegments].join('/')}`;
  const normalized = combined.replace(UUID_SEGMENT, '/:id').replace(/\/+/g, '/');
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') || '/' : normalized;
}

/** Records one finished HTTP response in the in-process Prometheus registry. */
export function recordHttpRequest(method: string, route: string, status: number, durationMs: number): void {
  const countKey = `${method}|${route}|${status}`;
  requestCounts.set(countKey, (requestCounts.get(countKey) ?? 0) + 1);

  const statsKey = `${method}|${route}`;
  let stats = durationStats.get(statsKey);
  if (!stats) {
    stats = { count: 0, sumSeconds: 0, buckets: DURATION_BUCKETS_SECONDS.map(() => 0) };
    durationStats.set(statsKey, stats);
  }
  const seconds = Math.max(0, durationMs) / 1000;
  stats.count += 1;
  stats.sumSeconds += seconds;
  for (let index = 0; index < DURATION_BUCKETS_SECONDS.length; index += 1) {
    if (seconds <= DURATION_BUCKETS_SECONDS[index]!) stats.buckets[index]! += 1;
  }
}

/** Test-only helper to isolate registry assertions between cases. */
export function resetHttpMetricsForTests(): void {
  requestCounts.clear();
  durationStats.clear();
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return Number(value.toFixed(6)).toString();
}

function renderHttpMetrics(): string[] {
  const lines: string[] = [];
  lines.push('# HELP turfbook_http_requests_total Total HTTP responses by method, route template, and status.');
  lines.push('# TYPE turfbook_http_requests_total counter');
  const countKeys = [...requestCounts.keys()].sort();
  for (const key of countKeys) {
    const [method, route, status] = key.split('|') as [string, string, string];
    lines.push(
      `turfbook_http_requests_total{method="${escapeLabel(method)}",route="${escapeLabel(route)}",status="${escapeLabel(status)}"} ${requestCounts.get(key) ?? 0}`,
    );
  }

  lines.push('# HELP turfbook_http_request_duration_seconds HTTP response latency in seconds.');
  lines.push('# TYPE turfbook_http_request_duration_seconds histogram');
  const durationKeys = [...durationStats.keys()].sort();
  for (const key of durationKeys) {
    const stats = durationStats.get(key)!;
    const [method, route] = key.split('|') as [string, string];
    const baseLabels = `method="${escapeLabel(method)}",route="${escapeLabel(route)}"`;
    for (let index = 0; index < DURATION_BUCKETS_SECONDS.length; index += 1) {
      const le = DURATION_BUCKETS_SECONDS[index]!;
      lines.push(
        `turfbook_http_request_duration_seconds_bucket{${baseLabels},le="${le}"} ${stats.buckets[index] ?? 0}`,
      );
    }
    lines.push(`turfbook_http_request_duration_seconds_bucket{${baseLabels},le="+Inf"} ${stats.count}`);
    lines.push(`turfbook_http_request_duration_seconds_sum{${baseLabels}} ${formatNumber(stats.sumSeconds)}`);
    lines.push(`turfbook_http_request_duration_seconds_count{${baseLabels}} ${stats.count}`);
  }
  return lines;
}

function renderDbSignals(signals: OperationalSignals | null): string[] {
  const lines: string[] = [];
  lines.push('# HELP turfbook_db_up Whether the metrics endpoint could read operational signals from Postgres.');
  lines.push('# TYPE turfbook_db_up gauge');
  lines.push(`turfbook_db_up ${signals ? 1 : 0}`);
  if (!signals) return lines;

  const gauges: Array<[string, keyof OperationalSignals, string]> = [
    ['turfbook_webhook_failed_events', 'webhookFailedEvents', 'Webhook inbox rows currently in FAILED state.'],
    [
      'turfbook_webhook_stale_events',
      'webhookStaleEvents',
      'Webhook inbox rows stuck in RECEIVED/PROCESSING for more than five minutes.',
    ],
    [
      'turfbook_reconciliation_open_issues',
      'openReconciliationIssues',
      'Reconciliation issues currently OPEN.',
    ],
    ['turfbook_refunds_failed', 'failedRefunds', 'Refund attempts currently in FAILED state.'],
    [
      'turfbook_hold_expiry_backlog',
      'holdExpiryBacklog',
      'Expired HELD reservations not yet swept.',
    ],
    [
      'turfbook_outbox_backlog',
      'outboxBacklog',
      'Due or in-flight outbox messages (future scheduled reminders excluded).',
    ],
    ['turfbook_outbox_failed', 'outboxFailed', 'Outbox messages in terminal FAILED state.'],
    [
      'turfbook_outbox_oldest_pending_seconds',
      'outboxOldestPendingSeconds',
      'Age in seconds of the most overdue due/in-flight outbox message.',
    ],
  ];
  for (const [metric, key, help] of gauges) {
    lines.push(`# HELP ${metric} ${help}`);
    lines.push(`# TYPE ${metric} gauge`);
    lines.push(`${metric} ${signals[key]}`);
  }
  return lines;
}

/**
 * Renders the Prometheus text exposition format (version 0.0.4). The HTTP
 * counters/histograms are process-local; the operational gauges are queried
 * from Postgres on scrape and omitted (with `turfbook_db_up 0`) if that fails.
 */
export async function renderMetrics(pool: Pool): Promise<string> {
  let signals: OperationalSignals | null = null;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('metrics query timeout')), 2000);
      timer.unref?.();
    });
    signals = await Promise.race([collectOperationalSignals(pool), timeout]);
  } catch {
    signals = null;
  } finally {
    if (timer) clearTimeout(timer);
  }

  const lines: string[] = [];
  lines.push('# HELP turfbook_process_uptime_seconds Process uptime in seconds.');
  lines.push('# TYPE turfbook_process_uptime_seconds gauge');
  lines.push(`turfbook_process_uptime_seconds ${formatNumber(process.uptime())}`);
  lines.push('# HELP turfbook_process_resident_memory_bytes Resident set size in bytes.');
  lines.push('# TYPE turfbook_process_resident_memory_bytes gauge');
  lines.push(`turfbook_process_resident_memory_bytes ${process.memoryUsage().rss}`);
  lines.push(...renderHttpMetrics());
  lines.push(...renderDbSignals(signals));
  return `${lines.join('\n')}\n`;
}

/**
 * Metrics are open by default for internal scraping (the production compose
 * file does not publish the API port). Setting METRICS_TOKEN requires
 * `Authorization: Bearer <token>` with a constant-time comparison.
 */
export function isMetricsAuthorized(header: string | undefined, token: string | undefined): boolean {
  if (!token) return true;
  if (!header) return false;
  const expected = Buffer.from(`Bearer ${token}`, 'utf8');
  const actual = Buffer.from(header, 'utf8');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}
