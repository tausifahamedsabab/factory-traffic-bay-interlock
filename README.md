# Factory Traffic & Bay Interlock System

## Project Overview
The Factory Traffic & Bay Interlock System is a Node.js/TypeScript monorepo that models safe coordination of vehicle movement across factory junctions/bays. It handles vehicle telemetry ingestion, priority-aware scheduling, emergency preemption, manual operator control, controller command/acknowledgement simulation, audit logging, SQLite persistence, and a React operator dashboard with real-time SSE updates.

This repository is an **assessment implementation with a simulated controller adapter** (not a certified production PLC safety system). It demonstrates safety-oriented backend domain logic, concurrency controls, and operational visibility.

## Key Features
- Framework-independent domain engine (state machine, safety invariants, scheduler) in `apps/api/src/domain`.
- Safe signal transition enforcement: `GREEN -> YELLOW -> ALL_RED -> GREEN` (5s yellow, 2s all-red deadlines).
- SQLite persistence (`better-sqlite3`) with migrations/schema init, audit logs, queue/sequence state, controller commands, operator requests/overrides.
- Telemetry ingestion with validation, idempotent dedupe (`event_id`), per-vehicle/per-junction sequence checks, and atomic queue mutation.
- Priority scheduler (EMERGENCY > TRUCK > FORKLIFT > EMPLOYEE_VEHICLE) with starvation protection and deterministic tie-breaking.
- Controller simulation + fault tolerance: desired vs actual state, ACK/NACK/OFFLINE/DELAYED_ACK, timeout/degraded handling.
- Manual operator commands (intent-only) and junction management APIs.
- Real-time dashboard updates via SSE (`/api/events/stream`) plus REST fallback refresh.
- React/Vite dashboard for junction status, queues, telemetry simulation, operator controls, controller simulation, and audit history.

## Screenshots / Demo
Real GUI screenshots are included under [`docs/screenshots/qa/`](docs/screenshots/qa/) (QA and fix-verification captures). See [`docs/screenshots/README.md`](docs/screenshots/README.md) for the screenshot index and capture notes.

To reproduce locally:
1. Start API and web (`npm run dev`).
2. Open `http://localhost:5173`.
3. Review Overview, Junction Detail (desired vs actual), Telemetry, Operator Controls, and Audit History.

## Technology Stack
- **Backend:** Node.js, Express 5, TypeScript (ESM, strict), Zod, better-sqlite3, Vitest
- **Frontend:** React 19, Vite 8, TypeScript, Tailwind CSS 4, Lucide icons (Recharts/TanStack Table/Motion installed)
- **Realtime:** Server-Sent Events (SSE)
- **Storage:** SQLite (file-based)

## System Architecture
```mermaid
flowchart LR
  UI[React Dashboard\napps/web] -->|REST commands/queries| API[Express API\napps/api]
  UI <-->|SSE stream| SSE[/GET /api/events/stream/]
  API --> APP[App/Routes/Validation]
  APP --> SVC[Application Services\nTelemetry/Scheduler/Controller/Operator]
  SVC --> DOMAIN[Domain Engine\nState Machine + Safety + Scheduler]
  SVC --> REPO[Repositories]
  REPO --> DB[(SQLite)]
  SVC --> CTRL[Controller Adapter\nSimulated]
  SVC --> BUS[Realtime Event Bus]
  BUS --> SSE
  SVC --> AUDIT[Audit Logs]
  AUDIT --> DB
```

## Architecture & Concurrency Strategy
- **Separation of concerns:** routes validate/translate HTTP; services orchestrate use cases; domain enforces safety/state rules; repositories handle SQL; infrastructure owns DB/controller/SSE wiring.
- **Framework-independent domain:** domain modules do not import Express. Controller is abstracted behind `ControllerAdapter`.
- **Per-junction serialization:** `JunctionLock` serializes critical per-junction operations (scheduler transitions, operator commands, controller ack/timeout handling) to avoid races.
- **Atomic DB mutations:** telemetry event + queue + sequence + audit are applied in a SQLite transaction; dedupe uses UNIQUE `event_id` + transaction-safe handling.
- **Idempotency:** telemetry dedupe by `event_id`; operator commands dedupe by `request_id`.
- **Realtime:** in-memory event bus (bounded buffer) publishes after successful mutations; SSE fans out to clients. SSE is not durable.
- **Multi-junction isolation:** junction-scoped records/locks/state; SSE supports `junction_id` filter.

## Scheduling & State Machine
- **State machine:** `GREEN -> YELLOW -> ALL_RED -> GREEN` only. No direct `GREEN -> GREEN`. YELLOW=5s, ALL_RED=2s deadlines.
- **Scheduler (deterministic):** for each direction, `priorityScore = highestPriority * 100`, `queueBonus = min(queueSize, 10) * 5` (capped queue bonus), `waitingBonus = min(waitSeconds, 120) * 1` (capped waiting bonus), and `starvationBonus = 1000` when `waitSeconds >= 60` else `0`; `score = priorityScore + queueBonus + waitingBonus + starvationBonus` (verified against `scoreDirection` in `apps/api/src/domain/scheduler/traffic-scheduler.ts`). Priorities: `EMERGENCY=4, TRUCK=3, FORKLIFT=2, EMPLOYEE_VEHICLE=1`. Tie-break: higher score, then EMERGENCY presence, then longer wait, then fixed direction order (`NORTH,SOUTH,EAST,WEST`).
- **Emergency preemption:** emergency arrivals mark emergency intent and preempt via safe transition sequence; no transition skipping.
- **Manual control:** operator sends intent (`MANUAL_GREEN_REQUEST` / `RETURN_TO_AUTOMATIC`), never raw signal states.
- **Actual confirmation:** desired state may change before physical confirmation; actual state is confirmed only via valid controller ACK path.

## Safety Invariants
- Assessment conflict pairs are blocked by the backend domain invariant: **NORTH + SOUTH** and **EAST + WEST** must never be GREEN simultaneously (`CONFLICTING_GREEN_SIGNAL`).
- Enforcement is in the backend domain/service layer, not the frontend: `assertNoConflictingGreenSignals` validates directional signal maps, and `ControllerService` re-validates every directional GREEN at command generation and again before a controller ACK can confirm actual state. A conflicting proposal is rejected before anything is persisted; an unsafe ACK is finalised as rejected (controller `DEGRADED`, audit `CONTROLLER_ACK_REJECTED`) with the last confirmed actual state preserved. NACK/OFFLINE/timeout/stale ACKs likewise never update actual state.
- Architectural assumption: the persisted model stores one junction phase (`GREEN/YELLOW/ALL_RED`) plus a single scheduler active direction, so simultaneous directional greens cannot be represented as actual state. Switching direction always clears the previous green through the mandatory `GREEN -> YELLOW (5s) -> ALL_RED (2s) -> GREEN` sequence; the directional invariant is defence-in-depth for any caller proposing a multi-direction signal map.
- No transition skipping; timed phases require deadlines.
- Queue counts cannot go negative (invalid clears rejected).
- Duplicate/stale telemetry does not corrupt state.
- Stale/unknown/late controller ACKs do not override confirmed state.
- Unsafe/unknown/offline controller states block unsafe manual actions and scheduler execution paths where guarded.
- Junction state changes are junction-scoped.

## Controller Simulation & Fault Tolerance
- `ControllerAdapter` + `SimulatedControllerAdapter` (deterministic, no hardware).
- Controller command lifecycle persisted (`controller_commands`) with statuses/outcomes/timestamps.
- Supports `ACK`, `NACK`, `OFFLINE`, `DELAYED_ACK` (endpoint) and timeout handling.
- NACK/OFFLINE/TIMEOUT preserve last confirmed actual state and mark degraded/offline as appropriate.
- Duplicate/late ACKs are safely ignored; ACK-vs-timeout race is serialized per junction.

## Crash Recovery Protocol
- **Restored from SQLite:** junctions, queues, telemetry events, sequence state, audit logs, scheduler state, controller commands, operator requests/manual overrides.
- **On restart:** backend reconstructs services from DB, runs startup recovery, then starts the background workers exactly once; SSE connections are dropped and clients must reconnect/resync.
- **Pending transitions/commands:** startup recovery inspects persisted controller commands. Already-expired commands are finalised as `TIMED_OUT`; future-deadline commands have their timeout re-armed for the remaining time. Commands are never automatically re-dispatched, and actual state is never updated without a valid ACK.
- **Controller state after restart/failure:** do not assume physical signal state. Startup recovery marks junctions `DEGRADED` until a valid controller ACK or an explicit reconciliation path confirms state; they are never marked `ONLINE` just because the process restarted.
- **Manual override expiry:** expiry deadline is persisted; in-process ManualExpiryWorker runs on startup (restart recovery) and polls periodically (MANUAL_EXPIRY_POLL_MS, default 5000ms). Unsafe controller states block automatic return-to-AUTO and remain fail-safe.
- **SSE:** not durable; on missed/evicted events client receives `system.resync_required` and refetches authoritative REST snapshots.

## API Documentation
See [`docs/API.md`](docs/API.md) for endpoint details (health, telemetry, junctions, queues, operator commands, controller ACK/status, history, SSE stream).

## Installation & Local Development
### Prerequisites
- Windows PowerShell (commands below verified for PowerShell)
- Node.js (project currently runs with Node v24.x in this environment) and npm
- No Docker/Redis/PostgreSQL required

### Setup (PowerShell)
```powershell
git clone https://github.com/tausifahamedsabab/factory-traffic-bay-interlock.git
cd factory-traffic-bay-interlock
npm install
Copy-Item .env.example .env
```

### Run (two terminals recommended)
Terminal 1 (API):
```powershell
npm run dev:api
```
Terminal 2 (Web):
```powershell
npm run dev:web
```

Or run both together:
```powershell
npm run dev
```

- API: `http://localhost:4000` (health: `/api/health`)
- Web: `http://localhost:5173` (Vite proxies `/api` to `http://localhost:4000` in dev)

### Build / Typecheck
```powershell
npm run typecheck
npm run build
```

## Environment Variables
See [`.env.example`](.env.example).

Backend (`apps/api`):
- `NODE_ENV` (`development|test|production`, default `development`)
- `PORT` (default `4000`)
- `CORS_ORIGIN` (default `http://localhost:5173`; comma-separated exact origins allowed in production, e.g. `https://factory-traffic-bay-interlock.vercel.app` — Vercel preview origins for this project/account are allowed automatically, no wildcard)
- `DB_PATH` (default `./data/factory-traffic.db`)
- `MANUAL_EXPIRY_POLL_MS` (default `5000`, minimum `250`; manual-override expiry worker poll interval)

Frontend (`apps/web`, optional):
- `VITE_API_BASE_URL` (default `/api`)
- `VITE_API_PROXY_TARGET` (Vite dev proxy target, default `http://localhost:4000`)

## Testing & Stress Testing
The dashboard includes a one-click **Concurrent Stress Test** (Operator Controls) that fires 4-5 rapid real backend requests (truck arrival, emergency arrival, manual override intent, forklift arrival, clearance) and displays per-request results. This exercises real API concurrency/validation behavior (not a frontend animation).
```powershell
npm run typecheck -w apps/api
npm run build -w apps/api
npm run test -w apps/api

npm run typecheck -w apps/web
npm run test -w apps/web
npm run build -w apps/web

# Stress runner (API must be running)
npm run stress:telemetry -w apps/api -- --base http://localhost:4000 --junction j-stress --count 100 --mode arrivals
```

See [`docs/TESTING-AND-RELIABILITY.md`](docs/TESTING-AND-RELIABILITY.md) for coverage and limitations.

## Assumptions / Questions / Requirement Issues
- **Controller is simulated** (no real PLC/hardware integration). Physical state cannot be known after restart without controller reconciliation.
- **Signal model:** implementation uses junction phase state (`GREEN/YELLOW/ALL_RED`) plus a single scheduler active/requested direction (no independent per-direction signal columns are persisted). The assessment conflict pairs (NORTH+SOUTH, EAST+WEST never simultaneously GREEN) are enforced in the domain/service layer as described under Safety Invariants; dashboard per-direction lamps reflect the single junction phase rather than independent directional signals.
- **Emergency mode visibility:** scheduler emergency state is internal; dashboard shows mode/desired/actual/controller/queues and SSE-driven refreshes.
- **Manual expiry enforcement:** expiry deadlines are persisted; `ManualExpiryWorker` runs once on startup and polls periodically (`MANUAL_EXPIRY_POLL_MS`, default 5000ms). Unsafe controller states block automatic return-to-AUTO and remain fail-safe.
- **SSE durability:** best-effort replay from bounded in-memory buffer only; `system.resync_required` triggers snapshot refetch.
- **AuthN/AuthZ:** not implemented. Operator/command endpoints should be protected before real deployment.
- **No Redis/message broker** by design constraint.
- **Graceful shutdown (Windows):** SIGINT/SIGTERM handlers are implemented (`server.ts` calls `stopRuntime()` and closes server/DB), but a Windows process-signal probe using `proc.kill('SIGTERM'/'SIGINT')` did not invoke the handler (process exited by signal). This was recorded as a platform signal-delivery verification limitation, not a confirmed shutdown code defect.

## Implementation Status & Next Steps
**Implemented (with evidence/tests):** domain state machine + safety invariants, SQLite persistence, telemetry ingestion/dedupe/sequence handling, deterministic scheduler + emergency preemption, controller adapter/ACK-NACK-OFFLINE-timeout lifecycle, operator commands + junction management + audit history, React dashboard, SSE realtime updates, concurrency/reliability tests.

**Partial / next steps:**
- Simulated controller adapter requires external ACK posts (POST /api/controller/ack) for progression (no auto-ACK); without ACK, system remains fail-safe.
- Add Playwright E2E automation (currently not configured).
- Add authentication/authorization and audit actor hardening for operator/controller endpoints.
- Add formal load/perf benchmark capture (p95/throughput) in controlled environment.
- Add physical PLC integration/reconciliation workflow for real hardware deployments (out of scope).

## AI/Tool Usage
- **Tools used:** OpenCode (coding agent), Node.js/npm, TypeScript, Vitest, Vite, Git/GitHub.
- **AI assistance:** AI was used to inspect code, implement milestones, write/refactor tests/docs, and run verification commands.
- **Validation:** changes were checked with actual `typecheck`, `build`, and `vitest` runs (reported above/in milestone commits). No fabricated test results, screenshots, or performance numbers.

## License
No license file is currently included. Add a license before external distribution if required.


## Controller integration note
- Scheduler/operator signal transitions are wired to controller command dispatch in production app wiring. Actual signal state is confirmed only by valid controller ACK.
- Simulated adapter returns SENT (no auto-ACK); post ACKs to /api/controller/ack for simulated progression. See docs/CONTROLLER-INTEGRATION-REVIEW.md.
