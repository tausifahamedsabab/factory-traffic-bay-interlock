import { DomainError } from '../../domain/errors/domain-error.js';
import {
  advanceSignalTransition,
  requestSignalPhaseChange,
  type JunctionTransitionResult,
} from '../../domain/state-machine/junction-transition.js';
import { assertNoConflictingGreenSignals } from '../../domain/safety/safety-invariants.js';
import type {
  CreateJunctionInput,
  Junction,
} from '../../domain/types/junction.types.js';
import type { SignalPhase } from '../../domain/types/signal.types.js';
import type { VehicleDirection } from '../../domain/types/vehicle.types.js';
import { AuditLogRepository } from '../../infrastructure/repositories/audit-log.repository.js';
import { JunctionRepository } from '../../infrastructure/repositories/junction.repository.js';
import { JunctionLock } from './junction-lock.js';

export interface SignalChangeRequest {
  junctionId: string;
  requestedDesiredState: SignalPhase;
  actor?: string;
  reason?: string;
  // Optional safety context: when switching to GREEN, the caller can declare which
  // direction will be green so conflicting-green rules can be enforced.
  activeDirection?: VehicleDirection;
  conflictingDirections?: Partial<Record<VehicleDirection, SignalPhase>>;
}

export interface SignalChangeOutcome {
  junction: Junction;
  transition: JunctionTransitionResult;
}

export class JunctionService {
  constructor(
    private readonly junctionRepository: JunctionRepository,
    private readonly auditLogRepository: AuditLogRepository,
    private readonly lock: JunctionLock = new JunctionLock(),
  ) {}

  async createJunction(input: CreateJunctionInput, now: Date = new Date()): Promise<Junction> {
    return this.lock.runExclusive(input.id, () => {
      const existing = this.junctionRepository.findById(input.id);
      if (existing) {
        throw new DomainError('JUNCTION_ALREADY_EXISTS', `Junction ${input.id} already exists.`, {
          junctionId: input.id,
        });
      }

      const junction = this.junctionRepository.create(
        {
          ...input,
          controllerStatus: input.controllerStatus ?? 'UNKNOWN',
        },
        now,
      );

      this.auditLogRepository.create({
        junctionId: junction.id,
        eventType: 'JUNCTION_CREATED',
        description: `Junction ${junction.id} created.`,
        metadata: {
          name: junction.name,
          mode: junction.mode,
          desiredState: junction.desiredState,
          actualState: junction.actualState,
          controllerStatus: junction.controllerStatus,
        },
        createdAt: now.toISOString(),
      });

      return junction;
    });
  }

  getJunction(junctionId: string): Junction {
    const junction = this.junctionRepository.findById(junctionId);
    if (!junction) {
      throw new DomainError('JUNCTION_NOT_FOUND', `Junction ${junctionId} was not found.`, {
        junctionId,
      });
    }
    return junction;
  }

  listJunctions(): Junction[] {
    return this.junctionRepository.list();
  }

  async requestSignalChange(
    request: SignalChangeRequest,
    now: Date = new Date(),
  ): Promise<SignalChangeOutcome> {
    return this.lock.runExclusive(request.junctionId, () => {
      const junction = this.getJunction(request.junctionId);

      // Safety: never activate conflicting green signals.
      if (request.requestedDesiredState === 'GREEN' && request.conflictingDirections) {
        const proposed = { ...request.conflictingDirections };
        if (request.activeDirection) {
          proposed[request.activeDirection] = 'GREEN';
        }
        assertNoConflictingGreenSignals(proposed);
      }

      const transition = requestSignalPhaseChange(junction, request.requestedDesiredState, now);
      if (!transition.changed) {
        return { junction, transition };
      }

      const updated = this.junctionRepository.updateState(junction.id, {
        desiredState: transition.desiredState,
        actualState: transition.actualState,
        controllerStatus: junction.controllerStatus,
        transitionStartedAt: transition.transitionStartedAt,
        transitionDeadlineAt: transition.transitionDeadlineAt,
        updatedAt: now.toISOString(),
      });

      if (!updated) {
        throw new DomainError('JUNCTION_NOT_FOUND', `Junction ${junction.id} was not found.`, {
          junctionId: junction.id,
        });
      }

      this.auditLogRepository.create({
        junctionId: junction.id,
        eventType: 'SIGNAL_TRANSITION_REQUESTED',
        description: `Signal transition requested for junction ${junction.id}: ${junction.actualState} -> ${transition.actualState} (desired ${transition.desiredState}).`,
        metadata: {
          actor: request.actor ?? null,
          reason: request.reason ?? null,
          previousDesiredState: junction.desiredState,
          previousActualState: junction.actualState,
          requestedDesiredState: request.requestedDesiredState,
          nextActualState: transition.actualState,
          nextDesiredState: transition.desiredState,
          transitionDeadlineAt: transition.transitionDeadlineAt,
        },
        createdAt: now.toISOString(),
      });

      return { junction: updated, transition };
    });
  }

  async advanceTransitionIfDue(
    junctionId: string,
    now: Date = new Date(),
  ): Promise<SignalChangeOutcome | null> {
    return this.lock.runExclusive(junctionId, () => {
      const junction = this.getJunction(junctionId);
      const transition = advanceSignalTransition(junction, now);
      if (!transition) {
        return null;
      }

      const updated = this.junctionRepository.updateState(junction.id, {
        desiredState: transition.desiredState,
        actualState: transition.actualState,
        controllerStatus: junction.controllerStatus,
        transitionStartedAt: transition.transitionStartedAt,
        transitionDeadlineAt: transition.transitionDeadlineAt,
        updatedAt: now.toISOString(),
      });

      if (!updated) {
        throw new DomainError('JUNCTION_NOT_FOUND', `Junction ${junction.id} was not found.`, {
          junctionId: junction.id,
        });
      }

      this.auditLogRepository.create({
        junctionId: junction.id,
        eventType: transition.completed
          ? 'SIGNAL_TRANSITION_COMPLETED'
          : 'SIGNAL_TRANSITION_ADVANCED',
        description: `Signal transition ${transition.completed ? 'completed' : 'advanced'} for junction ${junction.id}: ${junction.actualState} -> ${transition.actualState}.`,
        metadata: {
          previousActualState: junction.actualState,
          previousDesiredState: junction.desiredState,
          nextActualState: transition.actualState,
          nextDesiredState: transition.desiredState,
          transitionDeadlineAt: transition.transitionDeadlineAt,
          completed: transition.completed,
        },
        createdAt: now.toISOString(),
      });

      return { junction: updated, transition };
    });
  }
}
