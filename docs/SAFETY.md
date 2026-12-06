
## Controller command integration (safety note)
- Scheduler and manual GREEN paths dispatch controller commands (desired-state only) when wired; actual state is confirmed only by valid ACK.
- Timed transitions are advanced only after confirmed timed-phase deadline; next command is dispatched, not assumed.
- NACK/timeout/OFFLINE/DEGRADED/UNKNOWN: actual state preserved, no conflicting GREEN granted, scheduler auto-actions suspended.
- Emergency preemption uses same safe sequence (GREEN->YELLOW->ALL_RED->GREEN) and controller command/ACK lifecycle.
