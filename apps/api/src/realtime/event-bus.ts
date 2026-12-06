import { randomUUID } from 'node:crypto';

export type RealtimeEventType =
  | 'system.connected'
  | 'system.heartbeat'
  | 'system.resync_required'
  | 'junction.created'
  | 'junction.updated'
  | 'signal.transition.started'
  | 'signal.transition.completed'
  | 'signal.state.changed'
  | 'queue.updated'
  | 'telemetry.received'
  | 'scheduler.decision'
  | 'emergency.activated'
  | 'emergency.cleared'
  | 'operator.manual_requested'
  | 'operator.automatic_requested'
  | 'operator.manual_expired'
  | 'controller.command.pending'
  | 'controller.acknowledged'
  | 'controller.rejected'
  | 'controller.offline'
  | 'controller.degraded'
  | 'controller.timed_out'
  | 'system.recovery.completed';

export interface RealtimeEvent<T = Record<string, unknown>> {
  event_id: string;
  event_type: RealtimeEventType;
  timestamp: string;
  junction_id: string | null;
  version: 1;
  data: T;
}

export type RealtimeSubscriber = (event: RealtimeEvent) => void;

export interface PublishInput<T = Record<string, unknown>> {
  event_type: RealtimeEventType;
  junction_id?: string | null;
  data?: T;
  timestamp?: string;
}

export interface ReplayResult {
  events: RealtimeEvent[];
  resyncRequired: boolean;
}

export class RealtimeEventBus {
  private readonly subscribers = new Set<RealtimeSubscriber>();
  private readonly buffer: RealtimeEvent[] = [];
  private readonly maxBufferSize: number;

  constructor(options?: { maxBufferSize?: number }) {
    this.maxBufferSize = options?.maxBufferSize ?? 500;
  }

  publish<T = Record<string, unknown>>(input: PublishInput<T>): RealtimeEvent<T> {
    const event: RealtimeEvent<T> = {
      event_id: randomUUID(),
      event_type: input.event_type,
      timestamp: input.timestamp ?? new Date().toISOString(),
      junction_id: input.junction_id ?? null,
      version: 1,
      data: (input.data ?? {}) as T,
    };

    this.buffer.push(event as RealtimeEvent);
    if (this.buffer.length > this.maxBufferSize) {
      this.buffer.splice(0, this.buffer.length - this.maxBufferSize);
    }

    for (const subscriber of this.subscribers) {
      try {
        subscriber(event as RealtimeEvent);
      } catch {
        // Isolate subscriber failures so domain/other subscribers are unaffected.
      }
    }

    return event;
  }

  subscribe(subscriber: RealtimeSubscriber): () => void {
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }

  /**
   * Best-effort replay after Last-Event-ID.
   * If the ID is unknown/evicted we cannot guarantee continuity -> resyncRequired.
   */
  replayAfter(lastEventId: string, junctionId?: string): ReplayResult {
    const idx = this.buffer.findIndex((e) => e.event_id === lastEventId);
    if (idx === -1) {
      return { events: [], resyncRequired: true };
    }
    let events = this.buffer.slice(idx + 1);
    if (junctionId) {
      events = events.filter((e) => e.junction_id === junctionId || e.junction_id === null);
    }
    return { events, resyncRequired: false };
  }

  // For tests/debugging.
  getBufferedEvents(): readonly RealtimeEvent[] {
    return [...this.buffer];
  }
}
