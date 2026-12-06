import { beforeEach, describe, expect, it } from 'vitest';
import { RealtimeSseClient, type SseEnvelope } from './sse';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  readyState = 0;
  onopen: ((this: EventSource, ev: Event) => unknown) | null = null;
  onerror: ((this: EventSource, ev: Event) => unknown) | null = null;
  onmessage: ((this: EventSource, ev: MessageEvent) => unknown) | null = null;
  private readonly listeners = new Map<string, Set<(evt: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    const fn = typeof listener === 'function'
      ? listener
      : (evt: Event) => listener.handleEvent(evt);
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn as (evt: MessageEvent) => void);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    const fn = typeof listener === 'function'
      ? listener
      : (evt: Event) => listener.handleEvent(evt);
    this.listeners.get(type)?.delete(fn as (evt: MessageEvent) => void);
  }

  close() {
    this.readyState = 2;
  }

  emitOpen() {
    this.readyState = 1;
    this.onopen?.call(this as unknown as EventSource, new Event('open'));
  }

  emitError(readyState: number) {
    this.readyState = readyState;
    this.onerror?.call(this as unknown as EventSource, new Event('error'));
  }

  emit(type: string, payload: SseEnvelope, id: string) {
    const event = { data: JSON.stringify(payload), lastEventId: id } as MessageEvent;
    this.listeners.get(type)?.forEach((listener) => listener(event));
  }
}

function makeEnvelope(eventId: string, eventType = 'junction.updated'): SseEnvelope {
  return {
    event_id: eventId,
    event_type: eventType,
    timestamp: '2026-01-01T00:00:00.000Z',
    junction_id: 'j-1',
    version: 1,
    data: {},
  };
}

function setupClient(options?: { staleAfterMs?: number }) {
  FakeEventSource.instances = [];
  let now = 0;
  const timers: Array<{ fn: () => void; ms: number; kind: 'timeout' | 'interval'; active: boolean }> = [];
  const setTimer = (kind: 'timeout' | 'interval') => (fn: () => void, ms: number) => {
    timers.push({ fn, ms, kind, active: true });
    return timers.length;
  };
  const clearTimer = (id: number) => { if (timers[id - 1]) timers[id - 1].active = false; };
  const client = new RealtimeSseClient({
    eventSourceFactory: (url) => new FakeEventSource(url) as unknown as EventSource,
    setTimeoutFn: setTimer('timeout'),
    clearTimeoutFn: clearTimer,
    setIntervalFn: setTimer('interval'),
    clearIntervalFn: clearTimer,
    nowFn: () => now,
    staleAfterMs: options?.staleAfterMs ?? 30_000,
  });
  const runTimeouts = () => { for (const t of timers) { if (t.active && t.kind === 'timeout') { t.active = false; t.fn(); } } };
  const runIntervals = () => { for (const t of timers) { if (t.active && t.kind === 'interval') t.fn(); } };
  const advance = (ms: number) => { now += ms; runIntervals(); };
  return { client, timers, runTimeouts, runIntervals, advance };
}

describe('RealtimeSseClient', () => {
  beforeEach(() => {
    FakeEventSource.instances = [];
  });

  it('connects to the real SSE endpoint and reports connection status', () => {
    const { client } = setupClient();
    const statuses: string[] = [];
    client.onStatus((status) => statuses.push(status));

    client.connect();

    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0].url).toBe('/api/events/stream');
    expect(statuses).toEqual(['DISCONNECTED', 'RECONNECTING']);

    FakeEventSource.instances[0].emitOpen();
    expect(statuses).toEqual(['DISCONNECTED', 'RECONNECTING', 'CONNECTED']);
    expect(client.getStatus()).toBe('CONNECTED');
  });

  it('dispatches named events and ignores duplicate event ids', () => {
    const { client } = setupClient();
    const received: string[] = [];
    client.onEvent((event) => received.push(event.event_type));

    client.connect();
    const source = FakeEventSource.instances[0];
    source.emitOpen();

    const payload = makeEnvelope('event-1');
    source.emit('junction.updated', payload, 'event-1');
    source.emit('junction.updated', payload, 'event-1');

    expect(received).toEqual(['junction.updated']);
    expect(client.getLastEventId()).toBe('event-1');
  });

  it('does not open duplicate streams for repeated connect calls', () => {
    const { client } = setupClient();
    client.connect();
    client.connect();
    expect(FakeEventSource.instances).toHaveLength(1);
  });

  it('closes the stream and reports disconnected on cleanup', () => {
    const { client } = setupClient();
    client.connect();
    const source = FakeEventSource.instances[0];

    client.disconnect();

    expect(source.readyState).toBe(2);
    expect(client.getStatus()).toBe('DISCONNECTED');
  });

  it('reconnects with the last event id hint after a closed stream', () => {
    const { client, runTimeouts } = setupClient();
    client.connect();
    const first = FakeEventSource.instances[0];
    first.emitOpen();
    first.emit('junction.updated', makeEnvelope('event-replay'), 'event-replay');

    first.emitError(2);
    expect(client.getStatus()).toBe('RECONNECTING');
    runTimeouts();

    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1].url).toContain('last_event_id_hint=event-replay');
  });

  it('marks reconnecting and forces reconnect when an error occurs before close', () => {
    const { client, runTimeouts } = setupClient();
    const statuses: string[] = [];
    client.onStatus((s) => statuses.push(s));
    client.connect();
    const first = FakeEventSource.instances[0];
    first.emitOpen();

    first.emitError(0); // connecting/unclean error, not CLOSED
    expect(client.getStatus()).toBe('RECONNECTING');
    expect(first.readyState).toBe(2); // closed by client

    runTimeouts();
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(statuses).toContain('RECONNECTING');
  });

  it('marks reconnecting when no events are seen within stale timeout (dead connection)', () => {
    const { client, advance, runTimeouts } = setupClient({ staleAfterMs: 30_000 });
    const statuses: string[] = [];
    client.onStatus((s) => statuses.push(s));
    client.connect();
    const first = FakeEventSource.instances[0];
    first.emitOpen();
    expect(client.getStatus()).toBe('CONNECTED');

    advance(31_000); // watchdog tick sees stale connection
    expect(client.getStatus()).toBe('RECONNECTING');
    expect(first.readyState).toBe(2);

    runTimeouts();
    expect(FakeEventSource.instances).toHaveLength(2);
    FakeEventSource.instances[1].emitOpen();
    expect(client.getStatus()).toBe('CONNECTED');
  });

  it('treats system.heartbeat as liveness without forwarding it or recording its id', () => {
    const { client, advance } = setupClient({ staleAfterMs: 30_000 });
    const received: string[] = [];
    client.onEvent((event) => received.push(event.event_type));
    client.connect();
    const first = FakeEventSource.instances[0];
    first.emitOpen();
    first.emit('junction.updated', makeEnvelope('real-1'), 'real-1');

    advance(20_000);
    first.emit('system.heartbeat', makeEnvelope('hb-1', 'system.heartbeat'), 'hb-1');
    advance(20_000); // 40s since real event, but heartbeat refreshed liveness
    expect(client.getStatus()).toBe('CONNECTED');
    expect(received).toEqual(['junction.updated']); // heartbeat not forwarded
    expect(client.getLastEventId()).toBe('real-1'); // heartbeat id not used for replay
    expect(client.getLastFrameAt()).not.toBeNull();
  });

  it('detects a silently dead connection (no error event) via the watchdog and reconnects once', () => {
    const { client, advance, runTimeouts } = setupClient({ staleAfterMs: 10_000 });
    client.connect();
    const first = FakeEventSource.instances[0];
    first.emitOpen();
    first.emit('system.connected', makeEnvelope('conn-1', 'system.connected'), 'conn-1');

    // Server vanishes without an explicit close/error reaching the client.
    advance(11_000);
    expect(client.getStatus()).toBe('RECONNECTING');
    expect(first.readyState).toBe(2);

    runTimeouts();
    expect(FakeEventSource.instances).toHaveLength(2);
    const second = FakeEventSource.instances[1];
    second.emitOpen();
    second.emit('system.connected', makeEnvelope('conn-2', 'system.connected'), 'conn-2');
    expect(client.getStatus()).toBe('CONNECTED');
  });

  it('does not create duplicate reconnect timers or sources on repeated errors', () => {
    const { client, runTimeouts } = setupClient();
    client.connect();
    const first = FakeEventSource.instances[0];
    first.emitOpen();

    first.emitError(0);
    first.emitError(0); // handlers already cleaned up; must be a no-op
    client.connect(); // manual connect while reconnect pending must not duplicate
    runTimeouts();

    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it('cleanup on disconnect stops timers/listeners and prevents later reconnects', () => {
    const { client, advance, runTimeouts } = setupClient({ staleAfterMs: 10_000 });
    const received: string[] = [];
    client.onEvent((event) => received.push(event.event_type));
    client.connect();
    const first = FakeEventSource.instances[0];
    first.emitOpen();

    first.emitError(0); // reconnect pending
    client.disconnect();
    expect(client.getStatus()).toBe('DISCONNECTED');

    advance(60_000);
    runTimeouts();
    expect(FakeEventSource.instances).toHaveLength(1); // no reconnect after disposal

    first.emit('junction.updated', makeEnvelope('late-1'), 'late-1');
    expect(received).toEqual([]); // listeners removed
  });

  it('does not mark stale while recent events are arriving', () => {
    const { client, advance } = setupClient({ staleAfterMs: 30_000 });
    client.connect();
    const first = FakeEventSource.instances[0];
    first.emitOpen();
    first.emit('junction.updated', makeEnvelope('e1'), 'e1');
    advance(20_000);
    expect(client.getStatus()).toBe('CONNECTED');
    first.emit('junction.updated', makeEnvelope('e2'), 'e2');
    advance(20_000);
    expect(client.getStatus()).toBe('CONNECTED');
  });
});
