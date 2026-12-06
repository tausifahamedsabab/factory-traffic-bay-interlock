# Safety & Scheduling

## State machine
Mandatory sequence: `GREEN -> YELLOW -> ALL_RED -> GREEN`.
- Direct `GREEN -> GREEN` is rejected.
- Timed phases carry deadlines: **YELLOW = 5s**, **ALL_RED = 2s**.
- Transition advancement is deadline-based (no blocking sleeps).

## Movement conflict rules (implemented)
Domain invariant blocks the assessment conflicting-green pairs:
- NORTH and SOUTH must never be GREEN simultaneously.
- EAST and WEST must never be GREEN simultaneously.

Violations raise `CONFLICTING_GREEN_SIGNAL`. Enforcement lives in the backend
domain/service layer: `assertNoConflictingGreenSignals` validates directional
signal maps, `JunctionService.requestSignalChange` validates caller-proposed
maps, and `ControllerService` re-validates every directional GREEN at command
generation and again before a controller ACK may confirm actual state. An
unsafe ACK is rejected (command finalised NACKED with outcome
`CONFLICTING_GREEN_SIGNAL`, controller `DEGRADED`, audit
`CONTROLLER_ACK_REJECTED`) and the last confirmed actual state is preserved;
NACK/OFFLINE/timeout/stale ACKs likewise never update actual state.

Architectural note: the persisted model stores a single junction phase plus a
single scheduler active direction, so simultaneous directional greens cannot
be represented as actual state. Direction switches always clear the previous
green through `GREEN -> YELLOW (5s) -> ALL_RED (2s) -> GREEN`; the directional
invariant is defence-in-depth for any multi-direction proposal. Startup
recovery never re-dispatches commands and never updates actual state.

## Vehicle priority / scheduler
Priority weights:
- EMERGENCY = 4
- TRUCK = 3
- FORKLIFT = 2
- EMPLOYEE_VEHICLE = 1

Deterministic score (as implemented in `traffic-scheduler.ts` `scoreDirection`): `score = priorityScore + queueBonus + waitingBonus + starvationBonus`, where `priorityScore = highestPriority * 100`, `queueBonus = min(queueSize, 10) * 5` (capped queue bonus), `waitingBonus = min(waitSeconds, 120) * 1` (capped waiting bonus), and `starvationBonus = 1000` when `waitSeconds >= 60` else `0`.
Tie-breakers: higher score, emergency presence, longer wait, fixed direction order (`NORTH,SOUTH,EAST,WEST`).

## Emergency preemption
- Emergency arrival is handled as highest-priority scheduling input.
- Preemption uses safe transition path (no YELLOW/ALL_RED bypass).
- Scheduler emits transition intent/decision; actual physical state requires controller confirmation where applicable.

## Manual override policy
- Operators submit intents only (`MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC`), never raw signal states.
- Requests validated (junction, direction, operator/reason, duration min/max) and idempotent by `request_id`.
- Per-junction lock prevents conflicting concurrent manual actions.
- Manual override has persisted expiry deadline; expiry deactivates override and returns mode to AUTO (no silent restore).
- Manual commands rejected when controller status is OFFLINE/DEGRADED/UNKNOWN.

## Controller acknowledgement & desired vs actual
- `desired_state` = requested state.
- `actual_state` = last controller-confirmed state.
- ACK (matching pending command) confirms actual state.
- NACK/OFFLINE/TIMEOUT preserve last confirmed actual state and mark DEGRADED/OFFLINE.
- Late/unknown/duplicate/stale ACKs are ignored or rejected safely.

## Degraded / fail-safe behavior
- Controller `UNKNOWN/OFFLINE/DEGRADED` blocks unsafe manual/scheduling paths where guarded.
- Restart does not assume healthy controller or physical signal state; startup recovery marks unconfirmed junctions `DEGRADED`.
- Pending commands are recovered at startup: already-expired commands are finalised as `TIMED_OUT`, future-deadline commands have their timeout re-armed. No command is re-dispatched and no silent physical auto-heal occurs.
- `SignalTransitionWorker` is started by the production entry point and advances only ACK-confirmed timed phases after their deadline while the controller is `ONLINE`.

## Known limitations
- Controller command issuance/ACK lifecycle covers telemetry/scheduler, emergency, manual GREEN, timed progression, and startup recovery; no real PLC/hardware reconciliation or certification.
- Manual expiry runs in a background worker started by the production lifecycle; it changes mode/intent only and does not command physical signal changes.