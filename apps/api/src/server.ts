import { app, db, manualExpiryWorker, signalTransitionWorker } from './app.js';
import { env } from './config/env.js';

manualExpiryWorker.start();
console.log(`[api] manual expiry worker started (poll ${env.MANUAL_EXPIRY_POLL_MS}ms)`);

const server = app.listen(env.PORT, () => {
  console.log(`[api] listening on http://localhost:${env.PORT}`);
});

const shutdown = (signal: string) => {
  console.log(`[api] received ${signal}, shutting down`);
  manualExpiryWorker.stop();
  signalTransitionWorker.stop();
  server.close(() => {
    try {
      db.close();
    } catch {
      // ignore close errors during shutdown
    }
    process.exit(0);
  });
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

