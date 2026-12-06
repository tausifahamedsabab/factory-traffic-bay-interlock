import { randomUUID } from 'node:crypto';
import { DomainError } from '../../domain/errors/domain-error.js';
import type { SignalPhase } from '../../domain/types/signal.types.js';
import { computeTransitionDeadline } from '../../domain/state-machine/signal-state-machine.js';
import type { VehicleDirection } from '../../domain/types/vehicle.types.js';
import type { Junction } from '../../domain/types/junction.types.js';
import { AuditLogRepository } from '../../infrastructure/repositories/audit-log.repository.js';
import { JunctionRepository } from '../../infrastructure/repositories/junction.repository.js';
import { ControllerCommandRepository, type ControllerCommandRecord } from '../../infrastructure/repositories/controller-command.repository.js';
import type { ControllerAdapter } from '../../infrastructure/controller/controller-adapter.js';
import type { RealtimeEventBus, RealtimeEventType } from '../../realtime/event-bus.js';
import {
  findConflictingGreenPair,
  type ConflictRule,
  type DirectionSignalMap,
} from '../../domain/safety/safety-invariants.js';
import { JunctionLock } from './junction-lock.js';

export interface Timer {
  schedule(fn: () => void | Promise<unknown>, delayMs: number): unknown;
}

export const realTimer: Timer = {
  schedule: (fn, delayMs) => setTimeout(() => { void fn(); }, delayMs),
};

export interface IssueCommandInput {
  junctionId: string;
  requestedPhase: SignalPhase;
  requestedDirection: VehicleDirection | null;
  reason?: string;
  commandId?: string;
}

export interface AckInput {
  junctionId: string;
  commandId: string;
  outcome: 'ACK' | 'NACK' | 'OFFLINE' | 'DELAYED_ACK';
  reportedPhase?: SignalPhase | null;
  reportedDirection?: VehicleDirection | null;
  delayMs?: number;
  reason?: string;
}

export interface CommandProcessResult {
  command: ControllerCommandRecord;
  junction: Junction;
  message: string;
  duplicate?: boolean;
  scheduled?: boolean;
}

export interface ControllerAckConfirmed {
  junctionId: string;
  commandId: string;
  phase: SignalPhase;
  direction: VehicleDirection | null;
  at: Date;
}

export interface PendingCommandRecoveryReport {
  recoveredAt: string;
  totalPending: number;
  expiredCommandIds: string[];
  rearmed: Array<{ commandId: string; junctionId: string; remainingMs: number }>;
}

export interface ControllerServiceOptions {
  timeoutMs?: number;
  onAckConfirmed?: (event: ControllerAckConfirmed) => Promise<void> | void;
  eventBus?: RealtimeEventBus;
  /**
   * Returns the direction currently served GREEN by the scheduler, used to
   * validate proposed directional GREENs against the assessment conflict
   * pairs (NORTH/SOUTH, EAST/WEST). When absent, only the proposed
   * direction itself is validated (still safe in the single-phase model).
   */
  getActiveGreenDirection?: (junctionId: string) => VehicleDirection | null;
}

export class ControllerService {
  private readonly timeoutMs: number;
  private readonly onAckConfirmed?: (event: ControllerAckConfirmed) => Promise<void> | void;
  private readonly eventBus?: RealtimeEventBus;
  private readonly getActiveGreenDirection?: (junctionId: string) => VehicleDirection | null;
  /** Command ids with an in-process timeout already scheduled (prevents duplicate recovery timers). */
  private readonly scheduledTimeouts = new Set<string>();

  constructor(
    private readonly junctionRepository: JunctionRepository,
    private readonly commandRepository: ControllerCommandRepository,
    private readonly auditLogRepository: AuditLogRepository,
    private readonly adapter: ControllerAdapter,
    private readonly lock: JunctionLock,
    private readonly timer: Timer = realTimer,
    options?: ControllerServiceOptions,
  ) {
    this.timeoutMs = options?.timeoutMs ?? 5000;
    this.onAckConfirmed = options?.onAckConfirmed;
    this.eventBus = options?.eventBus;
    this.getActiveGreenDirection = options?.getActiveGreenDirection;
  }

  /**
   * Assessment conflict check for a proposed GREEN.
   * Builds the simultaneous-green map from the proposed direction plus the
   * currently confirmed green direction (only when actual state is GREEN;
   * during YELLOW/ALL_RED clearance the old green no longer exists, so a
   * sequential GREEN for the next direction remains valid).
   */
  private findGreenConflict(
    junction: Junction,
    phase: SignalPhase,
    proposedDirection: VehicleDirection | null,
    extraDirection?: VehicleDirection | null,
  ): ConflictRule | null {
    if (phase !== 'GREEN') return null;
    const signals: DirectionSignalMap = {};
    if (junction.actualState === 'GREEN' && this.getActiveGreenDirection) {
      const active = this.getActiveGreenDirection(junction.id);
      if (active) signals[active] = 'GREEN';
    }
    if (proposedDirection) signals[proposedDirection] = 'GREEN';
    if (extraDirection) signals[extraDirection] = 'GREEN';
    return findConflictingGreenPair(signals);
  }

  private assertGreenCommandSafe(
    junction: Junction,
    phase: SignalPhase,
    proposedDirection: VehicleDirection | null,
  ): void {
    const conflict = this.findGreenConflict(junction, phase, proposedDirection);
    if (conflict) {
      throw new DomainError(
        'CONFLICTING_GREEN_SIGNAL',
        `Conflicting green signals detected: ${conflict.left} and ${conflict.right} cannot be GREEN at the same time.`,
        { junctionId: junction.id, left: conflict.left, right: conflict.right, requestedPhase: phase, requestedDirection: proposedDirection },
      );
    }
  }

  async issuePhaseCommand(input: IssueCommandInput, now: Date = new Date()): Promise<CommandProcessResult> {
    return this.lock.runExclusive(input.junctionId, async () => this.issuePhaseCommandUnlocked(input, now));
  }

  /** Caller must hold junction lock. */
  async issuePhaseCommandUnlocked(input: IssueCommandInput, now: Date = new Date()): Promise<CommandProcessResult> {
      const junction = this.requireJunction(input.junctionId);
      const commandId = input.commandId ?? randomUUID();
      const createdAt = now.toISOString();

      // Prevent conflicting concurrent commands for same junction.
      const pending = this.commandRepository.findLatestPendingByJunction(junction.id);
      if (pending) {
        throw new DomainError('TRANSITION_IN_PROGRESS', `Junction ${junction.id} already has pending controller command ${pending.id}.`, { junctionId: junction.id, pendingCommandId: pending.id });
      }

      // Safety: never even persist/issue a conflicting directional GREEN
      // (NORTH+SOUTH or EAST+WEST). Rejection leaves desired/actual untouched.
      this.assertGreenCommandSafe(junction, input.requestedPhase, input.requestedDirection);

      // Persist desired state only (never treat as confirmed actual).
      const updated = this.junctionRepository.updateState(junction.id, {
        desiredState: input.requestedPhase,
        actualState: junction.actualState, // unchanged until ACK
        controllerStatus: junction.controllerStatus === 'UNKNOWN' ? 'UNKNOWN' : junction.controllerStatus,
        transitionStartedAt: junction.transitionStartedAt,
        transitionDeadlineAt: junction.transitionDeadlineAt,
        updatedAt: createdAt,
      })!;

      const command = this.commandRepository.create({
        id: commandId,
        junctionId: input.junctionId,
        requestedPhase: input.requestedPhase,
        requestedDirection: input.requestedDirection,
        status: 'PENDING',
        reason: input.reason ?? null,
        createdAt,
      });

      this.auditLogRepository.create({
        junctionId: input.junctionId,
        eventType: 'CONTROLLER_COMMAND_SENT',
        description: `Controller command ${commandId} sent for junction ${input.junctionId} phase ${input.requestedPhase}.`,
        metadata: { commandId, requestedPhase: input.requestedPhase, requestedDirection: input.requestedDirection, reason: input.reason ?? null },
        createdAt,
      });

      const sendResult = await this.adapter.sendCommand({
        commandId,
        junctionId: input.junctionId,
        requestedPhase: input.requestedPhase,
        requestedDirection: input.requestedDirection,
        issuedAt: createdAt,
      });

      if (sendResult.status === 'OFFLINE') {
        this.commandRepository.markFinal({
          id: commandId,
          status: 'OFFLINE',
          outcome: 'OFFLINE',
          reason: sendResult.message ?? 'Controller offline',
          updatedAt: now.toISOString(),
        });
        this.junctionRepository.updateControllerStatus(input.junctionId, 'OFFLINE', now.toISOString());
        this.auditLogRepository.create({
          junctionId: input.junctionId,
          eventType: 'CONTROLLER_OFFLINE',
          description: `Controller offline for junction ${input.junctionId} (command ${commandId}).`,
          metadata: { commandId, reason: sendResult.message ?? null },
          createdAt: now.toISOString(),
        });
        const offlineJunction = this.requireJunction(input.junctionId);
        this.publish('controller.offline', input.junctionId, {
          commandId,
          reason: sendResult.message ?? 'Controller offline',
          controllerStatus: offlineJunction.controllerStatus,
          preservedActualState: offlineJunction.actualState,
        });
        this.publish('junction.updated', input.junctionId, this.junctionEventData(offlineJunction, commandId));
        return { command: this.commandRepository.findById(commandId)!, junction: offlineJunction, message: 'Controller offline; command not confirmed.' };
      }

      // mark as online/awaiting ack
      this.junctionRepository.updateControllerStatus(input.junctionId, 'ONLINE', now.toISOString());
      const awaitingJunction = this.requireJunction(input.junctionId);
      this.publish('controller.command.pending', input.junctionId, {
        commandId,
        requestedPhase: input.requestedPhase,
        requestedDirection: input.requestedDirection,
        reason: input.reason ?? null,
        controllerStatus: awaitingJunction.controllerStatus,
        desiredState: awaitingJunction.desiredState,
        actualState: awaitingJunction.actualState,
      });
      this.publish('junction.updated', input.junctionId, this.junctionEventData(awaitingJunction, commandId));

      // schedule timeout check (non-blocking)
      this.scheduleTimeout(commandId, this.timeoutMs);

      return { command: this.commandRepository.findById(commandId)!, junction: awaitingJunction, message: 'Command sent; awaiting acknowledgement.' };
  }

  async processAcknowledgement(input: AckInput, now: Date = new Date()): Promise<CommandProcessResult> {
    if (input.outcome === 'DELAYED_ACK') {
      const delayMs = Math.max(0, input.delayMs ?? 0);
      this.timer.schedule(() => { void this.processAcknowledgement({ ...input, outcome: 'ACK', delayMs: undefined }, new Date()).catch(() => undefined); }, delayMs);
      const cmd = this.commandRepository.findById(input.commandId);
      const junction = this.requireJunction(input.junctionId);
      if (!cmd) throw new DomainError('INVALID_JUNCTION_STATE', `Unknown command ${input.commandId}.`, { commandId: input.commandId });
      this.publish('controller.command.pending', input.junctionId, {
        commandId: input.commandId,
        message: `Delayed ACK scheduled in ${delayMs}ms.`,
        scheduled: true,
      });
      return { command: cmd, junction, message: `Delayed ACK scheduled in ${delayMs}ms.`, scheduled: true };
    }

    const result = await this.lock.runExclusive(input.junctionId, async () => {
      const junction = this.requireJunction(input.junctionId);
      const command = this.commandRepository.findById(input.commandId);
      if (!command || command.junctionId !== input.junctionId) {
        throw new DomainError('INVALID_JUNCTION_STATE', `Unknown or mismatched command ${input.commandId} for junction ${input.junctionId}.`, { commandId: input.commandId, junctionId: input.junctionId });
      }

      if (command.status !== 'PENDING') {
        // Late/stale/duplicate - do not mutate actual state.
        this.auditLogRepository.create({
          junctionId: input.junctionId,
          eventType: 'CONTROLLER_ACK_REJECTED',
          description: `Ignored ${input.outcome} for non-pending command ${input.commandId} (status=${command.status}).`,
          metadata: { commandId: input.commandId, outcome: input.outcome, currentStatus: command.status },
          createdAt: now.toISOString(),
        });
        return { command, junction, message: `Command ${input.commandId} is ${command.status}; acknowledgement ignored.`, duplicate: true };
      }

      // This command is being finalised; any in-process timeout is now irrelevant.
      this.scheduledTimeouts.delete(command.id);

      if (input.outcome === 'ACK') {
        const reportedPhase = input.reportedPhase ?? command.requestedPhase;
        if (reportedPhase !== command.requestedPhase) {
          // Divergence - do not trust.
          this.commandRepository.markFinal({ id: command.id, status: 'NACKED', outcome: 'ACK_MISMATCH', reason: input.reason ?? 'Reported phase does not match requested phase', reportedPhase, reportedDirection: input.reportedDirection ?? null, updatedAt: now.toISOString(), ackedAt: now.toISOString() });
          this.junctionRepository.updateControllerStatus(input.junctionId, 'DEGRADED', now.toISOString());
          this.auditLogRepository.create({ junctionId: input.junctionId, eventType: 'CONTROLLER_ACK_MISMATCH', description: `ACK mismatch for command ${command.id}.`, metadata: { commandId: command.id, requestedPhase: command.requestedPhase, reportedPhase }, createdAt: now.toISOString() });
          return { command: this.commandRepository.findById(command.id)!, junction: this.requireJunction(input.junctionId), message: 'ACK rejected due to reported/requested mismatch.' };
        }

        // Safety: an ACK must never confirm a conflicting directional GREEN
        // (NORTH+SOUTH / EAST+WEST) as actual state, even if phases match.
        const effectiveReportedDirection = input.reportedDirection ?? command.requestedDirection;
        const ackConflict = this.findGreenConflict(junction, reportedPhase, command.requestedDirection, effectiveReportedDirection);
        if (ackConflict) {
          this.commandRepository.markFinal({ id: command.id, status: 'NACKED', outcome: 'CONFLICTING_GREEN_SIGNAL', reason: `Conflicting green signals: ${ackConflict.left} and ${ackConflict.right} cannot be GREEN at the same time.`, reportedPhase, reportedDirection: effectiveReportedDirection, updatedAt: now.toISOString(), ackedAt: now.toISOString() });
          this.junctionRepository.updateControllerStatus(input.junctionId, 'DEGRADED', now.toISOString());
          this.auditLogRepository.create({ junctionId: input.junctionId, eventType: 'CONTROLLER_ACK_REJECTED', description: `ACK rejected for command ${command.id}: conflicting green signals ${ackConflict.left}/${ackConflict.right}; actual state preserved.`, metadata: { commandId: command.id, requestedPhase: command.requestedPhase, reportedPhase, requestedDirection: command.requestedDirection, reportedDirection: effectiveReportedDirection, left: ackConflict.left, right: ackConflict.right, preservedActualState: junction.actualState }, createdAt: now.toISOString() });
          return { command: this.commandRepository.findById(command.id)!, junction: this.requireJunction(input.junctionId), message: 'ACK rejected due to conflicting green signals; actual state preserved.' };
        }

        this.commandRepository.markFinal({ id: command.id, status: 'ACKED', outcome: 'ACK', reason: input.reason ?? null, reportedPhase, reportedDirection: input.reportedDirection ?? command.requestedDirection, updatedAt: now.toISOString(), ackedAt: now.toISOString() });
        // On confirmed timed phase, set deadline for next step progression; on GREEN clear deadlines.
        const transitionStartedAt = now.toISOString();
        const transitionDeadlineAt = computeTransitionDeadline(reportedPhase, now);
        this.junctionRepository.updateState(input.junctionId, {
          desiredState: command.requestedPhase,
          actualState: command.requestedPhase, // confirmed actual
          controllerStatus: 'ONLINE',
          transitionStartedAt: reportedPhase === 'GREEN' ? null : transitionStartedAt,
          transitionDeadlineAt,
          updatedAt: now.toISOString(),
        });
        this.auditLogRepository.create({ junctionId: input.junctionId, eventType: 'CONTROLLER_ACKED', description: `Controller ACKed command ${command.id}; actual state confirmed as ${reportedPhase}.`, metadata: { commandId: command.id, reportedPhase, reportedDirection: input.reportedDirection ?? command.requestedDirection, transitionDeadlineAt }, createdAt: now.toISOString() });
        const confirmedEvent = { junctionId: input.junctionId, commandId: command.id, phase: reportedPhase, direction: (input.reportedDirection ?? command.requestedDirection) as VehicleDirection | null, at: now };
        return { command: this.commandRepository.findById(command.id)!, junction: this.requireJunction(input.junctionId), message: 'ACK processed; actual state updated.', confirmedEvent } as CommandProcessResult & { confirmedEvent?: ControllerAckConfirmed };
      }

      if (input.outcome === 'NACK') {
        this.commandRepository.markFinal({ id: command.id, status: 'NACKED', outcome: 'NACK', reason: input.reason ?? 'Controller rejected command', reportedPhase: input.reportedPhase ?? null, reportedDirection: input.reportedDirection ?? null, updatedAt: now.toISOString(), ackedAt: now.toISOString() });
        this.junctionRepository.updateControllerStatus(input.junctionId, 'DEGRADED', now.toISOString());
        this.auditLogRepository.create({ junctionId: input.junctionId, eventType: 'CONTROLLER_NACKED', description: `Controller NACKed command ${command.id}; last confirmed actual state preserved.`, metadata: { commandId: command.id, reason: input.reason ?? null, preservedActualState: junction.actualState }, createdAt: now.toISOString() });
        return { command: this.commandRepository.findById(command.id)!, junction: this.requireJunction(input.junctionId), message: 'NACK processed; actual state preserved and controller marked DEGRADED.' };
      }

      // OFFLINE
      this.commandRepository.markFinal({ id: command.id, status: 'OFFLINE', outcome: 'OFFLINE', reason: input.reason ?? 'Controller offline', reportedPhase: input.reportedPhase ?? null, reportedDirection: input.reportedDirection ?? null, updatedAt: now.toISOString(), ackedAt: now.toISOString() });
      this.junctionRepository.updateControllerStatus(input.junctionId, 'OFFLINE', now.toISOString());
      this.auditLogRepository.create({ junctionId: input.junctionId, eventType: 'CONTROLLER_OFFLINE', description: `Controller reported OFFLINE for command ${command.id}; desired state not assumed applied.`, metadata: { commandId: command.id, reason: input.reason ?? null, preservedActualState: junction.actualState }, createdAt: now.toISOString() });
      return { command: this.commandRepository.findById(command.id)!, junction: this.requireJunction(input.junctionId), message: 'OFFLINE processed; controller marked OFFLINE and actual state preserved.' };
    });
    const confirmedEvent = (result as any).confirmedEvent as ControllerAckConfirmed | undefined;
    if (confirmedEvent && this.onAckConfirmed) {
      try { await this.onAckConfirmed(confirmedEvent); } catch (err) { console.error('[controller] onAckConfirmed failed', err); }
    }
    // Publish only after the lock is released and any ACK-side scheduler reconciliation has run.
    this.publishAckOutcome(input, result, confirmedEvent);
    if ((result as any).confirmedEvent) delete (result as any).confirmedEvent;
    return result;
  }

  async processTimeout(commandId: string, now: Date = new Date()): Promise<CommandProcessResult | null> {
    this.scheduledTimeouts.delete(commandId);
    const command = this.commandRepository.findById(commandId);
    if (!command) return null;
    const result = await this.lock.runExclusive(command.junctionId, async () => {
      const current = this.commandRepository.findById(commandId);
      if (!current || current.status !== 'PENDING') return current ? { command: current, junction: this.requireJunction(current.junctionId), message: 'No timeout action needed.', duplicate: true } : null;
      this.commandRepository.markFinal({ id: current.id, status: 'TIMED_OUT', outcome: 'TIMEOUT', reason: 'Acknowledgement timeout', updatedAt: now.toISOString(), timeoutAt: now.toISOString() });
      this.junctionRepository.updateControllerStatus(current.junctionId, 'DEGRADED', now.toISOString());
      this.auditLogRepository.create({ junctionId: current.junctionId, eventType: 'CONTROLLER_TIMEOUT', description: `Controller command ${current.id} timed out; desired/actual divergence possible.`, metadata: { commandId: current.id, requestedPhase: current.requestedPhase, preservedActualState: this.requireJunction(current.junctionId).actualState }, createdAt: now.toISOString() });
      return { command: this.commandRepository.findById(current.id)!, junction: this.requireJunction(current.junctionId), message: 'Command timed out; controller marked DEGRADED.' };
    });
    if (result && !result.duplicate && result.command.status === 'TIMED_OUT') {
      const junction = result.junction;
      this.publish('controller.timed_out', command.junctionId, {
        commandId: result.command.id,
        requestedPhase: result.command.requestedPhase,
        requestedDirection: result.command.requestedDirection,
        timeoutAt: result.command.timeoutAt ?? now.toISOString(),
        reason: result.command.reason ?? 'Acknowledgement timeout',
        controllerStatus: junction.controllerStatus,
        preservedActualState: junction.actualState,
        desiredState: junction.desiredState,
      });
      this.publish('controller.degraded', command.junctionId, {
        commandId: result.command.id,
        controllerStatus: junction.controllerStatus,
        reason: 'COMMAND_TIMEOUT',
      });
      this.publish('junction.updated', command.junctionId, this.junctionEventData(junction, result.command.id));
    }
    return result;
  }

  getPendingCommands(junctionId: string): ControllerCommandRecord[] {
    return this.commandRepository.listPendingByJunction(junctionId);
  }

  getLatestCommand(junctionId: string): ControllerCommandRecord | null {
    return this.commandRepository.findLatestByJunction(junctionId);
  }

  /**
   * Recover controller commands that were PENDING when the process stopped.
   *
   * Safety rules:
   * - Never re-dispatch a command (no unsafe automatic retry).
   * - Never update actualState here; only a valid ACK may do that.
   * - Mark the junction DEGRADED while a command remains unconfirmed.
   * - Expired commands are finalised as TIMED_OUT through the normal timeout path.
   * - Future-deadline commands get a timeout re-armed for the remaining time so they
   *   cannot remain PENDING indefinitely.
   */
  async recoverPendingCommands(now: Date = new Date()): Promise<PendingCommandRecoveryReport> {
    const pending = this.commandRepository.listAllPending();
    const expiredCommandIds: string[] = [];
    const rearmed: Array<{ commandId: string; junctionId: string; remainingMs: number }> = [];
    const nowMs = now.getTime();

    for (const command of pending) {
      const createdAtMs = Date.parse(command.createdAt);
      const hasValidCreatedAt = Number.isFinite(createdAtMs);
      const deadlineMs = hasValidCreatedAt ? createdAtMs + this.timeoutMs : nowMs;
      const remainingMs = Math.min(this.timeoutMs, Math.max(0, deadlineMs - nowMs));

      if (!hasValidCreatedAt || remainingMs <= 0) {
        const result = await this.processTimeout(command.id, now);
        if (result?.command.status === 'TIMED_OUT') expiredCommandIds.push(command.id);
        continue;
      }

      // Re-check under the junction lock so a concurrent valid ACK cannot be
      // overwritten by a stale recovery pass.
      let conflictingPending = false;
      const shouldRearm = await this.lock.runExclusive(command.junctionId, () => {
        const current = this.commandRepository.findById(command.id);
        if (!current || current.status !== 'PENDING') return false;
        const junction = this.junctionRepository.findById(command.junctionId);
        // Safety: a recovered pending GREEN that conflicts with the currently
        // confirmed green direction must never be re-armed/applied.
        if (junction && this.findGreenConflict(junction, current.requestedPhase, current.requestedDirection)) {
          conflictingPending = true;
          this.auditLogRepository.create({
            junctionId: command.junctionId,
            eventType: 'CONTROLLER_ACK_REJECTED',
            description: `Recovered pending command ${current.id} conflicts with current green state; not re-armed.`,
            metadata: { commandId: current.id, requestedPhase: current.requestedPhase, requestedDirection: current.requestedDirection, preservedActualState: junction.actualState },
            createdAt: now.toISOString(),
          });
          return false;
        }
        if (junction && (junction.controllerStatus === 'ONLINE' || junction.controllerStatus === 'UNKNOWN')) {
          this.junctionRepository.updateControllerStatus(command.junctionId, 'DEGRADED', now.toISOString());
        }
        return true;
      });
      if (conflictingPending) {
        const timedOut = await this.processTimeout(command.id, now);
        if (timedOut?.command.status === 'TIMED_OUT') expiredCommandIds.push(command.id);
        continue;
      }
      if (!shouldRearm) continue;

      if (this.scheduledTimeouts.has(command.id)) continue;
      this.scheduleTimeout(command.id, remainingMs);
      rearmed.push({ commandId: command.id, junctionId: command.junctionId, remainingMs });
      this.auditLogRepository.create({
        junctionId: command.junctionId,
        eventType: 'CONTROLLER_COMMAND_RECOVERY_REARMED',
        description: `Pending controller command ${command.id} re-armed after restart; timeout in ${remainingMs}ms.`,
        metadata: {
          commandId: command.id,
          requestedPhase: command.requestedPhase,
          requestedDirection: command.requestedDirection,
          createdAt: command.createdAt,
          remainingMs,
        },
        createdAt: now.toISOString(),
      });
    }

    this.auditLogRepository.create({
      junctionId: null,
      eventType: 'CONTROLLER_COMMAND_RECOVERY_COMPLETED',
      description: `Controller command recovery inspected ${pending.length} pending command(s): ${expiredCommandIds.length} expired, ${rearmed.length} re-armed.`,
      metadata: { totalPending: pending.length, expiredCommandIds, rearmed },
      createdAt: now.toISOString(),
    });

    return { recoveredAt: now.toISOString(), totalPending: pending.length, expiredCommandIds, rearmed };
  }

  private scheduleTimeout(commandId: string, delayMs: number): void {
    if (this.scheduledTimeouts.has(commandId)) return;
    this.scheduledTimeouts.add(commandId);
    this.timer.schedule(async () => {
      this.scheduledTimeouts.delete(commandId);
      try {
        await this.processTimeout(commandId, new Date());
      } catch {
        // Timeout processing is best-effort; a later recovery pass can retry.
      }
    }, Math.max(0, delayMs));
  }

  private publish(eventType: RealtimeEventType, junctionId: string, data: Record<string, unknown>): void {
    this.eventBus?.publish({ event_type: eventType, junction_id: junctionId, data });
  }

  private junctionEventData(junction: Junction, commandId: string | null = null): Record<string, unknown> {
    return {
      commandId,
      mode: junction.mode,
      desiredState: junction.desiredState,
      actualState: junction.actualState,
      controllerStatus: junction.controllerStatus,
      transitionDeadlineAt: junction.transitionDeadlineAt,
    };
  }

  private publishAckOutcome(input: AckInput, result: CommandProcessResult, confirmedEvent?: ControllerAckConfirmed): void {
    if (result.duplicate) return;
    const junction = result.junction;
    const command = result.command;

    if (input.outcome === 'ACK' && confirmedEvent) {
      this.publish('controller.acknowledged', input.junctionId, {
        commandId: command.id,
        reportedPhase: command.reportedPhase,
        reportedDirection: command.reportedDirection,
        actualState: junction.actualState,
        desiredState: junction.desiredState,
        controllerStatus: junction.controllerStatus,
      });
      this.publish('signal.state.changed', input.junctionId, {
        actualState: junction.actualState,
        desiredState: junction.desiredState,
        controllerStatus: junction.controllerStatus,
        source: 'controller_ack',
      });
      this.publish('junction.updated', input.junctionId, this.junctionEventData(junction, command.id));
      return;
    }

    if (input.outcome === 'ACK') {
      // ACK mismatch was finalised as NACKED / DEGRADED; never publish a success.
      this.publish('controller.rejected', input.junctionId, {
        commandId: command.id,
        outcome: command.outcome ?? 'ACK_MISMATCH',
        requestedPhase: command.requestedPhase,
        reportedPhase: command.reportedPhase,
        reason: command.reason,
      });
      this.publish('controller.degraded', input.junctionId, {
        commandId: command.id,
        controllerStatus: junction.controllerStatus,
        reason: command.reason ?? 'ACK mismatch',
      });
      this.publish('junction.updated', input.junctionId, this.junctionEventData(junction, command.id));
      return;
    }

    if (input.outcome === 'NACK') {
      this.publish('controller.rejected', input.junctionId, {
        commandId: command.id,
        outcome: 'NACK',
        reason: command.reason,
      });
      this.publish('controller.degraded', input.junctionId, {
        commandId: command.id,
        controllerStatus: junction.controllerStatus,
        reason: command.reason ?? 'Controller rejected command',
      });
      this.publish('junction.updated', input.junctionId, this.junctionEventData(junction, command.id));
      return;
    }

    if (input.outcome === 'OFFLINE') {
      this.publish('controller.offline', input.junctionId, {
        commandId: command.id,
        reason: command.reason,
        controllerStatus: junction.controllerStatus,
        preservedActualState: junction.actualState,
      });
      this.publish('junction.updated', input.junctionId, this.junctionEventData(junction, command.id));
    }
  }

  private requireJunction(junctionId: string): Junction {
    const junction = this.junctionRepository.findById(junctionId);
    if (!junction) throw new DomainError('JUNCTION_NOT_FOUND', `Junction ${junctionId} was not found.`, { junctionId });
    return junction;
  }
}



