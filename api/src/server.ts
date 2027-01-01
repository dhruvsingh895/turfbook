import { createApp } from './app';
import { config } from './config';
import { createPool } from './db/pool';
import { logger } from './logger';
import { createRedis } from './redis';
import { createPaymentGateway } from './services/gateway-factory';
import { createSmtpMailer } from './services/mailer';
import { startBackgroundWorkers } from './workers';

const pool = createPool();
const redis = createRedis();
const gateway = createPaymentGateway(pool);
const mailer = createSmtpMailer();
const workers = startBackgroundWorkers({ pool, gateway, mailer });
const app = createApp({ pool, redis, gateway });

const server = app.listen(config.port, () => {
  logger.info('server.started', {
    port: config.port,
    env: config.nodeEnv,
    appOrigin: config.appOrigin,
    paymentGateway: config.paymentGateway,
    gatewayProvider: gateway.provider,
    smtpHost: config.smtpHost,
    smtpPort: config.smtpPort,
    emailFrom: config.emailFrom,
  });
});

let shuttingDown = false;

function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('server.stopping', { signal });
  const workersStopped = workers.stop();

  const forceExit = setTimeout(() => {
    logger.error('server.forced_exit', { timeoutMs: 10_000 });
    process.exit(1);
  }, 10_000);
  forceExit.unref();

  server.close((error) => {
    void (async () => {
      if (error) logger.error('server.close_error', { error });
      await workersStopped;
      await Promise.allSettled([pool.end(), redis.quit().catch(() => undefined)]);
      clearTimeout(forceExit);
      process.exit(error ? 1 : 0);
    })();
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
