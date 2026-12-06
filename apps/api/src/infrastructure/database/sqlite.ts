import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type SqliteDatabase = Database.Database;

export interface OpenDatabaseOptions {
  filename: string;
  migrate?: boolean;
}

export function openDatabase(options: OpenDatabaseOptions): SqliteDatabase {
  const { filename, migrate = true } = options;

  if (filename !== ':memory:' && !filename.startsWith('file:')) {
    const dir = path.dirname(filename);
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new Database(filename);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');

  if (migrate) {
    applySchema(db);
  }

  return db;
}

export function applySchema(db: SqliteDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS junctions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('MANUAL', 'AUTO')),
      desired_state TEXT NOT NULL CHECK (desired_state IN ('GREEN', 'YELLOW', 'ALL_RED')),
      actual_state TEXT NOT NULL CHECK (actual_state IN ('GREEN', 'YELLOW', 'ALL_RED')),
      controller_status TEXT NOT NULL CHECK (controller_status IN ('ONLINE', 'OFFLINE', 'DEGRADED', 'UNKNOWN')),
      transition_started_at TEXT NULL,
      transition_deadline_at TEXT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS vehicle_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      junction_id TEXT NOT NULL,
      event_id TEXT NOT NULL UNIQUE,
      vehicle_id TEXT NOT NULL,
      vehicle_type TEXT NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('NORTH', 'SOUTH', 'EAST', 'WEST')),
      sequence_no INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (junction_id) REFERENCES junctions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      junction_id TEXT NULL,
      event_type TEXT NOT NULL,
      description TEXT NOT NULL,
      metadata TEXT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (junction_id) REFERENCES junctions(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS junction_queues (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      junction_id TEXT NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('NORTH', 'SOUTH', 'EAST', 'WEST')),
      vehicle_id TEXT NOT NULL,
      vehicle_type TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      sequence_no INTEGER NOT NULL,
      arrived_at TEXT NOT NULL,
      FOREIGN KEY (junction_id) REFERENCES junctions(id) ON DELETE CASCADE,
      UNIQUE (junction_id, vehicle_id)
    );

    CREATE TABLE IF NOT EXISTS vehicle_sequence_state (
      junction_id TEXT NOT NULL,
      vehicle_id TEXT NOT NULL,
      last_sequence_no INTEGER NOT NULL,
      last_event_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (junction_id, vehicle_id),
      FOREIGN KEY (junction_id) REFERENCES junctions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS junction_scheduler_state (
      junction_id TEXT PRIMARY KEY,
      active_direction TEXT NULL CHECK (active_direction IN ('NORTH', 'SOUTH', 'EAST', 'WEST') OR active_direction IS NULL),
      requested_direction TEXT NULL CHECK (requested_direction IN ('NORTH', 'SOUTH', 'EAST', 'WEST') OR requested_direction IS NULL),
      emergency_mode INTEGER NOT NULL DEFAULT 0 CHECK (emergency_mode IN (0, 1)),
      emergency_direction TEXT NULL CHECK (emergency_direction IN ('NORTH', 'SOUTH', 'EAST', 'WEST') OR emergency_direction IS NULL),
      last_decision_at TEXT NULL,
      last_decision_reason TEXT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (junction_id) REFERENCES junctions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS controller_commands (
      id TEXT PRIMARY KEY,
      junction_id TEXT NOT NULL,
      requested_phase TEXT NOT NULL CHECK (requested_phase IN ('GREEN', 'YELLOW', 'ALL_RED')),
      requested_direction TEXT NULL CHECK (requested_direction IN ('NORTH', 'SOUTH', 'EAST', 'WEST') OR requested_direction IS NULL),
      status TEXT NOT NULL CHECK (status IN ('PENDING', 'ACKED', 'NACKED', 'TIMED_OUT', 'OFFLINE', 'REJECTED')),
      outcome TEXT NULL,
      reason TEXT NULL,
      reported_phase TEXT NULL CHECK (reported_phase IN ('GREEN', 'YELLOW', 'ALL_RED') OR reported_phase IS NULL),
      reported_direction TEXT NULL CHECK (reported_direction IN ('NORTH', 'SOUTH', 'EAST', 'WEST') OR reported_direction IS NULL),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      acked_at TEXT NULL,
      timeout_at TEXT NULL,
      FOREIGN KEY (junction_id) REFERENCES junctions(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_controller_commands_junction_status
      ON controller_commands (junction_id, status, created_at);

    CREATE TABLE IF NOT EXISTS operator_requests (
      request_id TEXT PRIMARY KEY,
      junction_id TEXT NOT NULL,
      command TEXT NOT NULL,
      operator_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      direction TEXT NULL CHECK (direction IN ('NORTH','SOUTH','EAST','WEST') OR direction IS NULL),
      duration_seconds INTEGER NULL,
      status TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (junction_id) REFERENCES junctions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS manual_overrides (
      junction_id TEXT PRIMARY KEY,
      direction TEXT NOT NULL CHECK (direction IN ('NORTH','SOUTH','EAST','WEST')),
      operator_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      request_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (junction_id) REFERENCES junctions(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_vehicle_events_junction_timestamp
      ON vehicle_events (junction_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_vehicle_events_junction_sequence
      ON vehicle_events (junction_id, sequence_no);
    CREATE INDEX IF NOT EXISTS idx_vehicle_events_vehicle
      ON vehicle_events (vehicle_id);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_junction_created
      ON audit_logs (junction_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_event_type
      ON audit_logs (event_type);
    CREATE INDEX IF NOT EXISTS idx_junction_queues_junction_direction_priority
      ON junction_queues (junction_id, direction, priority DESC, sequence_no ASC);
  `);
}
