import { describe, expect, it } from 'vitest';
import { openDatabase } from '../infrastructure/database/sqlite.js';
import { JunctionRepository } from '../infrastructure/repositories/junction.repository.js';
import { AuditLogRepository } from '../infrastructure/repositories/audit-log.repository.js';
import { TelemetryRepository } from '../infrastructure/repositories/telemetry.repository.js';
import { SchedulerRepository } from '../infrastructure/repositories/scheduler.repository.js';
import { ControllerCommandRepository } from '../infrastructure/repositories/controller-command.repository.js';
import { TelemetryService } from '../application/services/telemetry.service.js';
import { JunctionSchedulerService } from '../application/services/junction-scheduler.service.js';
import { OperatorControlService } from '../application/services/operator-control.service.js';
import { OperatorRepository } from '../infrastructure/repositories/operator.repository.js';
import { JunctionLock } from '../application/services/junction-lock.js';

function setup() {
  const db = openDatabase({ filename: ':memory:' });
  const junctionRepo = new JunctionRepository(db);
  const auditRepo = new AuditLogRepository(db);
  const telemetryRepo = new TelemetryRepository(db);
  const schedulerRepo = new SchedulerRepository(db);
  const cmdRepo = new ControllerCommandRepository(db);
  const operatorRepo = new OperatorRepository(db);
  const lock = new JunctionLock();
  const telemetry = new TelemetryService(telemetryRepo, junctionRepo, auditRepo);
  const scheduler = new JunctionSchedulerService(junctionRepo, schedulerRepo, auditRepo, lock);
  const operator = new OperatorControlService(junctionRepo, auditRepo, operatorRepo, cmdRepo, schedulerRepo, lock);
  const now = new Date('2026-01-01T00:00:00.000Z');
  for (const id of ['j-1', 'j-2', 'j-3', 'j-4']) {
    junctionRepo.create({ id, name: id.toUpperCase(), mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, now);
    schedulerRepo.saveState({ junctionId: id, activeDirection: 'NORTH', requestedDirection: 'NORTH', emergencyMode: false, emergencyDirection: null, lastDecisionAt: null, lastDecisionReason: null, updatedAt: now.toISOString() });
  }
  // make j-3 degraded
  junctionRepo.updateControllerStatus('j-3', 'OFFLINE', now.toISOString());
  return { db, telemetry, junctionRepo, scheduler, operator, auditRepo };
}

describe('Multi-junction isolation', () => {
  it('queues and states are independent across four junctions', async () => {
    const { telemetry, junctionRepo, operator } = setup();
    // concurrent arrivals on different junctions
    await Promise.all([
      Promise.resolve().then(() => telemetry.processEvent({ event_id: 'a1', junction_id: 'j-1', vehicle_id: 'v1', vehicle_type: 'TRUCK', direction: 'NORTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:01.000Z' })),
      Promise.resolve().then(() => telemetry.processEvent({ event_id: 'a2', junction_id: 'j-2', vehicle_id: 'v2', vehicle_type: 'EMERGENCY', direction: 'SOUTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:01.000Z' })),
      Promise.resolve().then(() => telemetry.processEvent({ event_id: 'a3', junction_id: 'j-4', vehicle_id: 'v3', vehicle_type: 'FORKLIFT', direction: 'EAST', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:01.000Z' })),
    ]);

    expect(telemetry.getJunctionQueues('j-1').totalVehicles).toBe(1);
    expect(telemetry.getJunctionQueues('j-2').totalVehicles).toBe(1);
    expect(telemetry.getJunctionQueues('j-3').totalVehicles).toBe(0);
    expect(telemetry.getJunctionQueues('j-4').totalVehicles).toBe(1);

    // manual mode on j-1 does not affect j-2
    await operator.requestManualGreen({ junctionId: 'j-1', direction: 'WEST', operatorId: 'op1', reason: 'test', durationSeconds: 120, requestId: 'r1' }, new Date('2026-01-01T00:00:02.000Z'));
    expect(junctionRepo.findById('j-1')!.mode).toBe('MANUAL');
    expect(junctionRepo.findById('j-2')!.mode).toBe('AUTO');

    // j-3 offline should reject manual, but j-4 remains operable
    await expect(operator.requestManualGreen({ junctionId: 'j-3', direction: 'NORTH', operatorId: 'op1', reason: 'x', durationSeconds: 120, requestId: 'r3' }, new Date('2026-01-01T00:00:02.000Z'))).rejects.toThrow();
    await operator.requestManualGreen({ junctionId: 'j-4', direction: 'EAST', operatorId: 'op1', reason: 'ok', durationSeconds: 120, requestId: 'r4' }, new Date('2026-01-01T00:00:02.000Z'));
    expect(junctionRepo.findById('j-4')!.mode).toBe('MANUAL');
  });

  it('audit entries retain correct junction IDs', async () => {
    const { telemetry, auditRepo } = setup();
    telemetry.processEvent({ event_id: 'a1', junction_id: 'j-1', vehicle_id: 'v1', vehicle_type: 'TRUCK', direction: 'NORTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:01.000Z' });
    telemetry.processEvent({ event_id: 'a2', junction_id: 'j-2', vehicle_id: 'v2', vehicle_type: 'TRUCK', direction: 'SOUTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:01.000Z' });
    const j1 = auditRepo.listForJunction('j-1');
    const j2 = auditRepo.listForJunction('j-2');
    expect(j1.length).toBeGreaterThan(0);
    expect(j2.length).toBeGreaterThan(0);
    expect(j1.every((l) => l.junctionId === 'j-1')).toBe(true);
    expect(j2.every((l) => l.junctionId === 'j-2')).toBe(true);
  });
});
