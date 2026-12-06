import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../infrastructure/database/sqlite.js';
import { AuditLogRepository } from '../../infrastructure/repositories/audit-log.repository.js';
import { JunctionRepository } from '../../infrastructure/repositories/junction.repository.js';
import { ControllerCommandRepository } from '../../infrastructure/repositories/controller-command.repository.js';
import { SchedulerRepository } from '../../infrastructure/repositories/scheduler.repository.js';
import { TelemetryRepository } from '../../infrastructure/repositories/telemetry.repository.js';
import { SimulatedControllerAdapter } from '../../infrastructure/controller/controller-adapter.js';
import { JunctionLock } from './junction-lock.js';
import { ControllerService, type Timer } from './controller.service.js';
import { JunctionSchedulerService } from './junction-scheduler.service.js';
import { TelemetryService } from './telemetry.service.js';

class FakeTimer implements Timer {
  scheduled: Array<{ fn: () => void | Promise<void>; delayMs: number }> = [];
  schedule(fn: () => void | Promise<void>, delayMs: number) {
    this.scheduled.push({ fn, delayMs });
    return 0;
  }
  async runNext(): Promise<boolean> {
    const next = this.scheduled.shift();
    if (!next) return false;
    await next.fn();
    return true;
  }
}

describe('Controller recovery/divergence/offline scheduling', () => {
  it('detects desired/actual divergence on mismatched ACK and preserves actual state', async () => {
    const db = openDatabase({ filename: ':memory:' });
    const junctionRepo = new JunctionRepository(db);
    const auditRepo = new AuditLogRepository(db);
    const cmdRepo = new ControllerCommandRepository(db);
    const service = new ControllerService(junctionRepo, cmdRepo, auditRepo, new SimulatedControllerAdapter(), new JunctionLock(), new FakeTimer());
    junctionRepo.create({ id: 'j-1', name: 'J1', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, new Date('2026-01-01T00:00:00.000Z'));

    await service.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-div' }, new Date('2026-01-01T00:00:00.000Z'));
    const res = await service.processAcknowledgement({ junctionId: 'j-1', commandId: 'cmd-div', outcome: 'ACK', reportedPhase: 'GREEN' }, new Date('2026-01-01T00:00:01.000Z'));
    expect(res.message).toMatch(/mismatch/i);
    const j = junctionRepo.findById('j-1')!;
    expect(j.actualState).toBe('GREEN');
    expect(j.controllerStatus).toBe('DEGRADED');
    const cmd = cmdRepo.findById('cmd-div')!;
    expect(cmd.status).toBe('NACKED');
  });

  it('controller restart recovery: pending command persists and can be timed out after restart', async () => {
    const db = openDatabase({ filename: ':memory:' });
    const junctionRepo = new JunctionRepository(db);
    const auditRepo = new AuditLogRepository(db);
    const cmdRepo = new ControllerCommandRepository(db);
    junctionRepo.create({ id: 'j-1', name: 'J1', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, new Date('2026-01-01T00:00:00.000Z'));
    const service1 = new ControllerService(junctionRepo, cmdRepo, auditRepo, new SimulatedControllerAdapter(), new JunctionLock(), new FakeTimer());
    await service1.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-restart' }, new Date('2026-01-01T00:00:00.000Z'));

    // "Restart": new service instance, same DB
    const service2 = new ControllerService(junctionRepo, cmdRepo, auditRepo, new SimulatedControllerAdapter(), new JunctionLock(), new FakeTimer());
    const pending = cmdRepo.listPendingByJunction('j-1');
    expect(pending).toHaveLength(1);
    expect(pending[0].id).toBe('cmd-restart');

    await service2.processTimeout('cmd-restart', new Date('2026-01-01T00:00:10.000Z'));
    const j = junctionRepo.findById('j-1')!;
    expect(j.controllerStatus).toBe('DEGRADED');
    expect(cmdRepo.findById('cmd-restart')!.status).toBe('TIMED_OUT');
  });

  it('recovers an already-expired pending command after restart without mutating actual state', async () => {
    const db = openDatabase({ filename: ':memory:' });
    const junctionRepo = new JunctionRepository(db);
    const auditRepo = new AuditLogRepository(db);
    const cmdRepo = new ControllerCommandRepository(db);
    junctionRepo.create({ id: 'j-1', name: 'J1', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, new Date('2026-01-01T00:00:00.000Z'));

    const service1 = new ControllerService(junctionRepo, cmdRepo, auditRepo, new SimulatedControllerAdapter(), new JunctionLock(), new FakeTimer());
    await service1.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-expired' }, new Date('2026-01-01T00:00:01.000Z'));

    // "Restart": new service instance, same DB, recovery long after the 5s timeout.
    const service2 = new ControllerService(junctionRepo, cmdRepo, auditRepo, new SimulatedControllerAdapter(), new JunctionLock(), new FakeTimer());
    const report = await service2.recoverPendingCommands(new Date('2026-01-01T00:00:20.000Z'));

    expect(report.totalPending).toBe(1);
    expect(report.expiredCommandIds).toEqual(['cmd-expired']);
    expect(report.rearmed).toEqual([]);

    const command = cmdRepo.findById('cmd-expired')!;
    expect(command.status).toBe('TIMED_OUT');
    const junction = junctionRepo.findById('j-1')!;
    expect(junction.actualState).toBe('GREEN'); // never updated without ACK
    expect(junction.desiredState).toBe('YELLOW');
    expect(junction.controllerStatus).toBe('DEGRADED'); // never falsely ONLINE
    expect(cmdRepo.listPendingByJunction('j-1')).toHaveLength(0);

    const logs = auditRepo.listForJunction('j-1');
    expect(logs.some((l) => l.eventType === 'CONTROLLER_TIMEOUT')).toBe(true);
    expect(auditRepo.listRecent(50).some((l) => l.eventType === 'CONTROLLER_COMMAND_RECOVERY_COMPLETED')).toBe(true);
  });

  it('re-arms a future-deadline pending command after restart and times it out later', async () => {
    const db = openDatabase({ filename: ':memory:' });
    const junctionRepo = new JunctionRepository(db);
    const auditRepo = new AuditLogRepository(db);
    const cmdRepo = new ControllerCommandRepository(db);
    junctionRepo.create({ id: 'j-1', name: 'J1', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, new Date('2026-01-01T00:00:00.000Z'));

    const service1 = new ControllerService(junctionRepo, cmdRepo, auditRepo, new SimulatedControllerAdapter(), new JunctionLock(), new FakeTimer());
    await service1.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-future' }, new Date('2026-01-01T00:00:01.000Z'));

    const timer2 = new FakeTimer();
    const service2 = new ControllerService(junctionRepo, cmdRepo, auditRepo, new SimulatedControllerAdapter(), new JunctionLock(), timer2);
    const report = await service2.recoverPendingCommands(new Date('2026-01-01T00:00:03.000Z'));

    expect(report.totalPending).toBe(1);
    expect(report.expiredCommandIds).toEqual([]);
    expect(report.rearmed).toEqual([{ commandId: 'cmd-future', junctionId: 'j-1', remainingMs: 3000 }]);
    expect(timer2.scheduled).toHaveLength(1);
    expect(timer2.scheduled[0].delayMs).toBe(3000);

    // Still pending, but fail-safe DEGRADED while unconfirmed.
    expect(cmdRepo.findById('cmd-future')!.status).toBe('PENDING');
    expect(junctionRepo.findById('j-1')!.controllerStatus).toBe('DEGRADED');
    expect(junctionRepo.findById('j-1')!.actualState).toBe('GREEN');

    // Fire the re-armed timeout.
    expect(await timer2.runNext()).toBe(true);
    expect(cmdRepo.findById('cmd-future')!.status).toBe('TIMED_OUT');
    expect(junctionRepo.findById('j-1')!.actualState).toBe('GREEN');
    expect(junctionRepo.findById('j-1')!.controllerStatus).toBe('DEGRADED');
    expect(cmdRepo.listPendingByJunction('j-1')).toHaveLength(0);
  });

  it('repeated recovery is idempotent and does not schedule duplicate timeouts', async () => {
    const db = openDatabase({ filename: ':memory:' });
    const junctionRepo = new JunctionRepository(db);
    const auditRepo = new AuditLogRepository(db);
    const cmdRepo = new ControllerCommandRepository(db);
    junctionRepo.create({ id: 'j-1', name: 'J1', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, new Date('2026-01-01T00:00:00.000Z'));

    const service1 = new ControllerService(junctionRepo, cmdRepo, auditRepo, new SimulatedControllerAdapter(), new JunctionLock(), new FakeTimer());
    await service1.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-idem' }, new Date('2026-01-01T00:00:01.000Z'));

    const timer2 = new FakeTimer();
    const service2 = new ControllerService(junctionRepo, cmdRepo, auditRepo, new SimulatedControllerAdapter(), new JunctionLock(), timer2);
    const first = await service2.recoverPendingCommands(new Date('2026-01-01T00:00:03.000Z'));
    const second = await service2.recoverPendingCommands(new Date('2026-01-01T00:00:03.500Z'));

    expect(first.rearmed).toHaveLength(1);
    expect(second.rearmed).toHaveLength(0); // already scheduled; no duplicate timer
    expect(timer2.scheduled).toHaveLength(1);
    expect(cmdRepo.findById('cmd-idem')!.status).toBe('PENDING');
    expect(junctionRepo.findById('j-1')!.controllerStatus).toBe('DEGRADED');
    expect(junctionRepo.findById('j-1')!.actualState).toBe('GREEN');

    await timer2.runNext();
    expect(cmdRepo.findById('cmd-idem')!.status).toBe('TIMED_OUT');
    expect(junctionRepo.findById('j-1')!.actualState).toBe('GREEN');

    const third = await service2.recoverPendingCommands(new Date('2026-01-01T00:00:10.000Z'));
    expect(third.totalPending).toBe(0);
    expect(third.expiredCommandIds).toEqual([]);
    expect(junctionRepo.findById('j-1')!.controllerStatus).toBe('DEGRADED');
  });

  it('does not overwrite a concurrent valid ACK with recovery degradation', async () => {
    const db = openDatabase({ filename: ':memory:' });
    const junctionRepo = new JunctionRepository(db);
    const auditRepo = new AuditLogRepository(db);
    const cmdRepo = new ControllerCommandRepository(db);
    junctionRepo.create({ id: 'j-1', name: 'J1', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, new Date('2026-01-01T00:00:00.000Z'));

    const service = new ControllerService(junctionRepo, cmdRepo, auditRepo, new SimulatedControllerAdapter(), new JunctionLock(), new FakeTimer());
    await service.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-race' }, new Date('2026-01-01T00:00:01.000Z'));

    await Promise.all([
      service.recoverPendingCommands(new Date('2026-01-01T00:00:02.000Z')),
      service.processAcknowledgement({ junctionId: 'j-1', commandId: 'cmd-race', outcome: 'ACK', reportedPhase: 'YELLOW' }, new Date('2026-01-01T00:00:02.000Z')),
    ]);

    const junction = junctionRepo.findById('j-1')!;
    expect(junction.actualState).toBe('YELLOW');
    expect(junction.controllerStatus).toBe('ONLINE');
    expect(cmdRepo.findById('cmd-race')!.status).toBe('ACKED');
    expect(cmdRepo.listPendingByJunction('j-1')).toHaveLength(0);
  });

  it('recovers commands independently across junctions', async () => {
    const db = openDatabase({ filename: ':memory:' });
    const junctionRepo = new JunctionRepository(db);
    const auditRepo = new AuditLogRepository(db);
    const cmdRepo = new ControllerCommandRepository(db);
    const now = new Date('2026-01-01T00:00:00.000Z');
    for (const id of ['j-1', 'j-2']) {
      junctionRepo.create({ id, name: id, mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, now);
    }

    const service1 = new ControllerService(junctionRepo, cmdRepo, auditRepo, new SimulatedControllerAdapter(), new JunctionLock(), new FakeTimer());
    await service1.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-old' }, new Date('2026-01-01T00:00:01.000Z'));
    await service1.issuePhaseCommand({ junctionId: 'j-2', requestedPhase: 'YELLOW', requestedDirection: 'SOUTH', commandId: 'cmd-new' }, new Date('2026-01-01T00:00:04.000Z'));

    const timer2 = new FakeTimer();
    const service2 = new ControllerService(junctionRepo, cmdRepo, auditRepo, new SimulatedControllerAdapter(), new JunctionLock(), timer2);
    const report = await service2.recoverPendingCommands(new Date('2026-01-01T00:00:07.000Z'));

    expect(report.expiredCommandIds).toEqual(['cmd-old']);
    expect(report.rearmed).toEqual([{ commandId: 'cmd-new', junctionId: 'j-2', remainingMs: 2000 }]);
    expect(cmdRepo.findById('cmd-old')!.status).toBe('TIMED_OUT');
    expect(cmdRepo.findById('cmd-new')!.status).toBe('PENDING');
    expect(junctionRepo.findById('j-1')!.controllerStatus).toBe('DEGRADED');
    expect(junctionRepo.findById('j-1')!.actualState).toBe('GREEN');
    expect(junctionRepo.findById('j-2')!.controllerStatus).toBe('DEGRADED');
    expect(junctionRepo.findById('j-2')!.actualState).toBe('GREEN');
  });

  it('emergency scheduling is blocked when controller is offline', async () => {
    const db = openDatabase({ filename: ':memory:' });
    const junctionRepo = new JunctionRepository(db);
    const auditRepo = new AuditLogRepository(db);
    const schedulerRepo = new SchedulerRepository(db);
    const telemetryRepo = new TelemetryRepository(db);
    const telemetry = new TelemetryService(telemetryRepo, junctionRepo, auditRepo);
    const scheduler = new JunctionSchedulerService(junctionRepo, schedulerRepo, auditRepo, new JunctionLock());

    junctionRepo.create({ id: 'j-1', name: 'J1', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'OFFLINE' }, new Date('2026-01-01T00:00:00.000Z'));
    schedulerRepo.saveState({ junctionId: 'j-1', activeDirection: 'NORTH', requestedDirection: 'NORTH', emergencyMode: false, emergencyDirection: null, lastDecisionAt: null, lastDecisionReason: null, updatedAt: '2026-01-01T00:00:00.000Z' });

    telemetry.processEvent({ event_id: 'em1', junction_id: 'j-1', vehicle_id: 'amb-1', vehicle_type: 'EMERGENCY', direction: 'SOUTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:01.000Z' });
    const outcome = await scheduler.handleTelemetryAccepted({ junctionId: 'j-1', reason: 'EMERGENCY_ARRIVED', eventId: 'em1', vehicleId: 'amb-1', direction: 'SOUTH', vehicleType: 'EMERGENCY' }, new Date('2026-01-01T00:00:01.000Z'));

    expect(outcome.message).toMatch(/controller status is OFFLINE/);
    const j = junctionRepo.findById('j-1')!;
    expect(j.actualState).toBe('GREEN'); // unchanged
    expect(j.controllerStatus).toBe('OFFLINE');
  });
});
