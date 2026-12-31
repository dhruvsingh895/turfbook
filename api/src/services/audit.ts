import type { PoolClient } from 'pg';
import type { UserRole } from '../domain/types';

const SENSITIVE_KEY = /(password|passwd|secret|token|cookie|authorization|signature|api[_-]?key)/i;

/**
 * Drops keys that look like credentials before metadata reaches the audit log.
 * Applied recursively; arrays are scrubbed element by element, non-objects pass through.
 */
export function scrubMetadata(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value !== 'object') return value;
  if (depth > 6) return '[truncated]';
  if (Array.isArray(value)) return value.map((item) => scrubMetadata(item, depth + 1));
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    output[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : scrubMetadata(item, depth + 1);
  }
  return output;
}

export interface AuditEntry {
  actorUserId: string | null;
  actorRole: UserRole | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
  userAgent?: string | null;
}

/** Appends one audit row using the caller's transaction client. audit_logs is append-only (DB trigger). */
export async function writeAudit(client: PoolClient, entry: AuditEntry): Promise<void> {
  const metadata = scrubMetadata(entry.metadata ?? {});
  const userAgent = entry.userAgent ? entry.userAgent.slice(0, 500) : null;
  await client.query(
    `INSERT INTO audit_logs (actor_user_id, actor_role, action, entity_type, entity_id, metadata, ip_address, user_agent)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::inet, $8)`,
    [
      entry.actorUserId,
      entry.actorRole,
      entry.action,
      entry.entityType,
      entry.entityId ?? null,
      JSON.stringify(metadata),
      entry.ipAddress ?? null,
      userAgent,
    ],
  );
}
