import { describe, expect, it } from 'vitest';
import { DomainError } from '../errors/domain-error.js';
import type { Junction } from '../types/junction.types.js';
import {
  advanceSignalTransition,
  requestSignalPhaseChange,
} from './junction-transition.js';
import { assertValidTransition } from './signal-state-machine.js';

function makeJunction(overrides: Partial<Junction> = {}): Junction {
  return {
    id: 'J-1',
    name: 'Main Gate',
    mode: 'MANUAL',
    desiredState: 'GREEN',
    actualState: 'GREEN',
    controllerStatus: 'ONLINE',
    transitionStartedAt: null,
    transitionDeadlineAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('signal state machine', () => {
  it('allows the mandatory GREEN -> YELLOW -> ALL_RED -> GREEN sequence with timing', () => {
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const t5 = new Date('2026-01-01T00:00:05.000Z');
    const t7 = new Date('2026-01-01T00:00:07.000Z');

    const green = makeJunction();

    const toYellow = requestSignalPhaseChange(green, 'ALL_RED', t0);
    expect(toYellow.changed).toBe(true);
    expect(toYellow.actualState).toBe('YELLOW');
    expect(toYellow.desiredState).toBe('ALL_RED');
    expect(toYellow.transitionDeadlineAt).toBe('2026-01-01T00:00:05.000Z');
    expect(toYellow.completed).toBe(false);

    const yellowJunction = makeJunction({
      desiredState: toYellow.desiredState,
      actualState: toYellow.actualState,
      transitionStartedAt: toYellow.transitionStartedAt,
      transitionDeadlineAt: toYellow.transitionDeadlineAt,
    });

    const beforeDeadline = advanceSignalTransition(yellowJunction, new Date('2026-01-01T00:00:04.999Z'));
    expect(beforeDeadline).toBeNull();

    const toAllRed = advanceSignalTransition(yellowJunction, t5);
    expect(toAllRed).not.toBeNull();
    expect(toAllRed?.actualState).toBe('ALL_RED');
    expect(toAllRed?.desiredState).toBe('ALL_RED');
    expect(toAllRed?.transitionDeadlineAt).toBe('2026-01-01T00:00:07.000Z');
    expect(toAllRed?.completed).toBe(true);
  });

  it('completes a full cycle back to GREEN when desired is GREEN after ALL_RED', () => {
    const t0 = new Date('2026-01-01T00:00:00.000Z');
    const t5 = new Date('2026-01-01T00:00:05.000Z');
    const t7 = new Date('2026-01-01T00:00:07.000Z');

    // Start from GREEN and request GREEN as ultimate target is forbidden.
    // Instead model a cycle: GREEN -> YELLOW -> ALL_RED -> GREEN by requesting YELLOW then GREEN.
    const green = makeJunction();
    const toYellow = requestSignalPhaseChange(green, 'YELLOW', t0);
    expect(toYellow.actualState).toBe('YELLOW');
    expect(toYellow.desiredState).toBe('YELLOW');

    // After YELLOW, request transition onward to GREEN (ultimate) by asking for GREEN while ALL_RED.
    const atYellow = makeJunction({
      actualState: 'YELLOW',
      desiredState: 'YELLOW',
      transitionStartedAt: toYellow.transitionStartedAt,
      transitionDeadlineAt: toYellow.transitionDeadlineAt,
    });

    // Move to ALL_RED by requesting ALL_RED once yellow phase is stable in our model.
    const toAllRed = requestSignalPhaseChange(atYellow, 'ALL_RED', t5);
    expect(toAllRed.actualState).toBe('ALL_RED');
    expect(toAllRed.desiredState).toBe('ALL_RED');
    expect(toAllRed.transitionDeadlineAt).toBe('2026-01-01T00:00:07.000Z');

    const atAllRed = makeJunction({
      actualState: 'ALL_RED',
      desiredState: 'ALL_RED',
      transitionStartedAt: toAllRed.transitionStartedAt,
      transitionDeadlineAt: toAllRed.transitionDeadlineAt,
    });

    const toGreen = requestSignalPhaseChange(atAllRed, 'GREEN', t7);
    expect(toGreen.actualState).toBe('GREEN');
    expect(toGreen.desiredState).toBe('GREEN');
    expect(toGreen.transitionDeadlineAt).toBeNull();
    expect(toGreen.completed).toBe(true);
  });

  it('rejects direct GREEN to GREEN transition', () => {
    const junction = makeJunction({ actualState: 'GREEN', desiredState: 'GREEN' });

    expect(() => requestSignalPhaseChange(junction, 'GREEN', new Date('2026-01-01T00:00:00.000Z'))).toThrowError(
      DomainError,
    );

    try {
      requestSignalPhaseChange(junction, 'GREEN', new Date('2026-01-01T00:00:00.000Z'));
    } catch (error) {
      const domainError = error as DomainError;
      expect(domainError.code).toBe('INVALID_SIGNAL_TRANSITION');
      expect(domainError.message).toMatch(/GREEN to GREEN/);
    }
  });

  it('rejects invalid transitions', () => {
    expect(() => assertValidTransition('GREEN', 'ALL_RED')).toThrowError(DomainError);
    expect(() => assertValidTransition('YELLOW', 'GREEN')).toThrowError(DomainError);
    expect(() => assertValidTransition('ALL_RED', 'YELLOW')).toThrowError(DomainError);

    try {
      assertValidTransition('GREEN', 'ALL_RED');
    } catch (error) {
      const domainError = error as DomainError;
      expect(domainError.code).toBe('INVALID_SIGNAL_TRANSITION');
      expect(domainError.details).toMatchObject({ from: 'GREEN', to: 'ALL_RED' });
    }
  });

  it('rejects a new request while a transition is already in progress', () => {
    const junction = makeJunction({
      actualState: 'YELLOW',
      desiredState: 'ALL_RED',
      transitionStartedAt: '2026-01-01T00:00:00.000Z',
      transitionDeadlineAt: '2026-01-01T00:00:05.000Z',
    });

    expect(() => requestSignalPhaseChange(junction, 'GREEN', new Date('2026-01-01T00:00:01.000Z'))).toThrowError(
      DomainError,
    );
  });
});
