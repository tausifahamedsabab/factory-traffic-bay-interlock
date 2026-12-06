import type { VehicleDirection } from '../types/vehicle.types.js';

export const DIRECTION_ORDER: readonly VehicleDirection[] = [
  'NORTH',
  'SOUTH',
  'EAST',
  'WEST',
] as const;

export const SCHEDULER_VEHICLE_PRIORITY: Record<string, number> = {
  EMERGENCY: 4,
  TRUCK: 3,
  FORKLIFT: 2,
  EMPLOYEE_VEHICLE: 1,
};

export interface SchedulerConfig {
  /** Weight applied per waiting second (after capping). */
  waitingWeight: number;
  /** Max waiting seconds counted in linear waiting bonus. */
  maxWaitSecondsCap: number;
  /** Threshold after which starvation bonus applies. */
  starvationThresholdSeconds: number;
  /** Flat bonus added when starvation threshold is exceeded. */
  starvationBonus: number;
  /** Per-vehicle priority multiplier. */
  priorityMultiplier: number;
  /** Queue bonus per vehicle (capped). */
  queueBonusPerVehicle: number;
  /** Max queue size counted for queue bonus. */
  queueBonusCap: number;
}

export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  waitingWeight: 1,
  maxWaitSecondsCap: 120,
  starvationThresholdSeconds: 60,
  starvationBonus: 1000,
  priorityMultiplier: 100,
  queueBonusPerVehicle: 5,
  queueBonusCap: 10,
};

export interface DirectionQueueCandidate {
  direction: VehicleDirection;
  queueSize: number;
  /** Highest vehicle priority present in queue (spec scale 4..1), 0 when empty. */
  highestPriority: number;
  /** Whether an emergency vehicle is present. */
  hasEmergency: boolean;
  /** ISO timestamp of oldest waiting vehicle in this direction; null when empty. */
  oldestArrivedAt: string | null;
}

export interface DirectionScore {
  direction: VehicleDirection;
  queueSize: number;
  highestPriority: number;
  hasEmergency: boolean;
  waitingSeconds: number;
  priorityScore: number;
  queueBonus: number;
  waitingBonus: number;
  starvationBonus: number;
  totalScore: number;
  eligible: boolean;
}

export interface SchedulingDecision {
  selectedDirection: VehicleDirection | null;
  reason: 'NO_CANDIDATES' | 'HIGHEST_SCORE' | 'EMERGENCY_PREEMPTION';
  scores: DirectionScore[];
  config: SchedulerConfig;
  evaluatedAt: string;
}

function getPriorityForType(vehicleType: string): number {
  return SCHEDULER_VEHICLE_PRIORITY[vehicleType] ?? 0;
}

export function getHighestPriorityForTypes(vehicleTypes: string[]): number {
  let max = 0;
  for (const type of vehicleTypes) {
    const p = getPriorityForType(type);
    if (p > max) max = p;
  }
  return max;
}

export function computeWaitingSeconds(oldestArrivedAt: string | null, now: Date): number {
  if (!oldestArrivedAt) return 0;
  const ms = Date.parse(oldestArrivedAt);
  if (Number.isNaN(ms)) return 0;
  const diff = Math.floor((now.getTime() - ms) / 1000);
  return Math.max(0, diff);
}

export function scoreDirection(
  candidate: DirectionQueueCandidate,
  now: Date,
  config: SchedulerConfig = DEFAULT_SCHEDULER_CONFIG,
): DirectionScore {
  const waitingSeconds = computeWaitingSeconds(candidate.oldestArrivedAt, now);
  const priorityScore = candidate.highestPriority * config.priorityMultiplier;
  const queueBonus = Math.min(candidate.queueSize, config.queueBonusCap) * config.queueBonusPerVehicle;
  const waitingBonus = Math.min(waitingSeconds, config.maxWaitSecondsCap) * config.waitingWeight;
  const starvationBonus = waitingSeconds >= config.starvationThresholdSeconds ? config.starvationBonus : 0;
  const totalScore = priorityScore + queueBonus + waitingBonus + starvationBonus;

  return {
    direction: candidate.direction,
    queueSize: candidate.queueSize,
    highestPriority: candidate.highestPriority,
    hasEmergency: candidate.hasEmergency,
    waitingSeconds,
    priorityScore,
    queueBonus,
    waitingBonus,
    starvationBonus,
    totalScore,
    eligible: candidate.queueSize > 0,
  };
}

function directionOrderIndex(direction: VehicleDirection): number {
  const idx = DIRECTION_ORDER.indexOf(direction);
  return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
}

/**
 * Deterministic comparator. Higher score wins. Tie-breaks are explicit and stable.
 */
export function compareDirectionScores(a: DirectionScore, b: DirectionScore): number {
  if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
  if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
  if (a.hasEmergency !== b.hasEmergency) return a.hasEmergency ? -1 : 1;
  if (b.highestPriority !== a.highestPriority) return b.highestPriority - a.highestPriority;
  if (b.waitingSeconds !== a.waitingSeconds) return b.waitingSeconds - a.waitingSeconds;
  if (b.queueSize !== a.queueSize) return b.queueSize - a.queueSize;
  return directionOrderIndex(a.direction) - directionOrderIndex(b.direction);
}

export function selectDirection(
  candidates: DirectionQueueCandidate[],
  now: Date,
  config: SchedulerConfig = DEFAULT_SCHEDULER_CONFIG,
): SchedulingDecision {
  // Normalize to all four directions deterministically (missing directions treated as empty).
  const byDirection = new Map<VehicleDirection, DirectionQueueCandidate>();
  for (const c of candidates) {
    byDirection.set(c.direction, c);
  }

  const normalized: DirectionQueueCandidate[] = DIRECTION_ORDER.map((direction) => {
    return (
      byDirection.get(direction) ?? {
        direction,
        queueSize: 0,
        highestPriority: 0,
        hasEmergency: false,
        oldestArrivedAt: null,
      }
    );
  });

  const scores = normalized.map((c) => scoreDirection(c, now, config));
  const eligible = scores.filter((s) => s.eligible).sort(compareDirectionScores);

  if (eligible.length === 0) {
    return {
      selectedDirection: null,
      reason: 'NO_CANDIDATES',
      scores: [...scores].sort(compareDirectionScores),
      config,
      evaluatedAt: now.toISOString(),
    };
  }

  // Emergency preemption is a hard safety-priority tier: starvation protection must not
  // override emergency safety requirements. Among emergency candidates, normal scoring applies.
  const emergencyEligible = eligible.filter((s) => s.hasEmergency);
  const winner = (emergencyEligible.length > 0 ? emergencyEligible : eligible)[0];

  return {
    selectedDirection: winner.direction,
    reason: winner.hasEmergency ? 'EMERGENCY_PREEMPTION' : 'HIGHEST_SCORE',
    scores: [...scores].sort(compareDirectionScores),
    config,
    evaluatedAt: now.toISOString(),
  };
}
