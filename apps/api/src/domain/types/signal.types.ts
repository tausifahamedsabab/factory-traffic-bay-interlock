export const SIGNAL_PHASES = ['GREEN', 'YELLOW', 'ALL_RED'] as const;

export type SignalPhase = (typeof SIGNAL_PHASES)[number];

export const SIGNAL_DURATIONS_MS = {
  YELLOW: 5_000,
  ALL_RED: 2_000,
} as const;

export type TimedSignalPhase = Extract<SignalPhase, 'YELLOW' | 'ALL_RED'>;

export interface SignalTransition {
  from: SignalPhase;
  to: SignalPhase;
}

export interface JunctionSignalSnapshot {
  junctionId: string;
  desiredState: SignalPhase;
  actualState: SignalPhase;
  transitionStartedAt: string | null;
  transitionDeadlineAt: string | null;
}
