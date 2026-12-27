# DisplayForge 1.0.2

Release date: December 27, 2026. Owner and author: A.R.J.

Native Linux desktop application: AppImage and .deb (x86_64), unsigned; verify downloads against SHA256SUMS before installing or running.

- See every display output with connection state, primary flag, resolution, position, rotation, refresh rate, physical size, and approximate DPI; apply modes with exact command preview, confirmation, and automatic revert; use night-light control, scaling information, full-screen test patterns, and display report export.
- Reflected outputs are listed and normalised consistently across warnings, reports, and read-back verification.
- Retry-revert and keep-current-mode results are shown accurately in the plan area and status line.
- Stale previews are refused when the display setup changed since preview, and partially failed applies restore and verify the previous mode.
- The three circular A.R.J link icons (GitHub, A.R.J apps home, and coffee donate) appear in the menu footer above © A.R.J.
- Existing settings and user data are preserved. You can support A.R.J voluntarily through the coffee icon in the app, which opens the official donate page: https://arj-donate.pages.dev. No feature is locked behind a donation.

## Assets

- `DisplayForge-1.0.2-linux-x86_64.AppImage`
- `DisplayForge-1.0.2-linux-amd64.deb`
- `RELEASE_NOTES.md`
- `SHA256SUMS` — verify downloads with `sha256sum -c SHA256SUMS`

## License

Proprietary A.R.J License.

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

Owner: A.R.J. FORGE brand. Native Linux packages only (AppImage and Debian package, x86_64). Packages are unsigned; verify downloads with `sha256sum -c SHA256SUMS`.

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
- Packages are unsigned; verify the checksums before running.

## License

Proprietary A.R.J License. See `LICENSE`. Copyright (c) A.R.J. All rights reserved.
