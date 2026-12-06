import { describe, expect, it } from 'vitest';
import { DomainError } from '../errors/domain-error.js';
import {
  assertNoConflictingGreenSignals,
  assertProposedGreenDirectionIsSafe,
  findConflictingGreenPair,
  isConflictingGreenPair,
} from './safety-invariants.js';

describe('safety invariants (assessment conflict pairs)', () => {
  it('rejects NORTH + SOUTH both GREEN', () => {
    expect(() =>
      assertNoConflictingGreenSignals({
        NORTH: 'GREEN',
        SOUTH: 'GREEN',
        EAST: 'ALL_RED',
        WEST: 'ALL_RED',
      }),
    ).toThrowError(DomainError);

    try {
      assertNoConflictingGreenSignals({ NORTH: 'GREEN', SOUTH: 'GREEN' });
    } catch (error) {
      const domainError = error as DomainError;
      expect(domainError.code).toBe('CONFLICTING_GREEN_SIGNAL');
      expect(domainError.message).toMatch(/NORTH and SOUTH cannot be GREEN/);
    }
  });

  it('rejects EAST + WEST both GREEN', () => {
    expect(() =>
      assertNoConflictingGreenSignals({
        NORTH: 'ALL_RED',
        SOUTH: 'ALL_RED',
        EAST: 'GREEN',
        WEST: 'GREEN',
      }),
    ).toThrowError(DomainError);

    try {
      assertNoConflictingGreenSignals({ EAST: 'GREEN', WEST: 'GREEN' });
    } catch (error) {
      const domainError = error as DomainError;
      expect(domainError.code).toBe('CONFLICTING_GREEN_SIGNAL');
      expect(domainError.message).toMatch(/EAST and WEST cannot be GREEN/);
    }
  });

  it('allows single-direction greens and non-green combinations', () => {
    expect(() =>
      assertNoConflictingGreenSignals({
        NORTH: 'GREEN',
        SOUTH: 'ALL_RED',
        EAST: 'ALL_RED',
        WEST: 'ALL_RED',
      }),
    ).not.toThrow();

    expect(() =>
      assertNoConflictingGreenSignals({
        NORTH: 'ALL_RED',
        SOUTH: 'ALL_RED',
        EAST: 'YELLOW',
        WEST: 'ALL_RED',
      }),
    ).not.toThrow();

    expect(() =>
      assertNoConflictingGreenSignals({
        NORTH: 'YELLOW',
        SOUTH: 'GREEN',
        EAST: 'ALL_RED',
        WEST: 'YELLOW',
      }),
    ).not.toThrow();
  });

  it('identifies conflicting pairs via helpers', () => {
    expect(isConflictingGreenPair('NORTH', 'SOUTH')).toBe(true);
    expect(isConflictingGreenPair('SOUTH', 'NORTH')).toBe(true);
    expect(isConflictingGreenPair('EAST', 'WEST')).toBe(true);
    expect(isConflictingGreenPair('NORTH', 'NORTH')).toBe(false);
    expect(findConflictingGreenPair({ NORTH: 'GREEN', SOUTH: 'GREEN' })).toEqual({
      left: 'NORTH',
      right: 'SOUTH',
    });
    expect(findConflictingGreenPair({ NORTH: 'GREEN', SOUTH: 'YELLOW' })).toBeNull();
  });

  it('validates a proposed green direction against the currently-green direction', () => {
    expect(() => assertProposedGreenDirectionIsSafe('NORTH', 'SOUTH')).toThrowError(DomainError);
    expect(() => assertProposedGreenDirectionIsSafe('EAST', 'WEST')).toThrowError(DomainError);
    expect(() => assertProposedGreenDirectionIsSafe('NORTH', 'NORTH')).not.toThrow();
    expect(() => assertProposedGreenDirectionIsSafe(null, 'SOUTH')).not.toThrow();
    expect(() => assertProposedGreenDirectionIsSafe('NORTH', null)).not.toThrow();
  });
});
