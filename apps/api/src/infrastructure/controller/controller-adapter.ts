import type { SignalPhase } from '../../domain/types/signal.types.js';
import type { VehicleDirection } from '../../domain/types/vehicle.types.js';

export interface ControllerCommand {
  commandId: string;
  junctionId: string;
  requestedPhase: SignalPhase;
  requestedDirection: VehicleDirection | null;
  issuedAt: string;
}

export type ControllerSendStatus = 'SENT' | 'OFFLINE';

export interface ControllerSendResult {
  status: ControllerSendStatus;
  message?: string;
}

export interface ControllerStatusSnapshot {
  junctionId: string;
  online: boolean;
  lastSeenAt: string | null;
}

export interface ControllerAdapter {
  sendCommand(command: ControllerCommand): Promise<ControllerSendResult> | ControllerSendResult;
  getStatus(junctionId: string): Promise<ControllerStatusSnapshot> | ControllerStatusSnapshot;
}

/**
 * Deterministic simulator for local dev/tests.
 * Behavior is controlled explicitly (no random failures).
 */
export class SimulatedControllerAdapter implements ControllerAdapter {
  private readonly offlineJunctions = new Set<string>();
  private readonly sentCommands: ControllerCommand[] = [];

  setOffline(junctionId: string, offline: boolean): void {
    if (offline) this.offlineJunctions.add(junctionId);
    else this.offlineJunctions.delete(junctionId);
  }

  getSentCommands(): ControllerCommand[] {
    return [...this.sentCommands];
  }

  sendCommand(command: ControllerCommand): ControllerSendResult {
    this.sentCommands.push(command);
    if (this.offlineJunctions.has(command.junctionId)) {
      return { status: 'OFFLINE', message: 'Simulated controller offline' };
    }
    return { status: 'SENT' };
  }

  getStatus(junctionId: string): ControllerStatusSnapshot {
    return {
      junctionId,
      online: !this.offlineJunctions.has(junctionId),
      lastSeenAt: null,
    };
  }
}
