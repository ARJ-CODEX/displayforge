# Rust Assessment — DisplayForge

Owner: A.R.J. Rule: Rust only where a measured benefit exists, with a safe fallback.

## Hot path assessed

`xrandr --query` parsing: turning output/mode text into output, connected, and mode counts plus a mode checksum. This is the only repeated parsing DisplayForge does, and it happens on refresh and before planning, not in a tight loop. The other candidate paths are not hot: DRM connector files are a handful of small reads, `gsettings` values are single lines, and plan building is a few string joins. The safety-critical path (preview, confirmation, auto-revert) is timer and process management, where correctness matters and a native helper would add risk, not speed.

## Measurement

`cargo build --release --manifest-path rust/Cargo.toml`, then `node tools/bench.mjs`. Identical input for both implementations, identical output required (the benchmark fails on any mismatch, including the shared 64-output and 512-mode-per-output safety caps and duplicate-mode merging). Rust timing includes process spawn and stdin transfer, because that is how a helper would actually be used. The build machine was under shared load from parallel builds (load average about 3–4 on a small shared VM), so absolute times are pessimistic and vary between runs; the comparison direction is what matters, and it was consistent across two runs.

| Workload | JavaScript | Rust helper (incl. spawn) | Speedup |
|---|---|---|---|
| Typical: 2 outputs x 12 modes (27 lines) | 0.362 ms | 15.648 ms | 0.02x |
| Busy desk: 4 outputs x 40 modes (165 lines) | 2.949 ms | 29.736 ms | 0.10x |
| Synthetic large: 64 outputs x 500 modes (32,065 lines) | 631.188 ms | 165.060 ms | 3.82x |

A second run under heavier load measured 0.651 ms vs 39.299 ms (typical), 6.968 ms vs 34.983 ms (busy desk), and 709.943 ms vs 289.580 ms (synthetic large). Same direction in every case.

## Decision

Defer Rust; do not ship a helper. At realistic display counts (one to four outputs, tens of modes), process spawn alone costs one to two orders of magnitude more than the entire JavaScript parse, so a Rust helper would make every refresh slower. Rust only wins on a synthetic 64-output, 32,000-mode table that no desktop produces and that the safety caps truncate anyway. The JavaScript parser in `core.js` is therefore the shipped path, with output/mode caps, output-size caps, and command timeouts as its safety bounds. One JavaScript optimisation was kept from this review: duplicate-mode merging uses an index map instead of a linear scan, so parsing stays linear in mode count.

The benchmark source is kept in `rust/` so the decision can be re-measured if display counts or the refresh model change. Revisit if a future feature parses sustained high-volume display data (for example continuous EDID or mode-timing analysis), where a long-lived Rust process could amortise spawn cost. If Rust is ever shipped, the JavaScript parser remains the fallback when the helper is missing or fails.
