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
  setIntervalFn?: (handler: () => void, timeoutMs: number) => number;
  clearIntervalFn?: (handle: number) => void;
  nowFn?: () => number;
  /** Mark the connection stale when no SSE frame is seen for this long. */
  staleAfterMs?: number;
}

const EVENT_SOURCE_CLOSED = 2;
const MAX_SEEN_EVENT_IDS = 200;
const DEFAULT_STALE_AFTER_MS = 30_000;
const WATCHDOG_INTERVAL_MS = 5_000;
const NAMED_EVENTS = [
  'system.connected',
  'system.heartbeat',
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
  private readonly setIntervalFn: (handler: () => void, timeoutMs: number) => number;
  private readonly clearIntervalFn: (handle: number) => void;
  private readonly nowFn: () => number;
  private readonly staleAfterMs: number;
  private readonly seenEventIds = new Set<string>();
  private readonly seenEventOrder: string[] = [];
  private watchdogTimer: number | null = null;
  private lastSeenAt = 0;
  private currentHandler: ((evt: MessageEvent) => void) | null = null;

  constructor(options: RealtimeSseClientOptions = {}) {
    this.eventSourceFactory = options.eventSourceFactory ?? ((url) => new EventSource(url));
    this.setTimeoutFn = options.setTimeoutFn ?? ((handler, timeoutMs) => globalThis.setTimeout(handler, timeoutMs) as unknown as number);
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => globalThis.clearTimeout(handle));
    this.setIntervalFn = options.setIntervalFn ?? ((handler, timeoutMs) => globalThis.setInterval(handler, timeoutMs) as unknown as number);
    this.clearIntervalFn = options.clearIntervalFn ?? ((handle) => globalThis.clearInterval(handle));
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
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
    this.lastSeenAt = this.nowFn();
    this.startWatchdog();

    source.onopen = () => {
      if (this.source !== source) return; // stale source from a previous cycle
      this.lastSeenAt = this.nowFn();
      this.reconnectDelayMs = 1000;
      this.setStatus('CONNECTED');
    };

    source.onerror = () => {
      if (this.manuallyClosed || this.source !== source) return;
      this.setStatus('RECONNECTING');
      // Force a clean reconnect. Some environments keep EventSource in a half-open
      // state after server loss (proxy/network hang), which would otherwise leave
      // the UI showing CONNECTED/stale with no recovery.
      if (source.readyState === EVENT_SOURCE_CLOSED || this.source === source) {
        this.cleanupSource();
        this.scheduleReconnect();
      }
    };

    const handler = (evt: MessageEvent) => {
      if (this.source !== source) return; // ignore frames from a stale source
      try {
        const data = JSON.parse(evt.data) as SseEnvelope;
        this.lastSeenAt = this.nowFn();

        // Heartbeats are liveness proofs only: they refresh the watchdog and
        // confirm CONNECTED, but are not domain events. They must not be
        // forwarded to listeners, must not update the last-event timestamp
        // shown for real data, and must not become the Last-Event-ID used
        // for replay (heartbeat ids are not in the server replay buffer).
        if (data?.event_type === 'system.heartbeat') {
          this.reconnectDelayMs = 1000;
          this.setStatus('CONNECTED');
          return;
        }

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
    this.currentHandler = handler;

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

  private startWatchdog() {
    if (this.watchdogTimer !== null) return;
    this.watchdogTimer = this.setIntervalFn(() => {
      if (this.manuallyClosed || !this.source) return;
      if (this.nowFn() - this.lastSeenAt <= this.staleAfterMs) return;
      // No frame (including server heartbeats) seen recently: treat as disconnected.
      this.setStatus('RECONNECTING');
      this.cleanupSource();
      this.scheduleReconnect();
    }, Math.min(WATCHDOG_INTERVAL_MS, this.staleAfterMs));
  }

  private stopWatchdog() {
    if (this.watchdogTimer !== null) {
      this.clearIntervalFn(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private cleanupSource() {
    this.stopWatchdog();
    if (this.source) {
      const stale = this.source;
      stale.onopen = null;
      stale.onerror = null;
      stale.onmessage = null;
      if (this.currentHandler) {
        for (const name of NAMED_EVENTS) {
          try { stale.removeEventListener(name, this.currentHandler as EventListener); } catch { /* ignore */ }
        }
      }
      this.currentHandler = null;
      stale.close();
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
  /** Epoch ms of the last SSE frame (real event or heartbeat); null before first frame. */
  getLastFrameAt(): number | null { return this.lastSeenAt || null; }

  private setStatus(status: SseConnectionStatus) {
    if (this.status === status) return;
    this.status = status;
    for (const listener of this.statusListeners) listener(status);
  }
}

export const realtimeClient = new RealtimeSseClient();
