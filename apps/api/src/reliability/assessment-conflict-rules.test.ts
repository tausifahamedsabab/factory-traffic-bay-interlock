import { describe, expect, it } from 'vitest';
import { openDatabase } from '../infrastructure/database/sqlite.js';
import { JunctionRepository } from '../infrastructure/repositories/junction.repository.js';
import { AuditLogRepository } from '../infrastructure/repositories/audit-log.repository.js';
import { TelemetryRepository } from '../infrastructure/repositories/telemetry.repository.js';
import { SchedulerRepository } from '../infrastructure/repositories/scheduler.repository.js';
import { ControllerCommandRepository } from '../infrastructure/repositories/controller-command.repository.js';
import { OperatorRepository } from '../infrastructure/repositories/operator.repository.js';
import { SimulatedControllerAdapter } from '../infrastructure/controller/controller-adapter.js';
import { JunctionLock } from '../application/services/junction-lock.js';
import { ControllerService, type Timer } from '../application/services/controller.service.js';
import { JunctionService } from '../application/services/junction.service.js';
import { JunctionSchedulerService } from '../application/services/junction-scheduler.service.js';
import { OperatorControlService } from '../application/services/operator-control.service.js';
import { TelemetryService } from '../application/services/telemetry.service.js';
import { DomainError } from '../domain/errors/domain-error.js';

class FakeTimer implements Timer {
  public scheduled: Array<{ fn: () => void | Promise<void>; delayMs: number }> = [];
  schedule(fn: () => void | Promise<void>, delayMs: number) {
    this.scheduled.push({ fn, delayMs });
    return this.scheduled.length - 1;
  }
}

const T0 = new Date('2026-01-01T00:00:00.000Z');

function setup() {
  const db = openDatabase({ filename: ':memory:' });
  const junctionRepo = new JunctionRepository(db);
  const auditRepo = new AuditLogRepository(db);
  const telemetryRepo = new TelemetryRepository(db);
  const schedulerRepo = new SchedulerRepository(db);
  const cmdRepo = new ControllerCommandRepository(db);
  const operatorRepo = new OperatorRepository(db);
  const lock = new JunctionLock();
  const timer = new FakeTimer();
  const controller = new ControllerService(
    junctionRepo,
    cmdRepo,
    auditRepo,
    new SimulatedControllerAdapter(),
    lock,
    timer,
    {
      timeoutMs: 5000,
      getActiveGreenDirection: (junctionId) =>
        schedulerRepo.getState(junctionId)?.activeDirection ?? null,
    },
  );
  const junctionService = new JunctionService(junctionRepo, auditRepo, lock);
  const scheduler = new JunctionSchedulerService(junctionRepo, schedulerRepo, auditRepo, lock);
  const telemetry = new TelemetryService(telemetryRepo, junctionRepo, auditRepo);
  const operator = new OperatorControlService(
    junctionRepo,
    auditRepo,
    operatorRepo,
    cmdRepo,
    schedulerRepo,
    lock,
    {},
    undefined,
    controller,
  );
  return { db, junctionRepo, auditRepo, schedulerRepo, cmdRepo, controller, junctionService, scheduler, telemetry, operator };
}

function seedJunction(
  junctionRepo: JunctionRepository,
  schedulerRepo: SchedulerRepository,
  id: string,
  opts: { actualState?: 'GREEN' | 'YELLOW' | 'ALL_RED'; activeDirection?: 'NORTH' | 'SOUTH' | 'EAST' | 'WEST' | null },
) {
  const actualState = opts.actualState ?? 'GREEN';
  junctionRepo.create(
    { id, name: id, mode: 'AUTO', desiredState: actualState, actualState, controllerStatus: 'ONLINE' },
    T0,
  );
  schedulerRepo.saveState({
    junctionId: id,
    activeDirection: opts.activeDirection ?? null,
    requestedDirection: opts.activeDirection ?? null,
    emergencyMode: false,
    emergencyDirection: null,
    lastDecisionAt: null,
    lastDecisionReason: null,
    updatedAt: T0.toISOString(),
  });
}

describe('assessment conflict rules (NORTH+SOUTH, EAST+WEST never both GREEN)', () => {
  it('rejects a SOUTH GREEN command while NORTH is confirmed GREEN, preserving actual state', async () => {
    const { junctionRepo, schedulerRepo, cmdRepo, controller } = setup();
    seedJunction(junctionRepo, schedulerRepo, 'j-1', { actualState: 'GREEN', activeDirection: 'NORTH' });

    await expect(
      controller.issuePhaseCommand(
        { junctionId: 'j-1', requestedPhase: 'GREEN', requestedDirection: 'SOUTH', commandId: 'cmd-ns' },
        T0,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICTING_GREEN_SIGNAL' });

    const j = junctionRepo.findById('j-1')!;
    expect(j.actualState).toBe('GREEN');
    expect(j.desiredState).toBe('GREEN');
    expect(cmdRepo.findById('cmd-ns')).toBeNull();
    expect(cmdRepo.listPendingByJunction('j-1')).toHaveLength(0);
  });

  it('rejects a WEST GREEN command while EAST is confirmed GREEN, preserving actual state', async () => {
    const { junctionRepo, schedulerRepo, cmdRepo, controller } = setup();
    seedJunction(junctionRepo, schedulerRepo, 'j-1', { actualState: 'GREEN', activeDirection: 'EAST' });

    await expect(
      controller.issuePhaseCommand(
        { junctionId: 'j-1', requestedPhase: 'GREEN', requestedDirection: 'WEST', commandId: 'cmd-ew' },
        T0,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICTING_GREEN_SIGNAL' });

    expect(junctionRepo.findById('j-1')!.actualState).toBe('GREEN');
    expect(cmdRepo.findById('cmd-ew')).toBeNull();
  });

  it('concurrent conflicting GREEN commands are all rejected and cannot bypass the invariant', async () => {
    const { junctionRepo, schedulerRepo, cmdRepo, controller } = setup();
    seedJunction(junctionRepo, schedulerRepo, 'j-1', { actualState: 'GREEN', activeDirection: 'NORTH' });

    const results = await Promise.allSettled([
      controller.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'GREEN', requestedDirection: 'SOUTH', commandId: 'c1' }, T0),
      controller.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'GREEN', requestedDirection: 'SOUTH', commandId: 'c2' }, T0),
      controller.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'GREEN', requestedDirection: 'SOUTH', commandId: 'c3' }, T0),
    ]);

    for (const r of results) {
      expect(r.status).toBe('rejected');
      if (r.status === 'rejected') {
        expect((r.reason as DomainError).code).toBe('CONFLICTING_GREEN_SIGNAL');
      }
    }
    expect(junctionRepo.findById('j-1')!.actualState).toBe('GREEN');
    expect(cmdRepo.listPendingByJunction('j-1')).toHaveLength(0);
  });

  it('rejects an unsafe signal-change (manual-style) GREEN request via JunctionService', async () => {
    const { junctionRepo, schedulerRepo, junctionService } = setup();
    seedJunction(junctionRepo, schedulerRepo, 'j-1', { actualState: 'ALL_RED', activeDirection: null });

    await expect(
      junctionService.requestSignalChange(
        {
          junctionId: 'j-1',
          requestedDesiredState: 'GREEN',
          activeDirection: 'SOUTH',
          conflictingDirections: { NORTH: 'GREEN' },
        },
        T0,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICTING_GREEN_SIGNAL' });

    const j = junctionRepo.findById('j-1')!;
    expect(j.actualState).toBe('ALL_RED');
    expect(j.desiredState).toBe('ALL_RED');
  });

  it('manual GREEN for the conflicting direction steps through YELLOW instead of granting simultaneous GREEN', async () => {
    const { junctionRepo, schedulerRepo, cmdRepo, operator } = setup();
    seedJunction(junctionRepo, schedulerRepo, 'j-1', { actualState: 'GREEN', activeDirection: 'NORTH' });

    const res = await operator.requestManualGreen(
      { junctionId: 'j-1', direction: 'SOUTH', operatorId: 'op1', reason: 'maintenance', durationSeconds: 120, requestId: 'req-manual-south' },
      T0,
    );
    expect(res.status).toBe('accepted');

    const pending = cmdRepo.listPendingByJunction('j-1')!;
    expect(pending).toHaveLength(1);
    expect(pending[0].requestedPhase).toBe('YELLOW');
    const j = junctionRepo.findById('j-1')!;
    expect(j.actualState).toBe('GREEN'); // unchanged until ACK; SOUTH not yet green
    expect(j.desiredState).toBe('YELLOW');
  });

  it('emergency preemption for SOUTH while NORTH is GREEN goes to YELLOW, never directly GREEN', async () => {
    const { junctionRepo, schedulerRepo, telemetry, scheduler } = setup();
    seedJunction(junctionRepo, schedulerRepo, 'j-1', { actualState: 'GREEN', activeDirection: 'NORTH' });

    telemetry.processEvent({
      event_id: 'emg-1',
      junction_id: 'j-1',
      vehicle_id: 'amb-1',
      vehicle_type: 'EMERGENCY',
      direction: 'SOUTH',
      sequence_no: 1,
      event_type: 'VEHICLE_ARRIVED',
      timestamp: T0.toISOString(),
    });

    const outcome = await scheduler.handleTelemetryAccepted(
      { junctionId: 'j-1', reason: 'EMERGENCY_ARRIVED', direction: 'SOUTH' },
      new Date('2026-01-01T00:00:01.000Z'),
    );
    // Scheduler intent selects SOUTH, but no GREEN is granted directly:
    // the only safe first step is the YELLOW clearance phase.
    expect(outcome.transition?.actualState).toBe('YELLOW');
    const j = junctionRepo.findById('j-1')!;
    expect(j.actualState).toBe('YELLOW');
    expect(j.desiredState).toBe('YELLOW');
  });

  it('an ACK that would confirm a conflicting GREEN is rejected and preserves actual state', async () => {
    const { junctionRepo, schedulerRepo, cmdRepo, auditRepo, controller } = setup();
    seedJunction(junctionRepo, schedulerRepo, 'j-1', { actualState: 'ALL_RED', activeDirection: null });

    // Validly issued from ALL_RED (no simultaneous green at issue time).
    await controller.issuePhaseCommand(
      { junctionId: 'j-1', requestedPhase: 'GREEN', requestedDirection: 'SOUTH', commandId: 'cmd-ack-conflict' },
      T0,
    );

    // Simulate a conflicting confirmed green appearing before the ACK lands:
    // actual GREEN serving NORTH, desired still ALL_RED so preservation is observable.
    schedulerRepo.saveState({
      junctionId: 'j-1',
      activeDirection: 'NORTH',
      requestedDirection: 'NORTH',
      emergencyMode: false,
      emergencyDirection: null,
      lastDecisionAt: null,
      lastDecisionReason: null,
      updatedAt: T0.toISOString(),
    });
    junctionRepo.updateState('j-1', {
      desiredState: 'ALL_RED',
      actualState: 'GREEN',
      controllerStatus: 'ONLINE',
      transitionStartedAt: null,
      transitionDeadlineAt: null,
      updatedAt: T0.toISOString(),
    });

    const res = await controller.processAcknowledgement(
      { junctionId: 'j-1', commandId: 'cmd-ack-conflict', outcome: 'ACK', reportedPhase: 'GREEN', reportedDirection: 'SOUTH' },
      new Date('2026-01-01T00:00:01.000Z'),
    );
    expect(res.message).toMatch(/conflicting green/);
    expect(res.command.status).toBe('NACKED');
    expect(res.command.outcome).toBe('CONFLICTING_GREEN_SIGNAL');

    const j = junctionRepo.findById('j-1')!;
    expect(j.actualState).toBe('GREEN');
    expect(j.desiredState).toBe('ALL_RED'); // preserved, not overwritten by unsafe ACK
    expect(j.controllerStatus).toBe('DEGRADED');
    expect(cmdRepo.findById('cmd-ack-conflict')!.status).toBe('NACKED');
    expect(auditRepo.listForJunction('j-1').some((l) => l.eventType === 'CONTROLLER_ACK_REJECTED')).toBe(true);
  });

  it('valid sequential clearance still works: ALL_RED -> GREEN for the conflicting-pair direction after clearance', async () => {
    const { junctionRepo, schedulerRepo, controller } = setup();
    // NORTH was previously served; junction is now ALL_RED (cleared), so SOUTH GREEN is sequential, not simultaneous.
    seedJunction(junctionRepo, schedulerRepo, 'j-1', { actualState: 'ALL_RED', activeDirection: 'NORTH' });

    await controller.issuePhaseCommand(
      { junctionId: 'j-1', requestedPhase: 'GREEN', requestedDirection: 'SOUTH', commandId: 'cmd-clear' },
      T0,
    );
    const acked = await controller.processAcknowledgement(
      { junctionId: 'j-1', commandId: 'cmd-clear', outcome: 'ACK', reportedPhase: 'GREEN', reportedDirection: 'SOUTH' },
      new Date('2026-01-01T00:00:01.000Z'),
    );
    expect(acked.message).toMatch(/ACK processed/);
    const j = junctionRepo.findById('j-1')!;
    expect(j.actualState).toBe('GREEN');
    expect(j.desiredState).toBe('GREEN');
    expect(j.controllerStatus).toBe('ONLINE');
  });

  it('independent junctions remain isolated', async () => {
    const { junctionRepo, schedulerRepo, cmdRepo, controller } = setup();
    seedJunction(junctionRepo, schedulerRepo, 'j-1', { actualState: 'GREEN', activeDirection: 'NORTH' });
    seedJunction(junctionRepo, schedulerRepo, 'j-2', { actualState: 'ALL_RED', activeDirection: 'EAST' });

    await expect(
      controller.issuePhaseCommand(
        { junctionId: 'j-1', requestedPhase: 'GREEN', requestedDirection: 'SOUTH', commandId: 'iso-j1' },
        T0,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICTING_GREEN_SIGNAL' });

    // j-2 is cleared (ALL_RED), so its WEST GREEN is sequential and allowed regardless of j-1.
    const issued = await controller.issuePhaseCommand(
      { junctionId: 'j-2', requestedPhase: 'GREEN', requestedDirection: 'WEST', commandId: 'iso-j2' },
      T0,
    );
    expect(issued.command.status).toBe('PENDING');
    expect(junctionRepo.findById('j-1')!.actualState).toBe('GREEN');
    expect(cmdRepo.listPendingByJunction('j-1')).toHaveLength(0);
    expect(cmdRepo.listPendingByJunction('j-2')).toHaveLength(1);
  });
});
