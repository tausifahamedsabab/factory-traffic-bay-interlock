# Safety & Scheduling

## State machine
Mandatory sequence: `GREEN -> YELLOW -> ALL_RED -> GREEN`.
- Direct `GREEN -> GREEN` is rejected.
- Timed phases carry deadlines: **YELLOW = 5s**, **ALL_RED = 2s**.
- Transition advancement is deadline-based (no blocking sleeps).

## Movement conflict rules (implemented)
Domain invariant blocks cross-axis conflicting greens:
- NORTH conflicts with EAST/WEST
- SOUTH conflicts with EAST/WEST
Same-axis parallel movements (NORTH+SOUTH, EAST+WEST) are allowed by current implementation/tests.

## Vehicle priority / scheduler
Priority weights:
- EMERGENCY = 4
- TRUCK = 3
- FORKLIFT = 2
- EMPLOYEE_VEHICLE = 1

Deterministic score (as implemented): `priorityWeight * 1000 + queueCount + waitMinutes` (+ starvation boost after threshold, default 60s).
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
- Restart does not assume healthy controller or physical signal state.
- Pending commands/timeouts require reconciliation; no silent auto-heal.

## Known limitations
- Not every scheduler transition path is fully wired through controller command issuance/ACK confirmation end-to-end (documented Milestone 5 limitation).
- Expiry processing is deterministic service logic (no background worker).