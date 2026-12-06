import { DomainError } from '../../domain/errors/domain-error.js';
import {
  selectDirection,
  getHighestPriorityForTypes,
  DEFAULT_SCHEDULER_CONFIG,
  type SchedulerConfig,
  type SchedulingDecision,
  type DirectionQueueCandidate,
} from '../../domain/scheduler/traffic-scheduler.js';
import {
  requestSignalPhaseChange,
  type JunctionTransitionResult,
} from '../../domain/state-machine/junction-transition.js';
import { isTransitionDeadlineReached } from '../../domain/state-machine/signal-state-machine.js';
import type { Junction } from '../../domain/types/junction.types.js';
import type { VehicleDirection } from '../../domain/types/vehicle.types.js';
import { AuditLogRepository } from '../../infrastructure/repositories/audit-log.repository.js';
import { JunctionRepository } from '../../infrastructure/repositories/junction.repository.js';
import { SchedulerRepository } from '../../infrastructure/repositories/scheduler.repository.js';
import { JunctionLock } from './junction-lock.js';
import type { ControllerService } from './controller.service.js';
import type { SignalPhase } from '../../domain/types/signal.types.js';

export interface SchedulerTrigger {
  junctionId: string;
  reason: 'VEHICLE_ARRIVED' | 'VEHICLE_CLEARED' | 'EMERGENCY_ARRIVED' | 'TRANSITION_COMPLETED';
  eventId?: string;
  vehicleId?: string;
  direction?: VehicleDirection;
  vehicleType?: string;
}

export interface SchedulingOutcome {
  junctionId: string;
  decision: SchedulingDecision | null;
  transition: JunctionTransitionResult | null;
  state: {
    activeDirection: VehicleDirection | null;
    requestedDirection: VehicleDirection | null;
    emergencyMode: boolean;
    emergencyDirection: VehicleDirection | null;
  };
  message: string;
}

const DIRECTIONS: VehicleDirection[] = ['NORTH', 'SOUTH', 'EAST', 'WEST'];

export class JunctionSchedulerService {
  constructor(
    private readonly junctionRepository: JunctionRepository,
    private readonly schedulerRepository: SchedulerRepository,
    private readonly auditLogRepository: AuditLogRepository,
    private readonly lock: JunctionLock,
    private readonly config: SchedulerConfig = DEFAULT_SCHEDULER_CONFIG,
    private controllerService?: ControllerService,
  ) {}

  setControllerService(controllerService: ControllerService): void {
    this.controllerService = controllerService;
  }

  async handleTelemetryAccepted(trigger: SchedulerTrigger, now: Date = new Date()): Promise<SchedulingOutcome> {
    return this.lock.runExclusive(trigger.junctionId, async () => {
      const junction = this.requireJunction(trigger.junctionId);
      const state = this.schedulerRepository.ensureState(junction.id, now.toISOString());

      if (trigger.reason === 'EMERGENCY_ARRIVED' && trigger.direction) {
        return await this.handleEmergencyArrival(junction, state, trigger, now);
      }

      return await this.scheduleIfNeeded(junction, trigger, now);
    });
  }

  /**
   * Advance a timed phase when its deadline is reached, then continue scheduling.
   * Works with the existing stepwise state machine (stable timed phases with deadlines).
   */
  async advanceAndReschedule(junctionId: string, now: Date = new Date()): Promise<SchedulingOutcome> {
    return this.lock.runExclusive(junctionId, async () => {
      const junction = this.requireJunction(junctionId);
      const state = this.schedulerRepository.ensureState(junction.id, now.toISOString());

      // Only timed stable phases (YELLOW/ALL_RED) are "advanceable" by deadline in this model.
      if (!(junction.actualState === junction.desiredState && (junction.actualState === 'YELLOW' || junction.actualState === 'ALL_RED'))) {
        return {
          junctionId,
          decision: null,
          transition: null,
          state: this.stateSnapshot(state),
          message: junction.actualState !== junction.desiredState ? 'Transition not due yet.' : 'No timed transition in progress.',
        };
      }

      if (!isTransitionDeadlineReached(junction.transitionDeadlineAt, now)) {
        return {
          junctionId,
          decision: null,
          transition: null,
          state: this.stateSnapshot(state),
          message: 'Transition deadline not reached.',
        };
      }

      if (junction.actualState === 'YELLOW') {
        const transition = requestSignalPhaseChange(junction, 'ALL_RED', now);
        const updated = await this.applyTransition(junction, transition, now, 'SIGNAL_TRANSITION_ADVANCED', {
          reason: 'DEADLINE_REACHED',
          requestedDirection: state.requestedDirection,
        }, state.requestedDirection);

        return {
          junctionId,
          decision: null,
          transition,
          state: this.stateSnapshot(state),
          message: this.controllerService
            ? `ALL_RED command dispatched for junction ${junctionId}; awaiting controller ACK.`
            : `Transition advanced to ${updated.actualState}.`,
        };
      }

      // ALL_RED deadline reached -> request GREEN for requested direction.
      const transition = requestSignalPhaseChange(junction, 'GREEN', now);
      const updated = await this.applyTransition(junction, transition, now, 'SIGNAL_TRANSITION_COMPLETED', {
        reason: 'DEADLINE_REACHED',
        requestedDirection: state.requestedDirection,
      }, state.requestedDirection);

      if (this.controllerService) {
        return {
          junctionId,
          decision: null,
          transition,
          state: this.stateSnapshot(state),
          message: `GREEN command dispatched for direction ${state.requestedDirection ?? 'NONE'}; awaiting controller ACK.`,
        };
      }

      const requestedDirection = state.requestedDirection;
      const emergencyStillPresent = requestedDirection ? this.hasEmergencyInDirection(junctionId, requestedDirection) : false;
      const emergencyMode = state.emergencyMode && emergencyStillPresent && state.emergencyDirection === requestedDirection;

      this.schedulerRepository.saveState({
        junctionId,
        activeDirection: requestedDirection,
        requestedDirection,
        emergencyMode,
        emergencyDirection: emergencyMode ? requestedDirection : null,
        lastDecisionAt: state.lastDecisionAt,
        lastDecisionReason: state.lastDecisionReason,
        updatedAt: now.toISOString(),
      });

      this.auditLogRepository.create({
        junctionId,
        eventType: 'SCHEDULER_GREEN_GRANTED',
        description: `GREEN granted to direction ${requestedDirection ?? 'NONE'} for junction ${junctionId}.`,
        metadata: { direction: requestedDirection, emergencyMode, emergencyDirection: emergencyMode ? requestedDirection : null },
        createdAt: now.toISOString(),
      });

      // After completion, run normal scheduling (may keep or retarget later).
      return await this.scheduleIfNeeded(updated, { junctionId, reason: 'TRANSITION_COMPLETED' }, now);
    });
  }

  evaluate(junctionId: string, now: Date = new Date()): SchedulingDecision {
    return selectDirection(this.buildCandidates(junctionId), now, this.config);
  }

  async onControllerPhaseConfirmed(junctionId: string, phase: SignalPhase, direction: VehicleDirection | null, now: Date = new Date()): Promise<void> {
    await this.lock.runExclusive(junctionId, () => {
      const state = this.schedulerRepository.ensureState(junctionId, now.toISOString());
      if (phase === 'GREEN') {
        const requestedDirection = direction ?? state.requestedDirection;
        const emergencyStillPresent = requestedDirection ? this.hasEmergencyInDirection(junctionId, requestedDirection) : false;
        const emergencyMode = state.emergencyMode && emergencyStillPresent && state.emergencyDirection === requestedDirection;
        this.schedulerRepository.saveState({
          junctionId,
          activeDirection: requestedDirection,
          requestedDirection,
          emergencyMode,
          emergencyDirection: emergencyMode ? requestedDirection : null,
          lastDecisionAt: state.lastDecisionAt,
          lastDecisionReason: state.lastDecisionReason,
          updatedAt: now.toISOString(),
        });
        this.auditLogRepository.create({
          junctionId,
          eventType: 'SCHEDULER_GREEN_GRANTED',
          description: `GREEN confirmed by controller for direction ${requestedDirection ?? 'NONE'} on junction ${junctionId}.`,
          metadata: { direction: requestedDirection, emergencyMode, emergencyDirection: emergencyMode ? requestedDirection : null, source: 'controller_ack' },
          createdAt: now.toISOString(),
        });
      }
    });
  }

  private async handleEmergencyArrival(
    junction: Junction,
    state: ReturnType<SchedulerRepository['ensureState']>,
    trigger: SchedulerTrigger,
    now: Date,
   ): Promise<SchedulingOutcome> {
    const direction = trigger.direction;
    if (!direction) {
      throw new DomainError('INVALID_JUNCTION_STATE', 'Emergency trigger missing direction.', { trigger });
    }

    // If controller is offline, record emergency but do not issue unsafe transition commands.
    // UNKNOWN is allowed as probe attempt (dispatch/ACK will reconcile).
    if (junction.controllerStatus === 'OFFLINE') {
      this.schedulerRepository.saveState({
        junctionId: junction.id,
        activeDirection: state.activeDirection,
        requestedDirection: direction,
        emergencyMode: true,
        emergencyDirection: direction,
        lastDecisionAt: now.toISOString(),
        lastDecisionReason: 'EMERGENCY_PREEMPTION',
        updatedAt: now.toISOString(),
      });
      this.auditLogRepository.create({
        junctionId: junction.id,
        eventType: 'EMERGENCY_PREEMPTION_BLOCKED_CONTROLLER_UNSAFE',
        description: `Emergency preemption recorded but not executed for junction ${junction.id}: controller status ${junction.controllerStatus}.`,
        metadata: { direction, eventId: trigger.eventId ?? null, vehicleId: trigger.vehicleId ?? null, controllerStatus: junction.controllerStatus },
        createdAt: now.toISOString(),
      });
      return {
        junctionId: junction.id,
        decision: this.evaluate(junction.id, now),
        transition: null,
        state: { activeDirection: state.activeDirection, requestedDirection: direction, emergencyMode: true, emergencyDirection: direction },
        message: `Emergency preemption blocked: controller status is ${junction.controllerStatus}.`,
      };
    }

    // If already GREEN serving same emergency direction, record idempotently.
    if (junction.actualState === 'GREEN' && junction.desiredState === 'GREEN' && state.activeDirection === direction) {
      this.schedulerRepository.saveState({
        junctionId: junction.id,
        activeDirection: direction,
        requestedDirection: direction,
        emergencyMode: true,
        emergencyDirection: direction,
        lastDecisionAt: now.toISOString(),
        lastDecisionReason: 'EMERGENCY_PREEMPTION',
        updatedAt: now.toISOString(),
      });
      this.auditLogRepository.create({
        junctionId: junction.id,
        eventType: 'EMERGENCY_PREEMPTION_REQUESTED',
        description: `Emergency preemption requested for junction ${junction.id} direction ${direction}; already GREEN.`,
        metadata: { eventId: trigger.eventId ?? null, vehicleId: trigger.vehicleId ?? null, direction, alreadyServing: true },
        createdAt: now.toISOString(),
      });
      return {
        junctionId: junction.id,
        decision: this.evaluate(junction.id, now),
        transition: null,
        state: { activeDirection: direction, requestedDirection: direction, emergencyMode: true, emergencyDirection: direction },
        message: 'Emergency direction already has GREEN; no transition needed.',
      };
    }

    // If a command/transition is already in progress, retarget safely without dispatching duplicate command.
    if (junction.actualState !== junction.desiredState) {
      this.schedulerRepository.saveState({ junctionId: junction.id, activeDirection: state.activeDirection, requestedDirection: direction, emergencyMode: true, emergencyDirection: direction, lastDecisionAt: now.toISOString(), lastDecisionReason: 'EMERGENCY_PREEMPTION', updatedAt: now.toISOString() });
      this.auditLogRepository.create({ junctionId: junction.id, eventType: 'EMERGENCY_PREEMPTION_REQUESTED', description: `Emergency preemption recorded for junction ${junction.id} direction ${direction}; command/transition already in progress.`, metadata: { eventId: trigger.eventId ?? null, vehicleId: trigger.vehicleId ?? null, direction, duplicate: true, actualState: junction.actualState, desiredState: junction.desiredState }, createdAt: now.toISOString() });
      return { junctionId: junction.id, decision: this.evaluate(junction.id, now), transition: null, state: { activeDirection: state.activeDirection, requestedDirection: direction, emergencyMode: true, emergencyDirection: direction }, message: 'Emergency preemption recorded; active controller command/transition already in progress.' };
    }

    // If a transition is already in progress toward same emergency direction, do not duplicate.
    if ((junction.actualState === 'YELLOW' || junction.actualState === 'ALL_RED') && state.requestedDirection === direction && state.emergencyMode) {
      this.auditLogRepository.create({
        junctionId: junction.id,
        eventType: 'EMERGENCY_PREEMPTION_REQUESTED',
        description: `Emergency preemption duplicate for junction ${junction.id} direction ${direction}; transition already in progress.`,
        metadata: { eventId: trigger.eventId ?? null, vehicleId: trigger.vehicleId ?? null, direction, duplicate: true },
        createdAt: now.toISOString(),
      });
      return {
        junctionId: junction.id,
        decision: this.evaluate(junction.id, now),
        transition: null,
        state: { activeDirection: state.activeDirection, requestedDirection: direction, emergencyMode: true, emergencyDirection: direction },
        message: 'Emergency preemption already in progress for requested direction.',
      };
    }

    // Mark emergency mode / retarget.
    this.schedulerRepository.saveState({
      junctionId: junction.id,
      activeDirection: state.activeDirection,
      requestedDirection: direction,
      emergencyMode: true,
      emergencyDirection: direction,
      lastDecisionAt: now.toISOString(),
      lastDecisionReason: 'EMERGENCY_PREEMPTION',
      updatedAt: now.toISOString(),
    });

    this.auditLogRepository.create({
      junctionId: junction.id,
      eventType: 'EMERGENCY_PREEMPTION_REQUESTED',
      description: `Emergency preemption requested for junction ${junction.id} direction ${direction}.`,
      metadata: {
        eventId: trigger.eventId ?? null,
        vehicleId: trigger.vehicleId ?? null,
        direction,
        previousActiveDirection: state.activeDirection,
        previousRequestedDirection: state.requestedDirection,
        junctionActualState: junction.actualState,
      },
      createdAt: now.toISOString(),
    });

    // If mid-transition (YELLOW/ALL_RED stable step), retarget only (no state-machine bypass).
    if (junction.actualState === 'YELLOW' || junction.actualState === 'ALL_RED') {
      this.auditLogRepository.create({
        junctionId: junction.id,
        eventType: 'EMERGENCY_PREEMPTION_RETARGETED',
        description: `Emergency preemption retargeted in-flight transition for junction ${junction.id} to direction ${direction}.`,
        metadata: { direction, actualState: junction.actualState, desiredState: junction.desiredState },
        createdAt: now.toISOString(),
      });
      return {
        junctionId: junction.id,
        decision: this.evaluate(junction.id, now),
        transition: null,
        state: { activeDirection: state.activeDirection, requestedDirection: direction, emergencyMode: true, emergencyDirection: direction },
        message: 'Emergency preemption recorded; in-flight transition retargeted to emergency direction.',
      };
    }

    // Stable GREEN serving different direction (or none): must go GREEN -> YELLOW first.
    if (junction.actualState === 'GREEN' && junction.desiredState === 'GREEN') {
      const transition = requestSignalPhaseChange(junction, 'YELLOW', now);
      await this.applyTransition(junction, transition, now, 'SIGNAL_TRANSITION_REQUESTED', {
        reason: 'EMERGENCY_PREEMPTION',
        requestedDirection: direction,
      });
      return {
        junctionId: junction.id,
        decision: this.evaluate(junction.id, now),
        transition,
        state: { activeDirection: state.activeDirection, requestedDirection: direction, emergencyMode: true, emergencyDirection: direction },
        message: 'Emergency preemption started: GREEN transitioned to YELLOW.',
      };
    }

    return {
      junctionId: junction.id,
      decision: this.evaluate(junction.id, now),
      transition: null,
      state: this.stateSnapshot(state),
      message: 'Emergency preemption recorded.',
    };
  }

  private async scheduleIfNeeded(junction: Junction, trigger: SchedulerTrigger, now: Date ): Promise<SchedulingOutcome> {
    const state = this.schedulerRepository.ensureState(junction.id, now.toISOString());

    // Fail-safe: do not perform normal scheduling when controller is known unsafe.
    // UNKNOWN is allowed as a probe attempt (command dispatch/ACK will reconcile status).
    if (junction.controllerStatus === 'OFFLINE' || junction.controllerStatus === 'DEGRADED') {
      return {
        junctionId: junction.id,
        decision: null,
        transition: null,
        state: this.stateSnapshot(state),
        message: `Scheduling suspended: controller status is ${junction.controllerStatus}.`,
      };
    }

    // Command/transition in progress - do not duplicate.
    if (junction.actualState !== junction.desiredState || junction.actualState === 'YELLOW' || junction.actualState === 'ALL_RED') {
      return {
        junctionId: junction.id,
        decision: null,
        transition: null,
        state: this.stateSnapshot(state),
        message: 'Transition in progress; scheduling decision deferred.',
      };
    }

    const decision = this.evaluate(junction.id, now);
    if (!decision.selectedDirection) {
      this.schedulerRepository.saveState({
        junctionId: junction.id,
        activeDirection: state.activeDirection,
        requestedDirection: null,
        emergencyMode: false,
        emergencyDirection: null,
        lastDecisionAt: now.toISOString(),
        lastDecisionReason: decision.reason,
        updatedAt: now.toISOString(),
      });
      return {
        junctionId: junction.id,
        decision,
        transition: null,
        state: { activeDirection: state.activeDirection, requestedDirection: null, emergencyMode: false, emergencyDirection: null },
        message: 'No queued vehicles; no scheduling action taken.',
      };
    }

    // Already serving selected direction on GREEN.
    if (junction.actualState === 'GREEN' && junction.desiredState === 'GREEN' && state.activeDirection === decision.selectedDirection) {
      const emergencyStillPresent = this.hasEmergencyInDirection(junction.id, decision.selectedDirection);
      this.schedulerRepository.saveState({
        junctionId: junction.id,
        activeDirection: decision.selectedDirection,
        requestedDirection: decision.selectedDirection,
        emergencyMode: emergencyStillPresent,
        emergencyDirection: emergencyStillPresent ? decision.selectedDirection : null,
        lastDecisionAt: now.toISOString(),
        lastDecisionReason: decision.reason,
        updatedAt: now.toISOString(),
      });
      return {
        junctionId: junction.id,
        decision,
        transition: null,
        state: { activeDirection: decision.selectedDirection, requestedDirection: decision.selectedDirection, emergencyMode: emergencyStillPresent, emergencyDirection: emergencyStillPresent ? decision.selectedDirection : null },
        message: 'Selected direction already GREEN; no transition needed.',
      };
    }

    // Stable GREEN but need different direction -> safe transition GREEN->YELLOW.
    if (junction.actualState === 'GREEN' && junction.desiredState === 'GREEN') {
      const transition = requestSignalPhaseChange(junction, 'YELLOW', now);
      await this.applyTransition(junction, transition, now, 'SIGNAL_TRANSITION_REQUESTED', {
        reason: decision.reason,
        requestedDirection: decision.selectedDirection,
        trigger: trigger.reason,
      });

      const emergencyMode = decision.reason === 'EMERGENCY_PREEMPTION';
      this.schedulerRepository.saveState({
        junctionId: junction.id,
        activeDirection: state.activeDirection,
        requestedDirection: decision.selectedDirection,
        emergencyMode,
        emergencyDirection: emergencyMode ? decision.selectedDirection : null,
        lastDecisionAt: now.toISOString(),
        lastDecisionReason: decision.reason,
        updatedAt: now.toISOString(),
      });

      this.auditLogRepository.create({
        junctionId: junction.id,
        eventType: 'SCHEDULER_DECISION_MADE',
        description: `Scheduler selected ${decision.selectedDirection} for junction ${junction.id} (${decision.reason}).`,
        metadata: { trigger: trigger.reason, selectedDirection: decision.selectedDirection, reason: decision.reason, scores: decision.scores },
        createdAt: now.toISOString(),
      });

      return {
        junctionId: junction.id,
        decision,
        transition,
        state: { activeDirection: state.activeDirection, requestedDirection: decision.selectedDirection, emergencyMode, emergencyDirection: emergencyMode ? decision.selectedDirection : null },
        message: `Scheduler selected ${decision.selectedDirection}; safe transition started.`,
      };
    }

    return {
      junctionId: junction.id,
      decision,
      transition: null,
      state: this.stateSnapshot(state),
      message: 'No scheduling action taken.',
    };
  }

  private async applyTransition(
    junction: Junction,
    transition: JunctionTransitionResult,
    now: Date,
    eventType: string,
    metadata: Record<string, unknown>,
    requestedDirection: VehicleDirection | null = null,
  ): Promise<Junction> {
    if (this.controllerService) {
      // Controller-integrated mode: dispatch command; actual state confirmed only on ACK.
      this.auditLogRepository.create({
        junctionId: junction.id,
        eventType,
        description: `Signal transition requested for junction ${junction.id}: desired ${transition.actualState} (actual ${junction.actualState} pending controller ACK).`,
        metadata: {
          ...metadata,
          previousActualState: junction.actualState,
          previousDesiredState: junction.desiredState,
          nextActualState: junction.actualState,
          nextDesiredState: transition.actualState,
          requestedPhase: transition.actualState,
          requestedDirection,
          controllerDispatch: true,
          completed: false,
        },
        createdAt: now.toISOString(),
      });
      await this.controllerService.issuePhaseCommandUnlocked({
        junctionId: junction.id,
        requestedPhase: transition.actualState,
        requestedDirection,
        reason: String(metadata.reason ?? eventType),
      }, now);
      return this.junctionRepository.findById(junction.id) ?? junction;
    }

    const updated = this.junctionRepository.updateState(junction.id, {
      desiredState: transition.desiredState,
      actualState: transition.actualState,
      controllerStatus: junction.controllerStatus,
      transitionStartedAt: transition.transitionStartedAt,
      transitionDeadlineAt: transition.transitionDeadlineAt,
      updatedAt: now.toISOString(),
    });
    if (!updated) {
      throw new DomainError('JUNCTION_NOT_FOUND', `Junction ${junction.id} was not found.`, { junctionId: junction.id });
    }

    this.auditLogRepository.create({
      junctionId: junction.id,
      eventType,
      description: `Signal transition ${eventType.toLowerCase()} for junction ${junction.id}: ${junction.actualState} -> ${transition.actualState}.`,
      metadata: {
        ...metadata,
        previousActualState: junction.actualState,
        previousDesiredState: junction.desiredState,
        nextActualState: transition.actualState,
        nextDesiredState: transition.desiredState,
        transitionDeadlineAt: transition.transitionDeadlineAt,
        completed: transition.completed,
      },
      createdAt: now.toISOString(),
    });

    return updated;
  }

  private buildCandidates(junctionId: string): DirectionQueueCandidate[] {
    const aggregates = this.schedulerRepository.getDirectionAggregates(junctionId);
    const byDir = new Map(aggregates.map((a) => [a.direction, a]));
    return DIRECTIONS.map((direction) => {
      const agg = byDir.get(direction);
      if (!agg) return { direction, queueSize: 0, highestPriority: 0, hasEmergency: false, oldestArrivedAt: null };
      return {
        direction,
        queueSize: agg.queueSize,
        highestPriority: getHighestPriorityForTypes(agg.vehicleTypes),
        hasEmergency: agg.vehicleTypes.includes('EMERGENCY'),
        oldestArrivedAt: agg.oldestArrivedAt,
      };
    });
  }

  private hasEmergencyInDirection(junctionId: string, direction: VehicleDirection): boolean {
    return this.schedulerRepository.hasEmergencyInDirection(junctionId, direction);
  }

  private stateSnapshot(state: { activeDirection: VehicleDirection | null; requestedDirection: VehicleDirection | null; emergencyMode: boolean; emergencyDirection: VehicleDirection | null }) {
    return {
      activeDirection: state.activeDirection,
      requestedDirection: state.requestedDirection,
      emergencyMode: state.emergencyMode,
      emergencyDirection: state.emergencyDirection,
    };
  }

  private requireJunction(junctionId: string): Junction {
    const junction = this.junctionRepository.findById(junctionId);
    if (!junction) {
      throw new DomainError('JUNCTION_NOT_FOUND', `Junction ${junctionId} was not found.`, { junctionId });
    }
    return junction;
  }
}
