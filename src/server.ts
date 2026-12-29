import { createServer } from 'node:http';
import { app } from './app.js';
import { appConfig } from './config/app.config.js';
import { redis } from './infrastructure/redis/client.js';
import { prisma } from './infrastructure/database/prisma.js';
import { startWorkers } from './jobs/workers.js';
import { closeQueues } from './infrastructure/queue/queue.client.js';
import { attachSocketServer } from './infrastructure/realtime/socket.server.js';
import { validateEncryptionKeyring } from './shared/utils/crypto.util.js';

try {
  if (process.env.NODE_ENV === 'production') {
    validateEncryptionKeyring();
  }
  await prisma.$connect();
  await redis.connect();
  const workers = appConfig.backgroundWorkersEnabled ? await startWorkers() : undefined;
  const httpServer = createServer(app);
  const realtime = await attachSocketServer(httpServer);

  httpServer.listen(appConfig.port, () => {
    console.log(`Nexora API listening on port ${appConfig.port}`);
    if (workers) console.log('BullMQ workers started');
    console.log('Socket.IO realtime started on /realtime/socket.io');
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down Nexora API gracefully...`);
    const forceTimer = setTimeout(() => {
      console.error('Graceful shutdown timed out after 10s, forcing exit');
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    try {
      const httpClosed = new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
      httpServer.closeIdleConnections?.();
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([realtime.close(), httpClosed]),
          new Promise<void>((resolve) => {
            graceTimer = setTimeout(resolve, 3_000);
            graceTimer.unref();
          }),
        ]);
      } finally {
        if (graceTimer) clearTimeout(graceTimer);
      }
      httpServer.closeAllConnections?.();

      let hadError = false;
      try {
        if (workers) {
          await workers.close();
        } else {
          await closeQueues();
        }
      } catch (workerErr) {
        hadError = true;
        console.error('Error closing workers/queues during shutdown:', workerErr);
      }

      const results = await Promise.allSettled([
        redis.isOpen ? redis.quit() : Promise.resolve(),
        prisma.$disconnect(),
      ]);
      const failed = results.filter((r) => r.status === 'rejected');
      if (failed.length > 0) {
        hadError = true;
        console.error('Errors closing Redis/Prisma during shutdown:', failed);
      }
      clearTimeout(forceTimer);
      process.exit(hadError ? 1 : 0);
    } catch (err) {
      console.error('Error during graceful shutdown:', err);
      clearTimeout(forceTimer);
      process.exit(1);
    }
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    console.error('[process] unhandledRejection:', reason);
  });
  process.on('uncaughtException', (error) => {
    console.error('[process] uncaughtException:', error);
    void shutdown('uncaughtException');
  });
} catch (error) {
  console.error('Cannot start Nexora API:', error);
  process.exit(1);
}
