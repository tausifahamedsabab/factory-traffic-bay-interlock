# GUI QA Report — Factory Traffic & Bay Interlock

**Date:** 2026-12-06 (local audit)  
**Auditor:** OpenCode (Playwright MCP browser tools)  
**Frontend:** http://localhost:5173 (Vite dev)  
**Backend:** http://localhost:4000 (Express API, local DB)  
**Scope:** Browser-driven GUI audit (no source code changes made)

## Executive Summary
- **Overall QA verdict:** **NOT READY FOR SUBMISSION (GUI evidence incomplete / defects found)**.
- **Pages/areas inspected:** Overview, Junctions (detail), Operator Controls, Telemetry, Audit History, System Settings.
- **Total tests executed:** 28
- **PASS:** 18
- **FAIL:** 6
- **NOT TESTED:** 4
- **Total reproducible bugs:** 6

### Notes
- Backend/frontend were not running at audit start despite task note; I started them using documented commands (`npm run dev:api`, `npm run dev:web`) without modifying source code.
- No source code was changed. No temporary DB/data files were committed. Unrelated untracked files were preserved (`apps/web/components.json`, `apps/web/src/components/*`, `apps/web/src/lib/utils.ts`, `opencode.json`).

## Environment / Evidence
- Playwright navigation/snapshots/screenshots used.
- QA screenshots saved under `docs/screenshots/qa/`.
- Console/network captured via Playwright.

## Bug Register

### BUG-001 — SSE status/copy is contradictory and misleading
- **Severity:** High
- **Category:** Realtime / UX / Observability
- **Page/component:** Header + System Settings (`System Settings` panel)
- **Reproduction steps:**
  1. Open `http://localhost:5173`.
  2. Observe header status pill shows `SSE CONNECTED`.
  3. Open `System Settings`.
  4. Observe "SSE: Not implemented in this milestone (polling used)."
- **Expected result:** UI should consistently and truthfully report realtime transport status (SSE connected/reconnecting/disconnected or polling).
- **Actual result:** Header claims `SSE CONNECTED` while settings says SSE not implemented/polling used.
- **Screenshot/evidence:** `docs/screenshots/qa/01-initial-overview.png`, `docs/screenshots/qa/02-system-settings-sse-inconsistency.png`
- **Console/network evidence:** No `/api/events/stream` resource entry observed via `performance.getEntriesByType('resource')` filter for `events/stream`; network log showed repeated polling-style `GET /api/junctions`, `GET /api/junctions/:id`, `GET /api/controller/junctions/:id/status` requests.
- **Suspected source:** `apps/web/src/App.tsx` (status labels), `apps/web/src/lib/sse.ts` (connection usage), settings copy in `apps/web/src/App.tsx`.
- **Recommended fix:** Show real SSE client state from `RealtimeSseClient`; remove stale "not implemented" copy; ensure actual `/api/events/stream` connection is established and reflected.

### BUG-002 — Controller timeout/degraded state not reflected live in UI (stale until manual refresh)
- **Severity:** High
- **Category:** Realtime / Safety visibility / State sync
- **Page/component:** Junction detail / controller status panel
- **Reproduction steps:**
  1. Create junction `j-1`.
  2. Submit telemetry arrival (TRUCK, NORTH) from Junction detail quick simulation.
  3. Observe pending command (Desired YELLOW, Actual GREEN, Pending command shown).
  4. Wait >5s for controller timeout (no ACK sent).
  5. Observe UI still shows PENDING/ONLINE.
  6. Click `Refresh`.
- **Expected result:** UI should update to DEGRADED/TIMED_OUT state automatically (SSE or polling) without manual refresh; pending command should clear and failure should be visible.
- **Actual result:** UI remained stale (PENDING/ONLINE) after timeout window; after manual Refresh it showed `DEGRADED` and pending cleared.
- **Screenshot/evidence:** `docs/screenshots/qa/05-pending-command-timeout.png` (stale pending view captured during timeout window), post-refresh state observed in snapshot (DEGRADED).
- **Console/network evidence:** Repeated polling requests occurred, but state did not visibly update until manual Refresh action. Audit history later showed `CONTROLLER_TIMEOUT` with `preservedActualState":"GREEN"`.
- **Suspected source:** `apps/web/src/App.tsx` (poll/SSE state reconciliation), `apps/web/src/lib/sse.ts` event handling; backend emits timeout but frontend may not subscribe/refresh on timeout event.
- **Recommended fix:** Ensure timeout/degraded events trigger refetch or state update; verify SSE event names/handlers include timeout/degraded updates; add UI indicator for last command outcome.

### BUG-003 — "Create one in Junctions" points to wrong location
- **Severity:** Medium
- **Category:** UX / Navigation
- **Page/component:** Overview empty state
- **Reproduction steps:**
  1. Open app with no junctions.
  2. Read Overview empty state: "No junctions found. Create one in Junctions."
  3. Open Junctions tab.
- **Expected result:** Junction creation control should be available on Junctions page (or message should point to System Settings).
- **Actual result:** Junctions page shows only "Select a junction." / detail panel; create form is actually under System Settings.
- **Screenshot/evidence:** `docs/screenshots/qa/01-initial-overview.png`, `docs/screenshots/qa/02-system-settings-sse-inconsistency.png`
- **Console/network evidence:** N/A
- **Suspected source:** `apps/web/src/App.tsx` overview empty-state copy / navigation structure.
- **Recommended fix:** Add create-junction action to Junctions page or update copy/link to System Settings.

### BUG-004 — Controller timeout outcome details not surfaced in controller panel
- **Severity:** Medium
- **Category:** Safety visibility / UX
- **Page/component:** Junction detail controller status panel
- **Reproduction steps:**
  1. Trigger command timeout (see BUG-002).
  2. Refresh page state.
  3. Inspect controller panel fields.
- **Expected result:** Last command outcome/status/reason should indicate timeout/NACK/OFFLINE when applicable.
- **Actual result:** Panel shows `DEGRADED` and "No pending command" but `Last outcome`, `Command status`, `Reason` are `—` (timeout details not visible).
- **Screenshot/evidence:** post-refresh snapshot (DEGRADED state) during audit; `docs/screenshots/qa/05-pending-command-timeout.png` (pre-refresh stale state).
- **Console/network evidence:** Audit history confirms `CONTROLLER_TIMEOUT` event recorded.
- **Suspected source:** `apps/web/src/App.tsx` controller panel mapping; API status payload may not include last command outcome.
- **Recommended fix:** Display last command outcome/reason/timestamp from backend (or derive from latest audit/command status endpoint).

### BUG-005 — Excessive repeated polling requests
- **Severity:** Low
- **Category:** Performance / Network
- **Page/component:** Global dashboard polling
- **Reproduction steps:**
  1. Open dashboard and navigate/interact.
  2. Observe network requests.
- **Expected result:** Polling should be bounded/non-duplicative (or replaced by working SSE) with clear interval.
- **Actual result:** Repeated `GET /api/junctions`, `GET /api/junctions/j-1`, `GET /api/controller/junctions/j-1/status` requests observed in short window.
- **Screenshot/evidence:** Network capture (Playwright `browser_network_requests`).
- **Console/network evidence:** Requests 20-65 show repeated fetch pattern (see Network Findings).
- **Suspected source:** `apps/web/src/App.tsx` polling effects.
- **Recommended fix:** Consolidate polling, avoid overlapping/duplicate intervals, or rely on SSE + targeted refresh.

### BUG-006 — Manual control submit remains enabled under DEGRADED controller (relies on backend rejection only)
- **Severity:** Low
- **Category:** UX / Safety affordance
- **Page/component:** Operator Controls
- **Reproduction steps:**
  1. Put junction controller in DEGRADED (timeout).
  2. Open Operator Controls.
  3. Fill reason and click "Request manual green" (confirm dialog).
- **Expected result:** UI should proactively disable/strongly block unsafe action when controller is known DEGRADED/OFFLINE/UNKNOWN (while backend still enforces).
- **Actual result:** UI allows submit; backend correctly rejects with `409 CONTROLLER_UNSAFE`. UI shows error message.
- **Screenshot/evidence:** `docs/screenshots/qa/07-manual-rejected-degraded.png`
- **Console/network evidence:** `POST /api/junctions/j-1/commands => 409 Conflict`; console resource error for 409.
- **Suspected source:** `apps/web/src/App.tsx` manual controls form.
- **Recommended fix:** Disable submit with explanation when controller status is unsafe; keep backend enforcement.

## Test Matrix

| Area | Test | Result | Evidence |
|---|---|---|---|
| Dashboard | Initial load renders without crash | PASS | `01-initial-overview.png` |
| Dashboard | Shows API connected / SSE label | PASS (label shown) / FAIL (SSE truthfulness) | BUG-001 |
| Dashboard | Empty state shown when no junctions | PASS | `01-initial-overview.png` |
| Dashboard | Junction card appears after create | PASS | `03-overview-junction-card.png` |
| Junctions | Junction detail shows desired vs actual separately | PASS | `04-junction-detail.png` |
| Junctions | Junction selection from card works | PASS | snapshot after click |
| Junction mgmt | Create junction valid input | PASS | snapshot + POST 201 |
| Junction mgmt | Duplicate/invalid/empty validation | NOT TESTED | time/scope limit in live GUI |
| Telemetry | Vehicle arrival submit updates queue after backend confirm | PASS | `04-junction-detail.png`, POST telemetry 201 |
| Telemetry | Vehicle clearance | NOT TESTED | not executed in GUI |
| Telemetry | Invalid/duplicate/sequence negative cases | NOT TESTED | API tests exist; GUI not exercised |
| Emergency | Emergency arrival flow in GUI | NOT TESTED | not executed (would create more pending/unsafe demo state) |
| Manual ops | Manual GREEN rejected when controller DEGRADED | PASS | `07-manual-rejected-degraded.png` |
| Manual ops | Return to automatic | NOT TESTED | not executed |
| Controller | Pending command shown (desired != actual) | PASS | `04-junction-detail.png` |
| Controller | Timeout reflected live without refresh | FAIL | BUG-002 |
| Controller | Timeout reflected after refresh | PASS | post-refresh snapshot |
| Audit history | History loads and shows events | PASS | `06-audit-history.png` |
| Audit history | Filters/pagination controls present | PASS | `06-audit-history.png` |
| SSE | Real SSE request/updates verified | FAIL | BUG-001 / no stream request observed |
| Responsive | Desktop layout (1440x900) | PASS | screenshots |
| Responsive | Mobile layout (390x844) overview | PASS (basic) | `08-mobile-overview.png` |
| Responsive | Tablet/laptop full walkthrough | NOT TESTED | limited time |
| Accessibility | Visible labels on main controls | PASS (basic) | snapshots |
| Accessibility | Keyboard/focus full audit | NOT TESTED | limited time |
| Console | No JS runtime crash | PASS | only 409 resource error |
| Network | No 5xx/CORS observed during tested flows | PASS | network log |
| Safety | No actual state shown as confirmed before ACK | PASS | desired YELLOW / actual GREEN observed |

## Responsive Audit

| Viewport | Result | Evidence | Notes |
|---|---|---|---|
| Desktop 1440x900 | PASS | `01/03/04/06/07` screenshots | Main flows usable |
| Laptop 1366x768 | NOT TESTED | — | Not executed |
| Tablet 768x1024 | NOT TESTED | — | Not executed |
| Mobile 390x844 | PASS (basic) | `08-mobile-overview.png` | Overview renders; full flow not exercised |

## API / Network Findings
- `GET /api/junctions` => 200 (repeated)
- `POST /api/junctions` => 201
- `GET /api/junctions/j-1` => 200 (repeated)
- `GET /api/controller/junctions/j-1/status` => 200 (repeated)
- `POST /api/telemetry/events` => 201
- `GET /api/junctions/j-1/history?limit=25&offset=0` => 200
- `POST /api/junctions/j-1/commands` => 409 (expected rejection: DEGRADED controller)

**Not observed:** `/api/events/stream` in Playwright network/resource capture (despite "SSE CONNECTED" label).

## Safety Findings
- **Good:** Desired vs actual separation was visible (`Desired YELLOW`, `Actual GREEN` while pending).
- **Good:** No actual state change shown before ACK.
- **Good:** Manual command was rejected by backend when controller DEGRADED; UI surfaced error.
- **Good:** Audit history recorded timeout and preserved actual state.
- **Concern:** Timeout/degraded state was not surfaced live (BUG-002), which can mislead operators until refresh.
- **Concern:** SSE label appears misleading (BUG-001).

## Final Recommendations
1. **Critical/High:** Fix realtime truthfulness and live state updates (SSE connection or polling reconciliation for timeout/degraded events).
2. **High:** Surface command timeout/outcome clearly in controller panel.
3. **Medium:** Fix navigation/copy for junction creation.
4. **Medium:** Add GUI tests (Playwright) for create->telemetry->timeout/ack/manual rejection flows.
5. **Low:** Reduce duplicate polling; disable unsafe manual submit when controller status is unsafe.

## Exact Browser Actions Performed (evidence trail)
1. Opened `http://localhost:5173` with Playwright, waited 3s, captured snapshot/screenshot.
2. Navigated tabs: Junctions, Operator Controls, Telemetry, System Settings, Overview, Audit History.
3. Created junction via System Settings form (`j-1`, `North Gate`).
4. Opened junction detail from Overview card.
5. Submitted telemetry arrival (`TRUCK-001`, NORTH, VEHICLE_ARRIVED) via quick simulation.
6. Waited >5s for timeout, observed stale pending UI, clicked Refresh, observed DEGRADED.
7. Attempted manual GREEN request with reason "QA smoke test"; accepted confirm dialog; observed backend 409 rejection shown in UI.
8. Resized to mobile 390x844 and captured overview screenshot.
9. Captured console/network logs via Playwright.
10. Closed browser.

**No source code fixes applied. Awaiting approval before fixing any bugs.**

---

# Fix Verification — 2026-12-06

**Status:** All six reported bugs fixed and re-verified in the browser against a running backend + frontend.  
**Branch:** `main`  
**Verification environment:** Frontend `http://localhost:5173` (Vite dev), backend `http://localhost:4000` (Express + SQLite). BUG-003 was additionally verified against a temporary empty database (`http://localhost:4100` API + `http://localhost:5174` Vite) so the empty state could be reached without deleting local data.

## Per-bug resolution

### BUG-001 — SSE status/copy contradiction
- **Root cause:** The SSE client already connected to `/api/events/stream`, but the System Settings copy was stale ("SSE: Not implemented… polling used") and reported a 5s poll interval that did not match the real fallback. The client also had no idempotent connect guard, no duplicate-event guard, and no replay hint for deliberate reconnects.
- **Fix:**
  - `RealtimeSseClient` now connects to `${API_BASE_URL}/events/stream`, is idempotent on repeated `connect()`, deduplicates event IDs (bounded to 200), handles default `message` frames as well as named events, and sends `last_event_id_hint` on re-open.
  - Backend SSE endpoint accepts `last_event_id_hint`, replays after it, and advertises `retry: 3000`.
  - System Settings now shows the real transport (`SSE · /api/events/stream`), live SSE status, last event time, and truthful fallback state.
- **Files:** `apps/web/src/lib/sse.ts`, `apps/web/src/App.tsx`, `apps/api/src/realtime/sse.ts`, `apps/api/src/realtime/event-bus.ts`.
- **Automated tests:** `apps/web/src/lib/sse.test.ts` (connection URL/status, duplicate suppression, idempotent connect, cleanup, reconnect replay hint); `apps/api/src/realtime/sse.test.ts` (headers/initial event, `last_event_id_hint` replay, unknown-ID resync).
- **Playwright evidence:** `GET /api/events/stream => 200` observed in the network log; header and settings both show `SSE CONNECTED`; settings shows `Polling fallback: Inactive while SSE is connected`.
- **Screenshots:** `docs/screenshots/qa/fix-01-overview-sse-connected.png`, `docs/screenshots/qa/fix-02-settings-sse-truthful.png`.

### BUG-002 — Timeout/degraded state stale until Refresh
- **Root cause:** `ControllerService.processTimeout()` updated the command, junction, and audit tables but published no realtime event. The UI only refetched on received events, so the timeout was invisible until a manual refresh (or the old 30s poll).
- **Fix:** `ControllerService` now accepts an optional `RealtimeEventBus` and publishes `controller.command.pending`, `controller.timed_out`, `controller.degraded`, `junction.updated`, ACK/NACK/OFFLINE outcomes, and ACK-mismatch events after the junction lock is released. Event publishing was centralized in the service, removing duplicate route-level publishing. The frontend resyncs on `system.connected`, `system.resync_required`, and state events, with a 250 ms coalescing window and in-flight guards.
- **Files:** `apps/api/src/application/services/controller.service.ts`, `apps/api/src/app.ts`, `apps/api/src/routes/controller.routes.ts`, `apps/api/src/realtime/event-bus.ts`, `apps/web/src/App.tsx`.
- **Automated tests:** `apps/api/src/application/services/controller.service.test.ts` (pending/timeout/degraded/junction events, ACK success events); `apps/api/src/realtime/sse.test.ts` (timeout + degraded events delivered over SSE).
- **Playwright evidence:** After a real telemetry event, the UI showed `Desired YELLOW` / `Actual GREEN` / `PENDING`; after the 5s timeout window, **without clicking Refresh**, it changed to `DEGRADED`, `TIMED_OUT`, `Last outcome TIMEOUT`, `Reason Acknowledgement timeout`, with `Actual GREEN` preserved.
- **Screenshots:** `docs/screenshots/qa/fix-03-pending-desired-vs-actual.png`, `docs/screenshots/qa/fix-04-timeout-live-no-refresh.png`.

### BUG-003 — “Create one in Junctions” points to wrong page
- **Root cause:** Overview empty-state copy referenced the Junctions tab, but the create form lives under System Settings.
- **Fix:** Copy now reads “No junctions found. Create one in System Settings.” and includes an **Open System Settings** button that navigates directly to the existing create form. No duplicate form was added.
- **Files:** `apps/web/src/lib/dashboard.ts`, `apps/web/src/App.tsx`.
- **Automated tests:** `apps/web/src/lib/dashboard.test.ts` (hint text points to System Settings and no longer says “Create one in Junctions”).
- **Playwright evidence:** Empty overview rendered the corrected copy; clicking **Open System Settings** opened the System Settings page with the “Create junction” form.
- **Screenshots:** `docs/screenshots/qa/fix-06-empty-state-correct-navigation.png`, `docs/screenshots/qa/fix-07-empty-state-navigates-to-create-form.png`.

### BUG-004 — Timeout outcome not surfaced in controller panel
- **Root cause:** `/api/controller/junctions/:id/status` returned only `pendingCommands`. Once a command timed out, the pending list was empty, so the UI had no last-command details to display.
- **Fix:** Added `findLatestByJunction()` and `getLatestCommand()`; the status endpoint now returns `lastCommand`. The junction detail panel shows latest command ID, requested phase, status, outcome, reason, last update time, and an explicit timeout banner stating the actual state is preserved until a valid ACK.
- **Files:** `apps/api/src/infrastructure/repositories/controller-command.repository.ts`, `apps/api/src/application/services/controller.service.ts`, `apps/api/src/routes/controller.routes.ts`, `apps/web/src/lib/types.ts`, `apps/web/src/App.tsx`.
- **Automated tests:** `apps/api/src/realtime/sse.test.ts` verifies the status endpoint returns `lastCommand` with `TIMED_OUT` / `TIMEOUT` / `Acknowledgement timeout` and empty `pendingCommands`.
- **Playwright evidence:** `Latest command`, `Command status TIMED_OUT`, `Last outcome TIMEOUT`, `Reason Acknowledgement timeout`, and `Last command update` all populated after the live timeout.
- **Screenshots:** `docs/screenshots/qa/fix-04-timeout-live-no-refresh.png`, `docs/screenshots/qa/fix-05-manual-disabled-degraded.png`.

### BUG-005 — Excessive repeated polling
- **Root cause:** Every SSE event triggered a full `loadJunctions()` + `loadDetail()` refresh (event storms produced request bursts), and the fallback poll ran unconditionally every 30s even while SSE was healthy.
- **Fix:** SSE-triggered refreshes are coalesced through a 250 ms debounce plus in-flight/queued guards; junction and detail loads no longer stack. The fallback loop runs only when SSE is not `CONNECTED` or the API connection is not healthy, at a single 10s interval, and its timer is cleared on cleanup. The header/settings now state that polling is inactive while SSE is connected.
- **Files:** `apps/web/src/App.tsx`, `apps/web/src/lib/dashboard.ts`.
- **Automated tests:** `apps/web/src/lib/dashboard.test.ts` (fallback interval is a single low-frequency value; heartbeat events do not trigger resync).
- **Playwright evidence:** Network log contains one long-lived `GET /api/events/stream => 200`; after 12 seconds of idle time with SSE connected, **no additional** `/api/junctions`, `/api/junctions/:id`, or controller-status requests were issued.
- **Screenshots:** `docs/screenshots/qa/fix-02-settings-sse-truthful.png` (fallback inactive).

### BUG-006 — Manual controls enabled for unsafe controller
- **Root cause:** Manual buttons were disabled only while a request was busy or when no junction was selected; controller health was not part of the UI guard.
- **Fix:** Added `manualControlBlockReason()` and wired it into the Operator Controls page. Manual green / return-to-automatic are disabled unless the controller is `ONLINE` and no transition/pending command exists, with a visible explanation. Submit handlers re-check the guard. Backend `CONTROLLER_UNSAFE` validation remains authoritative.
- **Files:** `apps/web/src/lib/dashboard.ts`, `apps/web/src/App.tsx`.
- **Automated tests:** `apps/web/src/lib/dashboard.test.ts` (only `ONLINE` is safe; DEGRADED/OFFLINE/UNKNOWN and pending transitions are blocked with reasons).
- **Playwright evidence:** With the controller `DEGRADED`, both buttons render `[disabled]` and the page shows “Manual actions disabled: Controller is DEGRADED; manual actions require an ONLINE controller. Backend validation remains authoritative.”
- **Screenshots:** `docs/screenshots/qa/fix-05-manual-disabled-degraded.png`.

## Re-verification results

| Check | Result |
|---|---|
| Real SSE request to `/api/events/stream` | PASS (`GET => 200`, header/settings agree) |
| Live timeout without Refresh | PASS (DEGRADED + TIMED_OUT + details, actual preserved) |
| Desired vs actual separation | PASS (`Desired YELLOW`, `Actual GREEN` while pending) |
| No success shown without ACK | PASS (actual unchanged until ACK; timeout banner states this) |
| Latest command outcome visible | PASS (ID, status, outcome, reason, timestamp) |
| Empty-state navigation | PASS (copy + button open System Settings create form) |
| Duplicate polling removed | PASS (no requests during 12s idle with SSE connected) |
| Unsafe manual action disabled | PASS (buttons disabled with explanation) |
| Console errors | PASS (0 errors in final session) |
| Desktop 1440×900 | PASS |
| Mobile 390×844 | PASS (overview + SSE status render) |
| API tests | PASS (16 files / 99 tests) |
| Web tests | PASS (2 files / 10 tests) |
| API typecheck + build | PASS |
| Web typecheck + build | PASS |
| Web lint | Pre-existing failures remain (`react-hooks/set-state-in-effect`, `no-useless-assignment` in untouched `api.ts`); not introduced by this fix |

## Verification limitations
- Browser verification was executed manually through Playwright MCP in this session; no new committed Playwright E2E spec was added. Regression coverage is via deterministic unit/integration tests (Vitest) plus this documented manual run.
- Live SSE reconnect was validated by unit tests (closed stream → reconnect with `last_event_id_hint`) and by the idempotent-connect tests; a physical network drop was not performed in the browser.
- BUG-003 empty state required a temporary empty database and a second Vite instance; the main local dev database was not deleted.
- Test junction `qa-east` / vehicle `TRUCK-001` remain in the local, gitignored SQLite dev database. No database files are committed.
- Screenshot files are captured at CSS scale and saved under `docs/screenshots/qa/`.


---

# Final QA Refresh - 2026-12-07 (commit c755746)

This section supersedes the historical sections above for current-build evidence. Historical captures (`01-`/`fix-` prefixes) and findings are preserved unchanged as the record of earlier milestones.

## Conditions
- Application: API on port 4010, web on port 5175 (Vite proxy to 4010), isolated temporary database (discarded after the session). Current UI at commit `c755746` confirmed in-browser (title `Factory Traffic | Control Center`, redesigned light theme, favicon/title from P1 polish).
- Browser: headless Chrome via Playwright MCP, viewport 1440x900. Manual browser verification only; no automated E2E spec was added.
- Junctions `j-1` Main Gate, `j-2` Dock Yard, `j-3` Ack Test created via the real API. Controller progression used only real `POST /api/controller/ack` posts with reported phase matching the pending command.

## Results

| # | Scenario | Result | Evidence |
|---|---|---|---|
| 1 | Dashboard overview | PASS | `final-01-dashboard.png` - 3 junctions, SSE CONNECTED, API Connected |
| 2 | Junction detail (traffic state) | PASS | `final-02-junction-detail.png` - j-1 desired/actual GREEN aligned after real YELLOW -> ALL_RED -> GREEN ACK cycle serving NORTH, latest command ACKED |
| 3 | NORTH-SOUTH interlock | PASS (behavioral) | `final-03-north-south-interlock.png` - manual SOUTH while NORTH GREEN: only YELLOW clearance requested (desired YELLOW, actual GREEN preserved); screenshot moment shows subsequent TIMED_OUT with actual unchanged |
| 4 | EAST-WEST interlock | PASS (behavioral) | `final-04-east-west-interlock.png` - manual WEST while EAST GREEN: pending MANUAL_GREEN_REQUEST YELLOW, actual GREEN preserved |
| 5 | Manual disabled unsafe (DEGRADED) | PASS | `final-05-manual-disabled.png` - both manual buttons disabled with explicit DEGRADED reason |
| 6 | SSE RECONNECTING + stale banner (API stopped, no refresh) | PASS | `final-06-sse-reconnecting.png` - transition observed ~30s after API stop; last-known data visible; distinct API 502/Degraded indication |
| 7 | SSE auto-reconnection (API restarted, no refresh) | PASS | `final-07-sse-reconnected.png` - CONNECTED restored and stale banner cleared without page refresh |
| 8 | Conflicting-GREEN ACK rejection | PARTIAL / NOT VERIFIED in browser | `final-08-ack-rejection-audit.png` shows genuine CONTROLLER_ACK_MISMATCH audit (reported GREEN vs requested YELLOW rejected, actual preserved). The specific NORTH+SOUTH conflicting-GREEN ACK cannot be constructed via REST/UI (no directional-map endpoint) and is verified by automated tests in `apps/api/src/reliability/assessment-conflict-rules.test.ts` instead. |

## Test counts (re-run 2026-12-07 at c755746)
- API: 121 tests passing. Web: 17 tests passing. (Earlier counts in this report are historical snapshots.)

## Limitations of this refresh
- Manual Playwright browser session only; no committed E2E automation.
- Interlock screenshots (3, 4) evidence the behavioral guarantee (conflicting direction never granted simultaneous GREEN; clearance via YELLOW first, actual preserved on timeout) rather than a direct directional-map rejection, which has no UI/REST surface.
- Console showed expected network errors only during the intentional API-stop window behind the 502 banner in `final-06`; no application crash errors were observed in the connected captures.
