# Controller Simulation & Fault Tolerance (Milestone 5)

## Overview
The backend distinguishes:
- **Desired state**: what the system wants the controller to apply (`junctions.desired_state`).
- **Actual state**: last controller-confirmed state (`junctions.actual_state`).  
Actual state is **never** updated just because a command was sent.

## Components
- `infrastructure/controller/controller-adapter.ts`
  - `ControllerAdapter` interface: `sendCommand()`, `getStatus()`
  - `SimulatedControllerAdapter` (deterministic): supports `SENT` / `OFFLINE` via explicit `setOffline()`
- `infrastructure/repositories/controller-command.repository.ts`
  - Persists command lifecycle (`controller_commands` table)
- `application/services/controller.service.ts`
  - Issues commands, processes ACK/NACK/OFFLINE/DELAYED_ACK, handles timeouts
  - Uses shared per-junction `JunctionLock` to serialize ACK/timeout races
  - Uses injected `Timer` abstraction (non-blocking; deterministic in tests)
  - `recoverPendingCommands()` re-arms or finalises persisted `PENDING` commands after restart
- `application/services/recovery.service.ts`
  - `recoverAll()` inspects persisted junction state, then delegates pending-command recovery
- `startup.ts`
  - Production lifecycle: recovery first, then idempotent worker starts

## Command lifecycle
1. **Validate transition** via existing domain state machine (caller/domain path).
2. **Persist desired state** and create a `PENDING` controller command (command ID).
3. **Send command** through adapter.
4. **Await acknowledgement** (non-blocking timeout scheduled).
5. **ACK**: only if command is still `PENDING` and matches junction/command and reported phase matches requested phase -> mark `ACKED`, update **actual state** to acknowledged phase, controller `ONLINE`, audit.
6. **NACK**: mark `NACKED`, preserve last confirmed actual state, controller `DEGRADED`, audit reason.
7. **TIMEOUT**: mark `TIMED_OUT`, preserve actual state, controller `DEGRADED` (possible desired/actual divergence), audit.
8. All significant outcomes are recorded in immutable audit logs.

## Outcomes / failure modes

### ACK
- Matching pending command only.
- Reported phase must match requested phase (mismatch => rejected as divergence, command marked NACKED/ACK_MISMATCH, controller DEGRADED, actual preserved).
- On valid ACK: actual state updated to confirmed phase.

### NACK
- Command rejected; actual state preserved.
- Controller marked `DEGRADED`.
- Reason recorded.

### OFFLINE
- Command marked `OFFLINE` (or endpoint outcome recorded).
- Actual state preserved (desired not assumed applied).
- Controller marked `OFFLINE`.
- Normal scheduling suspended while controller is OFFLINE/UNKNOWN/DEGRADED (scheduler guard). Emergency preemption is also blocked from unsafe execution while controller is OFFLINE/UNKNOWN and is audited.

### DELAYED_ACK
- Endpoint accepts and schedules async processing via timer (no blocking HTTP handler).
- When processed, same ACK validation rules apply.

### TIMEOUT
- Non-blocking timeout scheduled on command issue (configurable, default 5000ms in service).
- On timeout: command `TIMED_OUT`, actual preserved, controller `DEGRADED`, audit divergence risk.
- Duplicate timeout processing is prevented (`markFinal` only finalizes `PENDING` commands).

### Late / duplicate / unknown acknowledgements
- Unknown command ID or junction mismatch: rejected (domain error).
- Non-pending command (already ACKED/NACKED/TIMED_OUT/OFFLINE): safely ignored, audited as `CONTROLLER_ACK_REJECTED`; no state mutation.
- Late ACK after timeout cannot restore normal operation silently.

## API (simulation)
`POST /api/controller/ack` (simulated controller response; not a raw public signal-control endpoint)

Request (adapted to existing phase model; sample map shape may be included but `reported_phase` is authoritative):
```json
{
  "junction_id": "junction-1",
  "command_id": "cmd-001",
  "outcome": "ACK",
  "reported_phase": "YELLOW",
  "reported_direction": "NORTH",
  "delay_ms": 1000,
  "reason": "Simulated controller response"
}
```
Outcomes: `ACK | NACK | OFFLINE | DELAYED_ACK`.  
Validation: Zod schema (`controllerAckSchema` in `apps/api/src/routes/controller.schemas.ts`); `reported_phase` must be `GREEN | YELLOW | ALL_RED` and is authoritative. The legacy `reported_state` map field is accepted by the schema for compatibility but ignored by the service - do not rely on it. Unknown/mismatched command rejected; non-pending safely ignored.

Read endpoint:
- `GET /api/controller/junctions/:id/status` -> `{ junction, pendingCommands, lastCommand }` (`lastCommand` is the most recent command for the junction, or `null`).

## Recovery / reconciliation
- Pending commands are persisted in DB. On startup, `RecoveryService.recoverAll()` runs before either background worker starts.
- Junction recovery marks `ONLINE`/`UNKNOWN`/interrupted junctions `DEGRADED`. Restart does **not** auto-mark a controller healthy.
- Pending-command recovery:
  - **Already expired** (persisted `created_at` + command timeout <= now): finalised as `TIMED_OUT`, controller `DEGRADED`, actual state preserved.
  - **Future deadline**: timeout re-armed for the remaining time, so the command cannot remain `PENDING` indefinitely.
  - Commands are **never** re-dispatched automatically, and recovery never updates `actual_state`.
- Recovery is idempotent: repeated startup/recovery calls do not duplicate timeout timers or resurrect finalised commands.
- Normal scheduling remains suspended while controller status is `UNKNOWN`/`OFFLINE`/`DEGRADED`; a valid ACK can reconcile a recovered pending command to `ONLINE`.

## Concurrency
- Per-junction lock serializes ACK/timeout processing.
- `markFinal` updates only `PENDING` commands, preventing double-finalization.
- Stale/late ACKs are ignored and audited.

## Limitations
- Scheduler path still contains legacy direct-transition behavior in some internal flows; Milestone 5 adds controller command lifecycle, endpoint, timeout/ack handling, and safety guards. Full end-to-end scheduler->controller command issuance can be wired further using `ControllerService.issuePhaseCommand()`.
- No Redis/broker; timer is in-process (tests use fake timer).
## Integration update (controller command integration fix)
- Production wiring connects scheduler and manual GREEN operator requests to ControllerService command dispatch.
- Scheduler/operator transitions persist desired intent and dispatch controller commands; actual_state changes only on valid matching ACK.
- Timed progression after ACK: `SignalTransitionWorker` is started by the production entry point (`server.ts` -> `startup.ts`), polls confirmed timed phases (YELLOW/ALL_RED), and dispatches the next command only after the deadline is reached and the controller is `ONLINE`.
- Startup recovery is wired into the same production path: junctions are inspected and marked `DEGRADED` where physical state is unconfirmed, and persisted `PENDING` commands are either finalised as `TIMED_OUT` (already expired) or have their timeout re-armed (future deadline). No command is re-dispatched and no actual state is updated without a valid ACK.
- POST /api/controller/ack remains the ACK/NACK/OFFLINE/DELAYED_ACK ingestion endpoint. Duplicate/late/unknown/mismatched ACKs are ignored/rejected safely.
- Remaining limitation: the simulated adapter does not auto-ACK; without ACK, progression stalls fail-safe (actual unchanged). Startup recovery does not issue a physical reconciliation command, so a junction remains `DEGRADED` until an explicit valid ACK/operator/emergency reconciliation path confirms state.
