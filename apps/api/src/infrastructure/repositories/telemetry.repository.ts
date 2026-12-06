import type { SqliteDatabase } from '../database/sqlite.js';
import type {
  JunctionQueueEntry,
  TelemetryEventType,
  VehicleDirection,
  VehicleEvent,
  VehicleSequenceState,
  VehicleType,
} from '../../domain/types/vehicle.types.js';

interface VehicleEventRecord {
  id: number;
  junction_id: string;
  event_id: string;
  vehicle_id: string;
  vehicle_type: string;
  direction: VehicleDirection;
  sequence_no: number;
  event_type: string;
  timestamp: string;
  created_at: string;
}

interface QueueRecord {
  id: number;
  junction_id: string;
  direction: VehicleDirection;
  vehicle_id: string;
  vehicle_type: string;
  priority: number;
  sequence_no: number;
  arrived_at: string;
}

interface SequenceStateRecord {
  junction_id: string;
  vehicle_id: string;
  last_sequence_no: number;
  last_event_id: string;
  updated_at: string;
}

function mapEvent(row: VehicleEventRecord): VehicleEvent {
  return {
    id: row.id,
    junctionId: row.junction_id,
    eventId: row.event_id,
    vehicleId: row.vehicle_id,
    vehicleType: row.vehicle_type,
    direction: row.direction,
    sequenceNo: row.sequence_no,
    eventType: row.event_type as VehicleEvent['eventType'],
    timestamp: row.timestamp,
    createdAt: row.created_at,
  };
}

function mapQueue(row: QueueRecord): JunctionQueueEntry {
  return {
    id: row.id,
    junctionId: row.junction_id,
    direction: row.direction,
    vehicleId: row.vehicle_id,
    vehicleType: row.vehicle_type,
    priority: row.priority,
    sequenceNo: row.sequence_no,
    arrivedAt: row.arrived_at,
  };
}

function mapSequenceState(row: SequenceStateRecord): VehicleSequenceState {
  return {
    junctionId: row.junction_id,
    vehicleId: row.vehicle_id,
    lastSequenceNo: row.last_sequence_no,
    lastEventId: row.last_event_id,
    updatedAt: row.updated_at,
  };
}

export interface InsertVehicleEventInput {
  junctionId: string;
  eventId: string;
  vehicleId: string;
  vehicleType: VehicleType;
  direction: VehicleDirection;
  sequenceNo: number;
  eventType: TelemetryEventType;
  timestamp: string;
  createdAt: string;
}

export interface QueueInsertInput {
  junctionId: string;
  direction: VehicleDirection;
  vehicleId: string;
  vehicleType: VehicleType;
  priority: number;
  sequenceNo: number;
  arrivedAt: string;
}

export class TelemetryRepository {
  constructor(private readonly db: SqliteDatabase) {}

  findEventByEventId(eventId: string): VehicleEvent | null {
    const row = this.db
      .prepare(`SELECT * FROM vehicle_events WHERE event_id = ?`)
      .get(eventId) as VehicleEventRecord | undefined;
    return row ? mapEvent(row) : null;
  }

  insertEvent(input: InsertVehicleEventInput): VehicleEvent {
    const result = this.db
      .prepare(
        `
        INSERT INTO vehicle_events (
          junction_id, event_id, vehicle_id, vehicle_type, direction,
          sequence_no, event_type, timestamp, created_at
        ) VALUES (
          @junctionId, @eventId, @vehicleId, @vehicleType, @direction,
          @sequenceNo, @eventType, @timestamp, @createdAt
        )
      `,
      )
      .run(input);

    const row = this.db
      .prepare(`SELECT * FROM vehicle_events WHERE id = ?`)
      .get(Number(result.lastInsertRowid)) as VehicleEventRecord;
    return mapEvent(row);
  }

  getSequenceState(junctionId: string, vehicleId: string): VehicleSequenceState | null {
    const row = this.db
      .prepare(
        `SELECT * FROM vehicle_sequence_state WHERE junction_id = ? AND vehicle_id = ?`,
      )
      .get(junctionId, vehicleId) as SequenceStateRecord | undefined;
    return row ? mapSequenceState(row) : null;
  }

  upsertSequenceState(state: {
    junctionId: string;
    vehicleId: string;
    lastSequenceNo: number;
    lastEventId: string;
    updatedAt: string;
  }): void {
    this.db
      .prepare(
        `
        INSERT INTO vehicle_sequence_state (
          junction_id, vehicle_id, last_sequence_no, last_event_id, updated_at
        ) VALUES (
          @junctionId, @vehicleId, @lastSequenceNo, @lastEventId, @updatedAt
        )
        ON CONFLICT(junction_id, vehicle_id) DO UPDATE SET
          last_sequence_no = excluded.last_sequence_no,
          last_event_id = excluded.last_event_id,
          updated_at = excluded.updated_at
      `,
      )
      .run(state);
  }

  findQueueEntry(junctionId: string, vehicleId: string): JunctionQueueEntry | null {
    const row = this.db
      .prepare(`SELECT * FROM junction_queues WHERE junction_id = ? AND vehicle_id = ?`)
      .get(junctionId, vehicleId) as QueueRecord | undefined;
    return row ? mapQueue(row) : null;
  }

  insertQueueEntry(input: QueueInsertInput): JunctionQueueEntry {
    const result = this.db
      .prepare(
        `
        INSERT INTO junction_queues (
          junction_id, direction, vehicle_id, vehicle_type, priority, sequence_no, arrived_at
        ) VALUES (
          @junctionId, @direction, @vehicleId, @vehicleType, @priority, @sequenceNo, @arrivedAt
        )
      `,
      )
      .run(input);

    const row = this.db
      .prepare(`SELECT * FROM junction_queues WHERE id = ?`)
      .get(Number(result.lastInsertRowid)) as QueueRecord;
    return mapQueue(row);
  }

  deleteQueueEntry(junctionId: string, vehicleId: string): number {
    const result = this.db
      .prepare(`DELETE FROM junction_queues WHERE junction_id = ? AND vehicle_id = ?`)
      .run(junctionId, vehicleId);
    return result.changes;
  }

  listQueueEntriesByJunction(junctionId: string): JunctionQueueEntry[] {
    const rows = this.db
      .prepare(
        `
        SELECT * FROM junction_queues
        WHERE junction_id = ?
        ORDER BY direction ASC, priority DESC, sequence_no ASC, arrived_at ASC, id ASC
      `,
      )
      .all(junctionId) as QueueRecord[];
    return rows.map(mapQueue);
  }

  /**
   * Run work inside a SQLite transaction. If the callback throws, SQLite rolls back.
   */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}
