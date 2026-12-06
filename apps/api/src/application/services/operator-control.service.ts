import { DomainError } from '../../domain/errors/domain-error.js';
import type { VehicleDirection } from '../../domain/types/vehicle.types.js';
import type { Junction } from '../../domain/types/junction.types.js';
import { JunctionRepository } from '../../infrastructure/repositories/junction.repository.js';
import { AuditLogRepository } from '../../infrastructure/repositories/audit-log.repository.js';
import { OperatorRepository } from '../../infrastructure/repositories/operator.repository.js';
import { ControllerCommandRepository } from '../../infrastructure/repositories/controller-command.repository.js';
import { SchedulerRepository } from '../../infrastructure/repositories/scheduler.repository.js';
import { JunctionLock } from './junction-lock.js';
import { requestSignalPhaseChange } from '../../domain/state-machine/junction-transition.js';
import type { RealtimeEventBus } from '../../realtime/event-bus.js';
import type { ControllerService } from './controller.service.js';

export interface ManualGreenRequestInput {
  junctionId: string;
  direction: VehicleDirection;
  operatorId: string;
  reason: string;
  durationSeconds: number;
  requestId: string;
}

export interface ReturnToAutomaticInput {
  junctionId: string;
  operatorId: string;
  reason: string;
  requestId: string;
}

export interface OperatorCommandResult {
  status: 'accepted' | 'duplicate';
  junction: Junction;
  message: string;
  manualOverride?: {
    direction: VehicleDirection;
    expiresAt: string;
    active: boolean;
  } | null;
}

const MIN_MANUAL_SECONDS = 10;
const MAX_MANUAL_SECONDS = 600;

export class OperatorControlService {
  constructor(
    private readonly junctionRepository: JunctionRepository,
    private readonly auditLogRepository: AuditLogRepository,
    private readonly operatorRepository: OperatorRepository,
    private readonly controllerCommandRepository: ControllerCommandRepository,
    private readonly schedulerRepository: SchedulerRepository,
    private readonly lock: JunctionLock,
    private readonly config: { minManualSeconds?: number; maxManualSeconds?: number } = {},
    private readonly eventBus?: RealtimeEventBus,
    private readonly controllerService?: ControllerService,
  ) {}

  getJunction(junctionId: string): Junction {
    const j = this.junctionRepository.findById(junctionId);
    if (!j) throw new DomainError('JUNCTION_NOT_FOUND', `Junction ${junctionId} was not found.`, { junctionId });
    return j;
  }

  async requestManualGreen(input: ManualGreenRequestInput, now: Date = new Date()): Promise<OperatorCommandResult> {
    return this.lock.runExclusive(input.junctionId, async () => {
      const min = this.config.minManualSeconds ?? MIN_MANUAL_SECONDS;
      const max = this.config.maxManualSeconds ?? MAX_MANUAL_SECONDS;
      if (input.durationSeconds < min || input.durationSeconds > max) {
        throw new DomainError('INVALID_JUNCTION_STATE', `duration_seconds must be between ${min} and ${max}.`, { min, max, durationSeconds: input.durationSeconds });
      }

      const existingReq = this.operatorRepository.findRequestById(input.requestId);
      if (existingReq) {
        if (existingReq.junctionId !== input.junctionId || existingReq.command !== 'MANUAL_GREEN_REQUEST') {
          throw new DomainError('INVALID_JUNCTION_STATE', 'request_id already used for a different request.', { requestId: input.requestId });
        }
        return { status: 'duplicate', junction: this.getJunction(input.junctionId), message: 'Operator request already processed (idempotent duplicate).', manualOverride: this.toOverride(input.junctionId) };
      }

      const junction = this.getJunction(input.junctionId);
      this.assertControllerHealthy(junction);

      // Conflict checks
      const pending = this.controllerCommandRepository.findLatestPendingByJunction(input.junctionId);
      if (pending) {
        throw new DomainError('TRANSITION_IN_PROGRESS', `Junction ${input.junctionId} has pending controller command ${pending.id}.`, { commandId: pending.id });
      }
      if (junction.actualState !== junction.desiredState) {
        throw new DomainError('TRANSITION_IN_PROGRESS', `Junction ${input.junctionId} is transitioning.`, { actualState: junction.actualState, desiredState: junction.desiredState });
      }
      const currentOverride = this.operatorRepository.getManualOverride(input.junctionId);
      if (currentOverride?.active) {
        throw new DomainError('TRANSITION_IN_PROGRESS', `Junction ${input.junctionId} already has an active manual override.`, { direction: currentOverride.direction });
      }

      // Manual request is an intent: request safe transition via state machine (no raw signal set).
      // For GREEN junction, first step is GREEN->YELLOW toward requested direction.
      const nowIso = now.toISOString();
      const expiresAt = new Date(now.getTime() + input.durationSeconds * 1000).toISOString();

      // Update mode to MANUAL and persist override.
      this.junctionRepository.updateMode(input.junctionId, 'MANUAL', nowIso);
      this.operatorRepository.upsertManualOverride({
        junctionId: input.junctionId,
        direction: input.direction,
        operatorId: input.operatorId,
        reason: input.reason,
        requestId: input.requestId,
        expiresAt,
        active: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      this.schedulerRepository.saveState({
        junctionId: input.junctionId,
        activeDirection: this.schedulerRepository.getState(input.junctionId)?.activeDirection ?? null,
        requestedDirection: input.direction,
        emergencyMode: false,
        emergencyDirection: null,
        lastDecisionAt: nowIso,
        lastDecisionReason: 'MANUAL_GREEN_REQUEST',
        updatedAt: nowIso,
      });

      // Start safe transition if needed.
      if (junction.actualState === 'GREEN' && junction.desiredState === 'GREEN') {
        const transition = requestSignalPhaseChange(junction, 'YELLOW', now);
        if (this.controllerService) {
          // Persist desired only; actual confirmed on ACK.
          this.junctionRepository.updateState(input.junctionId, {
            desiredState: transition.actualState,
            actualState: junction.actualState,
            controllerStatus: junction.controllerStatus,
            transitionStartedAt: transition.transitionStartedAt,
            transitionDeadlineAt: transition.transitionDeadlineAt,
            updatedAt: nowIso,
          });
          await this.controllerService.issuePhaseCommandUnlocked({
            junctionId: input.junctionId,
            requestedPhase: transition.actualState,
            requestedDirection: input.direction,
            reason: 'MANUAL_GREEN_REQUEST',
          }, now);
        } else {
          // Legacy direct-apply mode (no controller service wired).
          this.junctionRepository.updateState(input.junctionId, {
            desiredState: transition.desiredState,
            actualState: transition.actualState,
            controllerStatus: junction.controllerStatus,
            transitionStartedAt: transition.transitionStartedAt,
            transitionDeadlineAt: transition.transitionDeadlineAt,
            updatedAt: nowIso,
          });
        }
      }

      const result: OperatorCommandResult = {
        status: 'accepted',
        junction: this.getJunction(input.junctionId),
        message: `Manual GREEN requested for ${input.direction}; safe transition initiated.`,
        manualOverride: { direction: input.direction, expiresAt, active: true },
      };

      this.operatorRepository.createRequest({
        requestId: input.requestId,
        junctionId: input.junctionId,
        command: 'MANUAL_GREEN_REQUEST',
        operatorId: input.operatorId,
        reason: input.reason,
        direction: input.direction,
        durationSeconds: input.durationSeconds,
        status: 'ACCEPTED',
        responseJson: JSON.stringify(result),
        createdAt: nowIso,
      });

      this.auditLogRepository.create({
        junctionId: input.junctionId,
        eventType: 'OPERATOR_MANUAL_GREEN_REQUESTED',
        description: `Operator ${input.operatorId} requested manual GREEN for ${input.direction} on ${input.junctionId}.`,
        metadata: { operatorId: input.operatorId, reason: input.reason, direction: input.direction, durationSeconds: input.durationSeconds, requestId: input.requestId, expiresAt, mode: 'MANUAL' },
        createdAt: nowIso,
      });

      return result;
    });
  }

  async returnToAutomatic(input: ReturnToAutomaticInput, now: Date = new Date()): Promise<OperatorCommandResult> {
    return this.lock.runExclusive(input.junctionId, () => {
      const existingReq = this.operatorRepository.findRequestById(input.requestId);
      if (existingReq) {
        if (existingReq.junctionId !== input.junctionId || existingReq.command !== 'RETURN_TO_AUTOMATIC') {
          throw new DomainError('INVALID_JUNCTION_STATE', 'request_id already used for a different request.', { requestId: input.requestId });
        }
        return { status: 'duplicate', junction: this.getJunction(input.junctionId), message: 'Operator request already processed (idempotent duplicate).', manualOverride: this.toOverride(input.junctionId) };
      }

      const junction = this.getJunction(input.junctionId);
      this.assertControllerHealthy(junction);
      const nowIso = now.toISOString();

      this.operatorRepository.deactivateManualOverride(input.junctionId, nowIso);
      this.junctionRepository.updateMode(input.junctionId, 'AUTO', nowIso);
      this.schedulerRepository.saveState({
        junctionId: input.junctionId,
        activeDirection: this.schedulerRepository.getState(input.junctionId)?.activeDirection ?? null,
        requestedDirection: null,
        emergencyMode: false,
        emergencyDirection: null,
        lastDecisionAt: nowIso,
        lastDecisionReason: 'RETURN_TO_AUTOMATIC',
        updatedAt: nowIso,
      });

      const result: OperatorCommandResult = {
        status: 'accepted',
        junction: this.getJunction(input.junctionId),
        message: 'Junction returned to AUTOMATIC mode (safe reconciliation required for physical state changes).',
        manualOverride: null,
      };

      this.operatorRepository.createRequest({
        requestId: input.requestId,
        junctionId: input.junctionId,
        command: 'RETURN_TO_AUTOMATIC',
        operatorId: input.operatorId,
        reason: input.reason,
        direction: null,
        durationSeconds: null,
        status: 'ACCEPTED',
        responseJson: JSON.stringify(result),
        createdAt: nowIso,
      });

      this.auditLogRepository.create({
        junctionId: input.junctionId,
        eventType: 'OPERATOR_RETURN_TO_AUTOMATIC',
        description: `Operator ${input.operatorId} returned junction ${input.junctionId} to AUTOMATIC.`,
        metadata: { operatorId: input.operatorId, reason: input.reason, requestId: input.requestId, mode: 'AUTO' },
        createdAt: nowIso,
      });

      return result;
    });
  }

  async expireManualOverrides(now: Date = new Date()): Promise<Array<{ junctionId: string; expired: boolean; outcome: 'EXPIRED_RETURNED_TO_AUTO' | 'BLOCKED_UNSAFE_CONTROLLER' | 'DEFERRED' }>> {
    const expired = this.operatorRepository.listExpiredActiveOverrides(now.toISOString());
    const results: Array<{ junctionId: string; expired: boolean; outcome: 'EXPIRED_RETURNED_TO_AUTO' | 'BLOCKED_UNSAFE_CONTROLLER' | 'DEFERRED' }> = [];
    for (const item of expired) {
      await this.lock.runExclusive(item.junctionId, () => {
        const nowIso = now.toISOString();
        const current = this.operatorRepository.getManualOverride(item.junctionId);
        if (!current?.active || current.expiresAt > nowIso) return;
        const junction = this.junctionRepository.findById(item.junctionId);
        if (!junction) return;

        // If there is an in-flight transition/pending command, defer to avoid unsafe state corruption.
        const pending = this.controllerCommandRepository.findLatestPendingByJunction(item.junctionId);
        if (pending || junction.actualState !== junction.desiredState) {
          this.auditLogRepository.create({
            junctionId: item.junctionId,
            eventType: 'OPERATOR_MANUAL_OVERRIDE_EXPIRY_DEFERRED',
            description: `Manual override expiry deferred for junction ${item.junctionId}; junction is transitioning or has pending controller command.`,
            metadata: { direction: current.direction, requestId: current.requestId, expiredAt: current.expiresAt, pendingCommandId: pending?.id ?? null, actualState: junction.actualState, desiredState: junction.desiredState },
            createdAt: nowIso,
          });
          results.push({ junctionId: item.junctionId, expired: false, outcome: 'DEFERRED' });
          return;
        }

        // Fail-safe: never issue/assume unsafe automatic transition when controller is not healthy.
        if (junction.controllerStatus === 'OFFLINE' || junction.controllerStatus === 'DEGRADED' || junction.controllerStatus === 'UNKNOWN') {
          this.operatorRepository.deactivateManualOverride(item.junctionId, nowIso);
          // Keep mode as MANUAL (fail-safe) until reconciliation; do not mutate signal states.
          this.auditLogRepository.create({
            junctionId: item.junctionId,
            eventType: 'OPERATOR_MANUAL_OVERRIDE_EXPIRED_BLOCKED_UNSAFE_CONTROLLER',
            description: `Manual override expired for junction ${item.junctionId} but automatic return was blocked: controller status ${junction.controllerStatus}.`,
            metadata: { direction: current.direction, requestId: current.requestId, expiredAt: current.expiresAt, controllerStatus: junction.controllerStatus, mode: junction.mode, actualState: junction.actualState, desiredState: junction.desiredState },
            createdAt: nowIso,
          });
          this.eventBus?.publish({ event_type: 'operator.manual_expired', junction_id: item.junctionId, data: { requestId: current.requestId, direction: current.direction, expiredAt: current.expiresAt, blocked: true, reason: `CONTROLLER_${junction.controllerStatus}` } });
          results.push({ junctionId: item.junctionId, expired: true, outcome: 'BLOCKED_UNSAFE_CONTROLLER' });
          return;
        }

        // Safe return-to-automatic workflow (validated, no direct signal mutation).
        this.operatorRepository.deactivateManualOverride(item.junctionId, nowIso);
        this.junctionRepository.updateMode(item.junctionId, 'AUTO', nowIso);
        this.schedulerRepository.saveState({
          junctionId: item.junctionId,
          activeDirection: this.schedulerRepository.getState(item.junctionId)?.activeDirection ?? null,
          requestedDirection: null,
          emergencyMode: false,
          emergencyDirection: null,
          lastDecisionAt: nowIso,
          lastDecisionReason: 'MANUAL_OVERRIDE_EXPIRED',
          updatedAt: nowIso,
        });
        this.auditLogRepository.create({
          junctionId: item.junctionId,
          eventType: 'OPERATOR_MANUAL_OVERRIDE_EXPIRED',
          description: `Manual override expired for junction ${item.junctionId}; safe return to AUTOMATIC completed.`,
          metadata: { direction: current.direction, requestId: current.requestId, expiredAt: current.expiresAt, mode: 'AUTO', controllerStatus: junction.controllerStatus },
          createdAt: nowIso,
        });
        this.eventBus?.publish({ event_type: 'operator.manual_expired', junction_id: item.junctionId, data: { requestId: current.requestId, direction: current.direction, expiredAt: current.expiresAt, blocked: false } });
        this.eventBus?.publish({ event_type: 'junction.updated', junction_id: item.junctionId, data: { mode: 'AUTO' } });
        results.push({ junctionId: item.junctionId, expired: true, outcome: 'EXPIRED_RETURNED_TO_AUTO' });
      });
    }
    return results;
  }

  private toOverride(junctionId: string) {
    const o = this.operatorRepository.getManualOverride(junctionId);
    if (!o) return null;
    return { direction: o.direction, expiresAt: o.expiresAt, active: o.active };
  }

  private assertControllerHealthy(junction: Junction): void {
    if (junction.controllerStatus === 'OFFLINE' || junction.controllerStatus === 'DEGRADED' || junction.controllerStatus === 'UNKNOWN') {
      throw new DomainError('CONTROLLER_UNSAFE', `Manual command rejected: controller status is ${junction.controllerStatus}.`, { junctionId: junction.id, controllerStatus: junction.controllerStatus });
    }
  }
}





