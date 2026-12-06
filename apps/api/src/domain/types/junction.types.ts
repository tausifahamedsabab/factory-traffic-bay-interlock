import type { SignalPhase } from './signal.types.js';

export const JUNCTION_MODES = ['MANUAL', 'AUTO'] as const;
export type JunctionMode = (typeof JUNCTION_MODES)[number];

export const CONTROLLER_STATUSES = [
  'ONLINE',
  'OFFLINE',
  'DEGRADED',
  'UNKNOWN',
] as const;
export type ControllerStatus = (typeof CONTROLLER_STATUSES)[number];

export interface Junction {
  id: string;
  name: string;
  mode: JunctionMode;
  desiredState: SignalPhase;
  actualState: SignalPhase;
  controllerStatus: ControllerStatus;
  transitionStartedAt: string | null;
  transitionDeadlineAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface JunctionRecord {
  id: string;
  name: string;
  mode: JunctionMode;
  desired_state: SignalPhase;
  actual_state: SignalPhase;
  controller_status: ControllerStatus;
  transition_started_at: string | null;
  transition_deadline_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateJunctionInput {
  id: string;
  name: string;
  mode?: JunctionMode;
  desiredState?: SignalPhase;
  actualState?: SignalPhase;
  controllerStatus?: ControllerStatus;
}
