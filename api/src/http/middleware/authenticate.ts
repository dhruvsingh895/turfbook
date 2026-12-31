import { createHash } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import type { Pool } from 'pg';
import type { AuthUser, UserRole } from '../../domain/types';
import type { UserRow } from '../../services/users';
import { toUserDto } from '../../services/users';
import { AppError } from '../errors';

export const SESSION_COOKIE = 'turf_session';

const LAST_SEEN_UPDATE_INTERVAL_MS = 5 * 60 * 1000;

export function hashSessionToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

export function readSessionCookie(req: Request): string | undefined {
  const cookies = req.cookies as Record<string, unknown> | undefined;
  const value = cookies?.[SESSION_COOKIE];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

interface SessionUserRow extends UserRow {
  session_id: string;
  last_seen_at: Date;
}

/**
 * Session authentication: the cookie holds a random opaque token; only its
 * SHA-256 hash is stored. The user row (and therefore the role) is read fresh
 * on every request, so logout, deactivation and role changes apply immediately.
 */
export function createAuthenticator(pool: Pool) {
  const requireAuth: RequestHandler = async (req, res, next) => {
    const token = readSessionCookie(req);
    if (!token) {
      return next(new AppError(401, 'UNAUTHENTICATED', 'Authentication required.'));
    }

    const result = await pool.query<SessionUserRow>(
      `SELECT s.id AS session_id,
              s.last_seen_at,
              u.id, u.email, u.password_hash, u.full_name, u.phone, u.role, u.is_active, u.created_at, u.updated_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1
          AND s.revoked_at IS NULL
          AND s.expires_at > now()
          AND u.is_active = true`,
      [hashSessionToken(token)],
    );
    const row = result.rows[0];
    if (!row) {
      return next(new AppError(401, 'UNAUTHENTICATED', 'Authentication required.'));
    }

    const user: AuthUser = toUserDto(row);
    req.user = user;
    req.sessionId = row.session_id;
    res.locals.userId = user.id;

    if (Date.now() - row.last_seen_at.getTime() > LAST_SEEN_UPDATE_INTERVAL_MS) {
      void pool
        .query('UPDATE sessions SET last_seen_at = now() WHERE id = $1 AND revoked_at IS NULL', [row.session_id])
        .catch(() => undefined);
    }
    next();
  };

  const requireRole = (...roles: UserRole[]): RequestHandler => {
    return (req, _res, next) => {
      if (!req.user) {
        return next(new AppError(401, 'UNAUTHENTICATED', 'Authentication required.'));
      }
      if (!roles.includes(req.user.role)) {
        return next(new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action.'));
      }
      next();
    };
  };

  return { requireAuth, requireRole };
}
