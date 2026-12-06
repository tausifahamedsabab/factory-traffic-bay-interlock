import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { env } from './config/env.js';
import { isAllowedCorsOrigin, parseConfiguredOrigins } from './config/cors-origin.js';
import { healthRouter } from './routes/health.routes.js';
import { createTelemetryRouter } from './routes/telemetry.routes.js';
import { createJunctionsRouter } from './routes/junctions.routes.js';
import { createControllerRouter } from './routes/controller.routes.js';
import { createSseRouter } from './realtime/sse.js';
import { RealtimeEventBus } from './realtime/event-bus.js';
import { openDatabase, type SqliteDatabase } from './infrastructure/database/sqlite.js';
import { JunctionRepository } from './infrastructure/repositories/junction.repository.js';
import { AuditLogRepository } from './infrastructure/repositories/audit-log.repository.js';
import { TelemetryRepository } from './infrastructure/repositories/telemetry.repository.js';
import { SchedulerRepository } from './infrastructure/repositories/scheduler.repository.js';
import { ControllerCommandRepository } from './infrastructure/repositories/controller-command.repository.js';
import { TelemetryService } from './application/services/telemetry.service.js';
import { JunctionSchedulerService } from './application/services/junction-scheduler.service.js';
import { JunctionLock } from './application/services/junction-lock.js';
import { ControllerService } from './application/services/controller.service.js';
import { SimulatedControllerAdapter } from './infrastructure/controller/controller-adapter.js';
import { OperatorRepository } from './infrastructure/repositories/operator.repository.js';
import { OperatorControlService } from './application/services/operator-control.service.js';
import { ManualExpiryWorker } from './application/services/manual-expiry-worker.js';
import { SignalTransitionWorker } from './application/services/signal-transition-worker.js';
import { RecoveryService } from './application/services/recovery.service.js';

export interface CreateAppOptions {
  db?: SqliteDatabase;
  telemetryService?: TelemetryService;
  schedulerService?: JunctionSchedulerService;
  controllerService?: ControllerService;
  eventBus?: RealtimeEventBus;
  startManualExpiryWorker?: boolean;
  manualExpiryPollMs?: number;
  startSignalTransitionWorker?: boolean;
  signalTransitionPollMs?: number;
}

export interface CreateAppResult {
  app: express.Express;
  db: SqliteDatabase;
  telemetryService: TelemetryService;
  schedulerService: JunctionSchedulerService;
  controllerService: ControllerService;
  eventBus: RealtimeEventBus;
  operatorControlService: OperatorControlService;
  manualExpiryWorker: ManualExpiryWorker;
  signalTransitionWorker: SignalTransitionWorker;
  recoveryService: RecoveryService;
}

export function createApp(options: CreateAppOptions = {}): CreateAppResult {
  const db = options.db ?? openDatabase({ filename: env.DB_PATH });
  const eventBus = options.eventBus ?? new RealtimeEventBus({ maxBufferSize: 500 });

  const junctionRepository = new JunctionRepository(db);
  const auditLogRepository = new AuditLogRepository(db);
  const telemetryRepository = new TelemetryRepository(db);
  const schedulerRepository = new SchedulerRepository(db);
  const controllerCommandRepository = new ControllerCommandRepository(db);
  const operatorRepository = new OperatorRepository(db);
  const lock = new JunctionLock();
  const adapter = new SimulatedControllerAdapter();

  const schedulerService =
    options.schedulerService ??
    new JunctionSchedulerService(junctionRepository, schedulerRepository, auditLogRepository, lock);

  const controllerService =
    options.controllerService ??
    new ControllerService(junctionRepository, controllerCommandRepository, auditLogRepository, adapter, lock, undefined, {
      eventBus,
      getActiveGreenDirection: (junctionId) => schedulerRepository.getState(junctionId)?.activeDirection ?? null,
      onAckConfirmed: async ({ junctionId, phase, direction, at }) => {
        // Update scheduler state on GREEN confirmation, then advance timed phases when due.
        await schedulerService.onControllerPhaseConfirmed(junctionId, phase, direction, at);
        // If a timed phase was confirmed, schedule/attempt next step when deadline passes is handled by worker;
        // also attempt immediate advance in case deadline is already due (deterministic tests).
        if (phase === 'YELLOW' || phase === 'ALL_RED') {
          // no-op here; transition worker will dispatch next command when deadline reached.
        }
        if (phase === 'GREEN') {
          // After GREEN confirmed, run scheduling to handle queued demand.
          await schedulerService.handleTelemetryAccepted({ junctionId, reason: 'TRANSITION_COMPLETED' }, at);
        }
      },
    });

  // Wire controller dispatch into scheduler for production integration.
  if (!options.schedulerService) {
    schedulerService.setControllerService(controllerService);
  }

  const telemetryService =
    options.telemetryService ??
    new TelemetryService(telemetryRepository, junctionRepository, auditLogRepository, eventBus);

  const operatorControlService = new OperatorControlService(
    junctionRepository,
    auditLogRepository,
    operatorRepository,
    controllerCommandRepository,
    schedulerRepository,
    lock,
    {},
    eventBus,
    controllerService,
  );

  const manualExpiryWorker = new ManualExpiryWorker(operatorControlService, {
    intervalMs: options.manualExpiryPollMs ?? env.MANUAL_EXPIRY_POLL_MS,
    logger: console,
  });
  if (options.startManualExpiryWorker) {
    manualExpiryWorker.start();
  }

  const signalTransitionWorker = new SignalTransitionWorker(junctionRepository, schedulerService, {
    intervalMs: options.signalTransitionPollMs ?? 1000,
    logger: console,
  });
  if (options.startSignalTransitionWorker) {
    signalTransitionWorker.start();
  }

  const recoveryService = new RecoveryService(junctionRepository, auditLogRepository, controllerService);

  const app = express();

  app.disable('x-powered-by');
  app.use(helmet());
  const configuredCorsOrigins = parseConfiguredOrigins(env.CORS_ORIGIN);
  app.use(
    cors({
      origin: (origin, callback) => {
        callback(null, isAllowedCorsOrigin(origin, configuredCorsOrigins));
      },
    }),
  );
  app.use(express.json({ limit: '1mb' }));

  app.get('/api', (_req, res) => {
    res.status(200).json({
      message: 'Factory Traffic & Bay Interlock API',
    });
  });

  app.use('/api', healthRouter);
  app.use('/api', createSseRouter(eventBus));
  app.use('/api', createTelemetryRouter(telemetryService, schedulerService, eventBus));
  app.use('/api', createJunctionsRouter({ telemetryService, junctionRepository, auditLogRepository, operatorControlService, eventBus }));
  app.use('/api', createControllerRouter(controllerService, junctionRepository));

  app.use((_req, res) => {
    res.status(404).json({
      error: {
        message: 'Not Found',
      },
    });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const isError = err instanceof Error;
    const message = isError ? err.message : 'Internal Server Error';
    const status =
      typeof err === 'object' &&
      err !== null &&
      'status' in err &&
      typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;

    if (env.NODE_ENV !== 'test') {
      console.error(err);
    }

    res.status(status).json({
      error: {
        message: status >= 500 ? 'Internal Server Error' : message,
      },
    });
  });

  return { app, db, telemetryService, schedulerService, controllerService, eventBus, operatorControlService, manualExpiryWorker, signalTransitionWorker, recoveryService };
}

const defaultApp = createApp();
export const app = defaultApp.app;
export const db = defaultApp.db;
export const telemetryService = defaultApp.telemetryService;
export const schedulerService = defaultApp.schedulerService;
export const controllerService = defaultApp.controllerService;
export const eventBus = defaultApp.eventBus;
export const operatorControlService = defaultApp.operatorControlService;
export const manualExpiryWorker = defaultApp.manualExpiryWorker;
export const signalTransitionWorker = defaultApp.signalTransitionWorker;
export const recoveryService = defaultApp.recoveryService;


