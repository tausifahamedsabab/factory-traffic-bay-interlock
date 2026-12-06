import type { SqliteDatabase } from '../database/sqlite.js';
import type { SignalPhase } from '../../domain/types/signal.types.js';
import type { VehicleDirection } from '../../domain/types/vehicle.types.js';

export type ControllerCommandStatus = 'PENDING' | 'ACKED' | 'NACKED' | 'TIMED_OUT' | 'OFFLINE' | 'REJECTED';

export interface ControllerCommandRecord {
  id: string;
  junctionId: string;
  requestedPhase: SignalPhase;
  requestedDirection: VehicleDirection | null;
  status: ControllerCommandStatus;
  outcome: string | null;
  reason: string | null;
  reportedPhase: SignalPhase | null;
  reportedDirection: VehicleDirection | null;
  createdAt: string;
  updatedAt: string;
  ackedAt: string | null;
  timeoutAt: string | null;
}

interface Row {
  id: string;
  junction_id: string;
  requested_phase: SignalPhase;
  requested_direction: VehicleDirection | null;
  status: ControllerCommandStatus;
  outcome: string | null;
  reason: string | null;
  reported_phase: SignalPhase | null;
  reported_direction: VehicleDirection | null;
  created_at: string;
  updated_at: string;
  acked_at: string | null;
  timeout_at: string | null;
}

function map(row: Row): ControllerCommandRecord {
  return {
    id: row.id,
    junctionId: row.junction_id,
    requestedPhase: row.requested_phase,
    requestedDirection: row.requested_direction,
    status: row.status,
    outcome: row.outcome,
    reason: row.reason,
    reportedPhase: row.reported_phase,
    reportedDirection: row.reported_direction,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ackedAt: row.acked_at,
    timeoutAt: row.timeout_at,
  };
}

export class ControllerCommandRepository {
  constructor(private readonly db: SqliteDatabase) {}

  create(input: {
    id: string;
    junctionId: string;
    requestedPhase: SignalPhase;
    requestedDirection: VehicleDirection | null;
    status: ControllerCommandStatus;
    reason?: string | null;
    createdAt: string;
  }): ControllerCommandRecord {
    this.db.prepare(`
      INSERT INTO controller_commands (
        id, junction_id, requested_phase, requested_direction, status, outcome, reason,
        reported_phase, reported_direction, created_at, updated_at, acked_at, timeout_at
      ) VALUES (@id, @junctionId, @requestedPhase, @requestedDirection, @status, NULL, @reason,
        NULL, NULL, @createdAt, @createdAt, NULL, NULL)
    `).run({
      id: input.id,
      junctionId: input.junctionId,
      requestedPhase: input.requestedPhase,
      requestedDirection: input.requestedDirection,
      status: input.status,
      reason: input.reason ?? null,
      createdAt: input.createdAt,
    });
    return this.findById(input.id)!;
  }

  findById(id: string): ControllerCommandRecord | null {
    const row = this.db.prepare(`SELECT * FROM controller_commands WHERE id = ?`).get(id) as Row | undefined;
    return row ? map(row) : null;
  }

  listPendingByJunction(junctionId: string): ControllerCommandRecord[] {
    const rows = this.db.prepare(
      `SELECT * FROM controller_commands WHERE junction_id = ? AND status = 'PENDING' ORDER BY created_at ASC`,
    ).all(junctionId) as Row[];
    return rows.map(map);
  }

  findLatestPendingByJunction(junctionId: string): ControllerCommandRecord | null {
    const row = this.db.prepare(
      `SELECT * FROM controller_commands WHERE junction_id = ? AND status = 'PENDING' ORDER BY created_at DESC LIMIT 1`,
    ).get(junctionId) as Row | undefined;
    return row ? map(row) : null;
  }

  listAllPending(): ControllerCommandRecord[] {
    const rows = this.db.prepare(
      `SELECT * FROM controller_commands WHERE status = 'PENDING' ORDER BY created_at ASC`,
    ).all() as Row[];
    return rows.map(map);
  }

  findLatestByJunction(junctionId: string): ControllerCommandRecord | null {
    const row = this.db.prepare(
      `SELECT * FROM controller_commands WHERE junction_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(junctionId) as Row | undefined;
    return row ? map(row) : null;
  }

  markFinal(input: {
    id: string;
    status: ControllerCommandStatus;
    outcome: string | null;
    reason?: string | null;
    reportedPhase?: SignalPhase | null;
    reportedDirection?: VehicleDirection | null;
    updatedAt: string;
    ackedAt?: string | null;
    timeoutAt?: string | null;
  }): ControllerCommandRecord | null {
    const result = this.db.prepare(`
      UPDATE controller_commands
      SET status = @status,
          outcome = @outcome,
          reason = @reason,
          reported_phase = @reportedPhase,
          reported_direction = @reportedDirection,
          updated_at = @updatedAt,
          acked_at = @ackedAt,
          timeout_at = @timeoutAt
      WHERE id = @id AND status = 'PENDING'
    `).run({
      id: input.id,
      status: input.status,
      outcome: input.outcome,
      reason: input.reason ?? null,
      reportedPhase: input.reportedPhase ?? null,
      reportedDirection: input.reportedDirection ?? null,
      updatedAt: input.updatedAt,
      ackedAt: input.ackedAt ?? null,
      timeoutAt: input.timeoutAt ?? null,
    });
    if (result.changes === 0) return null;
    return this.findById(input.id);
  }
}
