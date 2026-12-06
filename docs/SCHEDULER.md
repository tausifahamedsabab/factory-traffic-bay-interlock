# Traffic Scheduler & Emergency Preemption (Milestone 4)

This document describes the deterministic scheduler implemented in `apps/api` (domain + application layer). The scheduler is independent of Express/HTTP and does not manipulate hardware directly.

## Goals
- Deterministic next-direction selection (same inputs => same decision).
- Priority-aware, but fair (waiting time + starvation protection).
- Emergency preemption without bypassing safety interlocks.
- Safe transitions only through the existing state machine (`GREEN -> YELLOW -> ALL_RED -> GREEN`).

## Inputs (per evaluation)
Provided by application layer (from DB + injected clock):
- Candidate directions: `NORTH`, `SOUTH`, `EAST`, `WEST`
- For each direction: `queueSize`, `highestPriority` (spec scale), `hasEmergency`, `oldestArrivedAt`
- `now` (injected `Date`) for deterministic waiting-time calculation
- Config (defaults shown below)

No random values. No reliance on DB row ordering for the decision (SQL aggregation is used only to collect facts; scoring/ordering is in domain code).

## Priority levels (spec)
| Vehicle type | Priority |
|---|---:|
| EMERGENCY | 4 |
| TRUCK | 3 |
| FORKLIFT | 2 |
| EMPLOYEE_VEHICLE | 1 |

## Scoring formula (deterministic)

For each eligible direction (queueSize > 0):

- `priorityScore = highestPriority * priorityMultiplier`
- `queueBonus = min(queueSize, queueBonusCap) * queueBonusPerVehicle`
- `waitingSeconds = max(0, floor((now - oldestArrivedAtMs) / 1000))`
- `waitingBonus = min(waitingSeconds, maxWaitSecondsCap) * waitingWeight`
- `starvationBonus = (waitingSeconds >= starvationThresholdSeconds) ? starvationBonusValue : 0`
- `totalScore = priorityScore + queueBonus + waitingBonus + starvationBonus`

### Default config
- `priorityMultiplier = 100`
- `queueBonusPerVehicle = 5`
- `queueBonusCap = 10` (max queue bonus = 50)
- `waitingWeight = 1` (per second)
- `maxWaitSecondsCap = 120`
- `starvationThresholdSeconds = 60`
- `starvationBonusValue = 1000`

### Rationale
- Priority dominates normal operation.
- Queue size gives a bounded bonus (prevents huge queues from being ignored).
- Waiting time gives gradual fairness.
- Starvation bonus is a large threshold bonus to prevent indefinite starvation of low-priority directions under normal non-emergency load.

## Emergency preemption rule (safety over starvation)
Emergency safety requirements take precedence over starvation protection:
- If any eligible direction has an emergency vehicle, selection is restricted to emergency candidates (hard preemption tier).
- Among emergency candidates, the same deterministic score/tie-break rules apply.
- This prevents a starving non-emergency direction from overriding an emergency.

## Tie-breaking (deterministic)
When scores are otherwise equal, candidates are ordered by:
1. eligible over non-eligible
2. higher `totalScore`
3. emergency present
4. higher `highestPriority`
5. longer `waitingSeconds`
6. larger `queueSize`
7. fixed direction order: `NORTH`, `SOUTH`, `EAST`, `WEST`

## Direction / conflict handling
- The scheduler evaluates all four directions (`NORTH/SOUTH/EAST/WEST`).
- Safety invariants define the assessment conflicting green pairs: NORTH+SOUTH and EAST+WEST must never be GREEN simultaneously (`CONFLICTING_GREEN_SIGNAL`).
- **Current implementation (safe simplification):** the scheduler selects a single active direction to receive GREEN at a time and stores it in `junction_scheduler_state`. It never activates conflicting greens and never bypasses the state machine. `ControllerService` additionally validates every dispatched directional GREEN (and every ACK that would confirm one) against the currently confirmed green direction.
- Serving two directions simultaneously is not implemented; the single active direction model is retained.

## Emergency preemption lifecycle

1. **Detect**: telemetry event accepted (`VEHICLE_ARRIVED`, `vehicle_type=EMERGENCY`) triggers scheduler with `EMERGENCY_ARRIVED`.
2. **Mark state**: junction scheduler state is set to `emergency_mode=true`, `emergency_direction=<direction>`, `requested_direction=<direction>`; audit `EMERGENCY_PREEMPTION_REQUESTED`.
3. **No direct GREEN switch**: if junction is currently GREEN serving another direction, scheduler requests safe transition via existing state machine (`requestSignalPhaseChange` -> `GREEN -> YELLOW`).
4. **Safe transition sequence**: `GREEN -> YELLOW (5s) -> ALL_RED (2s) -> GREEN` (existing domain timing/deadlines).
5. **Deadline-driven advance**: `advanceAndReschedule(junctionId, now)` checks deadline (injected clock) and advances only when due:
   - YELLOW deadline reached -> request ALL_RED
   - ALL_RED deadline reached -> request GREEN (granted to `requested_direction`)
6. **Grant GREEN**: only after ALL_RED deadline; scheduler records `SCHEDULER_GREEN_GRANTED` and updates active direction.
7. **Audit**: transition requests/advances/completions and emergency events are recorded in audit logs.

No blocking sleeps. No HTTP handler delays. Timing uses persisted deadlines and injected `now`.

## Scheduling triggers
Scheduling is requested after:
- Accepted vehicle arrival (`VEHICLE_ARRIVED`)
- Accepted vehicle clear (`VEHICLE_CLEARED`)
- Accepted emergency arrival (`EMERGENCY_ARRIVED`)
- Transition completion / deadline advance (`advanceAndReschedule`)

Duplicate telemetry events are deduped by Milestone 3 before scheduling is triggered. Duplicate emergency triggers for the same in-flight emergency direction are recorded but do not create duplicate transitions.

## Concurrency strategy
- Per-junction serialized execution via existing `JunctionLock` (`runExclusive(junctionId, ...)`).
- Scheduler service runs scheduling/transition decisions inside the lock.
- Telemetry processing remains atomic in its own SQLite transaction (Milestone 3). Scheduler runs after accepted telemetry (separate step) and uses the lock to avoid races with other scheduler decisions.
- Emergency preemption and normal scheduling requests for the same junction are serialized; in-flight transitions are not duplicated, only retargeted in scheduler state when safe.

## Known assumptions / limitations
- Single active GREEN direction at a time (safe, conservative).
- No background worker/timer in this milestone; deadline advancement is performed by calling `advanceAndReschedule` (deterministic/testable). A future scheduler loop can call it.
- Priority mapping uses the Milestone 4 spec scale for decisions; queue rows may also contain stored priority metadata from telemetry ingestion.
- Controller safety/reconciliation remains governed by existing domain/recovery rules.
- Manual operator commands are not implemented (Milestone 4 scope excludes them).