# Assessment Compliance

Status legend: **PASS** = implemented with evidence; **PARTIAL** = implemented but incomplete/limited; **NOT IMPLEMENTED** = missing.

**Current verified baseline (commit `74f7a5c`):** API 121 tests passing, web 17 tests passing (138 total). Test counts cited in historical milestone reviews are snapshots from their audit dates and are superseded by these figures where they differ.

| Requirement | Implementation location | Verification evidence | Status |
|---|---|---|---|
| Safe signal transitions (`GREEN->YELLOW->ALL_RED->GREEN`, 5s/2s) | `apps/api/src/domain/state-machine/*`, `junction-transition.ts` | `signal-state-machine.test.ts`, `junction.service.test.ts`, reliability suite | PASS |
| Conflicting GREEN prevention | `apps/api/src/domain/safety/safety-invariants.ts` | `safety-invariants.test.ts`, reliability suite | PASS (assessment pairs NORTH+SOUTH / EAST+WEST enforced in domain/service layer) |
| Vehicle priority (Emergency>Truck>Forklift>Employee) | `apps/api/src/application/services/telemetry.service.ts`, `domain/scheduler/traffic-scheduler.ts` | scheduler/telemetry tests | PASS |
| Emergency preemption | `apps/api/src/application/services/junction-scheduler.service.ts` | `junction-scheduler.service.test.ts`, reliability suite | PASS |
| Telemetry validation | `apps/api/src/routes/telemetry.schemas.ts`, `telemetry.routes.ts` | telemetry service tests + API validation | PASS |
| Duplicate event handling | telemetry service + UNIQUE `event_id` + transaction | `telemetry.service.test.ts`, concurrency stress test | PASS |
| Out-of-order sequence handling | `vehicle_sequence_state`, telemetry service | `telemetry.service.test.ts` | PASS (stale rejected; gaps accepted+flagged) |
| Scheduler + starvation protection | `domain/scheduler/traffic-scheduler.ts`, scheduler service | `traffic-scheduler.test.ts`, scheduler tests | PASS |
| Manual commands (intent-only) | `routes/junctions.routes.ts`, `operator-control.service.ts` | `operator-control.service.test.ts` | PASS |
| Controller ACK/NACK/OFFLINE/TIMEOUT | `controller.service.ts`, `controller.routes.ts`, `controller-command.repository.ts` | `controller.service.test.ts`, `controller.recovery.test.ts` | PASS |
| Desired vs actual state separation | junction schema/service/controller logic | controller tests, startup integration test, UI displays both | PASS |
| Persistence and crash recovery | SQLite schema/repos; `RecoveryService.recoverAll()` wired via `startup.ts`/`server.ts`; pending command expire/re-arm | `startup.integration.test.ts`, `controller.recovery.test.ts`, `junction.service.test.ts`; runtime restart verification | PARTIAL (automatic junction inspection + pending-command timeout recovery; no automatic physical PLC reconciliation) |
| Audit history | `audit_logs` table, audit repo/routes | API/history query tests/manual code inspection | PASS |
| Dynamic junction creation | `POST /api/junctions`, `GET /api/junctions` | operator/service tests + manual API | PASS |
| Multi-junction isolation | per-junction lock/state/queries, SSE filter | `multi-junction-isolation.test.ts`, SSE filter test | PASS |
| Operator dashboard | `apps/web/src/App.tsx` | web typecheck/build; Playwright smoke test against a running API (dashboard rendered, REST/SSE calls returned 200, no console errors) | PASS (code/build + browser smoke verified) |
| Real-time updates (SSE) | `apps/api/src/realtime/*`, web `sse.ts` | SSE/bus tests, web build | PASS (in-memory/best-effort, not durable) |
| Concurrent stress testing | `apps/api/src/reliability/*`, `scripts/stress-telemetry.mjs` | `npm run test -w apps/api` (121 tests at commit `74f7a5c`; historical milestone snapshot was 18 files/109 tests), stress runner provided | PARTIAL (automated stress + runner; no formal p95 benchmark) |

## Notes
- No requirement was marked PASS without code location and test/verification evidence.
- Startup recovery is now wired into the production entry point: `server.ts` -> `startup.ts` -> `RecoveryService.recoverAll()`, then idempotent worker starts. Already-expired pending commands are finalised as `TIMED_OUT`; future-deadline commands have their remaining timeout re-armed. Commands are never re-dispatched and `actual_state` is never updated without a valid ACK.
- Main gaps: no automatic physical PLC/controller reconciliation after restart (intentional fail-safe), no real hardware validation/certification, formal perf benchmark, authN/authZ.