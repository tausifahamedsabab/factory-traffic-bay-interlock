import type { Request, Response } from 'express';
import { Router } from 'express';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { RealtimeEvent, RealtimeEventBus, RealtimeEventType } from './event-bus.js';

const querySchema = z.object({
  junction_id: z.string().trim().min(1).optional(),
  // Fallback for clients that reconnect manually and cannot set the Last-Event-ID header.
  last_event_id_hint: z.string().trim().min(1).optional(),
});

interface SseClient {
  id: string;
  res: Response;
  junctionId?: string;
  closed: boolean;
}

function writeSse(res: Response, event: RealtimeEvent): void {
  res.write(`id: ${event.event_id}\n`);
  res.write(`event: ${event.event_type}\n`);
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function makeEvent(event_type: RealtimeEventType, junction_id: string | null, data: Record<string, unknown>): RealtimeEvent {
  return {
    event_id: randomUUID(),
    event_type,
    timestamp: new Date().toISOString(),
    junction_id,
    version: 1,
    data,
  };
}

// Heartbeats are sent as named `system.heartbeat` events (not SSE comments):
// browser EventSource never surfaces comments to JS, so a comment heartbeat
// cannot prove liveness to the client watchdog and would cause false stale
// disconnects on an idle-but-healthy connection.

export interface SseManagerOptions {
  heartbeatMs?: number;
}

export function createSseRouter(bus: RealtimeEventBus, options: SseManagerOptions = {}): Router {
  const router = Router();
  const heartbeatMs = options.heartbeatMs ?? 15000;
  const clients = new Set<SseClient>();
  let nextClientId = 1;

  function removeClient(client: SseClient): void {
    if (client.closed) return;
    client.closed = true;
    clients.delete(client);
    try {
      client.res.end();
    } catch {
      // ignore
    }
  }

  function sendToClient(client: SseClient, event: RealtimeEvent): void {
    if (client.closed) return;
    if (client.junctionId && event.junction_id && client.junctionId !== event.junction_id) return;
    // allow junction-null system events through
    if (client.junctionId && event.junction_id === null && event.event_type !== 'system.connected' && event.event_type !== 'system.resync_required') {
      // keep global system events? allow by default
    }
    try {
      writeSse(client.res, event);
    } catch {
      removeClient(client);
    }
  }

  // Subscribe once; fan out to connected HTTP clients.
  bus.subscribe((event) => {
    for (const client of clients) {
      sendToClient(client, event);
    }
  });

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (client.closed) continue;
      try {
        writeSse(client.res, makeEvent('system.heartbeat', null, { clientId: client.id }));
      } catch {
        removeClient(client);
      }
    }
  }, heartbeatMs);
  // Don't keep process alive only because of heartbeat (helps tests).
  heartbeat.unref?.();

  router.get('/events/stream', (req: Request, res: Response) => {
    const parsed = querySchema.safeParse(req.query);
    if (!parsed.success) {
      return res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid SSE query parameters.',
          details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        },
      });
    }

    const junctionId = parsed.data.junction_id;
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    // Encourage the browser to reconnect promptly if the stream drops.
    res.write('retry: 3000\n\n');

    const client: SseClient = { id: String(nextClientId++), res, junctionId, closed: false };
    clients.add(client);

    // Initial connection event (direct to this client only).
    sendToClient(client, makeEvent('system.connected', junctionId ?? null, { message: 'SSE connection established.', junctionId: junctionId ?? null }));

    // Last-Event-ID replay (best effort).
    const lastEventId = req.header('last-event-id') ?? parsed.data.last_event_id_hint;
    if (lastEventId) {
      const replay = bus.replayAfter(lastEventId, junctionId);
      if (replay.resyncRequired) {
        sendToClient(client, makeEvent('system.resync_required', junctionId ?? null, {
          reason: 'LAST_EVENT_ID_NOT_FOUND_OR_EVICTED',
          lastEventId,
          message: 'Replay unavailable; client must fetch authoritative snapshot.',
        }));
      } else {
        for (const event of replay.events) {
          sendToClient(client, event);
        }
      }
    }

    req.on('close', () => {
      removeClient(client);
    });
  });

  // Expose for tests
  (router as unknown as { __sseClients: Set<SseClient>; __heartbeat: NodeJS.Timeout }).__sseClients = clients;
  (router as unknown as { __heartbeat: NodeJS.Timeout }).__heartbeat = heartbeat;

  return router;
}
