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
