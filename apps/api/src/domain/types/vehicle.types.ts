export const VEHICLE_DIRECTIONS = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
export type VehicleDirection = (typeof VEHICLE_DIRECTIONS)[number];

export const VEHICLE_TYPES = ['EMERGENCY', 'TRUCK', 'FORKLIFT', 'EMPLOYEE_VEHICLE'] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];

export const TELEMETRY_EVENT_TYPES = ['VEHICLE_ARRIVED', 'VEHICLE_CLEARED'] as const;
export type TelemetryEventType = (typeof TELEMETRY_EVENT_TYPES)[number];

export const VEHICLE_EVENT_TYPES = [
  'APPROACH',
  'ENTER',
  'EXIT',
  'QUEUE_JOIN',
  'QUEUE_LEAVE',
  ...TELEMETRY_EVENT_TYPES,
] as const;
export type VehicleEventType = (typeof VEHICLE_EVENT_TYPES)[number];

export interface VehicleEvent {
  id: number;
  junctionId: string;
  eventId: string;
  vehicleId: string;
  vehicleType: string;
  direction: VehicleDirection;
  sequenceNo: number;
  eventType: VehicleEventType;
  timestamp: string;
  createdAt: string;
}

export interface JunctionQueueEntry {
  id: number;
  junctionId: string;
  direction: VehicleDirection;
  vehicleId: string;
  vehicleType: string;
  priority: number;
  sequenceNo: number;
  arrivedAt: string;
}

export interface VehicleSequenceState {
  junctionId: string;
  vehicleId: string;
  lastSequenceNo: number;
  lastEventId: string;
  updatedAt: string;
}
