import { Router } from 'express';
import { isDomainError } from '../domain/errors/domain-error.js';
import type { TelemetryService } from '../application/services/telemetry.service.js';

export function createJunctionsRouter(telemetryService: TelemetryService): Router {
  const router = Router();

  router.get('/junctions/:id/queues', (req, res) => {
    const junctionId = req.params.id;
    if (!junctionId || junctionId.trim().length === 0) {
      return res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'junction id is required.',
          details: null,
        },
      });
    }

    try {
      const snapshot = telemetryService.getJunctionQueues(junctionId);
      return res.status(200).json({
        status: 'ok',
        data: snapshot,
      });
    } catch (error) {
      if (isDomainError(error)) {
        if (error.code === 'JUNCTION_NOT_FOUND') {
          return res.status(404).json({
            error: {
              code: error.code,
              message: error.message,
              details: error.details ?? null,
            },
          });
        }

        return res.status(400).json({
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
