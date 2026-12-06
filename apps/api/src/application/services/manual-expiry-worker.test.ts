import { describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../../infrastructure/database/sqlite.js';
import { JunctionRepository } from '../../infrastructure/repositories/junction.repository.js';
import { AuditLogRepository } from '../../infrastructure/repositories/audit-log.repository.js';
import { OperatorRepository } from '../../infrastructure/repositories/operator.repository.js';
import { ControllerCommandRepository } from '../../infrastructure/repositories/controller-command.repository.js';
import { SchedulerRepository } from '../../infrastructure/repositories/scheduler.repository.js';
import { JunctionLock } from './junction-lock.js';
import { OperatorControlService } from './operator-control.service.js';
import { ManualExpiryWorker } from './manual-expiry-worker.js';

function setup() {
  const db = openDatabase({ filename: ':memory:' });
  const junctionRepo = new JunctionRepository(db);
  const auditRepo = new AuditLogRepository(db);
  const operatorRepo = new OperatorRepository(db);
  const cmdRepo = new ControllerCommandRepository(db);
  const schedulerRepo = new SchedulerRepository(db);
  const lock = new JunctionLock();
  const service = new OperatorControlService(junctionRepo, auditRepo, operatorRepo, cmdRepo, schedulerRepo, lock);
  junctionRepo.create({ id: 'j-1', name: 'J1', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, new Date('2026-01-01T00:00:00.000Z'));
  return { db, junctionRepo, auditRepo, operatorRepo, cmdRepo, schedulerRepo, service };
}

describe('ManualExpiryWorker / expiry safety', () => {
  it('expired manual session is detected and processed automatically', async () => {
    const { service, junctionRepo, operatorRepo } = setup();
    await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maint', durationSeconds: 30, requestId: 'req-1' }, new Date('2026-01-01T00:00:00.000Z'));
    junctionRepo.updateState('j-1', { desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE', transitionStartedAt: null, transitionDeadlineAt: null, updatedAt: '2026-01-01T00:00:10.000Z' });

    const worker = new ManualExpiryWorker(service, { intervalMs: 1000, now: () => new Date('2026-01-01T00:00:31.000Z') });
    await worker.tick();

    expect(junctionRepo.findById('j-1')!.mode).toBe('AUTO');
    expect(operatorRepo.getManualOverride('j-1')?.active).toBe(false);
  });

  it('non-expired manual session remains unchanged', async () => {
    const { service, junctionRepo, operatorRepo } = setup();
    await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maint', durationSeconds: 120, requestId: 'req-1' }, new Date('2026-01-01T00:00:00.000Z'));
    junctionRepo.updateState('j-1', { desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE', transitionStartedAt: null, transitionDeadlineAt: null, updatedAt: '2026-01-01T00:00:10.000Z' });

    const worker = new ManualExpiryWorker(service, { intervalMs: 1000, now: () => new Date('2026-01-01T00:00:30.000Z') });
    await worker.tick();

    expect(junctionRepo.findById('j-1')!.mode).toBe('MANUAL');
    expect(operatorRepo.getManualOverride('j-1')?.active).toBe(true);
  });

  it('multiple junctions are processed independently', async () => {
    const { db, service, junctionRepo, operatorRepo } = setup();
    junctionRepo.create({ id: 'j-2', name: 'J2', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, new Date('2026-01-01T00:00:00.000Z'));
    await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'm1', durationSeconds: 30, requestId: 'req-1' }, new Date('2026-01-01T00:00:00.000Z'));
    await service.requestManualGreen({ junctionId: 'j-2', direction: 'SOUTH', operatorId: 'op2', reason: 'm2', durationSeconds: 120, requestId: 'req-2' }, new Date('2026-01-01T00:00:00.000Z'));
    junctionRepo.updateState('j-1', { desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE', transitionStartedAt: null, transitionDeadlineAt: null, updatedAt: '2026-01-01T00:00:10.000Z' });
    junctionRepo.updateState('j-2', { desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE', transitionStartedAt: null, transitionDeadlineAt: null, updatedAt: '2026-01-01T00:00:10.000Z' });

    await service.expireManualOverrides(new Date('2026-01-01T00:00:31.000Z'));

    expect(junctionRepo.findById('j-1')!.mode).toBe('AUTO');
    expect(operatorRepo.getManualOverride('j-1')?.active).toBe(false);
    expect(junctionRepo.findById('j-2')!.mode).toBe('MANUAL');
    expect(operatorRepo.getManualOverride('j-2')?.active).toBe(true);
    db.close();
  });

  it('duplicate processing does not create duplicate expiry audit events', async () => {
    const { service, junctionRepo, auditRepo } = setup();
    await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maint', durationSeconds: 30, requestId: 'req-1' }, new Date('2026-01-01T00:00:00.000Z'));
    junctionRepo.updateState('j-1', { desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE', transitionStartedAt: null, transitionDeadlineAt: null, updatedAt: '2026-01-01T00:00:10.000Z' });
    const now = new Date('2026-01-01T00:00:31.000Z');

    await service.expireManualOverrides(now);
    await service.expireManualOverrides(now);

    const expiryLogs = auditRepo.listForJunction('j-1').filter((l) => l.eventType === 'OPERATOR_MANUAL_OVERRIDE_EXPIRED');
    expect(expiryLogs).toHaveLength(1);
  });

  it('backend restart detects expired persisted session', async () => {
    const db = openDatabase({ filename: ':memory:' });
    const junctionRepo = new JunctionRepository(db);
    const auditRepo = new AuditLogRepository(db);
    const operatorRepo = new OperatorRepository(db);
    const cmdRepo = new ControllerCommandRepository(db);
    const schedulerRepo = new SchedulerRepository(db);
    const lock = new JunctionLock();
    const service1 = new OperatorControlService(junctionRepo, auditRepo, operatorRepo, cmdRepo, schedulerRepo, lock);
    junctionRepo.create({ id: 'j-1', name: 'J1', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, new Date('2026-01-01T00:00:00.000Z'));
    await service1.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maint', durationSeconds: 30, requestId: 'req-1' }, new Date('2026-01-01T00:00:00.000Z'));
    junctionRepo.updateState('j-1', { desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE', transitionStartedAt: null, transitionDeadlineAt: null, updatedAt: '2026-01-01T00:00:10.000Z' });

    // "Restart": new service/worker instance over same DB
    const service2 = new OperatorControlService(junctionRepo, auditRepo, operatorRepo, cmdRepo, schedulerRepo, new JunctionLock());
    const worker = new ManualExpiryWorker(service2, { now: () => new Date('2026-01-01T00:00:31.000Z') });
    await worker.tick();

    expect(junctionRepo.findById('j-1')!.mode).toBe('AUTO');
    expect(operatorRepo.getManualOverride('j-1')?.active).toBe(false);
  });

  it('controller OFFLINE/UNKNOWN prevents unsafe automatic transition', async () => {
    const { service, junctionRepo, operatorRepo, auditRepo } = setup();
    await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maint', durationSeconds: 30, requestId: 'req-1' }, new Date('2026-01-01T00:00:00.000Z'));
    junctionRepo.updateState('j-1', { desiredState: 'YELLOW', actualState: 'YELLOW', controllerStatus: 'OFFLINE', transitionStartedAt: '2026-01-01T00:00:00.000Z', transitionDeadlineAt: '2026-01-01T00:00:05.000Z', updatedAt: '2026-01-01T00:00:01.000Z' });

    const result = await service.expireManualOverrides(new Date('2026-01-01T00:00:31.000Z'));
    expect(result[0].outcome).toBe('BLOCKED_UNSAFE_CONTROLLER');
    const j = junctionRepo.findById('j-1')!;
    expect(j.mode).toBe('MANUAL'); // fail-safe: do not auto-return
    expect(j.actualState).toBe('YELLOW'); // unchanged
    expect(j.controllerStatus).toBe('OFFLINE');
    expect(operatorRepo.getManualOverride('j-1')?.active).toBe(false);
    expect(auditRepo.listForJunction('j-1').some((l) => l.eventType === 'OPERATOR_MANUAL_OVERRIDE_EXPIRED_BLOCKED_UNSAFE_CONTROLLER')).toBe(true);
  });

  it('concurrent expiry and operator action do not corrupt state', async () => {
    const { service, junctionRepo } = setup();
    await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maint', durationSeconds: 30, requestId: 'req-1' }, new Date('2026-01-01T00:00:00.000Z'));
    junctionRepo.updateState('j-1', { desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE', transitionStartedAt: null, transitionDeadlineAt: null, updatedAt: '2026-01-01T00:00:10.000Z' });

    await Promise.allSettled([
      service.expireManualOverrides(new Date('2026-01-01T00:00:31.000Z')),
      service.returnToAutomatic({ junctionId: 'j-1', operatorId: 'op2', reason: 'manual return', requestId: 'req-auto' }, new Date('2026-01-01T00:00:31.000Z')),
    ]);

    const j = junctionRepo.findById('j-1')!;
    expect(j.mode).toBe('AUTO');
    expect(['GREEN', 'YELLOW', 'ALL_RED']).toContain(j.actualState);
    expect(['GREEN', 'YELLOW', 'ALL_RED']).toContain(j.desiredState);
  });

  it('desired and actual state remain separated when expiry is blocked', async () => {
    const { service, junctionRepo } = setup();
    await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maint', durationSeconds: 30, requestId: 'req-1' }, new Date('2026-01-01T00:00:00.000Z'));
    // Simulate pending confirmation / unsafe state
    junctionRepo.updateState('j-1', { desiredState: 'YELLOW', actualState: 'GREEN', controllerStatus: 'UNKNOWN', transitionStartedAt: '2026-01-01T00:00:00.000Z', transitionDeadlineAt: '2026-01-01T00:00:05.000Z', updatedAt: '2026-01-01T00:00:01.000Z' });

    await service.expireManualOverrides(new Date('2026-01-01T00:00:31.000Z'));
    const j = junctionRepo.findById('j-1')!;
    // should not force actual to desired
    expect(j.actualState).toBe('GREEN');
    expect(j.desiredState).toBe('YELLOW');
  });

  it('worker lifecycle start/stop is safe and idempotent', async () => {
    const { service } = setup();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const worker = new ManualExpiryWorker(service, { intervalMs: 10000, logger, now: () => new Date('2026-01-01T00:00:00.000Z') });

    worker.start();
    worker.start(); // idempotent
    expect(worker.isStarted()).toBe(true);
    worker.stop();
    worker.stop(); // safe
    expect(worker.isStarted()).toBe(false);
  });

  it('controller DEGRADED (e.g. timeout/NACK aftermath) prevents unsafe automatic transition', async () => {
    const { service, junctionRepo, operatorRepo } = setup();
    await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maint', durationSeconds: 30, requestId: 'req-1' }, new Date('2026-01-01T00:00:00.000Z'));
    junctionRepo.updateState('j-1', { desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'DEGRADED', transitionStartedAt: null, transitionDeadlineAt: null, updatedAt: '2026-01-01T00:00:10.000Z' });

    const result = await service.expireManualOverrides(new Date('2026-01-01T00:00:31.000Z'));
    expect(result[0].outcome).toBe('BLOCKED_UNSAFE_CONTROLLER');
    expect(junctionRepo.findById('j-1')!.mode).toBe('MANUAL');
    expect(junctionRepo.findById('j-1')!.actualState).toBe('GREEN');
    expect(operatorRepo.getManualOverride('j-1')?.active).toBe(false);
  });

  it('defers expiry when transition is in progress (no unsafe mutation)', async () => {
    const { service, junctionRepo, operatorRepo, auditRepo } = setup();
    await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maint', durationSeconds: 30, requestId: 'req-1' }, new Date('2026-01-01T00:00:00.000Z'));
    // leave in transitioning state (desired != actual)
    // actual is YELLOW, desired YELLOW from manual request; make it transitioning
    junctionRepo.updateState('j-1', { desiredState: 'ALL_RED', actualState: 'YELLOW', controllerStatus: 'ONLINE', transitionStartedAt: '2026-01-01T00:00:00.000Z', transitionDeadlineAt: '2026-01-01T00:00:05.000Z', updatedAt: '2026-01-01T00:00:01.000Z' });

    const result = await service.expireManualOverrides(new Date('2026-01-01T00:00:31.000Z'));
    expect(result[0].outcome).toBe('DEFERRED');
    expect(operatorRepo.getManualOverride('j-1')?.active).toBe(true); // still active for retry
    expect(junctionRepo.findById('j-1')!.actualState).toBe('YELLOW');
    expect(auditRepo.listForJunction('j-1').some((l) => l.eventType === 'OPERATOR_MANUAL_OVERRIDE_EXPIRY_DEFERRED')).toBe(true);
  });

  it('worker tick logs errors and does not throw', async () => {
    const { service } = setup();
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const badService = { expireManualOverrides: vi.fn().mockRejectedValue(new Error('boom')) } as unknown as OperatorControlService;
    const worker = new ManualExpiryWorker(badService, { logger, now: () => new Date('2026-01-01T00:00:00.000Z') });
    await expect(worker.tick()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalled();
    // real service still usable
    expect(service).toBeDefined();
  });
});
