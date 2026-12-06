import { API_BASE_URL } from './api';

export type SseConnectionStatus = 'CONNECTED' | 'RECONNECTING' | 'DISCONNECTED';

export interface SseEnvelope<T = Record<string, unknown>> {
  event_id: string;
  event_type: string;
  timestamp: string;
  junction_id: string | null;
  version: number;
  data: T;
}

type Listener = (event: SseEnvelope) => void;
type StatusListener = (status: SseConnectionStatus) => void;

export interface RealtimeSseClientOptions {
  /** Injectable for deterministic tests; defaults to the browser EventSource. */
  eventSourceFactory?: (url: string) => EventSource;
  /** Injectable timer hooks; defaults to globalThis timers. */
  setTimeoutFn?: (handler: () => void, timeoutMs: number) => number;
  clearTimeoutFn?: (handle: number) => void;
}

const EVENT_SOURCE_CLOSED = 2;
const MAX_SEEN_EVENT_IDS = 200;
const NAMED_EVENTS = [
  'system.connected',
  'system.resync_required',
  'junction.created',
  'junction.updated',
  'signal.transition.started',
  'signal.transition.completed',
  'signal.state.changed',
  'queue.updated',
  'telemetry.received',
  'scheduler.decision',
  'emergency.activated',
  'emergency.cleared',
  'operator.manual_requested',
  'operator.automatic_requested',
  'operator.manual_expired',
  'controller.command.pending',
  'controller.acknowledged',
  'controller.rejected',
  'controller.offline',
  'controller.degraded',
  'controller.timed_out',
  'system.recovery.completed',
];

export class RealtimeSseClient {
  private source: EventSource | null = null;
  private listeners = new Set<Listener>();
  private statusListeners = new Set<StatusListener>();
  private status: SseConnectionStatus = 'DISCONNECTED';
  private manuallyClosed = false;
  private reconnectTimer: number | null = null;
  private reconnectDelayMs = 1000;
  private lastEventId: string | null = null;
  private junctionId?: string;
  private readonly eventSourceFactory: (url: string) => EventSource;
  private readonly setTimeoutFn: (handler: () => void, timeoutMs: number) => number;
  private readonly clearTimeoutFn: (handle: number) => void;
  private readonly seenEventIds = new Set<string>();
  private readonly seenEventOrder: string[] = [];

  constructor(options: RealtimeSseClientOptions = {}) {
    this.eventSourceFactory = options.eventSourceFactory ?? ((url) => new EventSource(url));
    this.setTimeoutFn = options.setTimeoutFn ?? ((handler, timeoutMs) => globalThis.setTimeout(handler, timeoutMs) as unknown as number);
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => globalThis.clearTimeout(handle));
  }

  connect(junctionId?: string) {
    // Idempotent: React StrictMode or repeated UI actions must not open duplicate streams.
    if (!this.manuallyClosed && this.source && this.junctionId === junctionId) return;
    this.junctionId = junctionId;
    this.manuallyClosed = false;
    this.open();
  }

  private open() {
    this.cleanupSource();
    if (this.reconnectTimer !== null) {
      this.clearTimeoutFn(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const qs = new URLSearchParams();
    if (this.junctionId) qs.set('junction_id', this.junctionId);
    // Native EventSource reconnects send Last-Event-ID automatically; this hint covers
    // deliberate close/re-open cycles where the browser starts a brand-new connection.
    if (this.lastEventId) qs.set('last_event_id_hint', this.lastEventId);
    const url = `${API_BASE_URL}/events/stream${qs.toString() ? `?${qs.toString()}` : ''}`;

    this.setStatus('RECONNECTING');
    const source = this.eventSourceFactory(url);
    this.source = source;

    source.onopen = () => {
      this.reconnectDelayMs = 1000;
      this.setStatus('CONNECTED');
    };

    source.onerror = () => {
      if (this.manuallyClosed) return;
      this.setStatus('RECONNECTING');
      // Native EventSource auto-reconnects unless it has fully closed; enforce a fallback.
      if (source.readyState === EVENT_SOURCE_CLOSED) {
        this.scheduleReconnect();
      }
    };

    const handler = (evt: MessageEvent) => {
      try {
        const data = JSON.parse(evt.data) as SseEnvelope;
        const eventId = data?.event_id || evt.lastEventId;
        if (eventId) {
          if (this.seenEventIds.has(eventId)) return;
          this.rememberEvent(eventId);
          this.lastEventId = eventId;
        }
        for (const listener of this.listeners) listener(data);
      } catch {
        // Ignore malformed frames; the next snapshot/resync will recover state.
      }
    };

    for (const name of NAMED_EVENTS) source.addEventListener(name, handler as EventListener);
    source.onmessage = (evt) => handler(evt);
  }

  private rememberEvent(eventId: string) {
    this.seenEventIds.add(eventId);
    this.seenEventOrder.push(eventId);
    if (this.seenEventOrder.length > MAX_SEEN_EVENT_IDS) {
      const oldest = this.seenEventOrder.shift();
      if (oldest) this.seenEventIds.delete(oldest);
    }
  }

  private scheduleReconnect() {
    if (this.manuallyClosed || this.reconnectTimer !== null) return;
    this.reconnectTimer = this.setTimeoutFn(() => {
      this.reconnectTimer = null;
      if (!this.manuallyClosed) this.open();
    }, this.reconnectDelayMs);
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 10000);
  }

  private cleanupSource() {
    if (this.source) {
      this.source.onopen = null;
      this.source.onerror = null;
      this.source.onmessage = null;
      this.source.close();
      this.source = null;
    }
  }

  disconnect() {
    this.manuallyClosed = true;
    if (this.reconnectTimer !== null) {
      this.clearTimeoutFn(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.cleanupSource();
    this.setStatus('DISCONNECTED');
  }

  onEvent(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => this.statusListeners.delete(listener);
  }

  getStatus() { return this.status; }
  getLastEventId() { return this.lastEventId; }

  private setStatus(status: SseConnectionStatus) {
    if (this.status === status) return;
    this.status = status;
    for (const listener of this.statusListeners) listener(status);
  }
}

export const realtimeClient = new RealtimeSseClient();
