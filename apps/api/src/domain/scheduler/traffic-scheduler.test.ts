import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SCHEDULER_CONFIG,
  selectDirection,
  type DirectionQueueCandidate,
} from './traffic-scheduler.js';

const NOW = new Date('2026-01-01T00:01:00.000Z');

function emptyCandidates(): DirectionQueueCandidate[] {
  return [
    { direction: 'NORTH', queueSize: 0, highestPriority: 0, hasEmergency: false, oldestArrivedAt: null },
    { direction: 'SOUTH', queueSize: 0, highestPriority: 0, hasEmergency: false, oldestArrivedAt: null },
    { direction: 'EAST', queueSize: 0, highestPriority: 0, hasEmergency: false, oldestArrivedAt: null },
    { direction: 'WEST', queueSize: 0, highestPriority: 0, hasEmergency: false, oldestArrivedAt: null },
  ];
}

describe('traffic scheduler (deterministic)', () => {
  it('Emergency beats Truck', () => {
    const candidates = emptyCandidates();
    candidates[0] = { direction: 'NORTH', queueSize: 1, highestPriority: 3, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:00.000Z' }; // TRUCK
    candidates[1] = { direction: 'SOUTH', queueSize: 1, highestPriority: 4, hasEmergency: true, oldestArrivedAt: '2026-01-01T00:00:59.000Z' }; // EMERGENCY
    const decision = selectDirection(candidates, NOW);
    expect(decision.selectedDirection).toBe('SOUTH');
    expect(decision.reason).toBe('EMERGENCY_PREEMPTION');
  });

  it('Truck beats Forklift', () => {
    const candidates = emptyCandidates();
    candidates[2] = { direction: 'EAST', queueSize: 1, highestPriority: 2, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:30.000Z' }; // 30s wait
    candidates[3] = { direction: 'WEST', queueSize: 1, highestPriority: 3, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:30.000Z' }; // 30s wait
    const decision = selectDirection(candidates, NOW);
    expect(decision.selectedDirection).toBe('WEST');
  });

  it('Forklift beats Employee Vehicle', () => {
    const candidates = emptyCandidates();
    candidates[0] = { direction: 'NORTH', queueSize: 1, highestPriority: 1, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:30.000Z' }; // 30s
    candidates[1] = { direction: 'SOUTH', queueSize: 1, highestPriority: 2, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:30.000Z' }; // 30s
    const decision = selectDirection(candidates, NOW);
    expect(decision.selectedDirection).toBe('SOUTH');
  });

  it('larger queue affects scheduling as documented (queue bonus)', () => {
    const candidates = emptyCandidates();
    // Same priority and similar wait, different queue sizes.
    candidates[0] = { direction: 'NORTH', queueSize: 1, highestPriority: 3, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:30.000Z' };
    candidates[1] = { direction: 'SOUTH', queueSize: 8, highestPriority: 3, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:30.000Z' };
    const decision = selectDirection(candidates, NOW);
    expect(decision.selectedDirection).toBe('SOUTH');
    const north = decision.scores.find((s) => s.direction === 'NORTH')!;
    const south = decision.scores.find((s) => s.direction === 'SOUTH')!;
    expect(south.queueBonus).toBeGreaterThan(north.queueBonus);
  });

  it('longer waiting time affects scheduling as documented (waiting bonus)', () => {
    const candidates = emptyCandidates();
    candidates[0] = { direction: 'NORTH', queueSize: 1, highestPriority: 2, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:50.000Z' }; // 10s wait
    candidates[1] = { direction: 'SOUTH', queueSize: 1, highestPriority: 2, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:00.000Z' }; // 60s wait
    const decision = selectDirection(candidates, NOW);
    expect(decision.selectedDirection).toBe('SOUTH');
    const south = decision.scores.find((s) => s.direction === 'SOUTH')!;
    const north = decision.scores.find((s) => s.direction === 'NORTH')!;
    expect(south.waitingBonus).toBeGreaterThan(north.waitingBonus);
  });

  it('starvation protection works (long wait gets significant bonus)', () => {
    const candidates = emptyCandidates();
    // High-priority busy north, but south has waited over threshold.
    candidates[0] = { direction: 'NORTH', queueSize: 10, highestPriority: 3, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:50.000Z' };
    candidates[1] = { direction: 'SOUTH', queueSize: 1, highestPriority: 1, hasEmergency: false, oldestArrivedAt: '2025-12-31T23:59:00.000Z' }; // 120s
    const decision = selectDirection(candidates, NOW);
    expect(decision.selectedDirection).toBe('SOUTH');
    const south = decision.scores.find((s) => s.direction === 'SOUTH')!;
    expect(south.starvationBonus).toBe(DEFAULT_SCHEDULER_CONFIG.starvationBonus);
  });

  it('deterministic tie-breaking works (fixed direction order when scores tie)', () => {
    const candidates = emptyCandidates();
    candidates[0] = { direction: 'NORTH', queueSize: 2, highestPriority: 2, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:30.000Z' };
    candidates[2] = { direction: 'EAST', queueSize: 2, highestPriority: 2, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:30.000Z' };
    // SOUTH/WEST empty
    const decision = selectDirection(candidates, NOW);
    expect(decision.selectedDirection).toBe('NORTH'); // NORTH before EAST by fixed order
  });

  it('identical input produces identical output', () => {
    const candidates = emptyCandidates();
    candidates[0] = { direction: 'NORTH', queueSize: 2, highestPriority: 3, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:10.000Z' };
    candidates[1] = { direction: 'SOUTH', queueSize: 5, highestPriority: 2, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:00.000Z' };
    candidates[3] = { direction: 'WEST', queueSize: 1, highestPriority: 4, hasEmergency: true, oldestArrivedAt: '2026-01-01T00:00:55.000Z' };

    const a = selectDirection(candidates, NOW);
    const b = selectDirection(candidates, NOW);
    expect(a).toEqual(b);
  });

  it('starvation protection does not override emergency safety requirements', () => {
    const candidates = emptyCandidates();
    // SOUTH is starving, but WEST has an emergency.
    candidates[1] = { direction: 'SOUTH', queueSize: 1, highestPriority: 1, hasEmergency: false, oldestArrivedAt: '2025-12-31T23:58:00.000Z' }; // 180s
    candidates[3] = { direction: 'WEST', queueSize: 1, highestPriority: 4, hasEmergency: true, oldestArrivedAt: '2026-01-01T00:00:59.000Z' }; // 1s
    const decision = selectDirection(candidates, NOW);
    expect(decision.selectedDirection).toBe('WEST');
    expect(decision.reason).toBe('EMERGENCY_PREEMPTION');
  });

  it('a continuously busy high-priority queue cannot starve other directions indefinitely (normal non-emergency)', () => {
    // Simulate: NORTH keeps high-priority traffic, SOUTH waits. Over time SOUTH crosses threshold.
    const baseCandidates = emptyCandidates();
    baseCandidates[0] = { direction: 'NORTH', queueSize: 10, highestPriority: 3, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:30.000Z' };
    baseCandidates[1] = { direction: 'SOUTH', queueSize: 1, highestPriority: 1, hasEmergency: false, oldestArrivedAt: '2026-01-01T00:00:00.000Z' };

    const beforeThreshold = selectDirection(baseCandidates, new Date('2026-01-01T00:00:30.000Z')); // SOUTH waited 30s
    expect(beforeThreshold.selectedDirection).toBe('NORTH'); // TRUCK still wins before threshold

    const afterThreshold = selectDirection(baseCandidates, new Date('2026-01-01T00:01:10.000Z')); // SOUTH waited 70s
    expect(afterThreshold.selectedDirection).toBe('SOUTH'); // starvation protection kicks in
  });
});
