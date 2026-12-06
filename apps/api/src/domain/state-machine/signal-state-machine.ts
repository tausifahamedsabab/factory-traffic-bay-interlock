import { DomainError } from '../errors/domain-error.js';
import {
  SIGNAL_DURATIONS_MS,
  type SignalPhase,
  type TimedSignalPhase,
} from '../types/signal.types.js';

const ALLOWED_TRANSITIONS: Record<SignalPhase, readonly SignalPhase[]> = {
  GREEN: ['YELLOW'],
  YELLOW: ['ALL_RED'],
  ALL_RED: ['GREEN'],
};

export function isTimedPhase(phase: SignalPhase): phase is TimedSignalPhase {
  return phase === 'YELLOW' || phase === 'ALL_RED';
}

export function getTransitionDurationMs(phase: TimedSignalPhase): number {
  return SIGNAL_DURATIONS_MS[phase];
}

export function canTransition(from: SignalPhase, to: SignalPhase): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertValidTransition(from: SignalPhase, to: SignalPhase): void {
  if (from === to) {
    throw new DomainError(
      'INVALID_SIGNAL_TRANSITION',
      `Transition from ${from} to ${to} is not allowed; signal is already ${from}.`,
      { from, to },
    );
  }

  if (!canTransition(from, to)) {
    throw new DomainError(
      'INVALID_SIGNAL_TRANSITION',
      `Invalid signal transition: ${from} -> ${to}. Allowed sequence is GREEN -> YELLOW -> ALL_RED -> GREEN.`,
      {
        from,
        to,
        allowedNext: ALLOWED_TRANSITIONS[from],
      },
    );
  }
}

export function getNextPhaseTowardDesired(
  actual: SignalPhase,
  desired: SignalPhase,
): SignalPhase | null {
  if (actual === desired) {
    return null;
  }

  // Mandatory sequence: GREEN -> YELLOW -> ALL_RED -> GREEN.
  switch (actual) {
    case 'GREEN':
      return 'YELLOW';
    case 'YELLOW':
      return 'ALL_RED';
    case 'ALL_RED':
      return 'GREEN';
    default: {
      const exhaustive: never = actual;
      throw new DomainError('INVALID_JUNCTION_STATE', `Unknown signal phase: ${String(exhaustive)}`);
    }
  }
}

export function computeTransitionDeadline(
  phase: SignalPhase,
  startedAt: Date,
): string | null {
  if (!isTimedPhase(phase)) {
    return null;
  }

  return new Date(startedAt.getTime() + getTransitionDurationMs(phase)).toISOString();
}

export function isTransitionDeadlineReached(
  deadlineAt: string | null,
  now: Date,
): boolean {
  if (deadlineAt === null) {
    return true;
  }

  const deadlineMs = Date.parse(deadlineAt);
  if (Number.isNaN(deadlineMs)) {
    throw new DomainError('INVALID_JUNCTION_STATE', 'Transition deadline is invalid.', {
      deadlineAt,
    });
  }

  return now.getTime() >= deadlineMs;
}
