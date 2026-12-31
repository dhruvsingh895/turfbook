import { isIP } from 'node:net';
import type { Request } from 'express';

export interface RequestMeta {
  ipAddress: string | null;
  userAgent: string | null;
}

export function normalizeIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const trimmed = ip.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return null;
  return isIP(trimmed) === 0 ? null : trimmed;
}

export function requestMeta(req: Request): RequestMeta {
  return {
    ipAddress: normalizeIp(req.ip ?? req.socket.remoteAddress),
    userAgent: req.get('user-agent')?.slice(0, 500) ?? null,
  };
}
