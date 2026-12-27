# DisplayForge Guide

Owner: A.R.J. FORGE brand. Version 1.0.2.

## Install and start

AppImage: make the file executable (`chmod +x DisplayForge-1.0.2-linux-x86_64.AppImage`), then run it.
Debian package: `sudo apt install ./DisplayForge-1.0.2-linux-amd64.deb`, then launch DisplayForge from the applications menu.
Verify downloads with `sha256sum -c SHA256SUMS` before installing. Packages are unsigned; the checksums are the integrity check.

## Overview

Session type, connected outputs, the primary display, and how many displays the application itself sees.
Banners explain mock mode and Wayland read-only mode plainly. Export a full display report as text or JSON from here.
The navigation menu footer has three circular A.R.J link icons — GitHub, the A.R.J apps page, and the support page — which open in your browser.

## Displays

Every output reported by xrandr: connection state, primary flag, resolution, position, rotation, refresh rate,
physical size, approximate DPI, and the complete list of modes the display itself offers, with the current and preferred modes marked.
Below that, DRM connectors from `/sys/class/drm` and the displays reported by the application screen API, including scale factor and rotation.

## Modes and safe apply (X11)

Choose an output, a mode and refresh rate from the list the display offers, a rotation, and whether it becomes primary.
Press Preview plan to see the exact xrandr command and the exact revert command. Nothing runs yet.
Tick the confirmation box and press Apply to run it. A 15-second countdown then starts: press Keep change to stay,
press Revert now to go back immediately, or do nothing and DisplayForge reverts automatically.
Plans expire after 120 seconds and each plan can be used only once. Only modes and rates the display itself reports can be applied.
Changing any choice discards the preview, and DisplayForge re-checks the display state at apply time: if the monitor was unplugged, its current mode or reflection changed, or the primary display changed since the preview, nothing is applied and you are asked to preview again. Auto-revert also restores the previous primary display, verified by read-back. If applying fails part-way, DisplayForge verifies the previous mode is still active or restores it, and keeps retrying if restoring fails; it never claims a restore it could not verify.
If the screen becomes unreadable after applying, do nothing: the previous mode returns automatically after 15 seconds.
Quitting DisplayForge during the countdown reverts first.
If automatic revert fails and retries are exhausted, the banner offers Retry revert and Keep current mode, so display changes are never locked for the whole session. Turning on an output that was off places it at position 0x0, shown in the preview.

## Wayland: read-only by design

On Wayland the compositor owns display layout, and xrandr would only see a virtual XWayland screen.
DisplayForge therefore fails closed: it shows DRM and application display information but never applies changes on Wayland.
Use your desktop display settings to change modes there. The same read-only rule applies when no graphical session or no xrandr is present.

## Night light and scaling

When the desktop night-light settings schema is present, DisplayForge shows whether night light is on and its colour temperature.
Choose a new state and temperature, preview the exact gsettings commands, confirm, and apply. If part of the change fails, previous values are restored where known and the restore is verified by read-back before DisplayForge reports it.
Scaling information (text scaling factor, interface scaling factor, and each display scale factor) is shown for information only;
DisplayForge does not change desktop scaling.

## Test patterns

Full-screen colour bars, a gray gradient, and a text sharpness pattern, drawn locally with no screenshot and no capture of your screen.
Use them to check colour, banding, and text clarity after a mode change. Click the pattern, press Escape, or press Close pattern to leave.

## Export report

Text or JSON report generated locally from fresh system data: session, outputs and modes, DRM connectors, application displays, night light, and scaling.

## Settings and accessibility

Reduced motion and disconnected-output visibility are saved on this device only. Navigation is via the hamburger menu,
with a Back button for the previous view and a Close button in the menu. All controls are keyboard reachable with visible focus,
type is sized for readability, and the system reduced-motion preference is respected.

## Data safety

DisplayForge reads xrandr output and standard Linux files (`/sys/class/drm`) and runs only fixed system commands (`xrandr`, `gsettings`)
with validated argument arrays and no shell. It is fully offline and sends no data over the network. It requests no administrator rights.
Display changes need a previewed, confirmed, single-use plan and auto-revert after 15 seconds unless you keep them.
Quitting during the countdown reverts first; if that revert fails, DisplayForge says so and asks whether to stay (it keeps retrying) or exit anyway, instead of reporting a clean exit. On close, timers stop and every child process is terminated; no zombie or orphaned processes remain.
Mock mode (`DISPLAYFORGE_MOCK=1`) simulates displays for testing and never touches a real display.

## Pro and sponsorship

Planned architecture only in this release: no checkout, no wallet address, and no paid feature is required.
Official details will be published when available.

## Troubleshooting

Apply is disabled: you are on Wayland, xrandr is not installed (package `x11-xserver-utils`), or no graphical session was detected.
A mode is missing: DisplayForge only lists modes the display itself reports through xrandr; check the cable and the Displays view.
Night light unavailable: the desktop settings schema is not present. The screen went blank after applying: wait 15 seconds and the previous mode returns automatically.
A plan expired: previews last 120 seconds; create a new preview.

## Contributors

Verified bug reporters may opt in to be credited by name and GitHub profile as development contributors.
A.R.J remains the owner. No credit is added without verification and explicit consent.

## License

Proprietary A.R.J License. See the LICENSE file in the repository.

## Closing the app

Closing DisplayForge always asks first: choose Stay to keep using the app, or Exit to close it. If something could be lost or interrupted — for example a display change waiting for Keep/Revert — exiting restores the previous mode automatically first — the dialog says exactly what will happen before you decide. Stay is the safe default. Cleanup runs only after you confirm Exit, so no helper processes, timers, or half-finished operations are left behind. Moving between views inside the app stays immediate unless unsaved data or a running operation would be affected.
