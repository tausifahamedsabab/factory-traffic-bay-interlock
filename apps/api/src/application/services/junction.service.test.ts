import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DomainError } from '../../domain/errors/domain-error.js';
import { openDatabase } from '../../infrastructure/database/sqlite.js';
import { AuditLogRepository } from '../../infrastructure/repositories/audit-log.repository.js';
import { JunctionRepository } from '../../infrastructure/repositories/junction.repository.js';
import { JunctionLock } from './junction-lock.js';
import { JunctionService } from './junction.service.js';
import { RecoveryService } from './recovery.service.js';

const tempDirs: string[] = [];

function makeTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftbi-'));
  tempDirs.push(dir);
  return path.join(dir, 'test.db');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('JunctionService', () => {
  it('serializes concurrent operations on the same junction', async () => {
    const db = openDatabase({ filename: ':memory:' });
    const junctionRepo = new JunctionRepository(db);
    const auditRepo = new AuditLogRepository(db);
    const service = new JunctionService(junctionRepo, auditRepo, new JunctionLock());

    await service.createJunction(
      {
        id: 'J-1',
        name: 'Gate A',
        mode: 'MANUAL',
        desiredState: 'GREEN',
        actualState: 'GREEN',
        controllerStatus: 'ONLINE',
      },
      new Date('2026-01-01T00:00:00.000Z'),
    );

    // Two concurrent requests against the same junction.
    // The lock serializes them: the first applies the transition, the second
    // observes the updated state and becomes a no-op. Final state must not be corrupted.
    const [r1, r2] = await Promise.allSettled([
      service.requestSignalChange(
        {
          junctionId: 'J-1',
          requestedDesiredState: 'YELLOW',
          actor: 'op-1',
        },
        new Date('2026-01-01T00:00:01.000Z'),
      ),
      service.requestSignalChange(
        {
          junctionId: 'J-1',
          requestedDesiredState: 'YELLOW',
          actor: 'op-2',
        },
        new Date('2026-01-01T00:00:01.000Z'),
      ),
    ]);

    expect(r1.status).toBe('fulfilled');
    expect(r2.status).toBe('fulfilled');

    const outcomes = [r1, r2]
      .filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<JunctionService['requestSignalChange']>>> => r.status === 'fulfilled')
      .map((r) => r.value);

    const changed = outcomes.filter((o) => o.transition.changed);
    const noops = outcomes.filter((o) => !o.transition.changed);
    expect(changed).toHaveLength(1);
    expect(noops).toHaveLength(1);

    const junction = service.getJunction('J-1');
    expect(junction.actualState).toBe('YELLOW');
    expect(junction.desiredState).toBe('YELLOW');

    const logs = auditRepo.listForJunction('J-1');
    const transitionLogs = logs.filter((l) => l.eventType === 'SIGNAL_TRANSITION_REQUESTED');
    expect(transitionLogs).toHaveLength(1);

    db.close();
  });

  it('persists junction state across database reopen', async () => {
    const dbPath = makeTempDbPath();
    const db1 = openDatabase({ filename: dbPath });
    const junctionRepo1 = new JunctionRepository(db1);
    const auditRepo1 = new AuditLogRepository(db1);
    const service1 = new JunctionService(junctionRepo1, auditRepo1);

    await service1.createJunction(
      {
        id: 'J-2',
        name: 'Dock 2',
        mode: 'AUTO',
        desiredState: 'GREEN',
        actualState: 'GREEN',
        controllerStatus: 'ONLINE',
      },
      new Date('2026-01-01T00:00:00.000Z'),
    );

    await service1.requestSignalChange(
      { junctionId: 'J-2', requestedDesiredState: 'YELLOW' },
      new Date('2026-01-01T00:00:10.000Z'),
    );

    db1.close();

    const db2 = openDatabase({ filename: dbPath });
    const junctionRepo2 = new JunctionRepository(db2);
    const auditRepo2 = new AuditLogRepository(db2);
    const service2 = new JunctionService(junctionRepo2, auditRepo2);

    const junction = service2.getJunction('J-2');
    expect(junction.name).toBe('Dock 2');
    expect(junction.actualState).toBe('YELLOW');
    expect(junction.desiredState).toBe('YELLOW');
    expect(junction.transitionDeadlineAt).toBe('2026-01-01T00:00:15.000Z');

    const logs = auditRepo2.listForJunction('J-2');
    expect(logs.some((l) => l.eventType === 'JUNCTION_CREATED')).toBe(true);
    expect(logs.some((l) => l.eventType === 'SIGNAL_TRANSITION_REQUESTED')).toBe(true);

    db2.close();
  });

  it('detects interrupted transitions after restart and marks controller DEGRADED', async () => {
    const dbPath = makeTempDbPath();
    const db1 = openDatabase({ filename: dbPath });
    const junctionRepo1 = new JunctionRepository(db1);
    const auditRepo1 = new AuditLogRepository(db1);
    const service1 = new JunctionService(junctionRepo1, auditRepo1);

    await service1.createJunction(
      {
        id: 'J-3',
        name: 'Yard Junction',
        mode: 'MANUAL',
        desiredState: 'GREEN',
        actualState: 'GREEN',
        controllerStatus: 'ONLINE',
      },
      new Date('2026-01-01T00:00:00.000Z'),
    );

    // Begin a transition (GREEN -> YELLOW) but do not advance it before "restart".
    await service1.requestSignalChange(
      { junctionId: 'J-3', requestedDesiredState: 'ALL_RED' },
      new Date('2026-01-01T00:00:00.000Z'),
    );

    db1.close();

    // Simulate restart: reopen DB and run recovery inspection.
    const db2 = openDatabase({ filename: dbPath });
    const junctionRepo2 = new JunctionRepository(db2);
    const auditRepo2 = new AuditLogRepository(db2);
    const recovery = new RecoveryService(junctionRepo2, auditRepo2);

    const report = recovery.inspectAndRecover(new Date('2026-01-01T00:00:03.000Z'));

    expect(report.totalJunctions).toBe(1);
    expect(report.interruptedTransitions).toHaveLength(1);
    expect(report.interruptedTransitions[0]).toMatchObject({
      junctionId: 'J-3',
      desiredState: 'ALL_RED',
      actualState: 'YELLOW',
      previousControllerStatus: 'ONLINE',
    });

    const junction = junctionRepo2.findById('J-3');
    expect(junction).not.toBeNull();
    expect(junction?.controllerStatus).toBe('DEGRADED');
    // Transition state is preserved for reconciliation (not blindly advanced).
    expect(junction?.actualState).toBe('YELLOW');
    expect(junction?.desiredState).toBe('ALL_RED');

    const logs = auditRepo2.listForJunction('J-3');
    expect(
      logs.some((l) => l.eventType === 'RECOVERY_INTERRUPTED_TRANSITION_DETECTED'),
    ).toBe(true);

    db2.close();
  });
});
