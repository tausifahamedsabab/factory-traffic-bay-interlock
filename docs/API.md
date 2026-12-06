# API Documentation

Base URL (local dev): `http://localhost:4000` (API is served under `/api`)

## Common error shape
```json
{
  "error": {
    "code": "VALIDATION_ERROR|JUNCTION_NOT_FOUND|...",
    "message": "Human readable message",
    "details": {}
  }
}
```

## Health
### GET `/api/health`
- **Purpose:** service health.
- **200**
```json
{ "status": "ok", "service": "factory-traffic-bay-interlock-api" }
```

### GET `/api`
- **Purpose:** service information.
- **200**
```json
{ "message": "Factory Traffic & Bay Interlock API" }
```

## Junctions
### POST `/api/junctions`
- **Purpose:** create a junction with safe defaults.
- **Body**
```json
{ "id": "junction-b", "name": "Factory Junction B", "configuration": { "manual_override_enabled": true, "max_manual_duration_seconds": 300 } }
```
- **Validation:** `id` required, `name` required, `configuration.max_manual_duration_seconds` positive int <= 3600.
- **Note:** `configuration` (`manual_override_enabled`, `max_manual_duration_seconds`) is accepted and validated and recorded in the `JUNCTION_CREATED` audit metadata, but is **not currently consumed** by junction creation or manual-command enforcement (manual duration limits are the operator service defaults, 10..600 seconds).
- **201** returns `{ "status":"ok", "data": <junction> }`.
- **409** `JUNCTION_ALREADY_EXISTS` if duplicate.

### GET `/api/junctions`
- **Purpose:** list junctions with queue summary.
- **200**
```json
{ "status":"ok", "data":[{ "id":"junction-1","name":"...","mode":"AUTO","desiredState":"GREEN","actualState":"GREEN","controllerStatus":"UNKNOWN","queueSummary":{"totalVehicles":0,"byDirection":{"NORTH":0,"SOUTH":0,"EAST":0,"WEST":0}} }] }
```

### GET `/api/junctions/:id`
- **Purpose:** junction details + queue snapshot.
- **200** `{ "status":"ok", "data": { ...junction, "queues": <QueueSnapshot> } }`
- **404** `JUNCTION_NOT_FOUND`.

### GET `/api/junctions/:id/queues`
- **Purpose:** queue snapshot for one junction.
- **200** `{ "status":"ok", "data": { "junctionId":"...","totalVehicles":0,"directions": { "NORTH": {"direction":"NORTH","count":0,"vehicles":[]}, ... } } }`
- **404** `JUNCTION_NOT_FOUND`.

## Telemetry
### POST `/api/telemetry/events`
- **Purpose:** ingest vehicle arrival/clearance event (validated, deduped, sequenced, atomic DB mutation).
- **Body**
```json
{
  "event_id": "evt-001",
  "junction_id": "junction-1",
  "vehicle_id": "vehicle-101",
  "vehicle_type": "TRUCK",
  "direction": "NORTH",
  "sequence_no": 1,
  "event_type": "VEHICLE_ARRIVED",
  "timestamp": "2026-12-06T10:00:00.000Z"
}
```
- **Validation:** required fields; `vehicle_type` in `EMERGENCY|TRUCK|FORKLIFT|EMPLOYEE_VEHICLE`; `direction` in `NORTH|SOUTH|EAST|WEST`; `event_type` in `VEHICLE_ARRIVED|VEHICLE_CLEARED`; `sequence_no` positive int; `timestamp` ISO-8601 with offset.
- **201 (accepted)** / **200 (duplicate)**
```json
{ "status":"accepted", "message":"...", "data": { "status":"accepted","duplicate":false,"event":{...},"queue":{...},"sequence":{...} }, "scheduler": { } }
```
- **Errors:** `400 VALIDATION_ERROR`, `404 JUNCTION_NOT_FOUND`, `409 STALE_SEQUENCE_NUMBER|VEHICLE_NOT_QUEUED|VEHICLE_ALREADY_QUEUED|QUEUE_INVARIANT_VIOLATION`.

**Dedupe/sequence policy:** duplicate `event_id` is idempotent (no queue/audit double-mutation). `sequence_no <= last accepted` rejected as stale. Forward gaps are accepted and flagged (`gapDetected=true`).

## Operator Commands
### POST `/api/junctions/:id/commands`
- **Purpose:** submit operator intent (no raw signal states).
- **MANUAL_GREEN_REQUEST body**
```json
{ "command":"MANUAL_GREEN_REQUEST", "direction":"NORTH", "operator_id":"operator-001", "reason":"Maintenance inspection", "duration_seconds":120, "request_id":"manual-req-001" }
```
- **RETURN_TO_AUTOMATIC body**
```json
{ "command":"RETURN_TO_AUTOMATIC", "operator_id":"operator-001", "reason":"Manual inspection completed", "request_id":"auto-req-001" }
```
- **Validation:** command enum; direction enum (manual); operator_id/reason/request_id required; `duration_seconds` positive int (service also enforces min/max, default 10..600).
- **201 accepted / 200 duplicate**
```json
{ "status":"accepted", "message":"...", "data": { "status":"accepted","junction":{...},"manualOverride":{ "direction":"NORTH","expiresAt":"...","active":true } } }
```
- **Errors:** `400 VALIDATION_ERROR`, `404 JUNCTION_NOT_FOUND`, `409 CONTROLLER_UNSAFE|TRANSITION_IN_PROGRESS|INVALID_JUNCTION_STATE`.

## Controller Simulation
### POST `/api/controller/ack`
- **Purpose:** simulated controller acknowledgement/failure callback (not a public raw signal-control endpoint).
- **Body**
```json
{ "junction_id":"junction-1", "command_id":"cmd-001", "outcome":"ACK", "reported_phase":"YELLOW", "reported_direction":"NORTH", "delay_ms":1000, "reason":"optional" }
```
- **Validation:** `outcome` in `ACK|NACK|OFFLINE|DELAYED_ACK`; `reported_phase` in `GREEN|YELLOW|ALL_RED` (optional); `reported_direction` in `NORTH|SOUTH|EAST|WEST` (optional, nullable); `delay_ms` 0..60000; `reason` max 500 chars.
- **Note:** `reported_phase` is authoritative. The legacy `reported_state` map field is accepted by the schema for compatibility but is ignored by the service.
- **200**
```json
{ "status":"ok", "message":"...", "data": { "command":{...}, "junction":{...}, "scheduled":false, "duplicate":false } }
```
- **Errors:** `400 VALIDATION_ERROR`, `404 JUNCTION_NOT_FOUND`, `409 INVALID_JUNCTION_STATE` (unknown/mismatched command).

### GET `/api/controller/junctions/:id/status`
- **Purpose:** junction controller state + pending commands.
- **200** `{ "status":"ok", "data": { "junction":{...}, "pendingCommands":[...], "lastCommand":{...} | null } }` (`lastCommand` is the most recent controller command for the junction, or `null` if none exists)
- **404** `JUNCTION_NOT_FOUND`.

## Audit History
### GET `/api/junctions/:id/history`
- **Purpose:** immutable audit history for a junction.
- **Query params:** `event_type`, `direction` (`NORTH|SOUTH|EAST|WEST`), `mode` (`MANUAL|AUTO`), `from` (ISO datetime), `to` (ISO datetime), `limit` (1..200, default 50), `offset` (>=0).
- **200**
```json
{ "status":"ok", "data": { "items":[{"id":1,"junctionId":"j-1","eventType":"VEHICLE_ARRIVED","description":"...","metadata":{},"createdAt":"..."}], "total":1, "limit":50, "offset":0 } }
```
- **Errors:** `400 VALIDATION_ERROR`, `404 JUNCTION_NOT_FOUND`.

## Real-time SSE
### GET `/api/events/stream`
- **Purpose:** server-to-client real-time events (SSE). Commands still use REST.
- **Query:** optional `junction_id` filter.
- **Headers:** `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`.
- **Events (actually emitted):** `system.connected`, `system.heartbeat` (liveness-only frames sent directly to each client every 15s; not domain events and not recorded for replay), `system.resync_required`, `junction.created`, `junction.updated`, `signal.transition.started`, `signal.state.changed`, `queue.updated`, `telemetry.received`, `scheduler.decision`, `emergency.activated`, `operator.manual_requested`, `operator.automatic_requested`, `operator.manual_expired`, `controller.command.pending`, `controller.acknowledged`, `controller.rejected`, `controller.offline`, `controller.degraded`, `controller.timed_out`.
- **Declared but not currently emitted:** `signal.transition.completed`, `emergency.cleared`, `system.recovery.completed` exist in the `RealtimeEventType` union (`apps/api/src/realtime/event-bus.ts`) but have no publish site at commit `74f7a5c`.
- **Envelope**
```json
{ "event_id":"uuid","event_type":"queue.updated","timestamp":"ISO-8601","junction_id":"j-1","version":1,"data":{} }
```
- **Reconnect:** supports browser EventSource reconnect; `Last-Event-ID` replay best-effort; unknown/evicted ID => `system.resync_required`.
- **Note:** SSE is not durable. Clients must refetch authoritative REST snapshots on resync/restart.
