import type { Junction } from '../../domain/types/junction.types.js';
import { AuditLogRepository } from '../../infrastructure/repositories/audit-log.repository.js';
import { JunctionRepository } from '../../infrastructure/repositories/junction.repository.js';
import type { ControllerService, PendingCommandRecoveryReport } from './controller.service.js';

export interface InterruptedTransition {
  junctionId: string;
  name: string;
  desiredState: Junction['desiredState'];
  actualState: Junction['actualState'];
  transitionStartedAt: string | null;
  transitionDeadlineAt: string | null;
  previousControllerStatus: Junction['controllerStatus'];
}

export interface RecoveryReport {
  inspectedAt: string;
  totalJunctions: number;
  interruptedTransitions: InterruptedTransition[];
  safeJunctions: string[];
  pendingCommands?: PendingCommandRecoveryReport;
}

export class RecoveryService {
  constructor(
    private readonly junctionRepository: JunctionRepository,
    private readonly auditLogRepository: AuditLogRepository,
    private readonly controllerService?: ControllerService,
  ) {}

  /**
   * Full startup recovery: inspect persisted junctions, then recover any controller
   * commands that were still PENDING when the process stopped.
   *
   * Safe to call repeatedly: junction status updates are idempotent and pending
   * command recovery never re-dispatches commands or mutates actual state.
   */
  async recoverAll(now: Date = new Date()): Promise<RecoveryReport> {
    const report = this.inspectAndRecover(now);
    if (this.controllerService) {
      report.pendingCommands = await this.controllerService.recoverPendingCommands(now);
    }
    return report;
  }

  /**
   * Inspect persisted junction state after restart.
   *
   * - Identifies interrupted/in-flight transitions.
   * - Does NOT assume controller state is safe.
   * - Marks interrupted junctions as DEGRADED (fail-safe) until reconciled.
   */
  inspectAndRecover(now: Date = new Date()): RecoveryReport {
    const inspectedAt = now.toISOString();
    const junctions = this.junctionRepository.list();
    const interruptedTransitions: InterruptedTransition[] = [];
    const safeJunctions: string[] = [];

    for (const junction of junctions) {
      const hasInFlightTransition =
        junction.actualState !== junction.desiredState ||
        junction.transitionDeadlineAt !== null ||
        junction.transitionStartedAt !== null;

      if (!hasInFlightTransition) {
        // Even stable junctions are not assumed safe after restart.
        // Mark UNKNOWN controllers as DEGRADED for explicit reconciliation.
        if (junction.controllerStatus === 'UNKNOWN' || junction.controllerStatus === 'ONLINE') {
          this.junctionRepository.updateControllerStatus(junction.id, 'DEGRADED', inspectedAt);
          this.auditLogRepository.create({
            junctionId: junction.id,
            eventType: 'RECOVERY_MARKED_DEGRADED',
            description: `Junction ${junction.id} marked DEGRADED after restart pending controller reconciliation.`,
            metadata: {
              previousControllerStatus: junction.controllerStatus,
              desiredState: junction.desiredState,
              actualState: junction.actualState,
            },
            createdAt: inspectedAt,
          });
        }
        safeJunctions.push(junction.id);
        continue;
      }

      interruptedTransitions.push({
        junctionId: junction.id,
        name: junction.name,
        desiredState: junction.desiredState,
        actualState: junction.actualState,
        transitionStartedAt: junction.transitionStartedAt,
        transitionDeadlineAt: junction.transitionDeadlineAt,
        previousControllerStatus: junction.controllerStatus,
      });

      this.junctionRepository.updateControllerStatus(junction.id, 'DEGRADED', inspectedAt);

      this.auditLogRepository.create({
        junctionId: junction.id,
        eventType: 'RECOVERY_INTERRUPTED_TRANSITION_DETECTED',
        description: `Interrupted signal transition detected for junction ${junction.id} (${junction.actualState} -> ${junction.desiredState}). Controller marked DEGRADED pending reconciliation.`,
        metadata: {
          previousControllerStatus: junction.controllerStatus,
          desiredState: junction.desiredState,
          actualState: junction.actualState,
          transitionStartedAt: junction.transitionStartedAt,
          transitionDeadlineAt: junction.transitionDeadlineAt,
        },
        createdAt: inspectedAt,
      });
    }

    this.auditLogRepository.create({
      junctionId: null,
      eventType: 'RECOVERY_INSPECTION_COMPLETED',
      description: `Recovery inspection completed. ${interruptedTransitions.length} interrupted transition(s) detected.`,
      metadata: {
        totalJunctions: junctions.length,
        interruptedCount: interruptedTransitions.length,
        interruptedJunctionIds: interruptedTransitions.map((item) => item.junctionId),
      },
      createdAt: inspectedAt,
    });

    return {
      inspectedAt,
      totalJunctions: junctions.length,
      interruptedTransitions,
      safeJunctions,
    };
  }
}
