import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DomainError } from '../../domain/errors/domain-error.js';
import { openDatabase } from '../../infrastructure/database/sqlite.js';
import { AuditLogRepository } from '../../infrastructure/repositories/audit-log.repository.js';
import { JunctionRepository } from '../../infrastructure/repositories/junction.repository.js';
import { TelemetryRepository } from '../../infrastructure/repositories/telemetry.repository.js';
import { TelemetryService, type TelemetryEventInput } from './telemetry.service.js';
import { telemetryEventSchema } from '../../routes/telemetry.schemas.js';

const tempDirs: string[] = [];

function makeTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ftbi-telemetry-'));
  tempDirs.push(dir);
  return path.join(dir, 'test.db');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function setup(dbPath = ':memory:') {
  const db = openDatabase({ filename: dbPath });
  const junctionRepo = new JunctionRepository(db);
  const auditRepo = new AuditLogRepository(db);
  const telemetryRepo = new TelemetryRepository(db);
  const service = new TelemetryService(telemetryRepo, junctionRepo, auditRepo);

  junctionRepo.create(
    {
      id: 'junction-1',
      name: 'Junction 1',
      mode: 'AUTO',
      desiredState: 'GREEN',
      actualState: 'GREEN',
      controllerStatus: 'ONLINE',
    },
    new Date('2026-01-01T00:00:00.000Z'),
  );

  return { db, junctionRepo, auditRepo, telemetryRepo, service };
}

function makeEvent(overrides: Partial<TelemetryEventInput> = {}): TelemetryEventInput {
  return {
    event_id: 'evt-001',
    junction_id: 'junction-1',
    vehicle_id: 'vehicle-101',
    vehicle_type: 'TRUCK',
    direction: 'NORTH',
    sequence_no: 1,
    event_type: 'VEHICLE_ARRIVED',
    timestamp: '2026-12-06T10:00:00.000Z',
    ...overrides,
  };
}

describe('TelemetryService', () => {
  it('accepts a valid vehicle arrival and enqueues the vehicle', () => {
    const { db, service } = setup();

    const result = service.processEvent(makeEvent());

    expect(result.status).toBe('accepted');
    expect(result.duplicate).toBe(false);
    expect(result.queue).toMatchObject({
      junctionId: 'junction-1',
      direction: 'NORTH',
      vehicleId: 'vehicle-101',
      action: 'enqueued',
      queueLengthForDirection: 1,
    });

    const queues = service.getJunctionQueues('junction-1');
    expect(queues.totalVehicles).toBe(1);
    expect(queues.directions.NORTH.count).toBe(1);
    expect(queues.directions.NORTH.vehicles[0]).toMatchObject({
      vehicleId: 'vehicle-101',
      vehicleType: 'TRUCK',
      sequenceNo: 1,
    });

    db.close();
  });

  it('accepts a valid vehicle clearance and removes the vehicle from queue', () => {
    const { db, service } = setup();

    service.processEvent(makeEvent({ event_id: 'evt-1', event_type: 'VEHICLE_ARRIVED', sequence_no: 1 }));
    const result = service.processEvent(
      makeEvent({ event_id: 'evt-2', event_type: 'VEHICLE_CLEARED', sequence_no: 2 }),
    );

    expect(result.status).toBe('accepted');
    expect(result.queue).toMatchObject({
      action: 'dequeued',
      queueLengthForDirection: 0,
    });

    const queues = service.getJunctionQueues('junction-1');
    expect(queues.totalVehicles).toBe(0);
    expect(queues.directions.NORTH.count).toBe(0);

    db.close();
  });

  it('returns duplicate response for duplicate event_id and does not mutate queue', () => {
    const { db, service, auditRepo } = setup();

    const first = service.processEvent(makeEvent({ event_id: 'evt-dup' }));
    const second = service.processEvent(makeEvent({ event_id: 'evt-dup' }));

    expect(first.status).toBe('accepted');
    expect(second.status).toBe('duplicate');
    expect(second.duplicate).toBe(true);
    expect(second.message).toMatch(/already processed/);

    const queues = service.getJunctionQueues('junction-1');
    expect(queues.totalVehicles).toBe(1);

    const logs = auditRepo.listForJunction('junction-1').filter((l) => l.eventType === 'VEHICLE_ARRIVED');
    expect(logs).toHaveLength(1);

    db.close();
  });

  it('handles simultaneous duplicate submissions safely (no double queue mutation)', async () => {
    const { db, service, auditRepo } = setup();

    const [r1, r2] = await Promise.all([
      Promise.resolve().then(() => service.processEvent(makeEvent({ event_id: 'evt-same' }))),
      Promise.resolve().then(() => service.processEvent(makeEvent({ event_id: 'evt-same' }))),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual(['accepted', 'duplicate']);

    const queues = service.getJunctionQueues('junction-1');
    expect(queues.totalVehicles).toBe(1);
    expect(queues.directions.NORTH.count).toBe(1);

    const logs = auditRepo.listForJunction('junction-1').filter((l) => l.eventType === 'VEHICLE_ARRIVED');
    expect(logs).toHaveLength(1);

    db.close();
  });

  it('rejects stale sequence numbers (already processed / lower than last accepted)', () => {
    const { db, service } = setup();

    service.processEvent(makeEvent({ event_id: 'evt-1', sequence_no: 2 }));

    expect(() =>
      service.processEvent(makeEvent({ event_id: 'evt-2', sequence_no: 1 })),
    ).toThrowError(DomainError);

    try {
      service.processEvent(makeEvent({ event_id: 'evt-2b', sequence_no: 2 }));
    } catch (error) {
      const err = error as DomainError;
      expect(err.code).toBe('STALE_SEQUENCE_NUMBER');
      expect(err.details).toMatchObject({
        receivedSequenceNo: 2,
        lastAcceptedSequenceNo: 2,
      });
    }

    // Queue state unchanged (only first event accepted).
    const queues = service.getJunctionQueues('junction-1');
    expect(queues.totalVehicles).toBe(1);

    db.close();
  });

  it('rejects an out-of-order event that is stale and does not corrupt queue state', () => {
    const { db, service } = setup();

    service.processEvent(makeEvent({ event_id: 'evt-10', sequence_no: 10, vehicle_id: 'v-1' }));

    // Older sequence arrives late -> stale, must be rejected.
    expect(() =>
      service.processEvent(makeEvent({ event_id: 'evt-9', sequence_no: 9, vehicle_id: 'v-1' })),
    ).toThrowError(DomainError);

    const queues = service.getJunctionQueues('junction-1');
    expect(queues.totalVehicles).toBe(1);
    expect(queues.directions.NORTH.vehicles[0].vehicleId).toBe('v-1');

    db.close();
  });

  it('accepts sequence gaps but flags them (gap policy)', () => {
    const { db, service, auditRepo } = setup();

    service.processEvent(makeEvent({ event_id: 'evt-1', sequence_no: 1, vehicle_id: 'v-gap' }));
    // Gap: expected 2, got 5
    const result = service.processEvent(
      makeEvent({
        event_id: 'evt-5',
        sequence_no: 5,
        vehicle_id: 'v-gap',
        event_type: 'VEHICLE_CLEARED',
      }),
    );

    expect(result.status).toBe('accepted');
    expect(result.sequence.gapDetected).toBe(true);
    expect(result.sequence.expectedSequenceNo).toBe(2);
    expect(result.sequence.lastAcceptedSequenceNo).toBe(5);

    const logs = auditRepo.listForJunction('junction-1');
    const accepted = logs.find((l) => (l.metadata as any)?.eventId === 'evt-5');
    expect(accepted).toBeTruthy();
    expect((accepted?.metadata as any)?.gapDetected).toBe(true);

    db.close();
  });

  it('rejects clearance for a non-queued vehicle', () => {
    const { db, service } = setup();

    expect(() =>
      service.processEvent(makeEvent({ event_id: 'evt-clear', event_type: 'VEHICLE_CLEARED', sequence_no: 1 })),
    ).toThrowError(DomainError);

    try {
      service.processEvent(makeEvent({ event_id: 'evt-clear-2', event_type: 'VEHICLE_CLEARED', sequence_no: 1 }));
    } catch (error) {
      expect((error as DomainError).code).toBe('VEHICLE_NOT_QUEUED');
    }

    db.close();
  });

  it('never allows queue count to become negative and never silently clears a different vehicle', () => {
    const { db, service } = setup();

    service.processEvent(makeEvent({ event_id: 'evt-a1', vehicle_id: 'vehicle-A', sequence_no: 1 }));
    service.processEvent(
      makeEvent({ event_id: 'evt-a2', vehicle_id: 'vehicle-A', event_type: 'VEHICLE_CLEARED', sequence_no: 2 }),
    );

    // Second clear for same vehicle must fail (not queued anymore).
    expect(() =>
      service.processEvent(
        makeEvent({ event_id: 'evt-a3', vehicle_id: 'vehicle-A', event_type: 'VEHICLE_CLEARED', sequence_no: 3 }),
      ),
    ).toThrowError(DomainError);

    const queues = service.getJunctionQueues('junction-1');
    expect(queues.totalVehicles).toBe(0);
    expect(queues.directions.NORTH.count).toBe(0);

    db.close();
  });

  it('rolls back event persistence when queue mutation fails (transaction atomicity)', () => {
    const { db, service, telemetryRepo } = setup();

    // No vehicle queued, so clearance fails after sequence check but inside transaction.
    expect(() =>
      service.processEvent(makeEvent({ event_id: 'evt-rollback', event_type: 'VEHICLE_CLEARED', sequence_no: 1 })),
    ).toThrowError(DomainError);

    // Event must NOT be persisted.
    expect(telemetryRepo.findEventByEventId('evt-rollback')).toBeNull();
    // Sequence state must NOT be advanced.
    expect(telemetryRepo.getSequenceState('junction-1', 'vehicle-101')).toBeNull();
    // Queue must remain empty.
    const queues = service.getJunctionQueues('junction-1');
    expect(queues.totalVehicles).toBe(0);

    db.close();
  });

  it('rejects unknown junction', () => {
    const { db, service } = setup();

    expect(() =>
      service.processEvent(makeEvent({ junction_id: 'missing-junction' })),
    ).toThrowError(DomainError);

    try {
      service.processEvent(makeEvent({ junction_id: 'missing-junction' }));
    } catch (error) {
      expect((error as DomainError).code).toBe('JUNCTION_NOT_FOUND');
    }

    db.close();
  });

  it('validates invalid vehicle type and direction via schema', () => {
    const badType = telemetryEventSchema.safeParse({
      ...makeEvent(),
      vehicle_type: 'CAR',
    });
    expect(badType.success).toBe(false);

    const badDirection = telemetryEventSchema.safeParse({
      ...makeEvent(),
      direction: 'NORTHEAST',
    });
    expect(badDirection.success).toBe(false);

    const badEventType = telemetryEventSchema.safeParse({
      ...makeEvent(),
      event_type: 'ARRIVED',
    });
    expect(badEventType.success).toBe(false);

    const missingField = telemetryEventSchema.safeParse({
      event_id: 'evt-x',
      junction_id: 'junction-1',
    });
    expect(missingField.success).toBe(false);
  });

  it('returns queue snapshot for empty and populated junction queues', () => {
    const { db, service } = setup();

    const empty = service.getJunctionQueues('junction-1');
    expect(empty.junctionId).toBe('junction-1');
    expect(empty.totalVehicles).toBe(0);
    expect(empty.directions.NORTH.count).toBe(0);
    expect(empty.directions.SOUTH.count).toBe(0);
    expect(empty.directions.EAST.count).toBe(0);
    expect(empty.directions.WEST.count).toBe(0);
    expect(empty.directions.NORTH.vehicles).toEqual([]);

    service.processEvent(makeEvent({ event_id: 'e1', vehicle_id: 'v-n', direction: 'NORTH', sequence_no: 1 }));
    service.processEvent(makeEvent({ event_id: 'e2', vehicle_id: 'v-s', direction: 'SOUTH', sequence_no: 1, vehicle_type: 'FORKLIFT' }));
    service.processEvent(makeEvent({ event_id: 'e3', vehicle_id: 'v-e', direction: 'EAST', sequence_no: 1, vehicle_type: 'EMERGENCY' }));

    const populated = service.getJunctionQueues('junction-1');
    expect(populated.totalVehicles).toBe(3);
    expect(populated.directions.NORTH.count).toBe(1);
    expect(populated.directions.SOUTH.count).toBe(1);
    expect(populated.directions.EAST.count).toBe(1);
    expect(populated.directions.WEST.count).toBe(0);
    expect(populated.directions.SOUTH.vehicles[0].vehicleType).toBe('FORKLIFT');
    expect(populated.directions.EAST.vehicles[0].vehicleType).toBe('EMERGENCY');

    db.close();
  });
});
