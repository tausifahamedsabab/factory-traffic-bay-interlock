import type { ControllerStatus } from './types';

export const CREATE_JUNCTION_HINT = 'No junctions found. Create one in System Settings.';
export const POLL_FALLBACK_INTERVAL_MS = 10_000;

/** Manual controls are only enabled for a controller that has confirmed it is online. */
export function isControllerSafeForManual(status: ControllerStatus | null | undefined): boolean {
  return status === 'ONLINE';
}

/**
 * Returns the operator-facing reason manual actions are unavailable, or null when allowed.
 * Backend validation remains the authoritative safety boundary.
 */
export function manualControlBlockReason(
  controllerStatus: ControllerStatus | null | undefined,
  pending: boolean,
  hasSelection: boolean,
): string | null {
  if (!hasSelection) return 'Select a junction first.';
  if (!controllerStatus) return 'Controller status is unavailable.';
  if (!isControllerSafeForManual(controllerStatus)) {
    return `Controller is ${controllerStatus}; manual actions require an ONLINE controller.`;
  }
  if (pending) return 'A transition or pending controller command is in progress.';
  return null;
}

/** Events that should trigger an authoritative snapshot resync. */
export function shouldResyncForEvent(eventType: string): boolean {
  return eventType !== 'system.heartbeat';
}
