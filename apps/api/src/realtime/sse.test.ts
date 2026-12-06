import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { openDatabase } from '../infrastructure/database/sqlite.js';

async function startTestApp() {
  const db = openDatabase({ filename: ':memory:' });
  const built = createApp({ db });
  const server = built.app.listen(0);
  await new Promise<void>((resolve) => server.on('listening', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('no addr');
  const base = `http://127.0.0.1:${addr.port}`;
  return { ...built, server, base, port: addr.port };
}

function createSseReader(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const queue: Array<{ id?: string; event?: string; data?: any }> = [];

  const pump = async (timeoutMs: number): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(1, deadline - Date.now());
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), remaining)),
      ]);
      if (chunk.done || !chunk.value) return;
      buf += decoder.decode(chunk.value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (frame.startsWith(':') || frame.trim() === '') continue;
        const lines = frame.split('\n');
        const evt: any = {};
        for (const line of lines) {
          if (line.startsWith('id: ')) evt.id = line.slice(4);
          if (line.startsWith('event: ')) evt.event = line.slice(7);
          if (line.startsWith('data: ')) evt.data = JSON.parse(line.slice(6));
        }
        if (evt.event) queue.push(evt);
      }
      if (queue.length > 0) return;
    }
  };

  return {
    async next(timeoutMs = 2000) {
      if (queue.length === 0) await pump(timeoutMs);
      return queue.shift();
    },
    async nextN(count: number, timeoutMs = 2000) {
      const out: Array<{ id?: string; event?: string; data?: any }> = [];
      const deadline = Date.now() + timeoutMs;
      while (out.length < count && Date.now() < deadline) {
        if (queue.length === 0) await pump(Math.max(1, deadline - Date.now()));
        while (queue.length > 0 && out.length < count) out.push(queue.shift()!);
      }
      return out;
    },
    async close() { try { await reader.cancel(); } catch {} },
  };
}

describe('SSE /api/events/stream', () => {
  const servers: any[] = [];

  afterEach(async () => {
    while (servers.length) {
      const s = servers.pop() as any;
      await new Promise<void>((resolve) => s.server.close(() => resolve()));
      s.db.close();
    }
  });

  it('returns SSE headers and initial connected event', async () => {
    const app = await startTestApp();
    servers.push(app as any);

    const res = await fetch(`${app.base}/api/events/stream`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toContain('no-cache');

    const reader = createSseReader(res);
    const first = await reader.next();
    expect(first?.event).toBe('system.connected');
    expect(first?.data.event_type).toBe('system.connected');
    await reader.close();
  });

  it('delivers telemetry/queue events to connected client', async () => {
    const app = await startTestApp();
    servers.push(app as any);

    const res = await fetch(`${app.base}/api/events/stream`);
    const reader = createSseReader(res);
    const initial = await reader.next();
    expect(initial?.event).toBe('system.connected');

    const create = await fetch(`${app.base}/api/junctions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'j-1', name: 'J1' }) });
    expect(create.status).toBe(201);

    const tel = await fetch(`${app.base}/api/telemetry/events`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ event_id: 'evt-1', junction_id: 'j-1', vehicle_id: 'v1', vehicle_type: 'TRUCK', direction: 'NORTH', sequence_no: 1, event_type: 'VEHICLE_ARRIVED', timestamp: '2026-01-01T00:00:00.000Z' }) });
    expect(tel.status).toBe(201);

    const events = await reader.nextN(6, 3000);
    const types = events.map((e) => e.event);
    expect(types).toContain('junction.created');
    expect(types).toContain('telemetry.received');
    expect(types).toContain('queue.updated');
    await reader.close();
  });

  it('supports junction filtering', async () => {
    const app = await startTestApp();
    servers.push(app as any);

    const resA = await fetch(`${app.base}/api/events/stream?junction_id=j-a`);
    const reader = createSseReader(resA);
    const initial = await reader.next();
    expect(initial?.event).toBe('system.connected');

    await fetch(`${app.base}/api/junctions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'j-a', name: 'A' }) });
    await fetch(`${app.base}/api/junctions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'j-b', name: 'B' }) });

    const got = await reader.nextN(2, 1500);
    expect(got.some((e) => e.event === 'junction.created' && e.data?.junction_id === 'j-a')).toBe(true);
    expect(got.some((e) => e.data?.junction_id === 'j-b')).toBe(false);
    await reader.close();
  });

  it('replays after last_event_id_hint query parameter', async () => {
    const app = await startTestApp();
    servers.push(app as any);

    await fetch(`${app.base}/api/junctions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'j-1', name: 'J1' }) });
    const firstEvent = app.eventBus.getBufferedEvents().find((event) => event.event_type === 'junction.created' && event.junction_id === 'j-1');
    expect(firstEvent).toBeTruthy();

    await fetch(`${app.base}/api/junctions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'j-2', name: 'J2' }) });

    const res = await fetch(`${app.base}/api/events/stream?last_event_id_hint=${encodeURIComponent(firstEvent!.event_id)}`);
    const reader = createSseReader(res);
    const events = await reader.nextN(3, 2000);
    expect(events.map((event) => event.event)).toContain('system.connected');
    expect(events.some((event) => event.event === 'junction.created' && event.data?.junction_id === 'j-2')).toBe(true);
    await reader.close();
  });

  it('delivers controller timeout and degraded events', async () => {
    const app = await startTestApp();
    servers.push(app as any);

    const res = await fetch(`${app.base}/api/events/stream`);
    const reader = createSseReader(res);
    await reader.next(); // system.connected

    await fetch(`${app.base}/api/junctions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'j-1', name: 'J1' }) });
    await app.controllerService.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-timeout-events' }, new Date());
    await app.controllerService.processTimeout('cmd-timeout-events', new Date());

    const events = await reader.nextN(12, 3000);
    const types = events.map((event) => event.event);
    expect(types).toContain('controller.command.pending');
    expect(types).toContain('controller.timed_out');
    expect(types).toContain('controller.degraded');
    await reader.close();
  });

  it('exposes the latest command outcome in the controller status endpoint', async () => {
    const app = await startTestApp();
    servers.push(app as any);

    await fetch(`${app.base}/api/junctions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'j-1', name: 'J1' }) });
    await app.controllerService.issuePhaseCommand({ junctionId: 'j-1', requestedPhase: 'YELLOW', requestedDirection: 'NORTH', commandId: 'cmd-status' }, new Date('2026-01-01T00:00:00.000Z'));
    await app.controllerService.processTimeout('cmd-status', new Date('2026-01-01T00:00:05.000Z'));

    const res = await fetch(`${app.base}/api/controller/junctions/j-1/status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.data.pendingCommands).toEqual([]);
    expect(body.data.lastCommand).toMatchObject({
      id: 'cmd-status',
      status: 'TIMED_OUT',
      outcome: 'TIMEOUT',
      reason: 'Acknowledgement timeout',
    });
    expect(body.data.lastCommand.timeoutAt).toBe('2026-01-01T00:00:05.000Z');
  });

  it('sends resync_required when Last-Event-ID is unknown', async () => {
    const app = await startTestApp();
    servers.push(app as any);

    const res = await fetch(`${app.base}/api/events/stream`, { headers: { 'Last-Event-ID': 'missing-id' } });
    const reader = createSseReader(res);
    const events = await reader.nextN(2, 2000);
    expect(events.map((e) => e.event)).toContain('system.connected');
    expect(events.map((e) => e.event)).toContain('system.resync_required');
    await reader.close();
  });
});
