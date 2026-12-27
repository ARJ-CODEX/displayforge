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

## Back/close law (2026-12-17, 1.0.1)

- Root window close previously exited silently. The main process now intercepts `close` (`preventDefault`), asks the renderer for unsaved/running state via `window.__arjCloseState()`, merges main-process state, and shows a native Stay/Exit dialog with Stay as default/cancel. At-risk state for DisplayForge: a display change waiting for Keep/Revert — exiting restores the previous mode automatically first.
- Cleanup (child processes, timers, auto-revert/restore where applicable) runs only after Exit is confirmed; a second close attempt while the dialog is open is ignored, and a renderer that does not answer within 1.5 s still gets the plain Stay/Exit prompt.
- Lesson: never let `before-quit` cleanup double as the exit prompt — by then the window is already gone and the user had no choice. Prompt first, clean up second.

## Similar-bug audit (2026-12-17, GameBoostForge patterns)

- **Pending-record overwrite:** `applyPlan` checked `pending` before
  `await execute(...)` and set it after, so two concurrent applies both
  executed and the second overwrote the first's pending record and
  auto-revert timer. Fix: apply slot claimed synchronously before any
  await; shutdown during apply reverts immediately instead of creating
  a pending record after exit cleanup.
- **Spawn wrapper:** `run()` settled only on `close` and SIGKILLed only
  the direct child on timeout. Fix: `runProcess` — own process group,
  settle on `exit` after a pipe-drain grace, group SIGTERM→SIGKILL,
  bounded awaited shutdown.
- **CSP:** `style="..."` attributes (error text, panel spacing, colour
  bars, text-pattern sizes) were blocked by `style-src 'self'`, so bars
  rendered without backgrounds and sizes were ignored. Fix: stylesheet
  classes for every case; CSP unchanged.
- **Auto-revert silent failure:** a failed auto-revert dropped the
  pending record, discarded the error, and the renderer assumed success;
  the timer also had an `unref()` option. Fix: pending record retained
  with `lastError`, bounded retries (3), snapshot/renderer report the
  failure, timer always ref'd.
- **Read-back:** applies/reverts/night-light were trusted on exit code
  alone. Fix: re-read outputs and verify every expected field (enabled,
  mode, rate, rotation, primary) and both night-light values; mismatch
  rolls back.
- **Path guard:** not applicable to renderer input (no renderer file
  paths; DRM names validated, export path from the save dialog).
- **Residual (re-audit):** during an in-flight revert the pending record
  is temporarily taken, so a new apply could claim the slot and collide
  with the retained record/retry timer. Fix: `reverting` guard refuses
  plan/apply until the attempt finishes; shutdown waits for it too.

- **Overflow audit 2026-12-17:** the Displays detail heading (`.detail-head h2`) had no `overflow-wrap`, so a long unbroken output name stretched the panel to 1201px and overflowed the document at 800/1024/1280px. Fix: appended overflow guard to
  `style.css` (`overflow-wrap:anywhere` on headings/card values/muted text/kv
  labels, `word-break:normal` on card values, wrapping pills, `min-width:0`
  / `min-width:min(220px,100%)` on flex/grid children, `max-width:100%` on
  gauge name/media/controls). Regression: `tools/ui-smoke.js` now audits every
  view at 800x600, 1024x768 and 1280x800 at default root font and root
  font-size 22px with hostile long unbroken names/numbers in
  `tools/ui-stub-preload.js`, asserting document scrollWidth, visible element
  bounding boxes inside the viewport, text containers not overflowing
  (ellipsis/scroll wrappers allowed), and big numbers/gauges inside their
  cards; failures save screenshots to
  `~/workspace/desktop-overflow-audit-2026-12-17-shots/<app>/`. Also: xvfb
  `setSize` races (renderer briefly at innerWidth 0) caused false overflow
  failures; the smoke now polls `innerWidth` before measuring.

- **Permanent-test audit group D 2026-12-17:** claim, pending-revert
  protection, retrying auto-revert and read-back already existed; xrandr
  output (64) / mode (512) caps and the DRM connector cap (128, sliced
  before filtering connector dirs) were silent. Fix: truncated counters in
  parser + snapshot + banner; DRM dirs filtered before the cap.
  Regression: `tests/permanent-audit.test.mjs`. Real display mode apply /
  auto-revert on physical hardware remains untested (E4 pending).

## Deep self bug-hunt (2026-12-25, before external review)

- **UTF-8 chunk decoding:** the process runner decoded each pipe chunk on
  its own (`out += d`, `d.toString()`), corrupting multi-byte characters
  split across chunks — the exact DiskForge blocker. Fix: `StringDecoder`
  for stdout and stderr, flushed at settle, byte-counted caps, and the
  cap flag propagated so truncated output is a failure, never parsed as
  complete.
- **Preview/execution drift:** a plan applied stale arguments even if the
  monitor was unplugged or another tool changed the current mode after
  the preview; auto-revert would then restore a state that was no longer
  the previous one. Fix: apply-time re-read of session/output/mode/rate/
  rotation/current state, fail closed on any drift (display and
  night-light). Changing form choices in the renderer also discards the
  preview.
- **Primary not restored:** making another output primary survived
  auto-revert, and read-back verification never checked it. Fix: revert
  is a command sequence (mode revert + previous-primary restore), with
  exact primary/position read-back.
- **Exception loses pending:** a throwing runner during revert propagated
  out of `revertNow`, dropping the pending record and its auto-revert;
  shutdown then reported success. Fix: `execute`/`attemptRevert` never
  throw; failures retain the record. Concurrent `shutdown()` calls are
  memoised so close-guard and before-quit cannot kill each other's
  revert child. Quitting while an apply is in flight now waits for it.
- **Parser honesty:** reflected outputs (`left x axis`) vanished silently,
  duplicate output names were ambiguous, geometry could parse to
  `Infinity`, rates per mode grew without bound (12,800 in a probe),
  custom modelines and rejected outputs were not disclosed, and DRM mode
  caps presented a capped count as complete. All are now parsed, capped,
  counted, and shown in the banner and the exported report.
- **Night-light partial rollback:** when only one previous value was
  known, a partial failure restored nothing while claiming restoration.
  Fix: per-field rollback with honest result wording.
- **Trust boundaries:** IPC handlers had no sender guard; spawned helpers
  inherited the full environment (loader injection) and were accepted on
  `X_OK` alone; export wrote directly through symlinks without atomicity
  or read-back; settings saves could rename out of order. Fix: sender
  frame guard, root-owned/non-writable binary check, cleaned spawn
  environment with fixed PATH, atomic export with symlink refusal and
  read-back, serialised settings saves committed after verification.
- **Renderer races:** double-clicks could double-apply/double-keep,
  refresh clobbered in-progress form choices and could render stale
  snapshots out of order, the countdown ticked locally instead of from
  the main-process revert timestamp, and test patterns could not be
  closed by click or by leaving full-screen. All fixed with busy guards,
  a refresh sequence, form preservation, timestamp countdown, and
  click/Escape/fullscreen-exit pattern close with focus return.
- **Public docs:** release notes/changelog carried "hardware testing
  still pending" warning text and a wrong checksum filename
  (`SHA256SUMS.txt`); removed/corrected. Lesson: public files state what
  the app does; test limits belong in private reports.
