import type { RequestHandler } from 'express';
import { AppError } from '../errors';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function originOf(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * CSRF defense for browser-facing mutations: the browser must prove the request
 * came from our own frontend via a matching Origin header (Referer is accepted
 * as a fallback when Origin is absent). Webhook routes are exempt because they
 * are authenticated by gateway signature and never read cookies.
 */
export function originCheck(allowedOrigin: string): RequestHandler {
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) return next();
    if (req.path.startsWith('/webhooks/')) return next();

    const originHeader = req.get('origin');
    const refererHeader = originHeader ? undefined : req.get('referer');
    let candidate: string | null = null;
    if (originHeader !== undefined) {
      candidate = originOf(originHeader);
    } else if (refererHeader !== undefined) {
      candidate = originOf(refererHeader);
    }

    if (candidate === null || candidate !== allowedOrigin) {
      return next(
        new AppError(403, 'FORBIDDEN', 'Request origin is not allowed.'),
      );
    }
    next();
  };
}
