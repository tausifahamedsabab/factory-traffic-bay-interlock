import { DomainError } from '../errors/domain-error.js';
import type { ControllerStatus, Junction, JunctionMode } from '../types/junction.types.js';
import { SIGNAL_PHASES, type SignalPhase } from '../types/signal.types.js';
import type { VehicleDirection } from '../types/vehicle.types.js';
import { canTransition } from '../state-machine/signal-state-machine.js';

const VALID_MODES: readonly JunctionMode[] = ['MANUAL', 'AUTO'];
const VALID_CONTROLLER_STATUSES: readonly ControllerStatus[] = [
  'ONLINE',
  'OFFLINE',
  'DEGRADED',
  'UNKNOWN',
];

export type DirectionSignalMap = Partial<Record<VehicleDirection, SignalPhase>>;

export interface ConflictRule {
  left: VehicleDirection;
  right: VehicleDirection;
}

/**
 * Authoritative assessment conflict pairs:
 * - NORTH and SOUTH must never be GREEN simultaneously.
 * - EAST and WEST must never be GREEN simultaneously.
 *
 * Architectural note: the persisted junction model stores a single phase
 * (GREEN/YELLOW/ALL_RED) plus a single scheduler active/requested direction,
 * so simultaneous directional greens cannot be represented as actual state.
 * This directional-map invariant is nevertheless enforced at every
 * command-generation / ACK-application boundary (see ControllerService and
 * JunctionService) so no caller can propose or confirm a conflicting pair.
 */
export const DEFAULT_CONFLICT_RULES: readonly ConflictRule[] = [
  { left: 'NORTH', right: 'SOUTH' },
  { left: 'EAST', right: 'WEST' },
];

export function findConflictingGreenPair(
  signals: DirectionSignalMap,
  conflictRules: readonly ConflictRule[] = DEFAULT_CONFLICT_RULES,
): ConflictRule | null {
  for (const rule of conflictRules) {
    if (signals[rule.left] === 'GREEN' && signals[rule.right] === 'GREEN') {
      return rule;
    }
  }
  return null;
}

export function isConflictingGreenPair(
  left: VehicleDirection,
  right: VehicleDirection,
  conflictRules: readonly ConflictRule[] = DEFAULT_CONFLICT_RULES,
): boolean {
  return conflictRules.some(
    (rule) =>
      (rule.left === left && rule.right === right) ||
      (rule.left === right && rule.right === left),
  );
}

export function assertNoConflictingGreenSignals(
  signals: DirectionSignalMap,
  conflictRules: readonly ConflictRule[] = DEFAULT_CONFLICT_RULES,
): void {
  const rule = findConflictingGreenPair(signals, conflictRules);
  if (rule) {
    throw new DomainError(
      'CONFLICTING_GREEN_SIGNAL',
      `Conflicting green signals detected: ${rule.left} and ${rule.right} cannot be GREEN at the same time.`,
      { left: rule.left, right: rule.right, signals },
    );
  }
}

/**
 * Validate a proposed directional GREEN against a currently-green direction.
 * Same-direction proposals and unrelated directions are allowed; a proposal
 * whose pair conflicts with the currently-green direction is rejected.
 * Callers must only pass a currently-green direction when the junction's
 * confirmed actual phase is GREEN (a direction being cleared through
 * YELLOW/ALL_RED is no longer simultaneously green).
 */
export function assertProposedGreenDirectionIsSafe(
  currentlyGreenDirection: VehicleDirection | null,
  proposedGreenDirection: VehicleDirection | null,
): void {
  if (!currentlyGreenDirection || !proposedGreenDirection) return;
  if (currentlyGreenDirection === proposedGreenDirection) return;
  assertNoConflictingGreenSignals({
    [currentlyGreenDirection]: 'GREEN',
    [proposedGreenDirection]: 'GREEN',
  });
}

export function assertValidSignalPhase(value: string): asserts value is SignalPhase {
  if (!SIGNAL_PHASES.includes(value as SignalPhase)) {
    throw new DomainError('INVALID_JUNCTION_STATE', `Invalid signal phase: ${value}`, {
      value,
      allowed: SIGNAL_PHASES,
    });
  }
}

export function assertValidJunctionState(junction: Junction): void {
  if (!junction.id.trim()) {
    throw new DomainError('INVALID_JUNCTION_STATE', 'Junction id must not be empty.');
  }
  if (!junction.name.trim()) {
    throw new DomainError('INVALID_JUNCTION_STATE', 'Junction name must not be empty.', {
      junctionId: junction.id,
    });
  }
  if (!VALID_MODES.includes(junction.mode)) {
    throw new DomainError('INVALID_JUNCTION_STATE', `Invalid junction mode: ${junction.mode}`, {
      junctionId: junction.id,
      mode: junction.mode,
    });
  }
  if (!VALID_CONTROLLER_STATUSES.includes(junction.controllerStatus)) {
    throw new DomainError(
      'INVALID_JUNCTION_STATE',
      `Invalid controller status: ${junction.controllerStatus}`,
      { junctionId: junction.id, controllerStatus: junction.controllerStatus },
    );
  }

  assertValidSignalPhase(junction.desiredState);
  assertValidSignalPhase(junction.actualState);

  if (junction.actualState !== junction.desiredState) {
    // While transitioning, the actual phase must be a valid step toward the desired phase.
    // The only legal in-flight states are YELLOW or ALL_RED moving toward GREEN.
    if (junction.actualState === 'GREEN' && junction.desiredState !== 'GREEN') {
      // GREEN desiring a non-GREEN means we should have already moved to YELLOW.
      // This is representable only at the moment of request; we allow only GREEN->YELLOW as first step.
      if (junction.desiredState !== 'YELLOW') {
        throw new DomainError(
          'INVALID_JUNCTION_STATE',
          `Junction ${junction.id} has inconsistent desired/actual state: actual GREEN can only move toward YELLOW.`,
          { junctionId: junction.id, desiredState: junction.desiredState, actualState: junction.actualState },
        );
      }
    }

    // Validate the actual state can legally progress toward desired state.
    if (junction.actualState === 'YELLOW' && junction.desiredState !== 'ALL_RED' && junction.desiredState !== 'GREEN') {
      throw new DomainError(
        'INVALID_JUNCTION_STATE',
        `Junction ${junction.id} has inconsistent transition state from YELLOW.`,
        { junctionId: junction.id, desiredState: junction.desiredState, actualState: junction.actualState },
      );
    }

    if (junction.actualState === 'ALL_RED' && junction.desiredState !== 'GREEN') {
      throw new DomainError(
        'INVALID_JUNCTION_STATE',
        `Junction ${junction.id} has inconsistent transition state from ALL_RED.`,
        { junctionId: junction.id, desiredState: junction.desiredState, actualState: junction.actualState },
      );
    }
  }

  // If actual is a timed phase, a deadline must exist.
  if ((junction.actualState === 'YELLOW' || junction.actualState === 'ALL_RED') && !junction.transitionDeadlineAt) {
    throw new DomainError(
      'INVALID_JUNCTION_STATE',
      `Junction ${junction.id} is in timed phase ${junction.actualState} but has no transition deadline.`,
      { junctionId: junction.id, actualState: junction.actualState },
    );
  }

  // If stable GREEN, no deadline should be required.
  if (junction.actualState === 'GREEN' && junction.desiredState === 'GREEN' && junction.transitionDeadlineAt) {
    throw new DomainError(
      'INVALID_JUNCTION_STATE',
      `Junction ${junction.id} is stable GREEN but still has a transition deadline.`,
      { junctionId: junction.id },
    );
  }

  // Sanity: actual->next must be legal when not stable.
  if (junction.actualState !== junction.desiredState) {
    // actual must be able to move eventually through legal steps
    if (junction.actualState === 'GREEN' && !canTransition('GREEN', 'YELLOW')) {
      throw new DomainError('INVALID_JUNCTION_STATE', 'Signal transition table is invalid.');
    }
  }
}

export function assertControllerSafeForSignalChange(status: ControllerStatus): void {
  if (status === 'OFFLINE' || status === 'UNKNOWN') {
    throw new DomainError(
      'CONTROLLER_UNSAFE',
      `Controller status ${status} is not safe for signal changes.`,
      { controllerStatus: status },
    );
  }
}
