import { Pool, type PoolClient } from 'pg';
import { config } from '../config';
import { logger } from '../logger';

/** Either the pool or a client inside a transaction; both expose the same query signature. */
export type Queryable = Pool | PoolClient;

export function createPool(connectionString: string = config.databaseUrl): Pool {
  const pool = new Pool({
    connectionString,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: 'turfbook-api',
  });
  // Idle clients can be dropped by the server; without a listener this would crash the process.
  pool.on('error', (error) => {
    logger.error('pg.pool.idle_error', { error: error.message });
  });
  return pool;
}

export async function withTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      logger.error('pg.transaction.rollback_failed', {
        error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
      });
    }
    throw error;
  } finally {
    client.release();
  }
}
