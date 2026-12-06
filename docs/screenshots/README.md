# Screenshots / GUI Evidence

This folder contains real GUI screenshots captured during manual QA and fix verification (Windows, Snipping Tool / browser capture). Screenshots were not fabricated.

## Actual screenshot files (committed)

### Initial QA captures (`docs/screenshots/qa/`)
- `01-initial-overview.png` — Dashboard overview (desktop) showing junction/connection state during QA.
- `02-system-settings-sse-inconsistency.png` — System Settings view showing the SSE inconsistency observed during QA.
- `03-overview-junction-card.png` — Overview with junction card/state.
- `04-junction-detail.png` — Junction detail view (desired vs actual / controller state context).
- `05-pending-command-timeout.png` — Pending command / timeout state capture.
- `06-audit-history.png` — Audit history view.
- `07-manual-rejected-degraded.png` — Manual control rejected/blocked in degraded-unsafe state.
- `08-mobile-overview.png` — Mobile overview layout.

### Fix-verification captures (`docs/screenshots/qa/`)
- `fix-01-overview-sse-connected.png` — Overview after fix showing SSE connected state.
- `fix-02-settings-sse-truthful.png` — System Settings after fix showing truthful SSE state.
- `fix-03-pending-desired-vs-actual.png` — Pending command with desired vs actual state shown.
- `fix-04-timeout-live-no-refresh.png` — Timeout/live update state without manual refresh.
- `fix-05-manual-disabled-degraded.png` — Manual controls disabled/blocked when degraded.
- `fix-06-empty-state-correct-navigation.png` — Empty-state navigation (correct target).
- `fix-07-empty-state-navigates-to-create-form.png` — Empty-state CTA navigates to create form.
- `fix-08-mobile-overview.png` — Mobile overview after fix.

### Final QA captures (`docs/screenshots/qa/`, prefix `final-`)
Captured 2026-12-07 against the current application at commit `c755746` (1440x900, headless Chrome via Playwright MCP, isolated temp DB). The `01-`/`fix-` captures above are historical (pre-redesign) evidence and are preserved unchanged; the `final-` captures below show the current UI.

- `final-01-dashboard.png` — Current dashboard overview: 3 junctions (Main Gate j-1, Dock Yard j-2, Ack Test j-3), `SSE CONNECTED`, `API Connected`, desired/actual per junction from real API state.
- `final-02-junction-detail.png` — Junction detail (j-1) after a real YELLOW -> ALL_RED -> GREEN controller ACK cycle for NORTH: desired GREEN, actual (confirmed) GREEN, latest command `ACKED`, controller `ONLINE`.
- `final-03-north-south-interlock.png` — NORTH+SOUTH interlock: with NORTH serving confirmed GREEN on j-1, a manual SOUTH request via Operator Controls was accepted only as a YELLOW clearance intent (desired YELLOW, actual GREEN preserved; screenshot moment shows the command then `TIMED_OUT` with actual GREEN unchanged). Simultaneous SOUTH GREEN was never granted.
- `final-04-east-west-interlock.png` — EAST+WEST interlock: with EAST serving confirmed GREEN on j-2, a manual WEST request shows pending `MANUAL_GREEN_REQUEST` (desired YELLOW, actual GREEN, `PENDING CONFIRMATION`). Simultaneous WEST GREEN was never granted.
- `final-05-manual-disabled.png` — Operator Controls on DEGRADED j-1: "Request manual green" and "Return to automatic" both disabled with explicit reason ("Manual actions disabled: Controller is DEGRADED...").
- `final-06-sse-reconnecting.png` — SSE outage: API process stopped, page **not** refreshed; after the stale threshold the UI shows `SSE RECONNECTING (stale data possible)`, stale-data banner with last-event timestamp, last-known junction data still visible, and a distinct API failure indication (502 / API Degraded).
- `final-07-sse-reconnected.png` — SSE recovery: API restarted on the same temp DB; UI auto-reconnected without page refresh (`SSE CONNECTED`, `API Connected`, stale banner cleared).
- `final-08-ack-rejection-audit.png` — Audit History (filtered) showing a genuine `CONTROLLER_ACK_MISMATCH` rejection on j-3: ACK reported GREEN vs requested YELLOW was rejected, actual state preserved. **Partial coverage:** this evidences ACK rejection + audit generally; the specific conflicting-GREEN ACK path (NORTH+SOUTH) cannot be constructed via REST/UI (no endpoint accepts a directional signal map) and is verified by automated tests (`apps/api/src/reliability/assessment-conflict-rules.test.ts`), not by this screenshot. Status for browser-level conflicting-GREEN ACK reproduction: **NOT VERIFIED**.

Conditions for the `final-` set: API on port 4010 and web on port 5175 (Vite proxy to 4010), isolated temporary DB (discarded after the session; no user database touched), junctions created via the real API, controller progression only via real `POST /api/controller/ack` responses whose reported phase matched the pending command. Captures were taken with the browser console observed; network errors shown during the intentional API-stop window (`final-06`) are the expected failed `/api` requests behind the 502 banner, not application crashes. Manual browser verification only - no automated E2E spec was added.

## Evidence notes
- File names/descriptions above are based on captured QA/fix evidence and the recorded GUI QA report (`docs/GUI-QA-REPORT.md`).
- The screenshot PNG files were checked in this workspace as valid non-empty PNG images (dimensions/sizes inspected). Pixel-level visual re-authentication of every image was not performed in this terminal audit.
- Simulated controller returns SENT (no auto-ACK). To progress signal states in demo, post ACKs to `POST /api/controller/ack` (or use UI controller simulation). Without ACK, actual state remains unchanged (fail-safe).
- Do not capture secrets/tokens in future screenshots.

## Optional capture checklist (if refreshing screenshots)
If you recapture screenshots, use Windows Snipping Tool (`Win+Shift+S`) and save with descriptive names under `docs/screenshots/qa/`.

Suggested coverage:
- Dashboard overview showing junction cards and connection status.
- Junction detail showing desired vs actual state and controller status.
- Queue/telemetry view with mixed vehicle types.
- Emergency/preemption evidence (note: simulated signal progression requires ACK).
- Manual controls (enabled/disabled as appropriate) and result/status.
- Controller status/command/ACK area (ONLINE/OFFLINE/DEGRADED/pending).
- Audit history table.
- Multiple junctions visible/managed independently.
- Mobile layout.
