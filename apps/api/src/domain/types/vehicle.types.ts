export const VEHICLE_DIRECTIONS = ['NORTH', 'SOUTH', 'EAST', 'WEST'] as const;
export type VehicleDirection = (typeof VEHICLE_DIRECTIONS)[number];

export const VEHICLE_EVENT_TYPES = [
  'APPROACH',
  'ENTER',
  'EXIT',
  'QUEUE_JOIN',
  'QUEUE_LEAVE',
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
