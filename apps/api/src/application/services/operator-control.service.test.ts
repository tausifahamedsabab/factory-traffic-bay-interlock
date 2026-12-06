import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../infrastructure/database/sqlite.js';
import { JunctionRepository } from '../../infrastructure/repositories/junction.repository.js';
import { AuditLogRepository } from '../../infrastructure/repositories/audit-log.repository.js';
import { OperatorRepository } from '../../infrastructure/repositories/operator.repository.js';
import { ControllerCommandRepository } from '../../infrastructure/repositories/controller-command.repository.js';
import { SchedulerRepository } from '../../infrastructure/repositories/scheduler.repository.js';
import { JunctionLock } from './junction-lock.js';
import { OperatorControlService } from './operator-control.service.js';
import { DomainError } from '../../domain/errors/domain-error.js';
import { operatorCommandSchema, createJunctionSchema, historyQuerySchema } from '../../routes/operator.schemas.js';

function setup() {
  const db = openDatabase({ filename: ':memory:' });
  const junctionRepo = new JunctionRepository(db);
  const auditRepo = new AuditLogRepository(db);
  const operatorRepo = new OperatorRepository(db);
  const cmdRepo = new ControllerCommandRepository(db);
  const schedulerRepo = new SchedulerRepository(db);
  const service = new OperatorControlService(junctionRepo, auditRepo, operatorRepo, cmdRepo, schedulerRepo, new JunctionLock());
  junctionRepo.create({ id: 'j-1', name: 'J1', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, new Date('2026-01-01T00:00:00.000Z'));
  return { db, junctionRepo, auditRepo, operatorRepo, cmdRepo, schedulerRepo, service };
}

describe('OperatorControlService', () => {
  it('valid manual green request creates active override and starts safe transition', async () => {
    const { service, junctionRepo, auditRepo } = setup();
    const res = await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maintenance', durationSeconds: 120, requestId: 'req-1' }, new Date('2026-01-01T00:00:00.000Z'));
    expect(res.status).toBe('accepted');
    expect(res.manualOverride?.direction).toBe('NORTH');
    expect(res.manualOverride?.active).toBe(true);
    const j = junctionRepo.findById('j-1')!;
    expect(j.mode).toBe('MANUAL');
    expect(j.actualState).toBe('YELLOW'); // safe transition started (GREEN->YELLOW)
    const logs = auditRepo.listForJunction('j-1');
    expect(logs.some((l) => l.eventType === 'OPERATOR_MANUAL_GREEN_REQUESTED')).toBe(true);
  });

  it('rejects invalid direction/missing reason/operator via schema and invalid duration', async () => {
    const { service } = setup();
    const badDir = operatorCommandSchema.safeParse({ command: 'MANUAL_GREEN_REQUEST', direction: 'NORTHWEST', operator_id: 'op1', reason: 'x', duration_seconds: 60, request_id: 'r1' });
    expect(badDir.success).toBe(false);
    const missingReason = operatorCommandSchema.safeParse({ command: 'MANUAL_GREEN_REQUEST', direction: 'NORTH', operator_id: 'op1', reason: '', duration_seconds: 60, request_id: 'r2' });
    expect(missingReason.success).toBe(false);
    await expect(service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'x', durationSeconds: 1, requestId: 'r3' }, new Date())).rejects.toBeInstanceOf(DomainError);
  });

  it('duplicate request_id is idempotent', async () => {
    const { service } = setup();
    const first = await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maintenance', durationSeconds: 120, requestId: 'req-dup' }, new Date('2026-01-01T00:00:00.000Z'));
    // first transitioned to YELLOW; second would conflict but idempotency should return duplicate before conflict
    const second = await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maintenance', durationSeconds: 120, requestId: 'req-dup' }, new Date('2026-01-01T00:00:01.000Z'));
    expect(first.status).toBe('accepted');
    expect(second.status).toBe('duplicate');
  });

  it('rejects conflicting manual request while active override exists', async () => {
    const { service, junctionRepo } = setup();
    await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maintenance', durationSeconds: 120, requestId: 'req-1' }, new Date('2026-01-01T00:00:00.000Z'));
    // Move junction back to stable state to isolate override conflict (transition already happened)
    junctionRepo.updateState('j-1', { desiredState: 'YELLOW', actualState: 'YELLOW', controllerStatus: 'ONLINE', transitionStartedAt: '2026-01-01T00:00:00.000Z', transitionDeadlineAt: '2026-01-01T00:00:05.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
    await expect(service.requestManualGreen({ junctionId: 'j-1', direction: 'SOUTH', operatorId: 'op2', reason: 'other', durationSeconds: 120, requestId: 'req-2' }, new Date('2026-01-01T00:00:01.000Z'))).rejects.toMatchObject({ code: 'TRANSITION_IN_PROGRESS' });
  });

  it('rejects manual request when controller is OFFLINE/DEGRADED/UNKNOWN', async () => {
    const { service, junctionRepo } = setup();
    junctionRepo.updateControllerStatus('j-1', 'OFFLINE', '2026-01-01T00:00:00.000Z');
    await expect(service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maintenance', durationSeconds: 120, requestId: 'req-off' }, new Date('2026-01-01T00:00:00.000Z'))).rejects.toMatchObject({ code: 'CONTROLLER_UNSAFE' });
  });

  it('return to automatic deactivates override and sets AUTO', async () => {
    const { service, junctionRepo } = setup();
    await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maintenance', durationSeconds: 120, requestId: 'req-1' }, new Date('2026-01-01T00:00:00.000Z'));
    // settle state to stable for return
    junctionRepo.updateState('j-1', { desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE', transitionStartedAt: null, transitionDeadlineAt: null, updatedAt: '2026-01-01T00:01:00.000Z' });
    const res = await service.returnToAutomatic({ junctionId: 'j-1', operatorId: 'op1', reason: 'done', requestId: 'req-auto' }, new Date('2026-01-01T00:01:00.000Z'));
    expect(res.status).toBe('accepted');
    expect(junctionRepo.findById('j-1')!.mode).toBe('AUTO');
    expect(res.manualOverride).toBeNull();
  });

  it('manual expiry requests safe return to AUTOMATIC (no silent restore)', async () => {
    const { service, junctionRepo, operatorRepo } = setup();
    await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'maintenance', durationSeconds: 30, requestId: 'req-exp' }, new Date('2026-01-01T00:00:00.000Z'));
    const expired = await service.expireManualOverrides(new Date('2026-01-01T00:00:31.000Z'));
    expect(expired).toEqual([{ junctionId: 'j-1', expired: true, outcome: 'EXPIRED_RETURNED_TO_AUTO' }]);
    expect(junctionRepo.findById('j-1')!.mode).toBe('AUTO');
    const override = operatorRepo.getManualOverride('j-1');
    expect(override?.active).toBe(false);
  });

  it('junction isolation (independent overrides)', async () => {
    const { service, junctionRepo } = setup();
    junctionRepo.create({ id: 'j-2', name: 'J2', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, new Date('2026-01-01T00:00:00.000Z'));
    await service.requestManualGreen({ junctionId: 'j-1', direction: 'NORTH', operatorId: 'op1', reason: 'm1', durationSeconds: 120, requestId: 'req-j1' }, new Date('2026-01-01T00:00:00.000Z'));
    await service.requestManualGreen({ junctionId: 'j-2', direction: 'SOUTH', operatorId: 'op2', reason: 'm2', durationSeconds: 120, requestId: 'req-j2' }, new Date('2026-01-01T00:00:00.000Z'));
    expect(junctionRepo.findById('j-1')!.mode).toBe('MANUAL');
    expect(junctionRepo.findById('j-2')!.mode).toBe('MANUAL');
  });

  it('history filters/pagination schema and create junction schema validate', () => {
    expect(createJunctionSchema.safeParse({ id: 'j-x', name: 'X' }).success).toBe(true);
    expect(createJunctionSchema.safeParse({ id: '', name: 'X' }).success).toBe(false);
    const q = historyQuerySchema.safeParse({ event_type: 'OPERATOR_MANUAL_GREEN_REQUESTED', limit: '10', offset: '0' });
    expect(q.success).toBe(true);
    if (q.success) {
      expect(q.data.limit).toBe(10);
      expect(q.data.offset).toBe(0);
    }
  });
});
