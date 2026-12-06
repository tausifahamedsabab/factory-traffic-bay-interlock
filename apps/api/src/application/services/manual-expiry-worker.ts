import type { OperatorControlService } from './operator-control.service.js';

export interface ManualExpiryWorkerOptions {
  intervalMs?: number;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
  now?: () => Date;
}

export class ManualExpiryWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private started = false;
  private readonly intervalMs: number;
  private readonly logger: Pick<Console, 'info' | 'warn' | 'error'>;
  private readonly now: () => Date;

  constructor(
    private readonly operatorControlService: OperatorControlService,
    options: ManualExpiryWorkerOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? 5000;
    this.logger = options.logger ?? console;
    this.now = options.now ?? (() => new Date());
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    // Run once on startup to recover expired sessions missed while offline.
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    // Do not keep process alive solely for worker.
    this.timer.unref?.();
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.operatorControlService.expireManualOverrides(this.now());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`[manual-expiry-worker] tick failed: ${message}`);
    } finally {
      this.running = false;
    }
  }

  stop(): void {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  isStarted(): boolean {
    return this.started;
  }
}
