export type SignalPhase = 'GREEN' | 'YELLOW' | 'ALL_RED';
export type JunctionMode = 'MANUAL' | 'AUTO';
export type ControllerStatus = 'ONLINE' | 'OFFLINE' | 'DEGRADED' | 'UNKNOWN';
export type Direction = 'NORTH' | 'SOUTH' | 'EAST' | 'WEST';
export type VehicleType = 'EMERGENCY' | 'TRUCK' | 'FORKLIFT' | 'EMPLOYEE_VEHICLE';
export type TelemetryEventType = 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED';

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

export interface QueueVehicle {
  vehicleId: string;
  vehicleType: string;
  priority: number;
  sequenceNo: number;
  arrivedAt: string;
}

export interface DirectionQueue {
  direction: Direction;
  count: number;
  vehicles: QueueVehicle[];
}

export interface QueueSnapshot {
  junctionId: string;
  totalVehicles: number;
  directions: Record<Direction, DirectionQueue>;
}

export interface JunctionSummary extends Junction {
  queueSummary: {
    totalVehicles: number;
    byDirection: Record<Direction, number>;
  };
}

export interface JunctionDetail extends Junction {
  queues: QueueSnapshot;
}

export interface AuditLog {
  id: number;
  junctionId: string | null;
  eventType: string;
  description: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

export interface HistoryResponse {
  items: AuditLog[];
  total: number;
  limit: number;
  offset: number;
}

export interface ControllerCommand {
  id: string;
  junctionId: string;
  requestedPhase: SignalPhase;
  requestedDirection: Direction | null;
  status: string;
  outcome: string | null;
  reason: string | null;
  reportedPhase: SignalPhase | null;
  reportedDirection: Direction | null;
  createdAt: string;
  updatedAt: string;
  ackedAt: string | null;
  timeoutAt: string | null;
}

export interface ControllerStatusResponse {
  junction: Junction;
  pendingCommands: ControllerCommand[];
  lastCommand: ControllerCommand | null;
}

export interface ApiErrorBody {
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
  };
  message?: string;
}

export interface TelemetryRequest {
  event_id: string;
  junction_id: string;
  vehicle_id: string;
  vehicle_type: VehicleType;
  direction: Direction;
  sequence_no: number;
  event_type: TelemetryEventType;
  timestamp: string;
}

export interface TelemetryResponse {
  status: 'accepted' | 'duplicate';
  message: string;
  data: unknown;
  scheduler: unknown;
}

export interface OperatorCommandResponse {
  status: 'accepted' | 'duplicate';
  message: string;
  data: {
    status: 'accepted' | 'duplicate';
    junction: Junction;
    message: string;
    manualOverride?: { direction: Direction; expiresAt: string; active: boolean } | null;
  };
}
