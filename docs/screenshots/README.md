# Screenshot Capture Checklist (Manual)

No screenshots were fabricated. Capture these from the running app (Windows Snipping Tool: Win+Shift+S).

## Prerequisites
1. Start API: `npm run dev:api`
2. Start Web: `npm run dev:web`
3. Open `http://localhost:5173`
4. Create junctions (use UI or API): e.g. `j-1` "North Gate", `j-2` "Warehouse Bay"

## Required captures
- `01-dashboard.png` — Dashboard/overview showing junction cards/list and connection status.
- `02-junction-signals.png` — Junction detail showing desired vs actual state and controller status.
- `03-vehicle-queues.png` — Queues with vehicles (mixed types/priorities) after telemetry events.
- `04-emergency-handling.png` — Emergency vehicle event/priority visible (note: signal change requires controller ACK in simulated mode).
- `05-manual-controls.png` — Manual operator control panel (request/return-to-auto) with result/status.
- `06-controller-status.png` — Controller status/command/ACK area (ONLINE/OFFLINE/DEGRADED/pending as applicable).
- `07-audit-history.png` — Audit/history table showing recent events.
- `08-multiple-junctions.png` — View showing at least 2 junctions managed independently.

## Notes
- Simulated controller returns SENT (no auto-ACK). To progress signal states in demo, post ACKs to `POST /api/controller/ack` (or use UI/controller simulation panel if available). Without ACK, actual state remains unchanged (fail-safe).
- Do not capture secrets/tokens.
