import type { Pool } from 'pg';
import type { PaginationDto, UserRole } from '../domain/types';
import type { AuditLogsQuery } from '../http/schemas';
import { scrubMetadata } from './audit';
import { toIso } from './users';

export interface AuditLogItemDto {
  id: number;
  actor: { id: string; email: string | null; fullName: string | null } | null;
  actorRole: UserRole | null;
  action: string;
  entityType: string;
  entityId: string | null;
  metadata: unknown;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: string;
}

interface AuditLogRow {
  id: string;
  actor_user_id: string | null;
  actor_role: UserRole | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  metadata: unknown;
  ip_address: string | null;
  user_agent: string | null;
  created_at: Date;
  actor_email: string | null;
  actor_full_name: string | null;
}

export async function listAuditLogs(
  pool: Pool,
  query: AuditLogsQuery,
): Promise<{ items: AuditLogItemDto[]; pagination: PaginationDto }> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  const addCondition = (sql: string, value: unknown): void => {
    params.push(value);
    conditions.push(sql.replace('?', `$${params.length}`));
  };

  if (query.actorUserId) addCondition('a.actor_user_id = ?', query.actorUserId);
  if (query.action) addCondition('a.action = ?', query.action);
  if (query.entityType) addCondition('a.entity_type = ?', query.entityType);
  if (query.entityId) addCondition('a.entity_id = ?', query.entityId);
  if (query.from) addCondition('a.created_at >= ?::timestamptz', new Date(query.from).toISOString());
  if (query.to) addCondition('a.created_at <= ?::timestamptz', new Date(query.to).toISOString());

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const countResult = await pool.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM audit_logs a ${where}`,
    params,
  );
  const total = Number(countResult.rows[0]?.total ?? 0);

  const limitPlaceholder = `$${params.length + 1}`;
  const offsetPlaceholder = `$${params.length + 2}`;
  const offset = (query.page - 1) * query.limit;

  const rows = await pool.query<AuditLogRow>(
    `SELECT a.id,
            a.actor_user_id,
            a.actor_role,
            a.action,
            a.entity_type,
            a.entity_id,
            a.metadata,
            host(a.ip_address) AS ip_address,
            a.user_agent,
            a.created_at,
            u.email AS actor_email,
            u.full_name AS actor_full_name
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_user_id
       ${where}
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT ${limitPlaceholder} OFFSET ${offsetPlaceholder}`,
    [...params, query.limit, offset],
  );

  const items: AuditLogItemDto[] = rows.rows.map((row) => ({
    id: Number(row.id),
    actor: row.actor_user_id
      ? { id: row.actor_user_id, email: row.actor_email, fullName: row.actor_full_name }
      : null,
    actorRole: row.actor_role,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    metadata: scrubMetadata(row.metadata ?? {}),
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
    createdAt: toIso(row.created_at),
  }));

  return {
    items,
    pagination: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) },
  };
}
