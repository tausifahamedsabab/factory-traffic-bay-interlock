# Architecture

## High-level architecture
```mermaid
flowchart TB
  subgraph Frontend[apps/web - React/Vite]
    UI[Operator Dashboard]
    APIClient[Typed REST Client]
    SSEClient[Shared SSE Client]
  end

  subgraph Backend[apps/api - Express/TypeScript]
    Routes[Routes + Zod Validation]
    Services[Application Services]
    Domain[Domain Engine\nState Machine / Safety / Scheduler]
    Repos[Repositories]
    DB[(SQLite)]
    Adapter[Controller Adapter\nSimulated]
    Bus[Realtime Event Bus]
    SSE[SSE Stream Route]
    Audit[Audit Logs]
  end

  UI --> APIClient --> Routes
  Routes --> Services
  Services --> Domain
  Services --> Repos --> DB
  Services --> Adapter
  Services --> Audit --> DB
  Services --> Bus --> SSE
  SSEClient <-->|/api/events/stream| SSE
  APIClient -->|REST| Routes
```

## Component responsibilities
- **Frontend (`apps/web`)**: operator UI, REST commands/queries, SSE subscription, connection/status rendering. No domain safety decisions.
- **Routes**: HTTP boundary, Zod validation, error mapping.
- **Application services**: orchestration (telemetry ingestion, scheduling, controller lifecycle, operator commands, expiry/recovery helpers).
- **Domain**: pure safety/state/scheduling rules.
- **Repositories**: parameterized SQLite persistence.
- **Controller adapter**: simulated PLC boundary (`sendCommand/getStatus`); no real hardware.
- **Event bus/SSE**: in-memory pub/sub for real-time UI updates.

## Desired vs actual state
- **Desired state**: what system/operator/scheduler requested (`junctions.desired_state`).
- **Actual state**: last controller-confirmed state (`junctions.actual_state`).
- Transitions/commands may update desired/pending state; **actual changes only on valid controller ACK confirmation**.

## Per-junction concurrency strategy
- `JunctionLock` serializes critical per-junction operations.
- SQLite transaction protects telemetry+queue+sequence+audit atomicity.
- Dedupe/idempotency: telemetry `event_id` UNIQUE; operator `request_id` UNIQUE.
- Junction-scoped tables/queries and SSE `junction_id` filtering prevent cross-junction leakage.

## Data flows
### Normal traffic
```mermaid
sequenceDiagram
  participant UI
  participant API
  participant Svc as Telemetry/Scheduler
  participant DB
  participant SSE
  UI->>API: POST /api/telemetry/events
  API->>Svc: validate + processEvent (transaction)
  Svc->>DB: insert event/queue/sequence/audit
  Svc-->>API: accepted/duplicate
  API->>SSE: publish telemetry.received + queue.updated (+scheduler decision)
  SSE-->>UI: event
  UI->>API: GET junction snapshot (refresh)
```

### Emergency preemption
```mermaid
sequenceDiagram
  participant UI
  participant API
  participant Svc as Telemetry+Scheduler
  participant DB
  UI->>API: EMERGENCY VEHICLE_ARRIVED
  API->>Svc: process telemetry (atomic)
  Svc->>DB: persist queue/event/audit
  Svc->>Svc: emergency preemption (safe transition request)
  Svc->>DB: persist scheduler/transition intent
  API-->>UI: accepted + scheduler result
  Note over Svc,UI: No YELLOW/ALL_RED bypass; actual confirmation requires controller ACK
```

### Manual override
```mermaid
sequenceDiagram
  participant UI
  participant API
  participant Op as OperatorControlService
  participant DB
  UI->>API: POST /api/junctions/:id/commands (MANUAL_GREEN_REQUEST)
  API->>Op: validate + lock + idempotency
  Op->>DB: persist override/request/mode/audit
  Op-->>API: accepted (intent)
  API-->>UI: result
  Note over Op,UI: No raw signal state accepted; unsafe controller states rejected
```

### Controller failure/recovery
```mermaid
sequenceDiagram
  participant Ctrl as Controller/Simulator
  participant API
  participant Svc as ControllerService
  participant DB
  Ctrl->>API: POST /api/controller/ack (ACK/NACK/OFFLINE/DELAYED_ACK)
  API->>Svc: validate command + lock
  Svc->>DB: update command outcome/audit/junction status
  alt ACK valid
    Svc->>DB: set actual=confirmed, status ONLINE
  else NACK/OFFLINE/TIMEOUT
    Svc->>DB: preserve actual, mark DEGRADED/OFFLINE
  end
  API-->>Ctrl: result
``` 

### Startup recovery and worker lifecycle
```mermaid
sequenceDiagram
  participant Node as server.ts
  participant Startup as startup.ts
  participant Rec as RecoveryService
  participant Ctrl as ControllerService
  participant DB
  participant W as ManualExpiryWorker / SignalTransitionWorker
  Node->>Startup: startRuntime(lifecycle)
  Startup->>Rec: recoverAll(now)
  Rec->>DB: inspect junctions; mark ONLINE/UNKNOWN/interrupted DEGRADED
  Rec->>Ctrl: recoverPendingCommands(now)
  Ctrl->>DB: expire overdue commands OR re-arm remaining timeout
  Note over Ctrl,DB: Never re-dispatch; never update actual without ACK
  Startup->>W: start() (idempotent, exactly one interval each)
  Node->>Node: app.listen(...)
```

Startup order is deliberate: recovery completes before either background worker starts, so an unconfirmed timed phase cannot be advanced and a recovered command cannot be raced by manual-override expiry. `ManualExpiryWorker.start()` and `SignalTransitionWorker.start()` are idempotent; `stopRuntime()` clears both intervals on graceful shutdown.

## Notes
- SSE is not a durable event store.
- Physical controller state after restart is unknown until reconciliation. Startup recovery is fail-safe: it preserves actual state, marks junctions `DEGRADED`, and finalises or re-arms pending command timeouts. It does not issue a reconciliation command or assume the controller is `ONLINE`.
- The `SignalTransitionWorker` is started by the production entry point (`server.ts` via `startup.ts`), not only in tests; it polls confirmed timed phases and dispatches the next command after the deadline while the controller is `ONLINE`.