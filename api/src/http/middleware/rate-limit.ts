import type { Request, RequestHandler } from 'express';
import type { Redis } from 'ioredis';
import { AppError } from '../errors';
import { logger } from '../../logger';

export interface RateLimitOptions {
  /** Prefix that keeps limiters independent, e.g. "auth_ip". */
  name: string;
  limit: number;
  windowSeconds: number;
  /** Returns the subject to count (IP, user id, ...), or null to skip limiting. */
  key: (req: Request) => string | null;
  /**
   * true: return 503 if Redis is unreachable (auth, writes, admin).
   * false: allow the request through when Redis is unreachable (public reads).
   */
  failClosed: boolean | ((req: Request) => boolean);
}

const FIXED_WINDOW_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('TTL', KEYS[1])
return {current, ttl}
`;

export function clientIpKey(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? 'unknown';
}

/**
 * Fixed-window counter stored in Redis (atomic INCR + EXPIRE via Lua), so the
 * limit is shared across API processes. The window starts at the first request.
 */
export function rateLimit(redis: Redis, options: RateLimitOptions): RequestHandler {
  return async (req, res, next) => {
    const subject = options.key(req);
    if (!subject) return next();

    const redisKey = `rl:${options.name}:${subject}`;
    let count: number;
    let ttlSeconds: number;
    try {
      const result = (await redis.eval(
        FIXED_WINDOW_SCRIPT,
        1,
        redisKey,
        String(options.windowSeconds),
      )) as [number | string, number | string];
      count = Number(result[0]);
      ttlSeconds = Math.max(1, Number(result[1]));
    } catch (error) {
      const mustFail = typeof options.failClosed === 'function' ? options.failClosed(req) : options.failClosed;
      if (mustFail) {
        logger.warn('ratelimit.unavailable_fail_closed', { limiter: options.name });
        return next(
          new AppError(503, 'SERVICE_UNAVAILABLE', 'Service is temporarily unavailable. Please try again shortly.'),
        );
      }
      logger.warn('ratelimit.unavailable_fail_open', {
        limiter: options.name,
        error: error instanceof Error ? error.message : String(error),
      });
      return next();
    }

    res.setHeader('RateLimit-Limit', String(options.limit));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, options.limit - count)));
    res.setHeader('RateLimit-Reset', String(ttlSeconds));

    if (count > options.limit) {
      return next(
        new AppError(429, 'RATE_LIMITED', 'Too many requests. Please slow down and try again shortly.', {
          headers: { 'Retry-After': String(ttlSeconds) },
        }),
      );
    }
    next();
  };
}
