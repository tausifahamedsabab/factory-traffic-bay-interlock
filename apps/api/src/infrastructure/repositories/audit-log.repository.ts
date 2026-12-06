import type { SqliteDatabase } from '../database/sqlite.js';

export interface AuditLog {
  id: number;
  junctionId: string | null;
  eventType: string;
  description: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

interface AuditLogRecord {
  id: number;
  junction_id: string | null;
  event_type: string;
  description: string;
  metadata: string | null;
  created_at: string;
}

export interface CreateAuditLogInput {
  junctionId?: string | null;
  eventType: string;
  description: string;
  metadata?: Record<string, unknown> | null;
  createdAt?: string;
}

function mapAuditLog(record: AuditLogRecord): AuditLog {
  return {
    id: record.id,
    junctionId: record.junction_id,
    eventType: record.event_type,
    description: record.description,
    metadata: record.metadata ? (JSON.parse(record.metadata) as Record<string, unknown>) : null,
    createdAt: record.created_at,
  };
}

export class AuditLogRepository {
  constructor(private readonly db: SqliteDatabase) {}

  create(input: CreateAuditLogInput): AuditLog {
    const createdAt = input.createdAt ?? new Date().toISOString();
    const result = this.db
      .prepare(
        `
        INSERT INTO audit_logs (junction_id, event_type, description, metadata, created_at)
        VALUES (@junctionId, @eventType, @description, @metadata, @createdAt)
      `,
      )
      .run({
        junctionId: input.junctionId ?? null,
        eventType: input.eventType,
        description: input.description,
        metadata: input.metadata ? JSON.stringify(input.metadata) : null,
        createdAt,
      });

    const row = this.db
      .prepare(`SELECT * FROM audit_logs WHERE id = ?`)
      .get(Number(result.lastInsertRowid)) as AuditLogRecord;
    return mapAuditLog(row);
  }

  listForJunction(junctionId: string): AuditLog[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM audit_logs WHERE junction_id = ? ORDER BY id ASC`,
      )
      .all(junctionId) as AuditLogRecord[];
    return rows.map(mapAuditLog);
  }

  listRecent(limit = 100): AuditLog[] {
    const rows = this.db
      .prepare(`SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?`)
      .all(limit) as AuditLogRecord[];
    return rows.map(mapAuditLog);
  }
}
