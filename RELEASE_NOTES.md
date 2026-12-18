# DisplayForge 1.0.2 — Release Notes

Release date: December 18, 2026
Owner and author: A.R.J

Scrollability audit fix: the navigation drawer now scrolls internally (`overflow-y: auto`), so menu items below the window height are reachable at short window heights and larger font sizes. No other behaviour changed in this release.

Assets: `DisplayForge-1.0.2-linux-x86_64.AppImage`, `DisplayForge-1.0.2-linux-amd64.deb`, and `SHA256SUMS`. Builds are **unsigned**; verify the checksums before running. Existing settings and user data are preserved.

Honest limits: this build was tested with the automated test suite and packaged-build verification in the build environment; real Ubuntu desktop hardware testing is still pending.

---

# DisplayForge 1.0.1 — Release Notes

Release date: December 17, 2026

Permanent-test audit: output/mode/DRM-connector caps now report truncation instead of silently sampling.
Owner and author: A.R.J

Back/close law update: closing the window now asks Stay/Exit first (Stay is the default), with stronger wording naming anything unsaved or still running (a display change waiting for Keep/Revert — exiting restores the previous mode automatically first). Cleanup runs only after Exit is confirmed, so no zombie or orphaned processes are left behind. Internal navigation stays immediate unless unsaved data or a running operation would be affected.

Assets: `DisplayForge-1.0.1-linux-x86_64.AppImage`, `DisplayForge-1.0.1-linux-amd64.deb`, and `SHA256SUMS`. Builds are **unsigned**; verify the checksums before running. Existing settings and user data are preserved.

Similar-bug audit hardening: display commands run in their own process group and are group-killed on timeout/quit, concurrent applies can no longer overwrite the pending auto-revert record, a failed auto-revert is retained with its error and retried instead of silently dropped, applied/reverted/night-light states are verified by full read-back, CSP-blocked inline styles (including test-pattern bars and text sizes) were replaced with stylesheet classes, and settings saves use unique temporary files.

---

# DisplayForge 1.0.0 — Release Notes

Owner: A.R.J. FORGE brand. Native Linux packages only (AppImage and Debian package, x86_64). Packages are unsigned; verify downloads with `sha256sum -c SHA256SUMS.txt`.

## What is included

- Displays and modes via `xrandr` and `/sys/class/drm`, plus Electron screen API displays: resolution, refresh rate, scale factor, rotation, primary, connected state, physical size, and approximate DPI.
- Complete mode list per output, with current and preferred modes marked.
- Safe apply on X11: exact `xrandr` command preview and revert command, explicit confirmation, single-use plan token expiring after 120 seconds, and a 15-second auto-revert countdown with Keep / Revert now. Quitting during the countdown reverts first.
- Fail-closed on Wayland and on unknown/headless sessions: read-only information with a plain explanation, never an apply attempt through XWayland.
- Night-light / blue-light information and control via `gsettings` when the desktop schema is present, with preview, confirmation, and rollback on partial failure.
- Scaling information: text scaling factor, interface scaling factor, and per-display scale factor. Desktop scaling itself is not changed.
- Full-screen test patterns drawn locally (colour bars, gray gradient, text sharpness). No screenshot or screen capture.
- Display report export as text or JSON, generated locally.
- In-app Guide and `GUIDE.md`; hamburger navigation with Back and Close; reduced-motion support; no horizontal overflow at 420/760/1180 px.
- Sandboxed renderer, context isolation, validated IPC, argument-array command execution with no shell, `connect-src 'none'`, single instance, fully offline, no administrator rights, no zombie processes or timers on close.
- Mock mode (`DISPLAYFORGE_MOCK=1`) for testing: simulated displays, commands recorded and never executed against a real display.
- Pro and sponsorship are placeholder architecture only: no checkout, no wallet address, nothing to pay.

## Known limits

- Mode changes require an X11 session and `xrandr` (package `x11-xserver-utils`). On Wayland, use your desktop display settings.
- Only modes, refresh rates, and rotations the display itself reports can be applied; custom modelines are deliberately not supported in this release.
- Position is preserved on apply; rearranging displays side by side is left to desktop display settings in this release.
- Night light requires the desktop settings schema (`org.gnome.settings-daemon.plugins.color`); desktops without it show an honest unavailable message.
- Packages are unsigned. Real-hardware verification on a physical multi-monitor X11 desktop is still pending; this release was heavy-tested with mocked xrandr fixtures, simulation, and Xvfb GUI runs in mock mode so no real display was changed during testing.

## License

Proprietary A.R.J License. See `LICENSE`. Copyright (c) A.R.J. All rights reserved.
