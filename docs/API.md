# API Documentation (Milestone 3)

Base URL (local dev): `http://localhost:4000`

## Health

### `GET /api/health`
Returns service health.

**200 response**
```json
{
  "status": "ok",
  "service": "factory-traffic-bay-interlock-api"
}
```

---

## Telemetry Ingestion

### `POST /api/telemetry/events`

Accepts a vehicle telemetry event, validates it, applies dedupe/sequence rules, and atomically persists the event + queue mutation + audit log.

#### Request body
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

#### Field rules
- `event_id` (string, required): unique idempotency key.
- `junction_id` (string, required): must reference an existing junction.
- `vehicle_id` (string, required).
- `vehicle_type` (enum): `EMERGENCY | TRUCK | FORKLIFT | EMPLOYEE_VEHICLE`.
- `direction` (enum): `NORTH | SOUTH | EAST | WEST`.
- `sequence_no` (integer > 0): per-vehicle, per-junction sequence number.
- `event_type` (enum): `VEHICLE_ARRIVED | VEHICLE_CLEARED`.
- `timestamp` (ISO-8601 datetime with offset, required).

#### Success (accepted) — `201 Created`
```json
{
  "status": "accepted",
  "message": "Event evt-001 accepted.",
  "data": {
    "status": "accepted",
    "duplicate": false,
    "message": "Event evt-001 accepted.",
    "event": {
      "eventId": "evt-001",
      "junctionId": "junction-1",
      "vehicleId": "vehicle-101",
      "vehicleType": "TRUCK",
      "direction": "NORTH",
      "sequenceNo": 1,
      "eventType": "VEHICLE_ARRIVED",
      "timestamp": "2026-12-06T10:00:00.000Z"
    },
    "queue": {
      "junctionId": "junction-1",
      "direction": "NORTH",
      "vehicleId": "vehicle-101",
      "action": "enqueued",
      "queueLengthForDirection": 1
    },
    "sequence": {
      "lastAcceptedSequenceNo": 1,
      "expectedSequenceNo": 1,
      "gapDetected": false
    }
  }
}
```

For `VEHICLE_CLEARED`, `queue.action` is `dequeued` and the queue length reflects removal.

#### Duplicate (already processed) — `200 OK`
Duplicates are idempotent and do **not** mutate queues or create duplicate audit logs.
```json
{
  "status": "duplicate",
  "message": "Event evt-001 was already processed.",
  "data": {
    "status": "duplicate",
    "duplicate": true,
    "message": "Event evt-001 was already processed.",
    "event": { "...": "original stored event" },
    "sequence": {
      "lastAcceptedSequenceNo": 1,
      "expectedSequenceNo": null,
      "gapDetected": false
    }
  }
}
```

#### Validation error — `400 Bad Request`
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid telemetry event payload.",
    "details": [
      { "path": "vehicle_type", "message": "...", "code": "..." }
    ]
  }
}
```

#### Domain/conflict errors
- `404` `JUNCTION_NOT_FOUND` — unknown junction.
- `409` `STALE_SEQUENCE_NUMBER` — stale/already-processed sequence (no DB mutation).
- `409` `VEHICLE_NOT_QUEUED` — clearance requested for a vehicle not in queue.
- `409` `VEHICLE_ALREADY_QUEUED` — arrival requested for a vehicle already queued.
- `409` `QUEUE_INVARIANT_VIOLATION` — e.g. clearance direction mismatch / invariant breach.

Example:
```json
{
  "error": {
    "code": "STALE_SEQUENCE_NUMBER",
    "message": "Stale or duplicate sequence number for vehicle vehicle-101 at junction junction-1: received 1, last accepted 2.",
    "details": {
      "junctionId": "junction-1",
      "vehicleId": "vehicle-101",
      "receivedSequenceNo": 1,
      "lastAcceptedSequenceNo": 2,
      "expectedSequenceNo": 3
    }
  }
}
```

### Deduplication strategy
- `event_id` is the idempotency key (`UNIQUE` in `vehicle_events`).
- The service does a friendly pre-check and also relies on the SQLite UNIQUE constraint inside a transaction (race-safe).
- If a duplicate is detected (or a concurrent UNIQUE conflict occurs), the transaction is rolled back / no mutation is applied and the API returns a clear "already processed" duplicate response.
- Duplicate submissions do not increment/decrement queues and do not create duplicate audit entries.

### Sequence number policy (per vehicle, per junction)
- Sequence state is tracked in `vehicle_sequence_state` (`junction_id`, `vehicle_id`, `last_sequence_no`, ...).
- `sequence_no <= last accepted` => **rejected** as `STALE_SEQUENCE_NUMBER` (stale/already processed). No DB changes.
- `sequence_no == last accepted + 1` => normal in-order accept.
- `sequence_no > last accepted + 1` => **accepted as a gap** (out-of-order delivery) with `sequence.gapDetected=true` and `expectedSequenceNo` set; the gap is recorded in audit metadata for observability. Queue mutation still happens atomically.
- Rationale: stale/duplicate sequences are rejected to prevent corruption; forward gaps are accepted to avoid blocking real-world telemetry loss while making gaps explicit.

---

## Queue Query

### `GET /api/junctions/:id/queues`

Returns current queue snapshot for a junction.

#### Success — `200 OK` (populated)
```json
{
  "status": "ok",
  "data": {
    "junctionId": "junction-1",
    "totalVehicles": 2,
    "directions": {
      "NORTH": {
        "direction": "NORTH",
        "count": 1,
        "vehicles": [
          {
            "vehicleId": "vehicle-101",
            "vehicleType": "TRUCK",
            "priority": 30,
            "sequenceNo": 1,
            "arrivedAt": "2026-12-06T10:00:00.000Z"
          }
        ]
      },
      "SOUTH": { "direction": "SOUTH", "count": 0, "vehicles": [] },
      "EAST": { "direction": "EAST", "count": 1, "vehicles": [ { "vehicleId": "vehicle-202", "vehicleType": "FORKLIFT", "priority": 20, "sequenceNo": 1, "arrivedAt": "2026-12-06T10:01:00.000Z" } ] },
      "WEST": { "direction": "WEST", "count": 0, "vehicles": [] }
    }
  }
}
```

#### Success — `200 OK` (empty/valid junction)
Returns all directions with `count: 0` and empty `vehicles` arrays; `totalVehicles` is `0`.

#### Not found — `404`
```json
{
  "error": {
    "code": "JUNCTION_NOT_FOUND",
    "message": "Junction missing-junction was not found.",
    "details": { "junctionId": "missing-junction" }
  }
}
```

## Notes
- Telemetry event persistence, queue mutation, sequence-state update, and audit logging run in a single SQLite transaction (all-or-nothing).
- No scheduler/emergency preemption is implemented in this milestone.
