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

class FakeTimer implements Timer { scheduled: Array<{fn: () => void|Promise<void>; delayMs:number}> = []; schedule(fn: () => void|Promise<void>, delayMs:number){ this.scheduled.push({fn,delayMs}); return 0; } }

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
