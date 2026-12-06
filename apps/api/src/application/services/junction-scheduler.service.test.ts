import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../infrastructure/database/sqlite.js';
import { AuditLogRepository } from '../../infrastructure/repositories/audit-log.repository.js';
import { JunctionRepository } from '../../infrastructure/repositories/junction.repository.js';
import { SchedulerRepository } from '../../infrastructure/repositories/scheduler.repository.js';
import { TelemetryRepository } from '../../infrastructure/repositories/telemetry.repository.js';
import { JunctionLock } from './junction-lock.js';
import { JunctionSchedulerService } from './junction-scheduler.service.js';
import { TelemetryService } from './telemetry.service.js';

const tempDirs: string[] = [];
function makeTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftbi-sched-'));
  tempDirs.push(dir);
  return path.join(dir, 'test.db');
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(dbPath = ':memory:') {
  const db = openDatabase({ filename: dbPath });
  const junctionRepo = new JunctionRepository(db);
  const auditRepo = new AuditLogRepository(db);
  const telemetryRepo = new TelemetryRepository(db);
  const schedulerRepo = new SchedulerRepository(db);
  const lock = new JunctionLock();
  const telemetry = new TelemetryService(telemetryRepo, junctionRepo, auditRepo);
  const scheduler = new JunctionSchedulerService(junctionRepo, schedulerRepo, auditRepo, lock);

  junctionRepo.create({
    id: 'j-1',
    name: 'Junction 1',
    mode: 'AUTO',
    desiredState: 'GREEN',
    actualState: 'GREEN',
    controllerStatus: 'ONLINE',
  }, new Date('2026-01-01T00:00:00.000Z'));

  return { db, junctionRepo, auditRepo, telemetryRepo, schedulerRepo, telemetry, scheduler, lock };
}

async function arrive(telemetry: TelemetryService, scheduler: JunctionSchedulerService, args: { eventId: string; junctionId?: string; vehicleId: string; vehicleType: 'EMERGENCY'|'TRUCK'|'FORKLIFT'|'EMPLOYEE_VEHICLE'; direction: 'NORTH'|'SOUTH'|'EAST'|'WEST'; seq: number; ts: string; }) {
  const result = telemetry.processEvent({
    event_id: args.eventId,
    junction_id: args.junctionId ?? 'j-1',
    vehicle_id: args.vehicleId,
    vehicle_type: args.vehicleType,
    direction: args.direction,
    sequence_no: args.seq,
    event_type: 'VEHICLE_ARRIVED',
    timestamp: args.ts,
  });
  const isEmergency = args.vehicleType === 'EMERGENCY';
  const sched = result.duplicate ? null : await scheduler.handleTelemetryAccepted({
    junctionId: args.junctionId ?? 'j-1',
    reason: isEmergency ? 'EMERGENCY_ARRIVED' : 'VEHICLE_ARRIVED',
    eventId: args.eventId,
    vehicleId: args.vehicleId,
    direction: args.direction,
    vehicleType: args.vehicleType,
  }, new Date(args.ts));
  return { result, sched };
}

describe('JunctionSchedulerService emergency/preemption', () => {
  it('emergency arrival triggers preemption intent and transitions GREEN -> YELLOW first', async () => {
    const { db, junctionRepo, telemetry, scheduler } = setup();

    // Simulate NORTH already active green (stable).
    const srepo = new SchedulerRepository(db);
    srepo.saveState({ junctionId: 'j-1', activeDirection: 'NORTH', requestedDirection: 'NORTH', emergencyMode: false, emergencyDirection: null, lastDecisionAt: '2026-01-01T00:00:10.000Z', lastDecisionReason: 'HIGHEST_SCORE', updatedAt: '2026-01-01T00:00:10.000Z' });

    // Existing non-emergency traffic is queued on NORTH (already served).
    await arrive(telemetry, scheduler, { eventId: 'e-n1', vehicleId: 'truck-n', vehicleType: 'TRUCK', direction: 'NORTH', seq: 1, ts: '2026-01-01T00:00:10.000Z' });

    const { sched } = await arrive(telemetry, scheduler, { eventId: 'e-em1', vehicleId: 'amb-1', vehicleType: 'EMERGENCY', direction: 'SOUTH', seq: 1, ts: '2026-01-01T00:00:20.000Z' });

    expect(sched?.message).toMatch(/GREEN transitioned to YELLOW/);
    const j = junctionRepo.findById('j-1')!;
    expect(j.actualState).toBe('YELLOW');
    expect(j.desiredState).toBe('YELLOW');
    expect(j.transitionDeadlineAt).toBe('2026-01-01T00:00:25.000Z'); // +5s

    const state = srepo.getState('j-1')!;
    expect(state.emergencyMode).toBe(true);
    expect(state.emergencyDirection).toBe('SOUTH');
    expect(state.requestedDirection).toBe('SOUTH');

    db.close();
  });

  it('YELLOW and ALL_RED cannot be skipped; emergency GREEN not activated before ALL_RED deadline', async () => {
    const { db, junctionRepo, telemetry, scheduler } = setup();
    const srepo = new SchedulerRepository(db);
    srepo.ensureState('j-1', '2026-01-01T00:00:00.000Z');
    srepo.saveState({ junctionId: 'j-1', activeDirection: 'NORTH', requestedDirection: 'NORTH', emergencyMode: false, emergencyDirection: null, lastDecisionAt: '2026-01-01T00:00:00.000Z', lastDecisionReason: 'HIGHEST_SCORE', updatedAt: '2026-01-01T00:00:00.000Z' });

    await arrive(telemetry, scheduler, { eventId: 'e-em1', vehicleId: 'amb-1', vehicleType: 'EMERGENCY', direction: 'SOUTH', seq: 1, ts: '2026-01-01T00:00:00.000Z' });

    // Before YELLOW deadline: cannot advance
    const tooEarly = await scheduler.advanceAndReschedule('j-1', new Date('2026-01-01T00:00:04.999Z'));
    expect(tooEarly.message).toMatch(/deadline not reached/i);
    expect(junctionRepo.findById('j-1')!.actualState).toBe('YELLOW');

    // At YELLOW deadline: advances to ALL_RED (not GREEN)
    const atYellow = await scheduler.advanceAndReschedule('j-1', new Date('2026-01-01T00:00:05.000Z'));
    expect(junctionRepo.findById('j-1')!.actualState).toBe('ALL_RED');
    expect(junctionRepo.findById('j-1')!.desiredState).toBe('ALL_RED');
    expect(junctionRepo.findById('j-1')!.transitionDeadlineAt).toBe('2026-01-01T00:00:07.000Z');

    // Before ALL_RED deadline: cannot advance to GREEN
    const beforeAllRed = await scheduler.advanceAndReschedule('j-1', new Date('2026-01-01T00:00:06.999Z'));
    expect(beforeAllRed.message).toMatch(/deadline not reached/i);
    expect(junctionRepo.findById('j-1')!.actualState).toBe('ALL_RED');

    // At ALL_RED deadline: GREEN granted to emergency direction
    const atAllRed = await scheduler.advanceAndReschedule('j-1', new Date('2026-01-01T00:00:07.000Z'));
    const j = junctionRepo.findById('j-1')!;
    expect(j.actualState).toBe('GREEN');
    expect(j.desiredState).toBe('GREEN');
    const state = srepo.getState('j-1')!;
    expect(state.activeDirection).toBe('SOUTH');
    expect(atAllRed.message).toMatch(/GREEN|Selected/i);

    db.close();
  });

  it('duplicate emergency events do not trigger duplicate preemption transition', async () => {
    const { db, junctionRepo, telemetry, scheduler, auditRepo } = setup();
    const srepo = new SchedulerRepository(db);
    srepo.ensureState('j-1', '2026-01-01T00:00:00.000Z');
    srepo.saveState({ junctionId: 'j-1', activeDirection: 'NORTH', requestedDirection: 'NORTH', emergencyMode: false, emergencyDirection: null, lastDecisionAt: '2026-01-01T00:00:00.000Z', lastDecisionReason: 'HIGHEST_SCORE', updatedAt: '2026-01-01T00:00:00.000Z' });

    await arrive(telemetry, scheduler, { eventId: 'e-em1', vehicleId: 'amb-1', vehicleType: 'EMERGENCY', direction: 'SOUTH', seq: 1, ts: '2026-01-01T00:00:00.000Z' });
    // same emergency event id again (duplicate telemetry) - scheduler should not be called by route, but also safe
    const dup = telemetry.processEvent({ event_id: 'e-em1', junction_id: 'j-1', vehicle_id: 'amb-1', vehicle_type: 'EMERGENCY', direction: 'SOUTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:00.000Z' });
    expect(dup.duplicate).toBe(true);

    const j = junctionRepo.findById('j-1')!;
    expect(j.actualState).toBe('YELLOW'); // only one transition
    const transitionAudits = auditRepo.listForJunction('j-1').filter((l) => l.eventType === 'SIGNAL_TRANSITION_REQUESTED');
    expect(transitionAudits).toHaveLength(1);

    db.close();
  });

  it('concurrent emergency and normal scheduler requests remain safe (serialized)', async () => {
    const { db, junctionRepo, telemetry, scheduler, auditRepo } = setup();
    const srepo = new SchedulerRepository(db);
    srepo.ensureState('j-1', '2026-01-01T00:00:00.000Z');
    srepo.saveState({ junctionId: 'j-1', activeDirection: 'NORTH', requestedDirection: 'NORTH', emergencyMode: false, emergencyDirection: null, lastDecisionAt: '2026-01-01T00:00:00.000Z', lastDecisionReason: 'HIGHEST_SCORE', updatedAt: '2026-01-01T00:00:00.000Z' });

    // Seed queue entries
    telemetry.processEvent({ event_id: 'n1', junction_id: 'j-1', vehicle_id: 'truck-n', vehicle_type: 'TRUCK', direction: 'NORTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:01.000Z' });
    telemetry.processEvent({ event_id: 'em1', junction_id: 'j-1', vehicle_id: 'amb-s', vehicle_type: 'EMERGENCY', direction: 'SOUTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:02.000Z' });

    await Promise.all([
      scheduler.handleTelemetryAccepted({ junctionId: 'j-1', reason: 'VEHICLE_ARRIVED', eventId: 'n1', vehicleId: 'truck-n', direction: 'NORTH', vehicleType: 'TRUCK' }, new Date('2026-01-01T00:00:01.000Z')),
      scheduler.handleTelemetryAccepted({ junctionId: 'j-1', reason: 'EMERGENCY_ARRIVED', eventId: 'em1', vehicleId: 'amb-s', direction: 'SOUTH', vehicleType: 'EMERGENCY' }, new Date('2026-01-01T00:00:02.000Z')),
    ]);

    const j = junctionRepo.findById('j-1')!;
    // Must be in a valid state, no corruption.
    expect(['GREEN', 'YELLOW', 'ALL_RED']).toContain(j.actualState);
    expect(['GREEN', 'YELLOW', 'ALL_RED']).toContain(j.desiredState);
    // No conflicting GREEN possible in this single-phase model; assert transition is valid.
    const audits = auditRepo.listForJunction('j-1').filter((l: { eventType: string }) => l.eventType === 'SIGNAL_TRANSITION_REQUESTED');
    // At least one transition request should have been applied; no corruption.
    expect(audits.length).toBeGreaterThanOrEqual(1);
    expect(audits.length).toBeLessThanOrEqual(2);

    db.close();
  });

  it('junction isolation: scheduling one junction does not affect another', async () => {
    const { db, junctionRepo, telemetry, scheduler } = setup();
    // create second junction
    junctionRepo.create({ id: 'j-2', name: 'Junction 2', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, new Date('2026-01-01T00:00:00.000Z'));
    const srepo = new SchedulerRepository(db);
    srepo.ensureState('j-2', '2026-01-01T00:00:00.000Z');
    srepo.saveState({ junctionId: 'j-2', activeDirection: 'EAST', requestedDirection: 'EAST', emergencyMode: false, emergencyDirection: null, lastDecisionAt: '2026-01-01T00:00:00.000Z', lastDecisionReason: 'HIGHEST_SCORE', updatedAt: '2026-01-01T00:00:00.000Z' });
    srepo.ensureState('j-1', '2026-01-01T00:00:00.000Z');
    srepo.saveState({ junctionId: 'j-1', activeDirection: 'NORTH', requestedDirection: 'NORTH', emergencyMode: false, emergencyDirection: null, lastDecisionAt: '2026-01-01T00:00:00.000Z', lastDecisionReason: 'HIGHEST_SCORE', updatedAt: '2026-01-01T00:00:00.000Z' });

    // Emergency on j-1 only
    telemetry.processEvent({ event_id: 'em-j1', junction_id: 'j-1', vehicle_id: 'amb-1', vehicle_type: 'EMERGENCY', direction: 'SOUTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:10.000Z' });
    await scheduler.handleTelemetryAccepted({ junctionId: 'j-1', reason: 'EMERGENCY_ARRIVED', eventId: 'em-j1', vehicleId: 'amb-1', direction: 'SOUTH', vehicleType: 'EMERGENCY' }, new Date('2026-01-01T00:00:10.000Z'));

    const j1 = junctionRepo.findById('j-1')!;
    const j2 = junctionRepo.findById('j-2')!;
    expect(j1.actualState).toBe('YELLOW'); // preemption started
    expect(j2.actualState).toBe('GREEN');  // untouched
    expect(j2.desiredState).toBe('GREEN');

    db.close();
  });
});
