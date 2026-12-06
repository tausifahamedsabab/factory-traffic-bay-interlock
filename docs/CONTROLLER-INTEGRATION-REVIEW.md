# Controller Integration Review

## Scope
Audit of controller-command integration across telemetry/scheduler/operator/expiry/restart paths (Milestone 11 follow-up).

## Path-by-path audit

| Path | Desired intent | State-machine validation | Controller command dispatched | ACK required before actual | NACK/timeout/OFFLINE/UNKNOWN handling | Audit recorded | Result |
|---|---|---|---|---|---|---|---|
| Telemetry ARRIVED/CLEARED -> scheduler (AUTO, stable GREEN, controller ONLINE) | Yes (scheduler selects direction) | Yes (`requestSignalPhaseChange` GREEN->YELLOW) | Yes (`issuePhaseCommandUnlocked` YELLOW) | Yes (actual unchanged until ACK) | OFFLINE/UNKNOWN/DEGRADED blocks scheduling; command failures preserve actual | Yes (`SIGNAL_TRANSITION_REQUESTED`, controller command/audit) | Fixed |
| Emergency arrival preemption (AUTO) | Yes | Yes (GREEN->YELLOW only; no skip) | Yes (YELLOW command) | Yes | OFFLINE/UNKNOWN blocks preemption execution (records blocked event); pending command retargets only | Yes (`EMERGENCY_PREEMPTION_REQUESTED/RETARGETED/BLOCKED`) | Fixed |
| Timed transition advance YELLOW->ALL_RED (after ACKed YELLOW deadline) | Yes | Yes (`requestSignalPhaseChange`) | Yes (ALL_RED command) | Yes | No dispatch if controller not ONLINE / pending command / not due | Yes | Fixed |
| Timed transition advance ALL_RED->GREEN (after ACKed ALL_RED deadline) | Yes | Yes | Yes (GREEN command with requested direction) | Yes; GREEN granted in scheduler state only on ACK | No dispatch if unsafe/not due | Yes (`SCHEDULER_GREEN_GRANTED` on ACK) | Fixed |
| Manual GREEN request | Yes (operator intent) | Yes (GREEN->YELLOW via state machine) | Yes when controller service wired (YELLOW command) | Yes in controller-integrated mode | Rejects when controller OFFLINE/DEGRADED/UNKNOWN; pending/transition blocks; no raw signal mutation | Yes (`OPERATOR_MANUAL_GREEN_REQUESTED`, command audit) | Fixed |
| Return-to-automatic | Mode/scheduler intent only (no physical signal change) | N/A (no signal mutation) | No signal command (by design) | N/A | Rejects unsafe controller states for operator action | Yes | Acceptable |
| Manual expiry worker | Mode/scheduler intent only; no signal mutation | Existing safe workflow | No signal command (does not force signal change) | N/A | Defers when transitioning/pending; blocks unsafe controller states; fail-safe retained | Yes (expiry/deferred/blocked events) | Acceptable |
| Junction creation/initialization | Initial persisted state | Domain validation | No (no movement commanded) | N/A | N/A | Yes | Acceptable |
| Controller ACK | N/A | Command/phase match validation | N/A | ACK updates actual only for matching pending command | Late/duplicate/unknown/mismatch rejected; timeout/NACK/OFFLINE preserve actual | Yes | Pass |
| Controller timeout | N/A | N/A | No | Actual preserved | Marks TIMED_OUT + DEGRADED | Yes | Pass |
| Backend restart recovery | N/A | Existing transition/state records preserved | No automatic physical-state assumption; no re-dispatch | Actual preserved | Startup recovery marks unconfirmed junctions DEGRADED and either finalises expired `PENDING` commands or re-arms their remaining timeout; manual-expiry worker starts after recovery | Yes (`RECOVERY_*`, `CONTROLLER_COMMAND_RECOVERY_*`) | Pass (with limitation) |

## Before/after
- **Before:** scheduler mutated `actual_state` directly (no controller command/ACK) for preemption and normal transitions; manual GREEN mutated state directly.
- **After:** scheduler/operator issue controller commands through `ControllerService` (desired-state persisted, command sent, actual confirmed only on ACK). Timed progression is ACK-driven + deadline-driven via `SignalTransitionWorker`.

## Remaining limitations
- Simulated controller adapter returns `SENT` (no automatic ACK). Real ACK must be posted to `/api/controller/ack`; without ACK, progression remains fail-safe (actual unchanged).
- Startup recovery does not issue an automatic physical reconciliation command (safe by design; avoids assuming hardware state). A junction remains `DEGRADED` until a valid ACK or explicit operator/emergency reconciliation path confirms state.
- Return-to-automatic/manual-expiry do not command physical signal changes; they change mode/intent only.
- No authN/authZ/rate limiting.
