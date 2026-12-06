import type { JunctionRepository } from "../../infrastructure/repositories/junction.repository.js";
import type { JunctionSchedulerService } from "./junction-scheduler.service.js";

export interface SignalTransitionWorkerOptions {
  intervalMs?: number;
  logger?: Pick<Console, "info" | "warn" | "error">;
  now?: () => Date;
}

export class SignalTransitionWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private started = false;
  private readonly intervalMs: number;
  private readonly logger: Pick<Console, "info" | "warn" | "error">;
  private readonly now: () => Date;

  constructor(
    private readonly junctionRepository: JunctionRepository,
    private readonly schedulerService: JunctionSchedulerService,
    options: SignalTransitionWorkerOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? 1000;
    this.logger = options.logger ?? console;
    this.now = options.now ?? (() => new Date());
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.tick();
    this.timer = setInterval(() => { void this.tick(); }, this.intervalMs);
    this.timer.unref?.();
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = this.now();
      const junctions = this.junctionRepository.list();
      for (const j of junctions) {
        if (j.actualState !== j.desiredState) continue;
        if (j.actualState !== "YELLOW" && j.actualState !== "ALL_RED") continue;
        if (!j.transitionDeadlineAt) continue;
        if (Date.parse(j.transitionDeadlineAt) > now.getTime()) continue;
        if (j.controllerStatus !== "ONLINE") continue;
        try {
          await this.schedulerService.advanceAndReschedule(j.id, now);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.error(`[signal-transition-worker] junction ${j.id}: ${msg}`);
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.logger.error(`[signal-transition-worker] tick failed: ${msg}`);
    } finally {
      this.running = false;
    }
  }

  stop(): void {
    this.started = false;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  isStarted(): boolean { return this.started; }
}
