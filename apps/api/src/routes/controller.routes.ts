import { Router } from 'express';
import { isDomainError } from '../domain/errors/domain-error.js';
import type { ControllerService } from '../application/services/controller.service.js';
import type { JunctionRepository } from '../infrastructure/repositories/junction.repository.js';
import { controllerAckSchema } from './controller.schemas.js';

export function createControllerRouter(controllerService: ControllerService, junctionRepository: JunctionRepository): Router {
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
    const lastCommand = controllerService.getLatestCommand(req.params.id);
    return res.status(200).json({ status: 'ok', data: { junction, pendingCommands: pending, lastCommand } });
  });

  return router;
}
