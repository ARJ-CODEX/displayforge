# DisplayForge

FORGE brand. Owner and author: A.R.J. Official GitHub: https://github.com/ARJ-CODEX — repository: https://github.com/ARJ-CODEX/displayforge

DisplayForge is a native Ubuntu/Linux display manager, published under the FORGE brand.

It shows every display output with connection state, primary flag, resolution, position, rotation, refresh rate, physical size, and approximate DPI; the complete mode list each display itself offers; DRM connectors from `/sys/class/drm`; and the displays reported by the application screen API, including scale factor. On X11 it applies mode changes safely: exact `xrandr` command preview, explicit confirmation, and a 15-second auto-revert countdown unless you keep the change. On Wayland it fails closed and is read-only, because the compositor owns display layout there.

## Install

Downloadable native packages only (no web/PWA release):

- **AppImage:** make executable (`chmod +x DisplayForge-*.AppImage`) and run it.
- **Debian package:** `sudo apt install ./DisplayForge-*.deb`

Verify downloads against `SHA256SUMS` in the release folder: `sha256sum -c SHA256SUMS`. Packages are unsigned; the checksums are the integrity check.

## Features

- Overview: session type (X11/Wayland), connected outputs, primary display, night-light state, screen size, text/JSON report export
- Displays: per-output detail with full mode and refresh-rate lists (current and preferred marked), DRM connectors, screen API displays with scale factor and rotation
- Modes & Safe Apply (X11): choose only modes/rates/rotations the display itself reports; exact apply and revert command preview; single-use plan token expiring after 120 seconds; confirmation required; 15-second auto-revert countdown with Keep / Revert now; quitting during the countdown reverts first; apply-time drift re-check (mode, reflection, primary) refuses stale previews, and every restore is verified by read-back before it is reported
- Wayland: read-only by design, with a plain explanation; the same fail-closed rule applies without a graphical session or without `xrandr`
- Night light / blue light: state and colour temperature via `gsettings` when the desktop schema is present, with preview, confirmation, and rollback on partial failure; honest unavailable message otherwise
- Scaling information: text scaling factor, interface scaling factor, per-display scale factor (information only; desktop scaling is not changed)
- Test patterns: full-screen colour bars, gray gradient, and text sharpness, drawn locally with no screenshot or screen capture
- Hamburger navigation with Back and Close, keyboard access, visible focus, reduced-motion support, readable type, no horizontal overflow at phone/tablet/desktop widths
- Fully offline, no telemetry; settings stored locally only; no administrator rights requested; no orphaned timers or helper processes on close
- Mock mode (`DISPLAYFORGE_MOCK=1`, optionally `DISPLAYFORGE_MOCK_WAYLAND=1`) simulates displays for testing and never touches a real display

## How it reads and changes the system

Display data comes from `xrandr --query`, standard Linux files (`/sys/class/drm`), `gsettings` reads, and the Electron screen API. Changes run only fixed system commands (`xrandr`, `gsettings`) with strictly validated argument arrays and no shell: output names, modes, rates, and rotations are validated against what the display itself reports, so hostile or option-like input is rejected before anything runs. The renderer is sandboxed with context isolation, no Node integration, a narrow IPC bridge, and `connect-src 'none'`. A single instance is enforced.

## Documentation

See `GUIDE.md` for the full user guide (also available inside the app), `docs/RUST_ASSESSMENT.md` for the measured Rust decision, `docs/LESSONS.md` for engineering lessons, and `RELEASE_NOTES.md` for release details.

## Pro and sponsorship

A Pro tier and sponsorship path are planned architecture only in this release. There is no checkout and no wallet address. Do not send payment to any address claiming to represent DisplayForge unless A.R.J publishes it in the official repository.

## Contributors

Verified bug reporters may opt in to be credited by name and GitHub profile as development contributors (see `CONTRIBUTORS.md`). A.R.J remains the owner. No credit is added without verification and explicit consent.

## License

Proprietary A.R.J License. See `LICENSE`. Copyright (c) A.R.J. All rights reserved.

## Download

DisplayForge 1.0.2 for Linux x86-64 (AppImage and `.deb`, unsigned) is published by
A.R.J at https://github.com/ARJ-CODEX/displayforge/releases — download the
`DisplayForge-1.0.2-linux-x86_64.AppImage` or `DisplayForge-1.0.2-linux-amd64.deb` asset
and verify it against the release `SHA256SUMS` file before running.

## Closing the app

Closing the DisplayForge window always asks first: choose **Stay** to keep using
the app, or **Exit** to close it. Stay is the safe default. If unsaved data
or a running operation could be affected, the dialog says exactly what will
happen before you decide, and cleanup runs only after you confirm Exit, so
no helper processes or timers are left behind.
