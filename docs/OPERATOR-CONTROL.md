# Manual Operator Control & Junction Management (Milestone 6)

## Operator command API
`POST /api/junctions/:id/commands` (intent-only; operator never sends raw signal states)

### MANUAL_GREEN_REQUEST
```json
{
  "command": "MANUAL_GREEN_REQUEST",
  "direction": "NORTH",
  "operator_id": "operator-001",
  "reason": "Maintenance inspection",
  "duration_seconds": 120,
  "request_id": "manual-req-001"
}
```
- Validates junction exists, direction enum, operator_id/reason present, duration within configured min/max (default 10..600s).
- Idempotent by `request_id` (duplicate returns stored duplicate response).
- Rejects when controller is `OFFLINE`/`DEGRADED`/`UNKNOWN` (fail-safe).
- Rejects conflicting requests when transition/pending command/active manual override exists (per-junction serialization).
- Sets mode to `MANUAL`, persists manual override with expiry deadline.
- Starts safe transition via existing domain state machine (no raw signal set). Requested direction is stored as scheduler intent.

### RETURN_TO_AUTOMATIC
```json
{
  "command": "RETURN_TO_AUTOMATIC",
  "operator_id": "operator-001",
  "reason": "Manual inspection completed",
  "request_id": "auto-req-001"
}
```
- Idempotent by `request_id`.
- Requires healthy controller status.
- Deactivates manual override and sets mode to `AUTO`; records audit.
- Does not abruptly force physical signal state; reconciliation/controller confirmation rules remain in effect.

## Manual expiry policy
- Manual override expiry is persisted (`manual_overrides.expires_at`).
- `ManualExpiryWorker` runs in the API process lifecycle (started by the production startup path after `RecoveryService.recoverAll()`, stopped on graceful shutdown) and polls periodically (`MANUAL_EXPIRY_POLL_MS`, default 5000ms). It also runs once on startup for restart recovery.
- `OperatorControlService.expireManualOverrides(now)` checks expired active overrides deterministically (no blocking sleep), per junction, under the existing per-junction lock.
- If controller is healthy and junction is stable: override is deactivated, mode returns to `AUTO`, scheduler manual intent is cleared, audit `OPERATOR_MANUAL_OVERRIDE_EXPIRED` is recorded.
- If controller is `OFFLINE`/`DEGRADED`/`UNKNOWN` or junction is transitioning/pending confirmation: expiry does **not** force unsafe automatic transition. The override is deactivated/expiry is deferred as appropriate, fail-safe state is retained, and an audit reason is recorded (`OPERATOR_MANUAL_OVERRIDE_EXPIRED_BLOCKED_UNSAFE_CONTROLLER` or `OPERATOR_MANUAL_OVERRIDE_EXPIRY_DEFERRED`).
- Expired/cancelled manual override is not silently restored. Desired/actual state separation is preserved.

## Emergency during manual mode
- Emergency preemption remains priority path in scheduler (Milestone 4) and uses safe state machine transitions.
- Manual requests are blocked while controller unsafe; scheduler emergency handling is also guarded when controller OFFLINE/UNKNOWN.
- Manual override is not silently restored after emergency/expiry.

## Junction management
- `POST /api/junctions` creates junction (unique ID, validated config). Initializes safe defaults (GREEN/GREEN, mode AUTO) and `controller_status=UNKNOWN` until reconciled. Audited.
- `GET /api/junctions` lists junctions with queue summary.
- `GET /api/junctions/:id` returns junction details + queues.
- `GET /api/junctions/:id/queues` returns queue snapshot.

## Audit history
`GET /api/junctions/:id/history` supports filters: `event_type`, `direction`, `mode`, `from`, `to`, `limit`, `offset`.
- Parameterized SQL; immutable append-only audit records (no public mutation endpoint).

## Assumptions / limitations
- Manual transition completion/physical confirmation still depends on controller acknowledgement lifecycle (Milestone 5). This milestone enforces intent-only commands, safe state-machine initiation, idempotency, expiry persistence, and safe mode handling.
- Expiry processing is deterministic/non-blocking via service method call (can be invoked by scheduler/tick loop); no background broker added.
- Full automatic restoration of traffic flow after return-to-auto may require scheduler tick/reconciliation when controller is healthy.