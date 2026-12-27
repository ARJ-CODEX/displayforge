// Fresh3 SEND-round regressions (Qwen4-Max non-blocking findings B1-B3,
// 2026-12-27) plus A.R.J link-icon / copy guards. Techniques: ISTQB
// equivalence partitioning + boundary values for the reflection parser,
// deterministic property/fuzz inputs, state-transition table for the
// countdown poll, decision table for the resolve message.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');

const line = refl =>
  'Screen 0: minimum 320 x 200, current 1920 x 1080, maximum 16384 x 16384\n' +
  `HDMI-1 connected primary 1920x1080+0+0 normal${refl ? ' ' + refl : ''} ` +
  '(normal left inverted right x axis y axis) 527mm x 296mm\n' +
  '   1920x1080     60.00*+\n';

test('B1: reflection equivalence classes parse and normalise', () => {
  const valid = new Map([
    ['x axis', 'x axis'], ['y axis', 'y axis'],
    ['X axis', 'x axis'], ['Y axis', 'y axis'],
    ['x and y axis', 'x and y axis'], ['X and Y axis', 'x and y axis'],
    ['x and Y axis', 'x and y axis'], ['X and y axis', 'x and y axis'],
    ['', null],
  ]);
  for (const [input, expected] of valid) {
    const p = core.parseXrandr(line(input));
    assert.equal(p.outputs.length, 1, `input ${JSON.stringify(input)} listed`);
    assert.equal(p.outputs[0].reflection, expected, `input ${JSON.stringify(input)}`);
    assert.equal(p.rejectedOutputs, 0);
  }
  // Downstream agreement: warning and report use the normalised value.
  const out = core.parseXrandr(line('X and Y axis')).outputs[0];
  assert.match(core.planWarnings({ output: out, mode: '1920x1080' }).join(' '),
    /reflected \(x and y axis\)/);
  const report = core.buildReportText({
    at: 0, hostname: 'h', session: { kind: 'x11' }, outputs: [out],
  });
  assert.match(report, /reflected x and y axis/);
});

test('B1: garbage reflection stays fail-closed (boundary values)', () => {
  for (const bad of ['z axis', 'x axis y axis', 'x and x axis', 'y and x axis',
    'xx axis', 'x axes', 'x  axis', 'x and y axes', 'axis', 'x-axis']) {
    const p = core.parseXrandr(line(bad));
    assert.equal(p.outputs.length, 0, `garbage ${JSON.stringify(bad)} rejected`);
    assert.equal(p.rejectedOutputs, 1, `garbage ${JSON.stringify(bad)} counted`);
  }
});

test('B1: property/fuzz — parser never throws, reflection always canonical', () => {
  const allowed = new Set([null, 'x axis', 'y axis', 'x and y axis']);
  const tokens = ['x', 'X', 'y', 'Y', 'axis', 'and', 'z', 'normal', 'left', '(', ')', ''];
  let seed = 0x5eed;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let i = 0; i < 2000; i++) {
    const n = 1 + Math.floor(rnd() * 4);
    const refl = Array.from({ length: n },
      () => tokens[Math.floor(rnd() * tokens.length)]).join(' ');
    const p = core.parseXrandr(line(refl));
    assert.ok(p.outputs.length + p.rejectedOutputs >= 1);
    for (const o of p.outputs) assert.ok(allowed.has(o.reflection),
      `non-canonical reflection ${JSON.stringify(o.reflection)} from ${JSON.stringify(refl)}`);
  }
});

/* Extract a pure helper from the renderer source and run it directly:
   app.js is a browser script with no module exports. */
function extractFn(src, name) {
  const m = src.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`));
  assert.ok(m, `${name} present in app.js`);
  return new Function(`${m[0]}; return ${name};`)();
}

test('B2: resolve message replaces stale error on success, fresh error on failure', () => {
  const app = read('app.js');
  const msg = extractFn(app, 'pendingResolveMessage');
  assert.deepEqual(msg({ ok: true }, 'Previous display mode restored.'),
    { error: false, text: 'Previous display mode restored.' });
  assert.deepEqual(msg({ ok: true }, 'Current display mode kept.'),
    { error: false, text: 'Current display mode kept.' });
  assert.deepEqual(msg({ ok: false, error: 'Revert failed again (nope).' }, 'x'),
    { error: true, text: 'Revert failed again (nope).' });
  assert.deepEqual(msg({ ok: false }, 'x'), { error: true, text: 'Failed.' });
  assert.deepEqual(msg(null, 'x'), { error: true, text: 'Failed.' });
  // Wiring: banner Retry/Keep writes the message into the plan area.
  assert.match(app, /pendingResolveMessage\(r, okText\)/);
  assert.match(app, /\$\('planPending'\)\.innerHTML = msg\.error/);
});

test('B3: countdown poll waits for in-flight or not-yet-attempted revert only', () => {
  const app = read('app.js');
  const waiting = extractFn(app, 'pendingPollWaiting');
  const table = [
    [null, false], [undefined, false],
    [{ inFlight: true, attempts: 0, lastError: null }, true],
    [{ inFlight: true, attempts: 1, lastError: 'x' }, true],
    [{ inFlight: false, attempts: 0, lastError: null }, true],  // not attempted yet
    [{ inFlight: false, attempts: 1, lastError: 'nope' }, false], // attempt failed
    [{ inFlight: false, attempts: 3, lastError: 'nope' }, false], // exhausted
  ];
  for (const [input, expected] of table)
    assert.equal(waiting(input), expected, JSON.stringify(input));
  assert.match(app, /if \(!pendingPollWaiting\(p\)\) break;/);
});

test('A.R.J icons: menu-only three links, allowlist, CSP, packaged assets', () => {
  const index = read('index.html');
  const main = read('main.js');
  const pkg = JSON.parse(read('package.json'));
  for (const url of ['https://github.com/ARJ-CODEX',
    'https://arj-apps.pages.dev', 'https://arj-donate.pages.dev']) {
    assert.ok(index.includes(`href="${url}"`), `${url} linked in menu`);
    assert.ok(main.includes(`'${url}'`), `${url} in openExternal allowlist`);
  }
  assert.match(index, /class="arj-links" aria-label="A\.R\.J links"/);
  assert.match(index, /<p class="arj-copy">© A\.R\.J<\/p>/);
  assert.equal((index.match(/arj-links/g) || []).length, 1, 'menu-only, no bottom footer');
  assert.match(index, /img-src 'self' data:/, 'CSP allows local icon images');
  assert.match(main, /will-navigate.*preventDefault/s, 'navigation stays locked');
  for (const f of ['arj-home.webp', 'arj-donate.webp']) {
    assert.ok(pkg.build.files.includes(f), `${f} packaged`);
    assert.ok(fs.statSync(path.join(root, f)).size > 0, `${f} present`);
  }
  const css = read('style.css');
  assert.match(css, /\.arj-links a\{width:46px;height:46px/);
  assert.match(css, /\.arj-links a:focus-visible/);
});

test('No visible "By A.R.J" copy; owner credit intact', () => {
  for (const f of ['index.html', 'README.md', 'GUIDE.md', 'guide.js', 'package.json']) {
    // Visible copy only: strip block comments (not user-visible).
    const visible = read(f).replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(visible, /by A\.R\.J/i, `${f} has no By A.R.J copy`);
  }
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.author, 'A.R.J');
  assert.match(pkg.build.linux.maintainer, /^A\.R\.J /);
});
