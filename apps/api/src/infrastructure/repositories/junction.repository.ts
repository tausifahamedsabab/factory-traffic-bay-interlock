import type { SqliteDatabase } from '../database/sqlite.js';
import type {
  ControllerStatus,
  CreateJunctionInput,
  Junction,
  JunctionMode,
  JunctionRecord,
} from '../../domain/types/junction.types.js';
import type { SignalPhase } from '../../domain/types/signal.types.js';

function mapJunction(record: JunctionRecord): Junction {
  return {
    id: record.id,
    name: record.name,
    mode: record.mode,
    desiredState: record.desired_state,
    actualState: record.actual_state,
    controllerStatus: record.controller_status,
    transitionStartedAt: record.transition_started_at,
    transitionDeadlineAt: record.transition_deadline_at,
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  };
}

export interface JunctionStateUpdate {
  desiredState: SignalPhase;
  actualState: SignalPhase;
  controllerStatus: ControllerStatus;
  transitionStartedAt: string | null;
  transitionDeadlineAt: string | null;
  updatedAt: string;
}

export class JunctionRepository {
  constructor(private readonly db: SqliteDatabase) {}

  create(input: CreateJunctionInput, now: Date = new Date()): Junction {
    const timestamp = now.toISOString();
    const record: JunctionRecord = {
      id: input.id,
      name: input.name,
      mode: input.mode ?? 'MANUAL',
      desired_state: input.desiredState ?? 'GREEN',
      actual_state: input.actualState ?? 'GREEN',
      controller_status: input.controllerStatus ?? 'UNKNOWN',
      transition_started_at: null,
      transition_deadline_at: null,
      created_at: timestamp,
      updated_at: timestamp,
    };

    this.db
      .prepare(
        `
        INSERT INTO junctions (
          id, name, mode, desired_state, actual_state, controller_status,
          transition_started_at, transition_deadline_at, created_at, updated_at
        ) VALUES (
          @id, @name, @mode, @desired_state, @actual_state, @controller_status,
          @transition_started_at, @transition_deadline_at, @created_at, @updated_at
        )
      `,
      )
      .run(record);

    return mapJunction(record);
  }

  findById(id: string): Junction | null {
    const row = this.db
      .prepare(`SELECT * FROM junctions WHERE id = ?`)
      .get(id) as JunctionRecord | undefined;
    return row ? mapJunction(row) : null;
  }

  list(): Junction[] {
    const rows = this.db
      .prepare(`SELECT * FROM junctions ORDER BY id ASC`)
      .all() as JunctionRecord[];
    return rows.map(mapJunction);
  }

  updateState(id: string, update: JunctionStateUpdate): Junction | null {
    const result = this.db
      .prepare(
        `
        UPDATE junctions
        SET desired_state = @desiredState,
            actual_state = @actualState,
            controller_status = @controllerStatus,
            transition_started_at = @transitionStartedAt,
            transition_deadline_at = @transitionDeadlineAt,
            updated_at = @updatedAt
        WHERE id = @id
      `,
      )
      .run({ id, ...update });

    if (result.changes === 0) {
      return null;
    }

    return this.findById(id);
  }

  updateMode(id: string, mode: JunctionMode, updatedAt: string): Junction | null {
    const result = this.db
      .prepare(`UPDATE junctions SET mode = ?, updated_at = ? WHERE id = ?`)
      .run(mode, updatedAt, id);
    if (result.changes === 0) {
      return null;
    }
    return this.findById(id);
  }

  updateControllerStatus(
    id: string,
    controllerStatus: ControllerStatus,
    updatedAt: string,
  ): Junction | null {
    const result = this.db
      .prepare(`UPDATE junctions SET controller_status = ?, updated_at = ? WHERE id = ?`)
      .run(controllerStatus, updatedAt, id);
    if (result.changes === 0) {
      return null;
    }
    return this.findById(id);
  }
}
