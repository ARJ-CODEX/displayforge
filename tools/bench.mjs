// DisplayForge Rust vs JavaScript xrandr-parsing benchmark by A.R.J.
// Workload: parsing xrandr --query text into output/connected/mode counts
// and a mode checksum. Identical input, identical output required.
// Build first:  cargo build --release --manifest-path rust/Cargo.toml
// Run:          node tools/bench.mjs
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const core = createRequire(import.meta.url)('../core.js');
const BIN = new URL('../rust/target/release/displayforge-xrandr', import.meta.url).pathname;
if (!fs.existsSync(BIN)) {
  console.error('Rust helper not built. Run: cargo build --release --manifest-path rust/Cargo.toml');
  process.exit(2);
}
function jsParse(text) {
  const parsed = core.parseXrandr(text);
  return {
    outputs: parsed.outputs.length,
    connected: parsed.outputs.filter(o => o.connected).length,
    modes: parsed.outputs.reduce((a, o) => a + o.modes.length, 0),
    checksum: parsed.outputs.reduce((a, o) =>
      a + o.modes.reduce((b, m) => b + m.width * 100000 + m.height, 0), 0),
  };
}
function rustParse(text) {
  const r = spawnSync(BIN, [], { input: text, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(r.stdout.trim());
}
function synthetic(outputCount, modesPerOutput) {
  const lines = ['Screen 0: minimum 320 x 200, current 3840 x 1080, maximum 16384 x 16384'];
  const resolutions = [[3840, 2160], [2560, 1440], [1920, 1080], [1680, 1050],
    [1600, 900], [1366, 768], [1280, 720], [1024, 768], [800, 600], [640, 480]];
  for (let i = 0; i < outputCount; i++) {
    const name = i === 0 ? 'eDP-1' : `DP-${i}`;
    lines.push(`${name} connected${i === 0 ? ' primary' : ''} 1920x1080+${i * 1920}+0 ` +
      '(normal left inverted right x axis y axis) 344mm x 194mm');
    for (let m = 0; m < modesPerOutput; m++) {
      const [w, h] = resolutions[m % resolutions.length];
      // Unique mode names per output so the duplicate-merge rule is equal.
      const width = w + Math.floor(m / resolutions.length);
      lines.push(`   ${width}x${h}     60.00${m === 0 ? '*+' : ''}  59.94`);
    }
  }
  return lines.join('\n') + '\n';
}
function bench(label, text, runs) {
  const jsOut = jsParse(text), rustOut = rustParse(text);
  const identical = JSON.stringify(jsOut) === JSON.stringify(rustOut);
  let t = performance.now();
  for (let i = 0; i < runs; i++) jsParse(text);
  const jsMs = (performance.now() - t) / runs;
  t = performance.now();
  for (let i = 0; i < runs; i++) rustParse(text);
  const rustMs = (performance.now() - t) / runs;
  const result = { label, lines: text.split('\n').length - 1, runs, identical,
    jsMsPerParse: +jsMs.toFixed(3), rustMsPerParseInclSpawn: +rustMs.toFixed(3),
    speedupInclSpawn: +(jsMs / rustMs).toFixed(2), output: jsOut };
  console.log(JSON.stringify(result, null, 2));
  return result;
}
// Realistic workloads: a laptop + external monitor, a busy 4-output desk,
// and a large synthetic table no desktop produces.
const results = [];
results.push(bench('typical 2 outputs x 12 modes', synthetic(2, 12), 300));
results.push(bench('busy desk 4 outputs x 40 modes', synthetic(4, 40), 300));
results.push(bench('synthetic large 64 outputs x 500 modes (caps apply)', synthetic(64, 500), 20));
if (results.some(r => !r.identical)) { console.error('OUTPUT MISMATCH'); process.exit(1); }
console.log('All outputs identical between JavaScript and Rust.');
