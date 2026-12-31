import Redis from 'ioredis';
import { config } from './config';
import { logger } from './logger';

export type RedisClient = Redis;

/**
 * Redis is used for rate limits in Stage 2 (queues join in Stage 5).
 * enableOfflineQueue is disabled so callers fail fast (503) when Redis is down
 * instead of hanging requests behind a reconnect queue.
 */
export function createRedis(url: string = config.redisUrl): Redis {
  const client = new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    retryStrategy(times) {
      return Math.min(times * 200, 2000);
    },
  });
  client.on('error', (error) => {
    logger.warn('redis.connection_error', { error: error.message });
  });
  return client;
}
