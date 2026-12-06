import type { ManualExpiryWorker } from './application/services/manual-expiry-worker.js';
import type { RecoveryReport, RecoveryService } from './application/services/recovery.service.js';
import type { SignalTransitionWorker } from './application/services/signal-transition-worker.js';

export interface RuntimeLifecycle {
  recoveryService: RecoveryService;
  manualExpiryWorker: ManualExpiryWorker;
  signalTransitionWorker: SignalTransitionWorker;
}

export interface StartRuntimeOptions {
  now?: () => Date;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}

export interface StartRuntimeResult {
  recovery: RecoveryReport;
}

/**
 * Production startup lifecycle.
 *
 * Recovery must complete before any background worker starts so that:
 * - junctions with unconfirmed physical state are DEGRADED before the transition
 *   worker can consider advancing a timed phase;
 * - recovered controller commands have their timeouts re-armed (or are expired)
 *   before the manual-expiry worker can reconcile manual overrides.
 *
 * Worker start methods are idempotent, so repeated calls cannot create duplicate
 * intervals. Recovery is also idempotent and never re-dispatches commands.
 */
export async function startRuntime(
  lifecycle: RuntimeLifecycle,
  options: StartRuntimeOptions = {},
): Promise<StartRuntimeResult> {
  const now = options.now ?? (() => new Date());
  const logger = options.logger ?? console;

  const recovery = await lifecycle.recoveryService.recoverAll(now());

  logger.info(
    `[api] recovery inspected ${recovery.totalJunctions} junction(s), ` +
      `${recovery.interruptedTransitions.length} interrupted transition(s), ` +
      `${recovery.pendingCommands?.totalPending ?? 0} pending command(s) ` +
      `(${recovery.pendingCommands?.expiredCommandIds.length ?? 0} expired, ` +
      `${recovery.pendingCommands?.rearmed.length ?? 0} re-armed).`,
  );

  lifecycle.manualExpiryWorker.start();
  lifecycle.signalTransitionWorker.start();

  return { recovery };
}

export function stopRuntime(
  lifecycle: Pick<RuntimeLifecycle, 'manualExpiryWorker' | 'signalTransitionWorker'>,
): void {
  lifecycle.manualExpiryWorker.stop();
  lifecycle.signalTransitionWorker.stop();
}
