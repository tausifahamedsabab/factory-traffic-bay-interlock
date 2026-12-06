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

export class ControllerService {
  private readonly timeoutMs: number;
  private readonly onAckConfirmed?: (event: ControllerAckConfirmed) => Promise<void> | void;

  constructor(
    private readonly junctionRepository: JunctionRepository,
    private readonly commandRepository: ControllerCommandRepository,
    private readonly auditLogRepository: AuditLogRepository,
    private readonly adapter: ControllerAdapter,
    private readonly lock: JunctionLock,
    private readonly timer: Timer = realTimer,
    options?: { timeoutMs?: number; onAckConfirmed?: (event: ControllerAckConfirmed) => Promise<void> | void },
  ) {
    this.timeoutMs = options?.timeoutMs ?? 5000;
    this.onAckConfirmed = options?.onAckConfirmed;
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
        return { command: this.commandRepository.findById(commandId)!, junction: this.requireJunction(input.junctionId), message: 'Controller offline; command not confirmed.' };
      }

      // mark as online/awaiting ack
      this.junctionRepository.updateControllerStatus(input.junctionId, 'ONLINE', now.toISOString());

      // schedule timeout check (non-blocking)
      this.timer.schedule(() => { void this.processTimeout(commandId, new Date()).catch(() => undefined); }, this.timeoutMs);

      return { command: this.commandRepository.findById(commandId)!, junction: this.requireJunction(input.junctionId), message: 'Command sent; awaiting acknowledgement.' };
  }

  async processAcknowledgement(input: AckInput, now: Date = new Date()): Promise<CommandProcessResult> {
    if (input.outcome === 'DELAYED_ACK') {
      const delayMs = Math.max(0, input.delayMs ?? 0);
      this.timer.schedule(() => { void this.processAcknowledgement({ ...input, outcome: 'ACK', delayMs: undefined }, new Date()).catch(() => undefined); }, delayMs);
      const cmd = this.commandRepository.findById(input.commandId);
      const junction = this.requireJunction(input.junctionId);
      if (!cmd) throw new DomainError('INVALID_JUNCTION_STATE', `Unknown command ${input.commandId}.`, { commandId: input.commandId });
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

      if (input.outcome === 'ACK') {
        const reportedPhase = input.reportedPhase ?? command.requestedPhase;
        if (reportedPhase !== command.requestedPhase) {
          // Divergence - do not trust.
          this.commandRepository.markFinal({ id: command.id, status: 'NACKED', outcome: 'ACK_MISMATCH', reason: input.reason ?? 'Reported phase does not match requested phase', reportedPhase, reportedDirection: input.reportedDirection ?? null, updatedAt: now.toISOString(), ackedAt: now.toISOString() });
          this.junctionRepository.updateControllerStatus(input.junctionId, 'DEGRADED', now.toISOString());
          this.auditLogRepository.create({ junctionId: input.junctionId, eventType: 'CONTROLLER_ACK_MISMATCH', description: `ACK mismatch for command ${command.id}.`, metadata: { commandId: command.id, requestedPhase: command.requestedPhase, reportedPhase }, createdAt: now.toISOString() });
          return { command: this.commandRepository.findById(command.id)!, junction: this.requireJunction(input.junctionId), message: 'ACK rejected due to reported/requested mismatch.' };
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
    if ((result as any).confirmedEvent) delete (result as any).confirmedEvent;
    return result;
  }

  async processTimeout(commandId: string, now: Date = new Date()): Promise<CommandProcessResult | null> {
    const command = this.commandRepository.findById(commandId);
    if (!command) return null;
    return this.lock.runExclusive(command.junctionId, async () => {
      const current = this.commandRepository.findById(commandId);
      if (!current || current.status !== 'PENDING') return current ? { command: current, junction: this.requireJunction(current.junctionId), message: 'No timeout action needed.', duplicate: true } : null;
      this.commandRepository.markFinal({ id: current.id, status: 'TIMED_OUT', outcome: 'TIMEOUT', reason: 'Acknowledgement timeout', updatedAt: now.toISOString(), timeoutAt: now.toISOString() });
      this.junctionRepository.updateControllerStatus(current.junctionId, 'DEGRADED', now.toISOString());
      this.auditLogRepository.create({ junctionId: current.junctionId, eventType: 'CONTROLLER_TIMEOUT', description: `Controller command ${current.id} timed out; desired/actual divergence possible.`, metadata: { commandId: current.id, requestedPhase: current.requestedPhase, preservedActualState: this.requireJunction(current.junctionId).actualState }, createdAt: now.toISOString() });
      return { command: this.commandRepository.findById(current.id)!, junction: this.requireJunction(current.junctionId), message: 'Command timed out; controller marked DEGRADED.' };
    });
  }

  getPendingCommands(junctionId: string): ControllerCommandRecord[] {
    return this.commandRepository.listPendingByJunction(junctionId);
  }

  private requireJunction(junctionId: string): Junction {
    const junction = this.junctionRepository.findById(junctionId);
    if (!junction) throw new DomainError('JUNCTION_NOT_FOUND', `Junction ${junctionId} was not found.`, { junctionId });
    return junction;
  }
}



