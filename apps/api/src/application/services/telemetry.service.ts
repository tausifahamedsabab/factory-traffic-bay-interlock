import { DomainError } from '../../domain/errors/domain-error.js';
import type {
  TelemetryEventType,
  VehicleDirection,
  VehicleType,
} from '../../domain/types/vehicle.types.js';
import { AuditLogRepository } from '../../infrastructure/repositories/audit-log.repository.js';
import { JunctionRepository } from '../../infrastructure/repositories/junction.repository.js';
import { TelemetryRepository } from '../../infrastructure/repositories/telemetry.repository.js';
import type { RealtimeEventBus } from '../../realtime/event-bus.js';

export const VEHICLE_PRIORITY: Record<VehicleType, number> = {
  EMERGENCY: 100,
  TRUCK: 30,
  FORKLIFT: 20,
  EMPLOYEE_VEHICLE: 10,
};

export interface TelemetryEventInput {
  event_id: string;
  junction_id: string;
  vehicle_id: string;
  vehicle_type: VehicleType;
  direction: VehicleDirection;
  sequence_no: number;
  event_type: TelemetryEventType;
  timestamp: string;
}

export interface TelemetryProcessingResult {
  status: 'accepted' | 'duplicate';
  duplicate: boolean;
  message: string;
  event: {
    eventId: string;
    junctionId: string;
    vehicleId: string;
    vehicleType: VehicleType;
    direction: VehicleDirection;
    sequenceNo: number;
    eventType: TelemetryEventType;
    timestamp: string;
  };
  queue?: {
    junctionId: string;
    direction: VehicleDirection;
    vehicleId: string;
    action: 'enqueued' | 'dequeued';
    queueLengthForDirection: number;
  };
  sequence: {
    lastAcceptedSequenceNo: number;
    expectedSequenceNo: number | null;
    gapDetected: boolean;
  };
}

export interface JunctionQueueSnapshot {
  junctionId: string;
  totalVehicles: number;
  directions: Record<
    VehicleDirection,
    {
      direction: VehicleDirection;
      count: number;
      vehicles: Array<{
        vehicleId: string;
        vehicleType: string;
        priority: number;
        sequenceNo: number;
        arrivedAt: string;
      }>;
    }
  >;
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // better-sqlite3 / sqlite3 unique constraint errors
  return (
    error.message.includes('UNIQUE constraint failed') ||
    error.message.includes('SQLITE_CONSTRAINT_UNIQUE')
  );
}

export class TelemetryService {
  constructor(
    private readonly dbTelemetryRepo: TelemetryRepository,
    private readonly junctionRepository: JunctionRepository,
    private readonly auditLogRepository: AuditLogRepository,
    private readonly eventBus?: RealtimeEventBus,
  ) {}

  processEvent(input: TelemetryEventInput, now: Date = new Date()): TelemetryProcessingResult {
    const createdAt = now.toISOString();

    try {
      return this.dbTelemetryRepo.transaction(() => {
        const junction = this.junctionRepository.findById(input.junction_id);
        if (!junction) {
          throw new DomainError('JUNCTION_NOT_FOUND', `Junction ${input.junction_id} was not found.`, {
            junctionId: input.junction_id,
          });
        }

        // Friendly duplicate check (final guard is the UNIQUE constraint on event_id).
        const existing = this.dbTelemetryRepo.findEventByEventId(input.event_id);
        if (existing) {
          return {
            status: 'duplicate' as const,
            duplicate: true,
            message: `Event ${input.event_id} was already processed.`,
            event: {
              eventId: existing.eventId,
              junctionId: existing.junctionId,
              vehicleId: existing.vehicleId,
              vehicleType: existing.vehicleType as VehicleType,
              direction: existing.direction,
              sequenceNo: existing.sequenceNo,
              eventType: existing.eventType as TelemetryEventType,
              timestamp: existing.timestamp,
            },
            sequence: {
              lastAcceptedSequenceNo: existing.sequenceNo,
              expectedSequenceNo: null,
              gapDetected: false,
            },
          };
        }

        // Sequence validation per (junction_id, vehicle_id).
        const seqState = this.dbTelemetryRepo.getSequenceState(input.junction_id, input.vehicle_id);
        const lastAcceptedSequenceNo = seqState?.lastSequenceNo ?? null;
        const expectedSequenceNo = lastAcceptedSequenceNo === null ? 1 : lastAcceptedSequenceNo + 1;

        if (lastAcceptedSequenceNo !== null && input.sequence_no <= lastAcceptedSequenceNo) {
          throw new DomainError(
            'STALE_SEQUENCE_NUMBER',
            `Stale or duplicate sequence number for vehicle ${input.vehicle_id} at junction ${input.junction_id}: received ${input.sequence_no}, last accepted ${lastAcceptedSequenceNo}.`,
            {
              junctionId: input.junction_id,
              vehicleId: input.vehicle_id,
              receivedSequenceNo: input.sequence_no,
              lastAcceptedSequenceNo,
              expectedSequenceNo,
            },
          );
        }

        const gapDetected = input.sequence_no > expectedSequenceNo;

        // Insert event (UNIQUE event_id provides race-safe dedupe).
        this.dbTelemetryRepo.insertEvent({
          junctionId: input.junction_id,
          eventId: input.event_id,
          vehicleId: input.vehicle_id,
          vehicleType: input.vehicle_type,
          direction: input.direction,
          sequenceNo: input.sequence_no,
          eventType: input.event_type,
          timestamp: input.timestamp,
          createdAt,
        });

        let queueAction: 'enqueued' | 'dequeued';
        if (input.event_type === 'VEHICLE_ARRIVED') {
          const existingQueueEntry = this.dbTelemetryRepo.findQueueEntry(
            input.junction_id,
            input.vehicle_id,
          );
          if (existingQueueEntry) {
            throw new DomainError(
              'VEHICLE_ALREADY_QUEUED',
              `Vehicle ${input.vehicle_id} is already queued at junction ${input.junction_id} (direction ${existingQueueEntry.direction}).`,
              {
                junctionId: input.junction_id,
                vehicleId: input.vehicle_id,
                existingDirection: existingQueueEntry.direction,
              },
            );
          }

          this.dbTelemetryRepo.insertQueueEntry({
            junctionId: input.junction_id,
            direction: input.direction,
            vehicleId: input.vehicle_id,
            vehicleType: input.vehicle_type,
            priority: VEHICLE_PRIORITY[input.vehicle_type],
            sequenceNo: input.sequence_no,
            arrivedAt: input.timestamp,
          });
          queueAction = 'enqueued';
        } else {
          // VEHICLE_CLEARED
          const existingQueueEntry = this.dbTelemetryRepo.findQueueEntry(
            input.junction_id,
            input.vehicle_id,
          );
          if (!existingQueueEntry) {
            throw new DomainError(
              'VEHICLE_NOT_QUEUED',
              `Vehicle ${input.vehicle_id} is not queued at junction ${input.junction_id} and cannot be cleared.`,
              {
                junctionId: input.junction_id,
                vehicleId: input.vehicle_id,
              },
            );
          }

          // Never silently clear a different vehicle / wrong direction mismatch is surfaced.
          if (existingQueueEntry.direction !== input.direction) {
            throw new DomainError(
              'QUEUE_INVARIANT_VIOLATION',
              `Vehicle ${input.vehicle_id} is queued in direction ${existingQueueEntry.direction}, not ${input.direction}; clearance rejected.`,
              {
                junctionId: input.junction_id,
                vehicleId: input.vehicle_id,
                queuedDirection: existingQueueEntry.direction,
                requestedDirection: input.direction,
              },
            );
          }

          const deleted = this.dbTelemetryRepo.deleteQueueEntry(input.junction_id, input.vehicle_id);
          if (deleted !== 1) {
            throw new DomainError(
              'QUEUE_INVARIANT_VIOLATION',
              `Queue clear for vehicle ${input.vehicle_id} at junction ${input.junction_id} affected ${deleted} rows (expected 1).`,
              { junctionId: input.junction_id, vehicleId: input.vehicle_id, deleted },
            );
          }
          queueAction = 'dequeued';
        }

        // Advance sequence state only after successful event+queue mutation.
        this.dbTelemetryRepo.upsertSequenceState({
          junctionId: input.junction_id,
          vehicleId: input.vehicle_id,
          lastSequenceNo: input.sequence_no,
          lastEventId: input.event_id,
          updatedAt: createdAt,
        });

        const directionQueue = this.dbTelemetryRepo
          .listQueueEntriesByJunction(input.junction_id)
          .filter((entry) => entry.direction === input.direction);

        this.auditLogRepository.create({
          junctionId: input.junction_id,
          eventType: input.event_type,
          description: `Telemetry event ${input.event_type} accepted for vehicle ${input.vehicle_id} at junction ${input.junction_id} (${input.direction}, seq ${input.sequence_no}).`,
          metadata: {
            eventId: input.event_id,
            vehicleId: input.vehicle_id,
            vehicleType: input.vehicle_type,
            direction: input.direction,
            sequenceNo: input.sequence_no,
            timestamp: input.timestamp,
            queueAction,
            gapDetected,
            expectedSequenceNo,
            lastAcceptedSequenceNo,
          },
          createdAt,
        });

        return {
          status: 'accepted' as const,
          duplicate: false,
          message: `Event ${input.event_id} accepted.`,
          event: {
            eventId: input.event_id,
            junctionId: input.junction_id,
            vehicleId: input.vehicle_id,
            vehicleType: input.vehicle_type,
            direction: input.direction,
            sequenceNo: input.sequence_no,
            eventType: input.event_type,
            timestamp: input.timestamp,
          },
          queue: {
            junctionId: input.junction_id,
            direction: input.direction,
            vehicleId: input.vehicle_id,
            action: queueAction,
            queueLengthForDirection: directionQueue.length,
          },
          sequence: {
            lastAcceptedSequenceNo: input.sequence_no,
            expectedSequenceNo,
            gapDetected,
          },
        };
      });
    } catch (error) {
      // Race-safe duplicate handling: if another transaction inserted the same event_id first,
      // the UNIQUE constraint fails and the transaction is rolled back automatically.
      if (isUniqueConstraintError(error)) {
        const existing = this.dbTelemetryRepo.findEventByEventId(input.event_id);
        if (existing) {
          return {
            status: 'duplicate',
            duplicate: true,
            message: `Event ${input.event_id} was already processed.`,
            event: {
              eventId: existing.eventId,
              junctionId: existing.junctionId,
              vehicleId: existing.vehicleId,
              vehicleType: existing.vehicleType as VehicleType,
              direction: existing.direction,
              sequenceNo: existing.sequenceNo,
              eventType: existing.eventType as TelemetryEventType,
              timestamp: existing.timestamp,
            },
            sequence: {
              lastAcceptedSequenceNo: existing.sequenceNo,
              expectedSequenceNo: null,
              gapDetected: false,
            },
          };
        }
      }
      throw error;
    }
  }

  getJunctionQueues(junctionId: string): JunctionQueueSnapshot {
    const junction = this.junctionRepository.findById(junctionId);
    if (!junction) {
      throw new DomainError('JUNCTION_NOT_FOUND', `Junction ${junctionId} was not found.`, {
        junctionId,
      });
    }

    const entries = this.dbTelemetryRepo.listQueueEntriesByJunction(junctionId);
    const directions: JunctionQueueSnapshot['directions'] = {
      NORTH: { direction: 'NORTH', count: 0, vehicles: [] },
      SOUTH: { direction: 'SOUTH', count: 0, vehicles: [] },
      EAST: { direction: 'EAST', count: 0, vehicles: [] },
      WEST: { direction: 'WEST', count: 0, vehicles: [] },
    };

    for (const entry of entries) {
      const bucket = directions[entry.direction];
      bucket.count += 1;
      bucket.vehicles.push({
        vehicleId: entry.vehicleId,
        vehicleType: entry.vehicleType,
        priority: entry.priority,
        sequenceNo: entry.sequenceNo,
        arrivedAt: entry.arrivedAt,
      });
    }

    return {
      junctionId,
      totalVehicles: entries.length,
      directions,
    };
  }
}
