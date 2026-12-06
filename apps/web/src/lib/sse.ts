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
  private readonly path: string;

  constructor(path = '/events/stream') {
    this.path = path;
  }

  connect(junctionId?: string) {
    this.junctionId = junctionId;
    this.manuallyClosed = false;
    this.open();
  }

  private open() {
    this.cleanupSource();
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const qs = new URLSearchParams();
    if (this.junctionId) qs.set('junction_id', this.junctionId);
    if (this.lastEventId) qs.set('last_event_id_hint', this.lastEventId); // informational; browser sends Last-Event-ID automatically on native reconnect
    const url = `${API_BASE_URL}${this.path}${qs.toString() ? `?${qs.toString()}` : ''}`;

    this.setStatus(this.status === 'DISCONNECTED' ? 'RECONNECTING' : 'RECONNECTING');
    const source = new EventSource(url);
    this.source = source;

    source.onopen = () => {
      this.reconnectDelayMs = 1000;
      this.setStatus('CONNECTED');
    };

    source.onerror = () => {
      if (this.manuallyClosed) return;
      this.setStatus('RECONNECTING');
      // Browser auto-reconnects; we also enforce a fallback reconnect if closed.
      if (source.readyState === EventSource.CLOSED) {
        this.scheduleReconnect();
      }
    };

    const handler = (evt: MessageEvent) => {
      try {
        const data = JSON.parse(evt.data) as SseEnvelope;
        if (evt.lastEventId) this.lastEventId = evt.lastEventId;
        if (data?.event_id) this.lastEventId = data.event_id;
        for (const l of this.listeners) l(data);
      } catch {
        // ignore malformed event
      }
    };

    // Listen to known named events; EventSource only dispatches named listeners for named events.
    [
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
      'system.recovery.completed',
    ].forEach((name) => source.addEventListener(name, handler as EventListener));
  }

  private scheduleReconnect() {
    if (this.manuallyClosed || this.reconnectTimer) return;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manuallyClosed) this.open();
    }, this.reconnectDelayMs);
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 10000);
  }

  private cleanupSource() {
    if (this.source) {
      this.source.onopen = null;
      this.source.onerror = null;
      this.source.close();
      this.source = null;
    }
  }

  disconnect() {
    this.manuallyClosed = true;
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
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
    this.status = status;
    for (const l of this.statusListeners) l(status);
  }
}

export const realtimeClient = new RealtimeSseClient();
