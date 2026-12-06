import { describe, expect, it } from 'vitest';
import { openDatabase } from '../infrastructure/database/sqlite.js';
import { JunctionRepository } from '../infrastructure/repositories/junction.repository.js';
import { AuditLogRepository } from '../infrastructure/repositories/audit-log.repository.js';
import { TelemetryRepository } from '../infrastructure/repositories/telemetry.repository.js';
import { SchedulerRepository } from '../infrastructure/repositories/scheduler.repository.js';
import { TelemetryService } from '../application/services/telemetry.service.js';
import { JunctionSchedulerService } from '../application/services/junction-scheduler.service.js';
import { JunctionLock } from '../application/services/junction-lock.js';

function setup() {
  const db = openDatabase({ filename: ':memory:' });
  const junctionRepo = new JunctionRepository(db);
  const auditRepo = new AuditLogRepository(db);
  const telemetryRepo = new TelemetryRepository(db);
  const schedulerRepo = new SchedulerRepository(db);
  const telemetry = new TelemetryService(telemetryRepo, junctionRepo, auditRepo);
  const scheduler = new JunctionSchedulerService(junctionRepo, schedulerRepo, auditRepo, new JunctionLock());
  const now = new Date('2026-01-01T00:00:00.000Z');
  junctionRepo.create({ id: 'j-1', name: 'J1', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, now);
  schedulerRepo.saveState({ junctionId: 'j-1', activeDirection: 'NORTH', requestedDirection: 'NORTH', emergencyMode: false, emergencyDirection: null, lastDecisionAt: null, lastDecisionReason: null, updatedAt: now.toISOString() });
  return { db, telemetry, junctionRepo, scheduler, schedulerRepo };
}

describe('Concurrency stress (deterministic)', () => {
  it('100 concurrent unique arrivals result in correct queue count (no duplicates/loss)', async () => {
    const { telemetry } = setup();
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => Promise.resolve().then(() => telemetry.processEvent({
      event_id: `evt-${i}`,
      junction_id: 'j-1',
      vehicle_id: `veh-${i}`,
      vehicle_type: i % 4 === 0 ? 'EMERGENCY' : i % 3 === 0 ? 'TRUCK' : i % 2 === 0 ? 'FORKLIFT' : 'EMPLOYEE_VEHICLE',
      direction: (['NORTH', 'SOUTH', 'EAST', 'WEST'] as const)[i % 4],
      sequence_no: 1,
      event_type: 'VEHICLE_ARRIVED',
      timestamp: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
    }))));
    const accepted = results.filter((r) => r.status === 'accepted' && !r.duplicate).length;
    expect(accepted).toBe(100);
    const q = telemetry.getJunctionQueues('j-1');
    expect(q.totalVehicles).toBe(100);
    expect(q.directions.NORTH.count + q.directions.SOUTH.count + q.directions.EAST.count + q.directions.WEST.count).toBe(100);
  });

  it('concurrent duplicate event IDs do not double-apply queue', async () => {
    const { telemetry } = setup();
    const results = await Promise.all(Array.from({ length: 20 }, () => Promise.resolve().then(() => telemetry.processEvent({
      event_id: 'same-event',
      junction_id: 'j-1',
      vehicle_id: 'veh-1',
      vehicle_type: 'TRUCK',
      direction: 'NORTH',
      sequence_no: 1,
      event_type: 'VEHICLE_ARRIVED',
      timestamp: '2026-01-01T00:00:01.000Z',
    }))));

    const accepted = results.filter((r) => !r.duplicate).length;
    const duplicates = results.filter((r) => r.duplicate).length;
    expect(accepted).toBe(1);
    expect(duplicates).toBe(19);
    expect(telemetry.getJunctionQueues('j-1').totalVehicles).toBe(1);
  });

  it('concurrent clearances never make queue negative', async () => {
    const { telemetry } = setup();
    telemetry.processEvent({ event_id: 'a1', junction_id: 'j-1', vehicle_id: 'v1', vehicle_type: 'TRUCK', direction: 'NORTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:01.000Z' });
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => Promise.resolve().then(() => telemetry.processEvent({
      event_id: `clear-${i}`,
      junction_id: 'j-1',
      vehicle_id: 'v1',
      vehicle_type: 'TRUCK',
      direction: 'NORTH',
      sequence_no: 2,
      event_type: 'VEHICLE_CLEARED',
      timestamp: '2026-01-01T00:00:02.000Z',
    }))));
    const fulfilled = results.filter((r) => r.status === 'fulfilled').length;
    const rejected = results.filter((r) => r.status === 'rejected').length;
    expect(fulfilled).toBe(1);
    expect(rejected).toBe(19);
    expect(telemetry.getJunctionQueues('j-1').totalVehicles).toBe(0);
  });

  it('concurrent mixed emergency/truck/forklift/employee arrivals keep deterministic scheduler decision', async () => {
    const { telemetry, scheduler } = setup();
    const inputs = [
      { event_id: 'e1', vehicle_id: 'amb', vehicle_type: 'EMERGENCY' as const, direction: 'SOUTH' as const },
      { event_id: 't1', vehicle_id: 'truck', vehicle_type: 'TRUCK' as const, direction: 'NORTH' as const },
      { event_id: 'f1', vehicle_id: 'fork', vehicle_type: 'FORKLIFT' as const, direction: 'EAST' as const },
      { event_id: 'p1', vehicle_id: 'car', vehicle_type: 'EMPLOYEE_VEHICLE' as const, direction: 'WEST' as const },
    ];
    await Promise.all(inputs.map((v, i) => Promise.resolve().then(() => telemetry.processEvent({
      event_id: v.event_id, junction_id: 'j-1', vehicle_id: v.vehicle_id, vehicle_type: v.vehicle_type, direction: v.direction, sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: `2026-01-01T00:00:0${i}.000Z`,
    }))));
    const decision = scheduler.evaluate('j-1', new Date('2026-01-01T00:00:10.000Z'));
    expect(decision.selectedDirection).toBe('SOUTH');
    expect(decision.reason).toBe('EMERGENCY_PREEMPTION');
  });
});
