import { Router } from 'express';
import { isDomainError } from '../domain/errors/domain-error.js';
import type { ControllerService } from '../application/services/controller.service.js';
import type { JunctionRepository } from '../infrastructure/repositories/junction.repository.js';
import type { RealtimeEventBus } from '../realtime/event-bus.js';
import { controllerAckSchema } from './controller.schemas.js';

export function createControllerRouter(controllerService: ControllerService, junctionRepository: JunctionRepository, eventBus?: RealtimeEventBus): Router {
  const router = Router();

  router.post('/controller/ack', async (req, res) => {
    const parsed = controllerAckSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid controller acknowledgement payload.',
          details: parsed.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message, code: issue.code })),
        },
      });
    }

    try {
      const body = parsed.data;
      const result = await controllerService.processAcknowledgement({
        junctionId: body.junction_id,
        commandId: body.command_id,
        outcome: body.outcome,
        reportedPhase: body.reported_phase ?? null,
        reportedDirection: body.reported_direction ?? null,
        delayMs: body.delay_ms,
        reason: body.reason,
      }, new Date());

      if (eventBus) {
        const outcome = body.outcome;
        if (outcome === 'ACK') {
          eventBus.publish({ event_type: 'controller.acknowledged', junction_id: body.junction_id, data: { commandId: body.command_id, reportedPhase: body.reported_phase ?? null, duplicate: result.duplicate ?? false } });
          eventBus.publish({ event_type: 'signal.state.changed', junction_id: body.junction_id, data: { actualState: result.junction.actualState, desiredState: result.junction.desiredState, controllerStatus: result.junction.controllerStatus, source: 'controller_ack' } });
        } else if (outcome === 'NACK') {
          eventBus.publish({ event_type: 'controller.rejected', junction_id: body.junction_id, data: { commandId: body.command_id, reason: body.reason ?? null } });
          eventBus.publish({ event_type: 'controller.degraded', junction_id: body.junction_id, data: { controllerStatus: result.junction.controllerStatus, reason: body.reason ?? null } });
        } else if (outcome === 'OFFLINE') {
          eventBus.publish({ event_type: 'controller.offline', junction_id: body.junction_id, data: { commandId: body.command_id, reason: body.reason ?? null } });
        } else if (outcome === 'DELAYED_ACK') {
          eventBus.publish({ event_type: 'controller.command.pending', junction_id: body.junction_id, data: { commandId: body.command_id, message: 'Delayed ACK scheduled' } });
        }
      }
      return res.status(200).json({ status: 'ok', message: result.message, data: { command: result.command, junction: result.junction, scheduled: result.scheduled ?? false, duplicate: result.duplicate ?? false } });
    } catch (error) {
      if (isDomainError(error)) {
        const status = error.code === 'JUNCTION_NOT_FOUND' ? 404 : 409;
        return res.status(status).json({ error: { code: error.code, message: error.message, details: error.details ?? null } });
      }
      throw error;
    }
  });

  router.get('/controller/junctions/:id/status', (req, res) => {
    const junction = junctionRepository.findById(req.params.id);
    if (!junction) return res.status(404).json({ error: { code: 'JUNCTION_NOT_FOUND', message: `Junction ${req.params.id} was not found.`, details: { junctionId: req.params.id } } });
    const pending = controllerService.getPendingCommands(req.params.id);
    return res.status(200).json({ status: 'ok', data: { junction, pendingCommands: pending } });
  });

  return router;
}
