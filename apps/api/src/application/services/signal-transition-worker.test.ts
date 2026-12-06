import { afterEach, describe, expect, it, vi } from 'vitest';
import type { JunctionRepository } from '../../infrastructure/repositories/junction.repository.js';
import type { JunctionSchedulerService } from './junction-scheduler.service.js';
import { SignalTransitionWorker } from './signal-transition-worker.js';

const quietLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function setup() {
  const junction = {
    id: 'j-1',
    name: 'J1',
    mode: 'AUTO' as const,
    desiredState: 'YELLOW' as const,
    actualState: 'YELLOW' as const,
    controllerStatus: 'ONLINE' as const,
    transitionStartedAt: '2026-01-01T00:00:00.000Z',
    transitionDeadlineAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const junctionRepository = { list: () => [junction] } as unknown as JunctionRepository;
  const advanceAndReschedule = vi.fn(async () => ({}) as never);
  const schedulerService = { advanceAndReschedule } as unknown as JunctionSchedulerService;
  const worker = new SignalTransitionWorker(junctionRepository, schedulerService, {
    intervalMs: 1000,
    now: () => new Date('2026-01-01T00:00:01.000Z'),
    logger: quietLogger,
  });
  return { worker, advanceAndReschedule };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('SignalTransitionWorker lifecycle', () => {
  it('starts exactly one polling loop and stops cleanly', async () => {
    vi.useFakeTimers();
    const { worker, advanceAndReschedule } = setup();

    worker.start();
    worker.start(); // idempotent: must not create a second interval
    await vi.advanceTimersByTimeAsync(0);
    expect(worker.isStarted()).toBe(true);
    expect(advanceAndReschedule).toHaveBeenCalledTimes(1); // immediate tick

    await vi.advanceTimersByTimeAsync(1000);
    expect(advanceAndReschedule).toHaveBeenCalledTimes(2); // one interval tick, not two

    worker.stop();
    worker.stop(); // idempotent
    expect(worker.isStarted()).toBe(false);

    await vi.advanceTimersByTimeAsync(3000);
    expect(advanceAndReschedule).toHaveBeenCalledTimes(2); // no ticks after stop
  });

  it('can be restarted after stop without duplicating the interval', async () => {
    vi.useFakeTimers();
    const { worker, advanceAndReschedule } = setup();

    worker.start();
    await vi.advanceTimersByTimeAsync(0);
    worker.stop();
    worker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(worker.isStarted()).toBe(true);

    await vi.advanceTimersByTimeAsync(1000);
    expect(advanceAndReschedule).toHaveBeenCalledTimes(3); // initial, restart immediate, one interval
  });
});
