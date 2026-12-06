import { Router } from 'express';
import { isDomainError } from '../domain/errors/domain-error.js';
import type { TelemetryService } from '../application/services/telemetry.service.js';
import type { JunctionSchedulerService } from '../application/services/junction-scheduler.service.js';
import type { RealtimeEventBus } from '../realtime/event-bus.js';
import { telemetryEventSchema } from './telemetry.schemas.js';

export function createTelemetryRouter(
  telemetryService: TelemetryService,
  schedulerService?: JunctionSchedulerService,
  eventBus?: RealtimeEventBus,
): Router {
  const router = Router();

  router.post('/telemetry/events', async (req, res) => {
    const parsed = telemetryEventSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid telemetry event payload.',
          details: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
            code: issue.code,
          })),
        },
      });
    }

    try {
      const result = telemetryService.processEvent(parsed.data);

      let scheduler = null;
      if (!result.duplicate && schedulerService) {
        const isEmergencyArrival =
          parsed.data.event_type === 'VEHICLE_ARRIVED' && parsed.data.vehicle_type === 'EMERGENCY';
        scheduler = await schedulerService.handleTelemetryAccepted(
          {
            junctionId: parsed.data.junction_id,
            reason: isEmergencyArrival ? 'EMERGENCY_ARRIVED' : (parsed.data.event_type === 'VEHICLE_ARRIVED' ? 'VEHICLE_ARRIVED' : 'VEHICLE_CLEARED'),
            eventId: parsed.data.event_id,
            vehicleId: parsed.data.vehicle_id,
            direction: parsed.data.direction,
            vehicleType: parsed.data.vehicle_type,
          },
          new Date(),
        );
      }

      if (!result.duplicate && eventBus) {
        eventBus.publish({ event_type: 'telemetry.received', junction_id: result.event.junctionId, data: { eventId: result.event.eventId, eventType: result.event.eventType, vehicleId: result.event.vehicleId, vehicleType: result.event.vehicleType, direction: result.event.direction, sequenceNo: result.event.sequenceNo } });
        eventBus.publish({ event_type: 'queue.updated', junction_id: result.event.junctionId, data: { direction: result.queue?.direction ?? result.event.direction, vehicleId: result.event.vehicleId, action: result.queue?.action ?? null, queueLengthForDirection: result.queue?.queueLengthForDirection ?? null } });
        if (parsed.data.event_type === 'VEHICLE_ARRIVED' && parsed.data.vehicle_type === 'EMERGENCY') {
          eventBus.publish({ event_type: 'emergency.activated', junction_id: result.event.junctionId, data: { vehicleId: result.event.vehicleId, direction: result.event.direction, eventId: result.event.eventId } });
        }
        if (scheduler) {
          eventBus.publish({ event_type: 'scheduler.decision', junction_id: result.event.junctionId, data: { message: scheduler.message, transition: scheduler.transition ?? null } });
        }
      }

      if (result.duplicate) {
        return res.status(200).json({
          status: 'duplicate',
          message: result.message,
          data: result,
          scheduler,
        });
      }

      return res.status(201).json({
        status: 'accepted',
        message: result.message,
        data: result,
        scheduler,
      });
    } catch (error) {
      if (isDomainError(error)) {
        const status = mapDomainErrorToStatus(error.code);
        return res.status(status).json({
          error: {
            code: error.code,
            message: error.message,
            details: error.details ?? null,
          },
        });
      }

      throw error;
    }
  });

  return router;
}

function mapDomainErrorToStatus(code: string): number {
  switch (code) {
    case 'JUNCTION_NOT_FOUND':
      return 404;
    case 'DUPLICATE_EVENT':
      return 200;
    case 'STALE_SEQUENCE_NUMBER':
    case 'VEHICLE_NOT_QUEUED':
    case 'VEHICLE_ALREADY_QUEUED':
    case 'QUEUE_INVARIANT_VIOLATION':
    case 'INVALID_SIGNAL_TRANSITION':
    case 'CONFLICTING_GREEN_SIGNAL':
    case 'TRANSITION_IN_PROGRESS':
    case 'TRANSITION_NOT_DUE':
    case 'CONTROLLER_UNSAFE':
      return 409;
    case 'JUNCTION_ALREADY_EXISTS':
      return 409;
    case 'INVALID_JUNCTION_STATE':
      return 422;
    default:
      return 400;
  }
}
