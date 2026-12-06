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

function setupClient() {
  FakeEventSource.instances = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const client = new RealtimeSseClient({
    eventSourceFactory: (url) => new FakeEventSource(url) as unknown as EventSource,
    setTimeoutFn: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeoutFn: () => undefined,
  });
  return { client, timers };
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
    const { client, timers } = setupClient();
    client.connect();
    const first = FakeEventSource.instances[0];
    first.emitOpen();
    first.emit('junction.updated', makeEnvelope('event-replay'), 'event-replay');

    first.emitError(2);
    expect(timers).toHaveLength(1);

    timers[0].fn();

    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1].url).toContain('last_event_id_hint=event-replay');
  });
});
