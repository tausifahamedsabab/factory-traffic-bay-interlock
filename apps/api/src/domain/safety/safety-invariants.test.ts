import { describe, expect, it } from 'vitest';
import { DomainError } from '../errors/domain-error.js';
import { assertNoConflictingGreenSignals } from './safety-invariants.js';

describe('safety invariants', () => {
  it('rejects conflicting green signals', () => {
    expect(() =>
      assertNoConflictingGreenSignals({
        NORTH: 'GREEN',
        SOUTH: 'ALL_RED',
        EAST: 'GREEN',
        WEST: 'ALL_RED',
      }),
    ).toThrowError(DomainError);

    try {
      assertNoConflictingGreenSignals({
        NORTH: 'GREEN',
        EAST: 'GREEN',
      });
    } catch (error) {
      const domainError = error as DomainError;
      expect(domainError.code).toBe('CONFLICTING_GREEN_SIGNAL');
      expect(domainError.message).toMatch(/cannot be GREEN/);
    }
  });

  it('allows non-conflicting signal combinations', () => {
    expect(() =>
      assertNoConflictingGreenSignals({
        NORTH: 'GREEN',
        SOUTH: 'GREEN',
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
  });
});
