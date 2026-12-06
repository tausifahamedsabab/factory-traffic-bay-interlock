import type { SqliteDatabase } from '../database/sqlite.js';
import type { VehicleDirection } from '../../domain/types/vehicle.types.js';

export interface JunctionSchedulerState {
  junctionId: string;
  activeDirection: VehicleDirection | null;
  requestedDirection: VehicleDirection | null;
  emergencyMode: boolean;
  emergencyDirection: VehicleDirection | null;
  lastDecisionAt: string | null;
  lastDecisionReason: string | null;
  updatedAt: string;
}

interface SchedulerStateRecord {
  junction_id: string;
  active_direction: VehicleDirection | null;
  requested_direction: VehicleDirection | null;
  emergency_mode: number;
  emergency_direction: VehicleDirection | null;
  last_decision_at: string | null;
  last_decision_reason: string | null;
  updated_at: string;
}

interface DirectionAggregateRecord {
  direction: VehicleDirection;
  queue_size: number;
  oldest_arrived_at: string | null;
  vehicle_types_csv: string | null;
}

export interface DirectionQueueAggregate {
  direction: VehicleDirection;
  queueSize: number;
  oldestArrivedAt: string | null;
  vehicleTypes: string[];
}

function mapState(row: SchedulerStateRecord): JunctionSchedulerState {
  return {
    junctionId: row.junction_id,
    activeDirection: row.active_direction,
    requestedDirection: row.requested_direction,
    emergencyMode: row.emergency_mode === 1,
    emergencyDirection: row.emergency_direction,
    lastDecisionAt: row.last_decision_at,
    lastDecisionReason: row.last_decision_reason,
    updatedAt: row.updated_at,
  };
}

export class SchedulerRepository {
  constructor(private readonly db: SqliteDatabase) {}

  getState(junctionId: string): JunctionSchedulerState | null {
    const row = this.db
      .prepare(`SELECT * FROM junction_scheduler_state WHERE junction_id = ?`)
      .get(junctionId) as SchedulerStateRecord | undefined;
    return row ? mapState(row) : null;
  }

  ensureState(junctionId: string, nowIso: string): JunctionSchedulerState {
    this.db
      .prepare(
        `
        INSERT INTO junction_scheduler_state (
          junction_id, active_direction, requested_direction, emergency_mode,
          emergency_direction, last_decision_at, last_decision_reason, updated_at
        ) VALUES (?, NULL, NULL, 0, NULL, NULL, NULL, ?)
        ON CONFLICT(junction_id) DO NOTHING
      `,
      )
      .run(junctionId, nowIso);

    const state = this.getState(junctionId);
    if (!state) {
      throw new Error(`Failed to initialize scheduler state for junction ${junctionId}`);
    }
    return state;
  }

  saveState(state: {
    junctionId: string;
    activeDirection: VehicleDirection | null;
    requestedDirection: VehicleDirection | null;
    emergencyMode: boolean;
    emergencyDirection: VehicleDirection | null;
    lastDecisionAt: string | null;
    lastDecisionReason: string | null;
    updatedAt: string;
  }): JunctionSchedulerState {
    this.db
      .prepare(
        `
        INSERT INTO junction_scheduler_state (
          junction_id, active_direction, requested_direction, emergency_mode,
          emergency_direction, last_decision_at, last_decision_reason, updated_at
        ) VALUES (
          @junctionId, @activeDirection, @requestedDirection, @emergencyMode,
          @emergencyDirection, @lastDecisionAt, @lastDecisionReason, @updatedAt
        )
        ON CONFLICT(junction_id) DO UPDATE SET
          active_direction = excluded.active_direction,
          requested_direction = excluded.requested_direction,
          emergency_mode = excluded.emergency_mode,
          emergency_direction = excluded.emergency_direction,
          last_decision_at = excluded.last_decision_at,
          last_decision_reason = excluded.last_decision_reason,
          updated_at = excluded.updated_at
      `,
      )
      .run({
        ...state,
        emergencyMode: state.emergencyMode ? 1 : 0,
      });

    const saved = this.getState(state.junctionId);
    if (!saved) {
      throw new Error(`Failed to save scheduler state for junction ${state.junctionId}`);
    }
    return saved;
  }

  getDirectionAggregates(junctionId: string): DirectionQueueAggregate[] {
    // Aggregation for counts/oldest; vehicle types collected per direction for priority detection.
    // Decision logic is deterministic in domain layer (no reliance on row ordering).
    const rows = this.db
      .prepare(
        `
        SELECT
          direction,
          COUNT(*) as queue_size,
          MIN(arrived_at) as oldest_arrived_at,
          GROUP_CONCAT(vehicle_type) as vehicle_types_csv
        FROM junction_queues
        WHERE junction_id = ?
        GROUP BY direction
      `,
      )
      .all(junctionId) as DirectionAggregateRecord[];

    return rows.map((row) => ({
      direction: row.direction,
      queueSize: row.queue_size,
      oldestArrivedAt: row.oldest_arrived_at,
      vehicleTypes: row.vehicle_types_csv ? row.vehicle_types_csv.split(',').filter(Boolean) : [],
    }));
  }

  hasEmergencyInDirection(junctionId: string, direction: VehicleDirection): boolean {
    const row = this.db
      .prepare(
        `
        SELECT 1 as present
        FROM junction_queues
        WHERE junction_id = ? AND direction = ? AND vehicle_type = 'EMERGENCY'
        LIMIT 1
      `,
      )
      .get(junctionId, direction) as { present: number } | undefined;
    return !!row;
  }
}
