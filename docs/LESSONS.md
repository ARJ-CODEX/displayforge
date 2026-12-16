# Lessons — DisplayForge

Owner: A.R.J. Mistakes found while building and testing, with their fixes, recorded so they are not repeated.

## 1. A display change must be reversible before it is applied

The dangerous failure mode for a display tool is not a crash; it is a successful apply that leaves the screen unreadable with no way back. Design therefore started from the revert path: the revert command is built from the current state at preview time, shown next to the apply command, executed automatically after 15 seconds unless the user keeps the change, executed immediately on Revert now, and executed on quit if the countdown is still running. Lesson: for any feature that can lock the user out of the interface, build and test the undo path first, including the quit path.

## 2. Wayland must fail closed, not "try xrandr anyway"

On Wayland, `xrandr` talks to XWayland and reports a virtual screen. Applying through it would either do nothing useful or mislead the user about what changed. DisplayForge classifies the session first (`XDG_SESSION_TYPE`, `WAYLAND_DISPLAY`, `DISPLAY`) and refuses plans on Wayland and unknown sessions, while still showing DRM and screen API information. The mock Wayland mode (`DISPLAYFORGE_MOCK_WAYLAND=1`) exists so this refusal is tested, not assumed. Lesson: when a platform owns the resource, read-only with an honest explanation beats a best-effort write.

## 3. Confirmation is checked before the single-use token is consumed

The first apply flow consumed the plan token, then checked confirmation, so an unconfirmed attempt (for example a UI double-click race) destroyed a valid preview and forced the user to start over. Fix: `applyPlan` checks `confirm === true` before taking the token; the token is consumed exactly once, at the moment execution begins, and replay after a real apply still fails. Lesson: order validation so that rejected attempts are free and only real execution consumes single-use credentials.

## 4. Hostile output names must be rejected at the parser, not escaped later

xrandr output is system-supplied text, and output names become command arguments. Names such as `eDP-1;rm`, `--output`, or `$(id)` in fixtures are now skipped and counted by `parseXrandr` itself, and plan validation re-checks the name, the mode, the rate, and the rotation against what the display reported. Nothing is "sanitised" into a command. Lesson: validate at the trust boundary where data enters, then validate again where it becomes a command.

## 5. Duplicate-mode merging was quadratic

The Rust benchmark's synthetic 64-output x 500-mode workload exposed that merging duplicate mode lines used a linear `find` per line. Fix: an index `Map` per output during parsing, deleted before the result is returned so no internal state leaks into IPC or reports. Lesson: benchmark workloads that look unrealistic still find real algorithmic problems; keep the fix even when the workload itself is not shipped behaviour.

## 6. Mock state must mutate like the real thing, or journeys lie

A mock that only records commands leaves snapshots showing the old mode after a kept change, so UI and simulation journeys cannot assert end state. Fix: mock applies mutate the parsed mock outputs (mode, rate, rotation, primary, off) and mock night-light values, while snapshots return deep copies so renderer data can never mutate mock state. Lesson: a test double should model state transitions, not just record calls.

## 7. Environment limits are product behaviour, not test failures

The build container has no `xrandr`, no graphical session, no DRM connectors, and no night-light schema, even though `gsettings` itself is installed. The app reports each absence plainly and the simulation asserts the honest read-only messages rather than fake success. Lesson: tools that depend on host capabilities need a designed unavailable state, tested as a first-class path; "binary present" is not the same as "capability present" (schema checks matter).

## 8. Screenshot inspection catches what overflow checks miss

The UI smoke screenshot showed the subtitle reading "x11 session" in lowercase while cards correctly said "X11". Overflow and text-presence checks all passed. Fix: one shared session-label mapping in the renderer. Lesson: inspect a real screenshot on every app; consistency bugs are invisible to assertions that only check presence.

## 9. AppImage extract-and-run also needs a disk-backed TMPDIR here

The first packaged AppImage smoke run failed silently because `--appimage-extract-and-run` extracts about 300 MB into `TMPDIR`, and `/tmp` here is a 512 MB tmpfs shared with parallel builds. The unpacked binary passed the same smoke, which isolated the failure to extraction, not the app. Fix: run packaged smoke with `TMPDIR` pointing at a workspace directory, the same fix as Debian packaging. Lesson: when the unpacked binary passes and the AppImage fails, check extraction space before suspecting the application.
