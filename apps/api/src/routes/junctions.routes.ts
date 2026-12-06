import { Router } from 'express';
import { isDomainError } from '../domain/errors/domain-error.js';
import type { TelemetryService } from '../application/services/telemetry.service.js';
import type { JunctionRepository } from '../infrastructure/repositories/junction.repository.js';
import type { AuditLogRepository } from '../infrastructure/repositories/audit-log.repository.js';
import type { OperatorControlService } from '../application/services/operator-control.service.js';
import type { RealtimeEventBus } from '../realtime/event-bus.js';
import { createJunctionSchema, historyQuerySchema, operatorCommandSchema } from './operator.schemas.js';

export interface JunctionRoutesDeps {
  telemetryService: TelemetryService;
  junctionRepository: JunctionRepository;
  auditLogRepository: AuditLogRepository;
  operatorControlService: OperatorControlService;
  eventBus?: RealtimeEventBus;
}

export function createJunctionsRouter(deps: JunctionRoutesDeps): Router {
  const { telemetryService, junctionRepository, auditLogRepository, operatorControlService, eventBus } = deps;
  const router = Router();

  router.post('/junctions', (req, res) => {
    const parsed = createJunctionSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid junction payload.', details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } });
    }
    try {
      const existing = junctionRepository.findById(parsed.data.id);
      if (existing) {
        return res.status(409).json({ error: { code: 'JUNCTION_ALREADY_EXISTS', message: `Junction ${parsed.data.id} already exists.`, details: { junctionId: parsed.data.id } } });
      }
      const now = new Date().toISOString();
      const junction = junctionRepository.create({
        id: parsed.data.id,
        name: parsed.data.name,
        mode: 'AUTO',
        desiredState: 'GREEN',
        actualState: 'GREEN',
        controllerStatus: 'UNKNOWN', // not assumed connected
      }, new Date(now));
      auditLogRepository.create({ junctionId: junction.id, eventType: 'JUNCTION_CREATED', description: `Junction ${junction.id} created.`, metadata: { name: junction.name, mode: junction.mode, controllerStatus: junction.controllerStatus, configuration: parsed.data.configuration }, createdAt: now });
      eventBus?.publish({ event_type: 'junction.created', junction_id: junction.id, data: { id: junction.id, name: junction.name, mode: junction.mode, controllerStatus: junction.controllerStatus } });
      return res.status(201).json({ status: 'ok', data: junction });
    } catch (error) {
      if (isDomainError(error)) return res.status(409).json({ error: { code: error.code, message: error.message, details: error.details ?? null } });
      throw error;
    }
  });

  router.get('/junctions', (_req, res) => {
    const junctions = junctionRepository.list().map((j) => {
      const queues = telemetryService.getJunctionQueues(j.id);
      return { ...j, queueSummary: { totalVehicles: queues.totalVehicles, byDirection: Object.fromEntries(Object.entries(queues.directions).map(([k, v]) => [k, v.count])) } };
    });
    return res.status(200).json({ status: 'ok', data: junctions });
  });

  router.get('/junctions/:id', (req, res) => {
    const junction = junctionRepository.findById(req.params.id);
    if (!junction) return res.status(404).json({ error: { code: 'JUNCTION_NOT_FOUND', message: `Junction ${req.params.id} was not found.`, details: { junctionId: req.params.id } } });
    const queues = telemetryService.getJunctionQueues(req.params.id);
    return res.status(200).json({ status: 'ok', data: { ...junction, queues } });
  });

  router.get('/junctions/:id/queues', (req, res) => {
    const junctionId = req.params.id;
    try {
      const snapshot = telemetryService.getJunctionQueues(junctionId);
      return res.status(200).json({ status: 'ok', data: snapshot });
    } catch (error) {
      if (isDomainError(error)) {
        if (error.code === 'JUNCTION_NOT_FOUND') return res.status(404).json({ error: { code: error.code, message: error.message, details: error.details ?? null } });
        return res.status(400).json({ error: { code: error.code, message: error.message, details: error.details ?? null } });
      }
      throw error;
    }
  });

  router.post('/junctions/:id/commands', async (req, res) => {
    const parsed = operatorCommandSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid operator command payload.', details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } });
    }
    try {
      const cmd = parsed.data;
      const result = cmd.command === 'MANUAL_GREEN_REQUEST'
        ? await operatorControlService.requestManualGreen({
            junctionId: req.params.id,
            direction: cmd.direction,
            operatorId: cmd.operator_id,
            reason: cmd.reason,
            durationSeconds: cmd.duration_seconds,
            requestId: cmd.request_id,
          }, new Date())
        : await operatorControlService.returnToAutomatic({
            junctionId: req.params.id,
            operatorId: cmd.operator_id,
            reason: cmd.reason,
            requestId: cmd.request_id,
          }, new Date());
      if (result.status !== 'duplicate') {
        if (cmd.command === 'MANUAL_GREEN_REQUEST') {
          eventBus?.publish({ event_type: 'operator.manual_requested', junction_id: req.params.id, data: { direction: cmd.direction, operatorId: cmd.operator_id, expiresAt: result.manualOverride?.expiresAt ?? null } });
          eventBus?.publish({ event_type: 'signal.transition.started', junction_id: req.params.id, data: { source: 'operator_manual_request' } });
          eventBus?.publish({ event_type: 'junction.updated', junction_id: req.params.id, data: { mode: result.junction.mode, desiredState: result.junction.desiredState, actualState: result.junction.actualState } });
        } else {
          eventBus?.publish({ event_type: 'operator.automatic_requested', junction_id: req.params.id, data: { operatorId: cmd.operator_id } });
          eventBus?.publish({ event_type: 'junction.updated', junction_id: req.params.id, data: { mode: result.junction.mode, desiredState: result.junction.desiredState, actualState: result.junction.actualState } });
        }
      }
      return res.status(result.status === 'duplicate' ? 200 : 201).json({ status: result.status, message: result.message, data: result });
    } catch (error) {
      if (isDomainError(error)) {
        const status = error.code === 'JUNCTION_NOT_FOUND' ? 404
          : error.code === 'CONTROLLER_UNSAFE' ? 409
          : error.code === 'TRANSITION_IN_PROGRESS' ? 409
          : 400;
        return res.status(status).json({ error: { code: error.code, message: error.message, details: error.details ?? null } });
      }
      throw error;
    }
  });

  router.get('/junctions/:id/history', (req, res) => {
    const junction = junctionRepository.findById(req.params.id);
    if (!junction) return res.status(404).json({ error: { code: 'JUNCTION_NOT_FOUND', message: `Junction ${req.params.id} was not found.`, details: { junctionId: req.params.id } } });
    const parsed = historyQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid history query.', details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } });
    }
    const q = parsed.data;
    const result = auditLogRepository.query({
      junctionId: req.params.id,
      eventType: q.event_type,
      direction: q.direction,
      mode: q.mode,
      from: q.from,
      to: q.to,
      limit: q.limit,
      offset: q.offset,
    });
    return res.status(200).json({ status: 'ok', data: result });
  });

  return router;
}
