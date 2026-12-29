import { app } from './app.js';
import { createServer } from 'node:http';
import { appConfig } from './config/app.config.js';
import { redis } from './infrastructure/redis/client.js';
import { prisma } from './infrastructure/database/prisma.js';
import { startWorkers } from './jobs/workers.js';
import { closeQueues } from './infrastructure/queue/queue.client.js';
import { attachSocketServer } from './infrastructure/realtime/socket.server.js';
import {
  closeRealtimeWebSocket,
  initRealtimeWebSocket,
} from './infrastructure/websocket/websocket.server.js';

try {
  await prisma.$connect();
  await redis.connect();
  const workers = appConfig.backgroundWorkersEnabled ? await startWorkers() : undefined;
  const httpServer = createServer(app);
  const realtime = await attachSocketServer(httpServer);
  initRealtimeWebSocket(httpServer);

  httpServer.listen(appConfig.port, () => {
    console.log(`Nexora API listening on port ${appConfig.port}`);
    if (workers) console.log('BullMQ workers started');
    console.log('Socket.IO realtime started');
    console.log('Native WebSocket realtime started on /realtime');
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
      // Initiate HTTP close first (stops accepting new connections) without awaiting yet,
      // then close WS/Socket.IO & idle connections so active sockets do not deadlock httpServer.close().
      const httpClosed = new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
      });
      await Promise.allSettled([closeRealtimeWebSocket(), realtime.close()]);
      httpServer.closeIdleConnections?.();
      await Promise.race([
        httpClosed,
        new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 3_000);
          t.unref();
        }),
      ]);
      httpServer.closeAllConnections?.();

      const results = await Promise.allSettled([
        workers?.close(),
        closeQueues(),
        redis.isOpen ? redis.quit() : Promise.resolve(),
        prisma.$disconnect(),
      ]);
      const failed = results.filter((r) => r.status === 'rejected');
      if (failed.length > 0) {
        console.error('Errors during graceful shutdown:', failed);
      }
      clearTimeout(forceTimer);
      process.exit(failed.length > 0 ? 1 : 0);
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
