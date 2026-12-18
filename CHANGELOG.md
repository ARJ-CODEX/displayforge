# Changelog — DisplayForge

## 1.0.2 — December 18, 2026

- Scrollability audit fix (2026-12-18): the navigation drawer now scrolls internally (`overflow-y: auto`), so menu items below the window height are reachable at short window heights and larger font sizes.
- Guide and version references updated. Native Linux AppImage and `.deb` rebuilt, unsigned, with SHA256SUMS. Real Ubuntu desktop hardware testing is still pending.

## 1.0.1 — December 17, 2026

- Similar-bug audit hardening: process-group runner with exit-settle and group kill, concurrent applies and applies during an in-flight revert cannot overwrite the pending auto-revert record, failed auto-reverts are retained with their error and retried, full read-back verification, CSP inline styles replaced with stylesheet classes, and unique settings temporary files.
- Permanent-test audit: output/mode/DRM-connector caps now report truncation instead of silently sampling.

- Back/close law: closing the window now asks Stay/Exit first (Stay is the default), with stronger wording naming anything unsaved or still running (a display change waiting for Keep/Revert — exiting restores the previous mode automatically first). Cleanup runs only after Exit is confirmed, leaving no zombie or orphaned processes.
- Internal navigation stays immediate unless unsaved data or a running operation would be affected.
- Guide updated in the app and in GUIDE.md. Native Linux AppImage and `.deb` rebuilt, unsigned, with SHA256SUMS.


Owner: A.R.J.

## 1.0.0

- First release. Displays and modes via xrandr and /sys/class/drm plus screen API data; safe X11 mode apply with exact preview, confirmation, single-use expiring plan token, and 15-second auto-revert; fail-closed read-only behaviour on Wayland; night-light control via gsettings with preview and confirmation; scaling information; full-screen test patterns; report export; in-app guide; mock mode for testing.
