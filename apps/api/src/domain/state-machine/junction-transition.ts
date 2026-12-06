import { DomainError } from '../errors/domain-error.js';
import type { Junction } from '../types/junction.types.js';
import type { SignalPhase } from '../types/signal.types.js';
import { assertValidJunctionState } from '../safety/safety-invariants.js';
import {
  assertValidTransition,
  computeTransitionDeadline,
  getNextPhaseTowardDesired,
  isTimedPhase,
  isTransitionDeadlineReached,
} from './signal-state-machine.js';

export interface JunctionTransitionResult {
  desiredState: SignalPhase;
  actualState: SignalPhase;
  transitionStartedAt: string | null;
  transitionDeadlineAt: string | null;
  changed: boolean;
  completed: boolean;
}

function toResult(junction: Junction, changed: boolean): JunctionTransitionResult {
  const completed = junction.actualState === junction.desiredState;
  return {
    desiredState: junction.desiredState,
    actualState: junction.actualState,
    transitionStartedAt: junction.transitionStartedAt,
    transitionDeadlineAt: junction.transitionDeadlineAt,
    changed,
    completed,
  };
}

/**
 * Request a desired signal phase change.
 *
 * - Desired state is updated immediately.
 * - Actual state only moves through the mandatory sequence:
 *   GREEN -> YELLOW -> ALL_RED -> GREEN.
 * - Timed phases receive a deterministic deadline based on `now`.
 * - No blocking sleep is used.
 */
export function requestSignalPhaseChange(
  junction: Junction,
  requestedDesired: SignalPhase,
  now: Date,
): JunctionTransitionResult {
  assertValidJunctionState(junction);

  if (junction.actualState !== junction.desiredState) {
    throw new DomainError(
      'TRANSITION_IN_PROGRESS',
      `Junction ${junction.id} is already transitioning (${junction.actualState} -> ${junction.desiredState}).`,
      {
        junctionId: junction.id,
        actualState: junction.actualState,
        desiredState: junction.desiredState,
      },
    );
  }

  if (requestedDesired === junction.actualState) {
    if (junction.actualState === 'GREEN') {
      throw new DomainError(
        'INVALID_SIGNAL_TRANSITION',
        'Direct GREEN to GREEN transition is forbidden. Use the mandatory GREEN -> YELLOW -> ALL_RED -> GREEN sequence.',
        { junctionId: junction.id, from: 'GREEN', to: 'GREEN' },
      );
    }

    return toResult(junction, false);
  }

  const nextPhase = getNextPhaseTowardDesired(junction.actualState, requestedDesired);
  if (nextPhase === null) {
    return toResult(junction, false);
  }

  assertValidTransition(junction.actualState, nextPhase);

  const startedAt = now.toISOString();
  const transitionDeadlineAt = computeTransitionDeadline(nextPhase, now);

  return {
    desiredState: requestedDesired,
    actualState: nextPhase,
    transitionStartedAt: startedAt,
    transitionDeadlineAt,
    changed: true,
    completed: nextPhase === requestedDesired,
  };
}

/**
 * Advance a junction's actual state when its current timed phase deadline has passed.
 * Returns null when no advancement is due.
 */
export function advanceSignalTransition(
  junction: Junction,
  now: Date,
): JunctionTransitionResult | null {
  assertValidJunctionState(junction);

  if (junction.actualState === junction.desiredState) {
    return null;
  }

  if (!isTimedPhase(junction.actualState)) {
    throw new DomainError(
      'INVALID_JUNCTION_STATE',
      `Junction ${junction.id} is in non-timed transitional state ${junction.actualState}.`,
      { junctionId: junction.id, actualState: junction.actualState },
    );
  }

  if (!isTransitionDeadlineReached(junction.transitionDeadlineAt, now)) {
    return null;
  }

  const nextPhase = getNextPhaseTowardDesired(junction.actualState, junction.desiredState);
  if (nextPhase === null) {
    return null;
  }

  assertValidTransition(junction.actualState, nextPhase);

  const startedAt = now.toISOString();
  const transitionDeadlineAt = computeTransitionDeadline(nextPhase, now);

  return {
    desiredState: junction.desiredState,
    actualState: nextPhase,
    transitionStartedAt: startedAt,
    transitionDeadlineAt,
    changed: true,
    completed: nextPhase === junction.desiredState,
  };
}

export function assertTransitionCanAdvance(junction: Junction, now: Date): void {
  const result = advanceSignalTransition(junction, now);
  if (result === null && junction.actualState !== junction.desiredState) {
    throw new DomainError(
      'TRANSITION_NOT_DUE',
      `Junction ${junction.id} transition deadline has not been reached.`,
      {
        junctionId: junction.id,
        actualState: junction.actualState,
        desiredState: junction.desiredState,
        transitionDeadlineAt: junction.transitionDeadlineAt,
        now: now.toISOString(),
      },
    );
  }
}
