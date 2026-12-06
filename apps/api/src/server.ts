import { app, db, manualExpiryWorker, recoveryService, signalTransitionWorker } from './app.js';
import { env } from './config/env.js';
import { startRuntime, stopRuntime } from './startup.js';

const lifecycle = { recoveryService, manualExpiryWorker, signalTransitionWorker };

// Recover persisted state and re-arm pending command timeouts before any worker
// starts. If recovery fails, the process exits instead of serving in an
// unrecovered/unsafe state.
await startRuntime(lifecycle);

const server = app.listen(env.PORT, () => {
  console.log(`[api] listening on http://localhost:${env.PORT}`);
});

let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[api] received ${signal}, shutting down`);
  stopRuntime(lifecycle);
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
