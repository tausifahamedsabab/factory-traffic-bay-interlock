import type { SqliteDatabase } from '../database/sqlite.js';
import type { VehicleDirection } from '../../domain/types/vehicle.types.js';

export interface OperatorRequestRecord {
  requestId: string;
  junctionId: string;
  command: string;
  operatorId: string;
  reason: string;
  direction: VehicleDirection | null;
  durationSeconds: number | null;
  status: string;
  responseJson: string;
  createdAt: string;
}

interface Row {
  request_id: string;
  junction_id: string;
  command: string;
  operator_id: string;
  reason: string;
  direction: VehicleDirection | null;
  duration_seconds: number | null;
  status: string;
  response_json: string;
  created_at: string;
}

function map(row: Row): OperatorRequestRecord {
  return {
    requestId: row.request_id,
    junctionId: row.junction_id,
    command: row.command,
    operatorId: row.operator_id,
    reason: row.reason,
    direction: row.direction,
    durationSeconds: row.duration_seconds,
    status: row.status,
    responseJson: row.response_json,
    createdAt: row.created_at,
  };
}

export interface ManualOverrideRecord {
  junctionId: string;
  direction: VehicleDirection;
  operatorId: string;
  reason: string;
  requestId: string;
  expiresAt: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

interface OverrideRow {
  junction_id: string;
  direction: VehicleDirection;
  operator_id: string;
  reason: string;
  request_id: string;
  expires_at: string;
  active: number;
  created_at: string;
  updated_at: string;
}

function mapOverride(row: OverrideRow): ManualOverrideRecord {
  return {
    junctionId: row.junction_id,
    direction: row.direction,
    operatorId: row.operator_id,
    reason: row.reason,
    requestId: row.request_id,
    expiresAt: row.expires_at,
    active: row.active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class OperatorRepository {
  constructor(private readonly db: SqliteDatabase) {}

  findRequestById(requestId: string): OperatorRequestRecord | null {
    const row = this.db.prepare(`SELECT * FROM operator_requests WHERE request_id = ?`).get(requestId) as Row | undefined;
    return row ? map(row) : null;
  }

  createRequest(input: Omit<OperatorRequestRecord, 'direction' | 'durationSeconds'> & { direction: VehicleDirection | null; durationSeconds: number | null }): OperatorRequestRecord {
    this.db.prepare(`
      INSERT INTO operator_requests (request_id, junction_id, command, operator_id, reason, direction, duration_seconds, status, response_json, created_at)
      VALUES (@requestId, @junctionId, @command, @operatorId, @reason, @direction, @durationSeconds, @status, @responseJson, @createdAt)
    `).run(input);
    return this.findRequestById(input.requestId)!;
  }

  getManualOverride(junctionId: string): ManualOverrideRecord | null {
    const row = this.db.prepare(`SELECT * FROM manual_overrides WHERE junction_id = ?`).get(junctionId) as OverrideRow | undefined;
    return row ? mapOverride(row) : null;
  }

  upsertManualOverride(input: ManualOverrideRecord): ManualOverrideRecord {
    this.db.prepare(`
      INSERT INTO manual_overrides (junction_id, direction, operator_id, reason, request_id, expires_at, active, created_at, updated_at)
      VALUES (@junctionId, @direction, @operatorId, @reason, @requestId, @expiresAt, @active, @createdAt, @updatedAt)
      ON CONFLICT(junction_id) DO UPDATE SET
        direction=excluded.direction,
        operator_id=excluded.operator_id,
        reason=excluded.reason,
        request_id=excluded.request_id,
        expires_at=excluded.expires_at,
        active=excluded.active,
        updated_at=excluded.updated_at
    `).run({ ...input, active: input.active ? 1 : 0 });
    return this.getManualOverride(input.junctionId)!;
  }

  deactivateManualOverride(junctionId: string, updatedAt: string): void {
    this.db.prepare(`UPDATE manual_overrides SET active = 0, updated_at = ? WHERE junction_id = ?`).run(updatedAt, junctionId);
  }

  listExpiredActiveOverrides(nowIso: string): ManualOverrideRecord[] {
    const rows = this.db.prepare(`SELECT * FROM manual_overrides WHERE active = 1 AND expires_at <= ?`).all(nowIso) as OverrideRow[];
    return rows.map(mapOverride);
  }
}
