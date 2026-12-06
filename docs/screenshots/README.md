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
