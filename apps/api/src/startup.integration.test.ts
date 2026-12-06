import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from './app.js';
import { startRuntime, stopRuntime, type RuntimeLifecycle } from './startup.js';
import { openDatabase, type SqliteDatabase } from './infrastructure/database/sqlite.js';
import { JunctionRepository } from './infrastructure/repositories/junction.repository.js';
import { SchedulerRepository } from './infrastructure/repositories/scheduler.repository.js';
import { ControllerCommandRepository } from './infrastructure/repositories/controller-command.repository.js';

const tempDirs: string[] = [];
const openDbs: SqliteDatabase[] = [];
const lifecycles: RuntimeLifecycle[] = [];
const quietLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function makeTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftbi-startup-'));
  tempDirs.push(dir);
  return path.join(dir, 'test.db');
}

function openTestDb(filename: string): SqliteDatabase {
  const db = openDatabase({ filename });
  openDbs.push(db);
  return db;
}

function lifecycleOf(built: ReturnType<typeof createApp>): RuntimeLifecycle {
  return {
    recoveryService: built.recoveryService,
    manualExpiryWorker: built.manualExpiryWorker,
    signalTransitionWorker: built.signalTransitionWorker,
  };
}

function seedJunction(db: SqliteDatabase, now: Date): void {
  const junctionRepo = new JunctionRepository(db);
  const schedulerRepo = new SchedulerRepository(db);
  junctionRepo.create(
    { id: 'j-1', name: 'J1', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' },
    now,
  );
  schedulerRepo.saveState({
    junctionId: 'j-1',
    activeDirection: 'NORTH',
    requestedDirection: 'NORTH',
    emergencyMode: false,
    emergencyDirection: null,
    lastDecisionAt: null,
    lastDecisionReason: null,
    updatedAt: now.toISOString(),
  });
}

async function dispatchYellow(built: ReturnType<typeof createApp>, at: Date): Promise<string> {
  built.telemetryService.processEvent({
    event_id: 'e1',
    junction_id: 'j-1',
    vehicle_id: 'v1',
    vehicle_type: 'TRUCK',
    direction: 'SOUTH',
    sequence_no: 1,
    event_type: 'VEHICLE_ARRIVED',
    timestamp: at.toISOString(),
  });
  await built.schedulerService.handleTelemetryAccepted(
    {
      junctionId: 'j-1',
      reason: 'VEHICLE_ARRIVED',
      eventId: 'e1',
      vehicleId: 'v1',
      direction: 'SOUTH',
      vehicleType: 'TRUCK',
    },
    at,
  );
  const pending = built.controllerService.getPendingCommands('j-1');
  expect(pending).toHaveLength(1);
  expect(pending[0].requestedPhase).toBe('YELLOW');
  return pending[0].id;
}

afterEach(() => {
  while (lifecycles.length) {
    stopRuntime(lifecycles.pop()!);
  }
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // already closed by the test
    }
  }
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('production startup lifecycle', () => {
  it('recovers an expired pending command, starts workers once, and never fakes ONLINE', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    vi.setSystemTime(t0);

    const dbPath = makeTempDbPath();
    const db1 = openTestDb(dbPath);
    const built1 = createApp({ db: db1 });
    seedJunction(db1, t0);

    vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
    const commandId = await dispatchYellow(built1, new Date('2026-01-01T00:00:01.000Z'));

    // "Hard stop": no graceful shutdown, no ACK, timeout timer lost.
    vi.clearAllTimers();
    db1.close();

    // Restart long after the 5s command timeout.
    vi.setSystemTime(new Date('2026-01-01T00:00:20.000Z'));
    const db2 = openTestDb(dbPath);
    const built2 = createApp({ db: db2 });
    const lifecycle = lifecycleOf(built2);
    lifecycles.push(lifecycle);

    const { recovery } = await startRuntime(lifecycle, { logger: quietLogger });
    await vi.advanceTimersByTimeAsync(0);

    expect(recovery.totalJunctions).toBe(1);
    expect(recovery.interruptedTransitions).toHaveLength(1);
    expect(recovery.pendingCommands?.totalPending).toBe(1);
    expect(recovery.pendingCommands?.expiredCommandIds).toEqual([commandId]);
    expect(recovery.pendingCommands?.rearmed).toEqual([]);

    const junctionRepo2 = new JunctionRepository(db2);
    const commandRepo2 = new ControllerCommandRepository(db2);
    const junction = junctionRepo2.findById('j-1')!;
    expect(junction.actualState).toBe('GREEN'); // ACK-only invariant preserved
    expect(junction.desiredState).toBe('YELLOW');
    expect(junction.controllerStatus).toBe('DEGRADED'); // never falsely ONLINE
    expect(commandRepo2.findById(commandId)!.status).toBe('TIMED_OUT');
    expect(commandRepo2.listPendingByJunction('j-1')).toHaveLength(0);

    expect(lifecycle.signalTransitionWorker.isStarted()).toBe(true);
    expect(lifecycle.manualExpiryWorker.isStarted()).toBe(true);

    // Repeated startup is idempotent: workers stay started, nothing is resurrected.
    const second = await startRuntime(lifecycle, { logger: quietLogger });
    await vi.advanceTimersByTimeAsync(0);
    expect(lifecycle.signalTransitionWorker.isStarted()).toBe(true);
    expect(lifecycle.manualExpiryWorker.isStarted()).toBe(true);
    expect(second.recovery.pendingCommands?.totalPending).toBe(0);
    expect(junctionRepo2.findById('j-1')!.controllerStatus).toBe('DEGRADED');
    expect(junctionRepo2.findById('j-1')!.actualState).toBe('GREEN');
    expect(commandRepo2.findById(commandId)!.status).toBe('TIMED_OUT');
  });

  it('re-arms a future-deadline pending command on restart and times it out later', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    vi.setSystemTime(t0);

    const dbPath = makeTempDbPath();
    const db1 = openTestDb(dbPath);
    const built1 = createApp({ db: db1 });
    seedJunction(db1, t0);

    vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
    const commandId = await dispatchYellow(built1, new Date('2026-01-01T00:00:01.000Z'));

    vi.clearAllTimers();
    db1.close();

    // Restart 2s after the command was created: 3s of the 5s timeout remain.
    vi.setSystemTime(new Date('2026-01-01T00:00:03.000Z'));
    const db2 = openTestDb(dbPath);
    const built2 = createApp({ db: db2 });
    const lifecycle = lifecycleOf(built2);
    lifecycles.push(lifecycle);

    const { recovery } = await startRuntime(lifecycle, { logger: quietLogger });
    await vi.advanceTimersByTimeAsync(0);

    expect(recovery.pendingCommands?.rearmed).toEqual([
      { commandId, junctionId: 'j-1', remainingMs: 3000 },
    ]);
    expect(recovery.pendingCommands?.expiredCommandIds).toEqual([]);

    const junctionRepo2 = new JunctionRepository(db2);
    const commandRepo2 = new ControllerCommandRepository(db2);
    expect(commandRepo2.findById(commandId)!.status).toBe('PENDING');
    expect(junctionRepo2.findById('j-1')!.controllerStatus).toBe('DEGRADED');
    expect(junctionRepo2.findById('j-1')!.actualState).toBe('GREEN');

    // Re-armed timeout fires; the command cannot remain PENDING forever.
    await vi.advanceTimersByTimeAsync(3000);
    expect(commandRepo2.findById(commandId)!.status).toBe('TIMED_OUT');
    expect(commandRepo2.listPendingByJunction('j-1')).toHaveLength(0);
    expect(junctionRepo2.findById('j-1')!.actualState).toBe('GREEN');
    expect(junctionRepo2.findById('j-1')!.controllerStatus).toBe('DEGRADED');
  });

  it('runs the full GREEN->YELLOW->ALL_RED->GREEN cycle through the real transition worker', async () => {
    vi.useFakeTimers();
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    vi.setSystemTime(t0);

    const db = openTestDb(':memory:');
    const built = createApp({ db });
    const lifecycle = lifecycleOf(built);
    lifecycles.push(lifecycle);

    // Fresh DB: recovery is a no-op, then the real workers start.
    await startRuntime(lifecycle, { logger: quietLogger });
    await vi.advanceTimersByTimeAsync(0);
    seedJunction(db, t0);

    vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
    const yellowCommandId = await dispatchYellow(built, new Date('2026-01-01T00:00:01.000Z'));

    const junctionRepo = new JunctionRepository(db);
    const schedulerRepo = new SchedulerRepository(db);
    expect(junctionRepo.findById('j-1')!.actualState).toBe('GREEN'); // ACK-only
    expect(junctionRepo.findById('j-1')!.desiredState).toBe('YELLOW');

    vi.setSystemTime(new Date('2026-01-01T00:00:02.000Z'));
    await built.controllerService.processAcknowledgement(
      { junctionId: 'j-1', commandId: yellowCommandId, outcome: 'ACK', reportedPhase: 'YELLOW' },
      new Date('2026-01-01T00:00:02.000Z'),
    );
    expect(junctionRepo.findById('j-1')!.actualState).toBe('YELLOW');

    // Let the real 1s worker interval reach the 5s YELLOW deadline.
    await vi.advanceTimersByTimeAsync(5000);
    const allRed = built.controllerService.getPendingCommands('j-1');
    expect(allRed).toHaveLength(1);
    expect(allRed[0].requestedPhase).toBe('ALL_RED');
    expect(junctionRepo.findById('j-1')!.actualState).toBe('YELLOW'); // not ALL_RED until ACK
    expect(junctionRepo.findById('j-1')!.desiredState).toBe('ALL_RED');

    await built.controllerService.processAcknowledgement(
      { junctionId: 'j-1', commandId: allRed[0].id, outcome: 'ACK', reportedPhase: 'ALL_RED' },
      new Date('2026-01-01T00:00:07.000Z'),
    );
    expect(junctionRepo.findById('j-1')!.actualState).toBe('ALL_RED');

    // Let the worker reach the 2s ALL_RED deadline.
    await vi.advanceTimersByTimeAsync(2000);
    const green = built.controllerService.getPendingCommands('j-1');
    expect(green).toHaveLength(1);
    expect(green[0].requestedPhase).toBe('GREEN');
    expect(green[0].requestedDirection).toBe('SOUTH');
    expect(junctionRepo.findById('j-1')!.actualState).toBe('ALL_RED'); // not GREEN until ACK

    await built.controllerService.processAcknowledgement(
      { junctionId: 'j-1', commandId: green[0].id, outcome: 'ACK', reportedPhase: 'GREEN', reportedDirection: 'SOUTH' },
      new Date('2026-01-01T00:00:09.000Z'),
    );

    const final = junctionRepo.findById('j-1')!;
    expect(final.actualState).toBe('GREEN');
    expect(final.desiredState).toBe('GREEN');
    expect(final.controllerStatus).toBe('ONLINE');
    expect(schedulerRepo.getState('j-1')!.activeDirection).toBe('SOUTH');
    expect(built.controllerService.getPendingCommands('j-1')).toHaveLength(0);
  });
});
