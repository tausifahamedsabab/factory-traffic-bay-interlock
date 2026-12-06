import { describe, expect, it } from 'vitest';
import { openDatabase } from '../infrastructure/database/sqlite.js';
import { JunctionRepository } from '../infrastructure/repositories/junction.repository.js';
import { AuditLogRepository } from '../infrastructure/repositories/audit-log.repository.js';
import { TelemetryRepository } from '../infrastructure/repositories/telemetry.repository.js';
import { SchedulerRepository } from '../infrastructure/repositories/scheduler.repository.js';
import { ControllerCommandRepository } from '../infrastructure/repositories/controller-command.repository.js';
import { TelemetryService } from '../application/services/telemetry.service.js';
import { JunctionSchedulerService } from '../application/services/junction-scheduler.service.js';
import { JunctionLock } from '../application/services/junction-lock.js';
import { assertNoConflictingGreenSignals } from '../domain/safety/safety-invariants.js';
import { requestSignalPhaseChange } from '../domain/state-machine/junction-transition.js';

function setup() {
  const db = openDatabase({ filename: ':memory:' });
  const junctionRepo = new JunctionRepository(db);
  const auditRepo = new AuditLogRepository(db);
  const telemetryRepo = new TelemetryRepository(db);
  const schedulerRepo = new SchedulerRepository(db);
  const cmdRepo = new ControllerCommandRepository(db);
  const lock = new JunctionLock();
  const telemetry = new TelemetryService(telemetryRepo, junctionRepo, auditRepo);
  const scheduler = new JunctionSchedulerService(junctionRepo, schedulerRepo, auditRepo, lock);
  const now = new Date('2026-01-01T00:00:00.000Z');
  junctionRepo.create({ id: 'j-1', name: 'J1', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, now);
  schedulerRepo.saveState({ junctionId: 'j-1', activeDirection: 'NORTH', requestedDirection: 'NORTH', emergencyMode: false, emergencyDirection: null, lastDecisionAt: null, lastDecisionReason: null, updatedAt: now.toISOString() });
  return { db, junctionRepo, auditRepo, telemetryRepo, schedulerRepo, cmdRepo, telemetry, scheduler };
}

describe('Safety invariants suite', () => {
  it('conflicting greens are rejected by invariant (actual model: cross-axis conflicts)', () => {
    // Domain model allows same-axis parallel (N/S together, E/W together) and forbids cross-axis conflicts.
    expect(() => assertNoConflictingGreenSignals({ NORTH: 'GREEN', SOUTH: 'GREEN', EAST: 'ALL_RED', WEST: 'ALL_RED' })).not.toThrow();
    expect(() => assertNoConflictingGreenSignals({ NORTH: 'ALL_RED', SOUTH: 'ALL_RED', EAST: 'GREEN', WEST: 'GREEN' })).not.toThrow();
    expect(() => assertNoConflictingGreenSignals({ NORTH: 'GREEN', SOUTH: 'ALL_RED', EAST: 'GREEN', WEST: 'ALL_RED' })).toThrow();
    expect(() => assertNoConflictingGreenSignals({ NORTH: 'GREEN', SOUTH: 'ALL_RED', EAST: 'ALL_RED', WEST: 'GREEN' })).toThrow();
    expect(() => assertNoConflictingGreenSignals({ NORTH: 'ALL_RED', SOUTH: 'GREEN', EAST: 'GREEN', WEST: 'ALL_RED' })).toThrow();
    expect(() => assertNoConflictingGreenSignals({ NORTH: 'ALL_RED', SOUTH: 'GREEN', EAST: 'ALL_RED', WEST: 'GREEN' })).toThrow();
  });

  it('GREEN change requires GREEN->YELLOW->ALL_RED->GREEN and respects deadlines', () => {
    const j = { id: 'j', name: 'J', mode: 'AUTO' as const, desiredState: 'GREEN' as const, actualState: 'GREEN' as const, controllerStatus: 'ONLINE' as const, transitionStartedAt: null, transitionDeadlineAt: null, createdAt: '', updatedAt: '' };
    const t1 = requestSignalPhaseChange(j, 'YELLOW', new Date('2026-01-01T00:00:00.000Z'));
    expect(t1.actualState).toBe('YELLOW');
    expect(t1.transitionDeadlineAt).toBe('2026-01-01T00:00:05.000Z');

    // Even when requesting GREEN from YELLOW, engine must step through ALL_RED (never YELLOW->GREEN directly).
    const step = requestSignalPhaseChange({ ...j, actualState: 'YELLOW', desiredState: 'YELLOW', transitionStartedAt: t1.transitionStartedAt, transitionDeadlineAt: t1.transitionDeadlineAt }, 'GREEN', new Date('2026-01-01T00:00:05.000Z'));
    expect(step.actualState).toBe('ALL_RED');
    expect(step.desiredState).toBe('GREEN');
    expect(step.transitionDeadlineAt).toBe('2026-01-01T00:00:07.000Z');

    // Direct GREEN->GREEN request is forbidden by transition engine.
    expect(() => requestSignalPhaseChange(j, 'GREEN', new Date('2026-01-01T00:00:00.000Z'))).toThrow();
  });

  it('queue counts never go negative and duplicate telemetry does not double-apply', async () => {
    const { telemetry } = setup();
    // clear before arrival => rejected
    await expect(async () => telemetry.processEvent({ event_id: 'c1', junction_id: 'j-1', vehicle_id: 'v1', vehicle_type: 'TRUCK', direction: 'NORTH', sequence_no: 1, event_type: 'VEHICLE_CLEARED', timestamp: '2026-01-01T00:00:01.000Z' })).rejects.toThrow();

    const a = telemetry.processEvent({ event_id: 'a1', junction_id: 'j-1', vehicle_id: 'v1', vehicle_type: 'TRUCK', direction: 'NORTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:01.000Z' });
    const dup = telemetry.processEvent({ event_id: 'a1', junction_id: 'j-1', vehicle_id: 'v1', vehicle_type: 'TRUCK', direction: 'NORTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:01.000Z' });
    expect(a.duplicate).toBe(false);
    expect(dup.duplicate).toBe(true);
    const q = telemetry.getJunctionQueues('j-1');
    expect(q.totalVehicles).toBe(1);
    expect(q.directions.NORTH.count).toBe(1);
    expect(q.directions.SOUTH.count).toBe(0);
  });

  it('stale sequence is rejected and does not mutate queue', () => {
    const { telemetry } = setup();
    telemetry.processEvent({ event_id: 'a1', junction_id: 'j-1', vehicle_id: 'v1', vehicle_type: 'TRUCK', direction: 'NORTH', sequence_no: 2, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:01.000Z' });
    expect(() => telemetry.processEvent({ event_id: 'a2', junction_id: 'j-1', vehicle_id: 'v1', vehicle_type: 'TRUCK', direction: 'NORTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:02.000Z' })).toThrow();
    const q = telemetry.getJunctionQueues('j-1');
    expect(q.totalVehicles).toBe(1);
  });

  it('scheduler does not produce conflicting direction decision and uses emergency priority', async () => {
    const { telemetry, scheduler } = setup();
    telemetry.processEvent({ event_id: 't1', junction_id: 'j-1', vehicle_id: 'truck1', vehicle_type: 'TRUCK', direction: 'NORTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:01.000Z' });
    telemetry.processEvent({ event_id: 'e1', junction_id: 'j-1', vehicle_id: 'amb1', vehicle_type: 'EMERGENCY', direction: 'SOUTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:02.000Z' });
    const decision = scheduler.evaluate('j-1', new Date('2026-01-01T00:00:02.000Z'));
    expect(decision.selectedDirection).toBe('SOUTH');
    expect(decision.reason).toBe('EMERGENCY_PREEMPTION');
  });
});
