import { describe, expect, it, vi } from 'vitest';
import { RealtimeEventBus } from './event-bus.js';

describe('RealtimeEventBus', () => {
  it('publishes events with envelope and delivers to subscribers', () => {
    const bus = new RealtimeEventBus({ maxBufferSize: 10 });
    const received: unknown[] = [];
    bus.subscribe((e) => received.push(e));

    const event = bus.publish({ event_type: 'queue.updated', junction_id: 'j-1', data: { total: 2 } });

    expect(event.event_id).toBeTruthy();
    expect(event.event_type).toBe('queue.updated');
    expect(event.junction_id).toBe('j-1');
    expect(event.version).toBe(1);
    expect(received).toHaveLength(1);
  });

  it('isolates subscriber exceptions', () => {
    const bus = new RealtimeEventBus();
    const ok = vi.fn();
    bus.subscribe(() => { throw new Error('boom'); });
    bus.subscribe(ok);

    expect(() => bus.publish({ event_type: 'telemetry.received', junction_id: 'j-1', data: {} })).not.toThrow();
    expect(ok).toHaveBeenCalledOnce();
  });

  it('bounds buffer and reports resync when last-event-id is evicted', () => {
    const bus = new RealtimeEventBus({ maxBufferSize: 2 });
    const e1 = bus.publish({ event_type: 'queue.updated', junction_id: 'j-1', data: { n: 1 } });
    bus.publish({ event_type: 'queue.updated', junction_id: 'j-1', data: { n: 2 } });
    bus.publish({ event_type: 'queue.updated', junction_id: 'j-1', data: { n: 3 } }); // evicts e1

    const replay = bus.replayAfter(e1.event_id);
    expect(replay.resyncRequired).toBe(true);
    expect(replay.events).toHaveLength(0);
  });

  it('replays after known last-event-id', () => {
    const bus = new RealtimeEventBus({ maxBufferSize: 10 });
    const e1 = bus.publish({ event_type: 'queue.updated', junction_id: 'j-1', data: { n: 1 } });
    const e2 = bus.publish({ event_type: 'queue.updated', junction_id: 'j-1', data: { n: 2 } });

    const replay = bus.replayAfter(e1.event_id);
    expect(replay.resyncRequired).toBe(false);
    expect(replay.events.map((e) => e.event_id)).toEqual([e2.event_id]);
  });
});
