# Real-Time Updates (SSE) — Milestone 8

## Endpoint
- `GET /api/events/stream`
- Optional query filter: `junction_id=<id>` (validated; only events for that junction + global system events are sent)
- Headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`
- Initial event: `system.connected`

## Event envelope
```json
{
  "event_id": "uuid",
  "event_type": "queue.updated",
  "timestamp": "ISO-8601",
  "junction_id": "junction-a",
  "version": 1,
  "data": {}
}
```

## Supported event types (implemented)
- `system.connected` (per-connection direct event)
- `system.resync_required` (when replay unavailable)
- `junction.created`
- `junction.updated`
- `queue.updated`
- `telemetry.received`
- `scheduler.decision`
- `emergency.activated`
- `operator.manual_requested`
- `operator.automatic_requested`
- `operator.manual_expired`
- `controller.acknowledged`
- `controller.rejected`
- `controller.offline`
- `controller.degraded`
- `signal.transition.started` (emitted for scheduler/operator-initiated transitions where wired)
- `signal.state.changed` (emitted where wired; actual state remains backend-confirmed)

Declared by architecture but not fully emitted in every internal path yet: `signal.transition.completed`, `controller.command.pending`, `emergency.cleared`, `system.recovery.completed` (can be added where those transitions are finalized).

## Publishing architecture
- `apps/api/src/realtime/event-bus.ts`: framework-independent in-memory pub/sub + bounded replay buffer (`maxBufferSize`, default 500).
- Domain/application routes/services publish after successful state changes/DB transaction success (no emit on rejected/rolled-back operations).
- `apps/api/src/realtime/sse.ts`: Express SSE router subscribes to bus and fans out to connected clients; no domain dependency on Express.

## Reliability / ordering / limits
- Unique `event_id` and `timestamp` per event.
- Per-junction ordering is preserved by existing per-junction serialized service flow for emitted events.
- No global ordering guarantee across independent junctions.
- Bounded in-memory buffer (oldest evicted). Slow/disconnected clients may miss events.
- Subscriber exceptions are isolated (bus catches handler errors).
- SSE is **not** a durable event store.

## Reconnection and resync
- Browser `EventSource` reconnects automatically; client also has fallback reconnect scheduling.
- Each SSE message includes `id:`. Server supports `Last-Event-ID` replay best-effort from bounded buffer.
- If Last-Event-ID is unknown/evicted: server sends `system.resync_required`; frontend refetches authoritative REST snapshots.
- Active SSE connections are lost on backend restart; clients reconnect and resynchronize.

## Frontend integration
- `apps/web/src/lib/sse.ts`: shared typed SSE client (`EventSource`), single connection, status listeners, cleanup on unmount.
- `apps/web/src/App.tsx`: subscribes to SSE events and refreshes authoritative junction/junction-detail snapshots via REST (no guessed signal state). Polling retained as low-frequency fallback (30s).
- Connection UI shows `CONNECTED` / `RECONNECTING` / `DISCONNECTED` text + indicator, last event time, stale-data warning, reconnect action.

## Security / safety
- No secrets published in SSE payloads.
- REST commands remain the only command channel.
- Desired-state events are never treated as physical confirmation; actual state comes from backend state.

## Known limitations
- Replay buffer is in-memory and bounded (not durable). Missed events after eviction/restart require snapshot resync.
- Not every internal scheduler/controller transition point emits a dedicated SSE event yet; key dashboard flows are covered.
- No auth on SSE endpoint (same as existing API posture). Add auth/token filtering before production deployment.