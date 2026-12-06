# Testing & Reliability (Milestone 9)

## Test architecture
- **Unit/domain tests**: state machine, safety invariants, scheduler scoring/tie-breaks (`apps/api/src/domain/**/**/*.test.ts`).
- **Service/integration-style tests**: telemetry, scheduler, operator control, controller command lifecycle, recovery (`apps/api/src/application/services/*.test.ts`), plus production startup lifecycle (`apps/api/src/startup.integration.test.ts`).
- **Realtime tests**: event bus + SSE HTTP stream behavior (`apps/api/src/realtime/*.test.ts`).
- **Reliability suite**: safety invariants, concurrency stress, multi-junction isolation (`apps/api/src/reliability/*.test.ts`).
- **Frontend**: Vitest unit tests (`apps/web/src/lib/*.test.ts` - SSE client reliability + dashboard helpers; 17 tests passing at commit `74f7a5c`), TypeScript typecheck, and production build. No Playwright E2E harness is configured (browser verification was performed manually via Playwright during QA sessions; see limitations below).

## Commands
```bash
# from repo root
npm run typecheck -w apps/api
npm run build -w apps/api
npm run test -w apps/api

npm run typecheck -w apps/web
npm run test -w apps/web
npm run build -w apps/web

# repeatable stress runner (requires running API)
npm run dev:api
npm run stress:telemetry -w apps/api -- --base http://localhost:4000 --junction j-stress --count 100 --mode arrivals
npm run stress:telemetry -w apps/api -- --base http://localhost:4000 --junction j-stress --count 100 --mode mixed
```

**Current verified results at commit `74f7a5c`:** API 121 tests passing (`npm run test -w apps/api`), web 17 tests passing (`npm run test -w apps/web`) - 138 total. Test counts cited in earlier milestone review documents (e.g. API 109 / web 10) are historical snapshots and are superseded by these figures.

## Safety invariant checklist (covered by tests)
- Conflicting greens rejected (assessment pairs NORTH+SOUTH and EAST+WEST) - domain invariant + service-level tests (`safety-invariants.test.ts`, `assessment-conflict-rules.test.ts`) covering manual/signal-change, emergency, concurrent, ACK, clearance, and multi-junction isolation paths.
- GREEN change requires `GREEN -> YELLOW -> ALL_RED -> GREEN` — state machine/invariant tests.
- YELLOW/ALL_RED deadlines respected (5s/2s) — state machine tests.
- Duplicate telemetry does not double-apply queue — telemetry + concurrency tests.
- Stale/invalid sequence rejected; no queue mutation — telemetry/safety suite.
- Queue counts never negative on invalid clears/concurrent clears — concurrency stress.
- Actual state changes only on valid controller ACK; NACK/OFFLINE/TIMEOUT preserve actual — controller tests.
- Late/duplicate ACK after timeout ignored (no double finalize) — controller tests.
- Controller uncertainty blocks unsafe scheduling/emergency execution — scheduler/controller recovery tests.
- Junction isolation (queues/mode/controller/audit) — multi-junction isolation tests.

## Concurrency scenarios executed (automated)
- 100 concurrent unique `VEHICLE_ARRIVED` events (same junction) — final count correct (100).
- 20 concurrent duplicate event IDs — 1 accepted, 19 duplicates, queue count 1.
- 20 concurrent clears for same queued vehicle — 1 success, 19 rejected, queue never negative.
- Mixed emergency/truck/forklift/employee concurrent arrivals — scheduler selects emergency direction.

## Controller failure/race scenarios executed
- ACK success updates actual only on ACK.
- NACK preserves actual, marks DEGRADED.
- OFFLINE preserves actual, marks OFFLINE.
- DELAYED_ACK async processing.
- Timeout marks TIMED_OUT + DEGRADED.
- Late ACK after timeout ignored.
- Unknown command rejected.
- Duplicate ACK ignored.
- Concurrent ACK vs timeout: single terminal outcome (no double finalize).
- Startup recovery: persisted pending commands are finalised as `TIMED_OUT` when already expired, or have their remaining timeout re-armed; actual state is preserved, junction is `DEGRADED`, and no command is re-dispatched.
- Worker lifecycle: `SignalTransitionWorker.start()/stop()` are idempotent; the production entry point starts exactly one polling loop.
- Full cycle through the real startup path: `GREEN -> YELLOW -> ALL_RED -> GREEN` with ACK-only actual-state updates.

## SSE reliability behavior
- SSE headers + initial `system.connected`.
- Telemetry/queue/junction events delivered.
- Junction filter prevents cross-junction leak (tested).
- Unknown `Last-Event-ID` => `system.resync_required` (client must refetch snapshot).
- Bounded in-memory replay buffer; eviction => resync required.
- Subscriber exceptions isolated.

## E2E (Playwright)
- **Not configured/run** in this milestone (Playwright not installed in project). Manual browser smoke recommended.

## Stress test runner
- `apps/api/scripts/stress-telemetry.mjs` sends concurrent telemetry arrivals (and optional mixed clears) against a running API, prints counts/duration/final queue snapshot.
- Uses isolated junction ID; does not target production data.

## Performance measurements (local, not benchmark-grade)
- Environment: Windows development machine (local run during milestone; not a controlled benchmark). Exact hardware/OS load not captured.
- Automated stress (in-process service calls): 100 concurrent arrivals completed in Vitest suite (deterministic, includes test overhead).
- HTTP stress runner: available for manual/local measurement; no fabricated p95/throughput numbers recorded in this milestone.

## Known limitations / unresolved risks
- No Playwright E2E automation.
- Some SSE event types not emitted from every internal scheduler/controller transition path.
- SSE replay buffer is in-memory/bounded (not durable); restart requires resync.
- Controller scheduler integration covers telemetry/scheduler, emergency, manual GREEN, timed progression, and startup recovery; no real PLC/hardware reconciliation.
- Startup recovery intentionally does not auto-reconcile physical controller state; a recovered junction remains `DEGRADED` until a valid ACK or explicit operator/emergency path confirms it.
- HTTP load numbers not formally benchmarked; stress runner provided for repeatable local measurement.