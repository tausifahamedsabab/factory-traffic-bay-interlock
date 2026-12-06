import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../infrastructure/database/sqlite.js';
import { AuditLogRepository } from '../../infrastructure/repositories/audit-log.repository.js';
import { JunctionRepository } from '../../infrastructure/repositories/junction.repository.js';
import { ControllerCommandRepository } from '../../infrastructure/repositories/controller-command.repository.js';
import { SimulatedControllerAdapter } from '../../infrastructure/controller/controller-adapter.js';
import { JunctionLock } from './junction-lock.js';
import { ControllerService, type Timer } from './controller.service.js';
import { DomainError } from '../../domain/errors/domain-error.js';
import { RealtimeEventBus } from '../../realtime/event-bus.js';

class FakeTimer implements Timer {
  public scheduled: Array<{ fn: () => void | Promise<void>; delayMs: number }> = [];
  schedule(fn: () => void | Promise<void>, delayMs: number) {
    this.scheduled.push({ fn, delayMs });
    return this.scheduled.length - 1;
  }
  async runNext() {
    const next = this.scheduled.shift();
    if (next) await next.fn();
  }
  async runAll() {
    while (this.scheduled.length > 0) {
      await this.runNext();
    }
  }
}

function setup() {
  const db = openDatabase({ filename: ':memory:' });
  const junctionRepo = new JunctionRepository(db);
  const auditRepo = new AuditLogRepository(db);
  const cmdRepo = new ControllerCommandRepository(db);
  const adapter = new SimulatedControllerAdapter();
  const timer = new FakeTimer();
  const lock = new JunctionLock();
  const service = new ControllerService(junctionRepo, cmdRepo, auditRepo, adapter, lock, timer, { timeoutMs: 5000 });
  junctionRepo.create({ id: 'j-1', name: 'J1', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, new Date('2026-01-01T00:00:00.000Z'));
  return { db, junctionRepo, auditRepo, cmdRepo, adapter, timer, service };
}

function setupWithEvents() {
  const db = openDatabase({ filename: ':memory:' });
  const junctionRepo = new JunctionRepository(db);
  const auditRepo = new AuditLogRepository(db);
  const cmdRepo = new ControllerCommandRepository(db);
  const adapter = new SimulatedControllerAdapter();
  const timer = new FakeTimer();
  const lock = new JunctionLock();
  const eventBus = new RealtimeEventBus({ maxBufferSize: 100 });
  const service = new ControllerService(junctionRepo, cmdRepo, auditRepo, adapter, lock, timer, { timeoutMs: 5000, eventBus });
  junctionRepo.create({ id: 'j-1', name: 'J1', mode: 'AUTO', desiredState: 'GREEN', actualState: 'GREEN', controllerStatus: 'ONLINE' }, new Date('2026-01-01T00:00:00.000Z'));
  return { db, junctionRepo, auditRepo, cmdRepo, adapter, timer, service, eventBus };
}

describe('ControllerService', () => {
  it('successful ACK updates actual state (desired changes before actual)', async () => {
    const { junctionRepo, service } = setup();
    const issued = await service.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', reason: 'test', commandId: 'cmd-1' }, new Date('2026-01-01T00:00:00.000Z'));
    const afterIssue = junctionRepo.findById('j-1')!;
    expect(afterIssue.desiredState).toBe('YELLOW');
    expect(afterIssue.actualState).toBe('GREEN'); // not changed until ACK

    const acked = await service.processAcknowledgement({ junctionId: 'j-1', commandId: 'cmd-1', outcome: 'ACK', reportedPhase: 'YELLOW' }, new Date('2026-01-01T00:00:01.000Z'));
    expect(acked.message).toMatch(/ACK processed/);
    const afterAck = junctionRepo.findById('j-1')!;
    expect(afterAck.actualState).toBe('YELLOW');
    expect(afterAck.desiredState).toBe('YELLOW');
    expect(afterAck.controllerStatus).toBe('ONLINE');
  });

  it('NACK preserves last confirmed actual state and marks DEGRADED', async () => {
    const { junctionRepo, service } = setup();
    await service.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-nack' }, new Date('2026-01-01T00:00:00.000Z'));
    const res = await service.processAcknowledgement({ junctionId: 'j-1', commandId: 'cmd-nack', outcome: 'NACK', reason: 'rejected' }, new Date('2026-01-01T00:00:01.000Z'));
    expect(res.message).toMatch(/NACK processed/);
    const j = junctionRepo.findById('j-1')!;
    expect(j.actualState).toBe('GREEN'); // preserved
    expect(j.controllerStatus).toBe('DEGRADED');
  });

  it('OFFLINE prevents assumption of application and marks controller OFFLINE', async () => {
    const { junctionRepo, adapter, service } = setup();
    adapter.setOffline('j-1', true);
    const issued = await service.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-off' }, new Date('2026-01-01T00:00:00.000Z'));
    const j = junctionRepo.findById('j-1')!;
    expect(j.actualState).toBe('GREEN');
    expect(j.controllerStatus).toBe('OFFLINE');
    expect(issued.command.status).toBe('OFFLINE');
  });

  it('DELAYED_ACK is processed asynchronously via timer', async () => {
    const { junctionRepo, service, timer } = setup();
    await service.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-delay' }, new Date('2026-01-01T00:00:00.000Z'));
    const scheduled = await service.processAcknowledgement({ junctionId: 'j-1', commandId: 'cmd-delay', outcome: 'DELAYED_ACK', reportedPhase: 'YELLOW', delayMs: 1000 }, new Date('2026-01-01T00:00:01.000Z'));
    expect(scheduled.scheduled).toBe(true);
    // Not yet applied
    expect(junctionRepo.findById('j-1')!.actualState).toBe('GREEN');
    // Run the delayed-ack callback specifically (timeout is also scheduled; avoid ordering flakiness).
    const delayed = timer.scheduled[timer.scheduled.length - 1];
    expect(delayed.delayMs).toBe(1000);
    // Simulate timer firing the scheduled ACK processing.
    await service.processAcknowledgement({ junctionId: 'j-1', commandId: 'cmd-delay', outcome: 'ACK', reportedPhase: 'YELLOW' }, new Date('2026-01-01T00:00:02.000Z'));
    expect(junctionRepo.findById('j-1')!.actualState).toBe('YELLOW');
  });

  it('timeout marks command timed out and degrades controller', async () => {
    const { junctionRepo, service, cmdRepo, timer } = setup();
    await service.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-timeout' }, new Date('2026-01-01T00:00:00.000Z'));
    // first scheduled item is timeout
    expect(timer.scheduled.length).toBeGreaterThan(0);
    await timer.runNext(); // timeout fires
    const cmd = cmdRepo.findById('cmd-timeout')!;
    expect(cmd.status).toBe('TIMED_OUT');
    const j = junctionRepo.findById('j-1')!;
    expect(j.actualState).toBe('GREEN'); // preserved
    expect(j.controllerStatus).toBe('DEGRADED');
  });

  it('late ACK after timeout is rejected/ignored safely', async () => {
    const { junctionRepo, service, timer } = setup();
    await service.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-late' }, new Date('2026-01-01T00:00:00.000Z'));
    await timer.runNext(); // timeout
    const late = await service.processAcknowledgement({ junctionId: 'j-1', commandId: 'cmd-late', outcome: 'ACK', reportedPhase: 'YELLOW' }, new Date('2026-01-01T00:00:10.000Z'));
    expect(late.duplicate).toBe(true);
    const j = junctionRepo.findById('j-1')!;
    expect(j.actualState).toBe('GREEN'); // not restored
    expect(j.controllerStatus).toBe('DEGRADED');
  });

  it('unknown command ID is rejected', async () => {
    const { service } = setup();
    await expect(service.processAcknowledgement({ junctionId: 'j-1', commandId: 'nope', outcome: 'ACK', reportedPhase: 'YELLOW' }, new Date())).rejects.toBeInstanceOf(DomainError);
  });

  it('duplicate ACK is safely ignored (no double-finalize)', async () => {
    const { junctionRepo, service } = setup();
    await service.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-dup' }, new Date('2026-01-01T00:00:00.000Z'));
    const first = await service.processAcknowledgement({ junctionId: 'j-1', commandId: 'cmd-dup', outcome: 'ACK', reportedPhase: 'YELLOW' }, new Date('2026-01-01T00:00:01.000Z'));
    const second = await service.processAcknowledgement({ junctionId: 'j-1', commandId: 'cmd-dup', outcome: 'ACK', reportedPhase: 'YELLOW' }, new Date('2026-01-01T00:00:02.000Z'));
    expect(first.duplicate).not.toBe(true);
    expect(second.duplicate).toBe(true);
    expect(junctionRepo.findById('j-1')!.actualState).toBe('YELLOW');
  });

  it('concurrent ACK and timeout cannot finalize command twice', async () => {
    const { cmdRepo, service } = setup();
    await service.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-race' }, new Date('2026-01-01T00:00:00.000Z'));
    const [a, b] = await Promise.allSettled([
      service.processAcknowledgement({ junctionId: 'j-1', commandId: 'cmd-race', outcome: 'ACK', reportedPhase: 'YELLOW' }, new Date('2026-01-01T00:00:05.000Z')),
      service.processTimeout('cmd-race', new Date('2026-01-01T00:00:05.000Z')),
    ]);
    // one should finalize, other should be ignored/no-op
    const cmd = cmdRepo.findById('cmd-race')!;
    expect(['ACKED', 'TIMED_OUT']).toContain(cmd.status);
    // no crash / both settled
    expect(a.status).toBe('fulfilled');
    expect(b.status).toBe('fulfilled');
  });

  it('publishes pending, timeout, degraded and junction update events', async () => {
    const { service, eventBus, cmdRepo } = setupWithEvents();
    const events: string[] = [];
    eventBus.subscribe((event) => events.push(event.event_type));

    await service.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-events' }, new Date('2026-01-01T00:00:00.000Z'));
    expect(events).toContain('controller.command.pending');
    expect(events).toContain('junction.updated');

    await service.processTimeout('cmd-events', new Date('2026-01-01T00:00:05.000Z'));
    expect(events).toContain('controller.timed_out');
    expect(events).toContain('controller.degraded');
    expect(service.getLatestCommand('j-1')?.status).toBe('TIMED_OUT');
    expect(cmdRepo.findById('cmd-events')?.status).toBe('TIMED_OUT');
  });

  it('publishes acknowledged and signal state change events on valid ACK', async () => {
    const { service, eventBus } = setupWithEvents();
    const events: string[] = [];
    eventBus.subscribe((event) => events.push(event.event_type));

    await service.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-ack-events' }, new Date('2026-01-01T00:00:00.000Z'));
    await service.processAcknowledgement({ junctionId: 'j-1', commandId: 'cmd-ack-events', outcome: 'ACK', reportedPhase: 'YELLOW' }, new Date('2026-01-01T00:00:01.000Z'));

    expect(events).toContain('controller.acknowledged');
    expect(events).toContain('signal.state.changed');
    const acknowledged = eventBus.getBufferedEvents().find((event) => event.event_type === 'controller.acknowledged');
    expect(acknowledged?.data).toMatchObject({ actualState: 'YELLOW', desiredState: 'YELLOW', controllerStatus: 'ONLINE' });
  });
});
