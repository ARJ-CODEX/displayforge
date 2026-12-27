# Changelog — DisplayForge

## 1.0.2 - 2026-12-27

- Reflected outputs reported with capitalised axis letters or combined
  "x and y axis" reflection are now listed instead of rejected; the
  reflection value is normalised so warnings, reports, and read-back
  verification agree.
- After a successful Retry revert or Keep current mode from the banner,
  the plan area shows the result instead of leaving the old revert error
  text on screen; a failed attempt shows the fresh error.
- The end-of-countdown status no longer reports a failed revert before
  the automatic revert has actually been attempted.
- The navigation menu footer now carries the three circular A.R.J link
  icons (GitHub, A.R.J apps, support) above "© A.R.J"; only those three
  addresses can open in the browser, all other navigation stays blocked.

- Deep self bug-hunt hardening: stale previews are refused when the primary display or reflection changed since preview; a partially failed apply restores and verifies the previous mode (retaining a retrying auto-revert record if restoring fails); night-light rollback and display revert are verified by read-back, never exit codes alone; exhausted revert retries and failed quit-reverts are reported honestly with a Stay / Exit anyway choice instead of a false clean exit; duplicate-mode current/preferred markers merge correctly and rate truncation is counted; plan previews and report exports use fresh snapshots; large mode lists render within a total row budget.

- Scrollability audit fix (2026-12-18): the navigation drawer now scrolls internally (`overflow-y: auto`), so menu items below the window height are reachable at short window heights and larger font sizes.
- Guide and version references updated. Native Linux AppImage and `.deb` rebuilt, unsigned, with SHA256SUMS.

## 1.0.1 — December 17, 2026

- Similar-bug audit hardening: process-group runner with exit-settle and group kill, concurrent applies and applies during an in-flight revert cannot overwrite the pending auto-revert record, failed auto-reverts are retained with their error and retried, full read-back verification, CSP inline styles replaced with stylesheet classes, and unique settings temporary files.
- Permanent-test audit: output/mode/DRM-connector caps now report truncation instead of silently sampling.

- Back/close law: closing the window now asks Stay/Exit first (Stay is the default), with stronger wording naming anything unsaved or still running (a display change waiting for Keep/Revert — exiting restores the previous mode automatically first). Cleanup runs only after Exit is confirmed, leaving no zombie or orphaned processes.
- Internal navigation stays immediate unless unsaved data or a running operation would be affected.
- Guide updated in the app and in GUIDE.md. Native Linux AppImage and `.deb` rebuilt, unsigned, with SHA256SUMS.


Owner: A.R.J.

## 1.0.0

- First release. Displays and modes via xrandr and /sys/class/drm plus screen API data; safe X11 mode apply with exact preview, confirmation, single-use expiring plan token, and 15-second auto-revert; fail-closed read-only behaviour on Wayland; night-light control via gsettings with preview and confirmation; scaling information; full-screen test patterns; report export; in-app guide; mock mode for testing.
