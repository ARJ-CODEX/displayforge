// Deep self bug-hunt regression tests by A.R.J (2026-12-25).
// Every test here pins a bug verified against the pre-fix source.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const { createEngine, sanitizeEnv, isTrustedExecutable } = require('../engine.js');
const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('runner decodes multi-byte UTF-8 split across pipe chunks', async () => {
  const engine = createEngine({ mock: true });
  const sample = '€uro 😀 نمایشگر';
  const script = 'const b=Buffer.from(process.argv[1],"utf8");' +
    '(async()=>{for(const byte of b){process.stdout.write(Buffer.from([byte]));' +
    'process.stderr.write(Buffer.from([byte]));await new Promise(r=>setTimeout(r,2));}})();';
  const r = await engine.runProcess(process.execPath, ['-e', script, sample],
    { timeoutMs: 10000 });
  assert.equal(r.code, 0);
  assert.equal(r.out, sample);
  assert.equal(r.err, sample);
  await engine.shutdown();
});

test('runner output cap is byte-counted and flagged, never silent', async () => {
  const engine = createEngine({ mock: true });
  const r = await engine.runProcess(process.execPath,
    ['-e', 'process.stdout.write("x".repeat(3000000))'],
    { timeoutMs: 10000, maxBuffer: 2000000 });
  assert.equal(r.maxBufferExceeded, true);
  assert.ok(Buffer.byteLength(r.out) <= 2000000 + 4, `out ${r.out.length}`);
  await engine.shutdown();
});

test('no per-chunk decode patterns remain in engine.js', () => {
  const src = read('engine.js');
  assert.doesNotMatch(src, /out \+= d;/);
  assert.doesNotMatch(src, /const text = d\.toString\(\)/);
  assert.match(src, /StringDecoder/);
});

test('parseXrandr: reflected outputs, duplicates, hostile geometry', () => {
  const parsed = core.parseXrandr([
    'Screen 0: minimum 320 x 200, current 1920 x 1080, maximum 16384 x 16384',
    'HDMI-1 connected primary 1920x1080+0+0 left x axis (normal left inverted right x axis y axis) 527mm x 296mm',
    '   1920x1080     60.00*+',
    'DP-1 connected 1920x1080+1920+0 x axis (normal left inverted right x axis y axis) 527mm x 296mm',
    '   1920x1080     60.00*',
    'HDMI-1 connected 1280x720+0+0 (normal) 527mm x 296mm',
    '   1280x720     60.00',
    `DP-2 connected ${'9'.repeat(400)}x1080+0+0 (normal) 527mm x 296mm`,
    '   1920x1080     60.00',
  ].join('\n'));
  assert.deepEqual(parsed.outputs.map(o => o.name), ['HDMI-1', 'DP-1']);
  assert.equal(parsed.outputs[0].rotation, 'left');
  assert.equal(parsed.outputs[0].reflection, 'x axis');
  assert.equal(parsed.outputs[1].reflection, 'x axis');
  assert.equal(parsed.rejectedOutputs, 2, 'duplicate + hostile geometry counted');
  assert.ok(parsed.outputs.every(o => Number.isFinite(o.width)));
});

test('parseXrandr: rates capped and counted, custom modes counted', () => {
  const lines = ['DP-1 connected 1920x1080+0+0 (normal) 520mm x 290mm',
    '   1920x1080_60.00     60.00*+'];
  for (let i = 0; i < 20; i++) {
    const rates = [];
    for (let j = 0; j < 64; j++) rates.push((10 + i * 0.64 + j * 0.01).toFixed(2));
    lines.push(`   1920x1080     ${rates.join(' ')}`);
  }
  const parsed = core.parseXrandr(lines.join('\n'));
  assert.equal(parsed.rejectedModes, 1);
  assert.equal(parsed.outputs[0].modes[0].rates.length, core.MAX_RATES_PER_MODE);
  assert.ok(parsed.truncatedRates > 0);
});

test('classifySession: explicit tty fails closed even with DISPLAY', () => {
  assert.equal(core.classifySession({ XDG_SESSION_TYPE: 'tty', DISPLAY: ':0' }).canApply, false);
  assert.equal(core.classifySession({ XDG_SESSION_TYPE: 'x11' }).canApply, false);
  assert.equal(core.classifySession({ XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }).canApply, true);
});

test('auto-revert restores the previous primary display', async () => {
  const engine = createEngine({ mock: true, revertMs: 60000 });
  const plan = await engine.createPlan(
    { output: 'HDMI-1', mode: '1280x720', rate: 60, primary: true });
  assert.match(plan.revertCommand, /&& xrandr --output eDP-1 --primary$/);
  const applied = await engine.applyPlan(plan.token, true);
  assert.equal(applied.ok, true);
  let snap = await engine.snapshot([]);
  assert.deepEqual(snap.outputs.filter(o => o.primary).map(o => o.name), ['HDMI-1']);
  const reverted = await engine.revertNow(applied.keepToken);
  assert.equal(reverted.ok, true, JSON.stringify(reverted));
  snap = await engine.snapshot([]);
  assert.deepEqual(snap.outputs.filter(o => o.primary).map(o => o.name), ['eDP-1']);
  assert.equal(snap.outputs[1].currentMode, '1920x1080');
  await engine.shutdown();
});

test('stale display plan is refused after state drift', async () => {
  const engine = createEngine({ mock: true, revertMs: 60000 });
  const stale = await engine.createPlan({ output: 'HDMI-1', mode: '1280x720', rate: 60 });
  const fresh = await engine.createPlan({ output: 'HDMI-1', mode: '1920x1080', rate: 59.94 });
  const applied = await engine.applyPlan(fresh.token, true);
  assert.equal(applied.ok, true);
  assert.equal(engine.keepPlan(applied.keepToken).ok, true);
  const refused = await engine.applyPlan(stale.token, true);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /changed since the preview/);
  const snap = await engine.snapshot([]);
  assert.equal(snap.outputs[1].currentRate, 59.94, 'drifted state untouched');
  await engine.shutdown();
});

test('stale night-light plan is refused after value drift', async () => {
  const engine = createEngine({ mock: true });
  const stale = await engine.createNightLightPlan({ enabled: true, temperature: 3000 });
  const fresh = await engine.createNightLightPlan({ enabled: true, temperature: 3200 });
  assert.equal((await engine.applyPlan(fresh.token, true)).ok, true);
  const refused = await engine.applyPlan(stale.token, true);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /changed since the preview/);
  await engine.shutdown();
});

test('throwing runner during revert retains the pending record', async () => {
  let appliedMode = false, throwOnce = true;
  const runner = async (cmd, args) => {
    if (args.includes('--query')) {
      const mode = appliedMode ? '1280x720' : '1920x1080';
      return { code: 0, err: '', out:
        'Screen 0: minimum 320 x 200, current 1920 x 1080, maximum 16384 x 16384\n' +
        `eDP-1 connected primary ${mode}+0+0 (normal left inverted right) 344mm x 194mm\n` +
        `   ${mode}     60.03*+\n   1920x1080     60.03+\n   1280x720     60.00\n` };
    }
    if (args.includes('1280x720')) { appliedMode = true; return { code: 0, out: '', err: '' }; }
    if (args.includes('1920x1080')) {
      if (throwOnce) { throwOnce = false; throw new Error('runner exploded'); }
      appliedMode = false; return { code: 0, out: '', err: '' };
    }
    return { code: 0, out: '', err: '' };
  };
  const engine = createEngine({ mock: false, env: { DISPLAY: ':0' }, runner,
    xrandrPath: '/usr/bin/xrandr', gsettingsPath: '/usr/bin/gsettings',
    drmRoot: '/nonexistent-displayforge-drm', revertMs: 60000, revertRetryMs: 60000 });
  const plan = await engine.createPlan({ output: 'eDP-1', mode: '1280x720' });
  const applied = await engine.applyPlan(plan.token, true);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const failed = await engine.revertNow(applied.keepToken);
  assert.equal(failed.ok, false);
  assert.ok(engine.pendingStatus(), 'pending record retained after throw');
  assert.match(engine.pendingStatus().lastError, /runner exploded/);
  const retried = await engine.revertNow(applied.keepToken);
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(engine.pendingStatus(), null);
  await engine.shutdown();
});

test('night-light partial failure rolls back known fields only', async () => {
  const sets = [];
  const runner = async (cmd, args) => {
    if (args[0] === 'get' && args[2] === 'night-light-enabled') {
      return { code: 0, out: sets.includes('night-light-enabled=false') ? 'false\n' : 'false\n', err: '' };
    }
    if (args[0] === 'get' && args[2] === 'night-light-temperature') {
      return { code: 1, out: '', err: 'no temperature' };
    }
    if (args[0] === 'get') return { code: 0, out: 'true\n', err: '' };
    if (args[0] === 'set') {
      sets.push(`${args[2]}=${args[3]}`);
      if (args[2] === 'night-light-temperature' && args[3] === '3000') {
        return { code: 1, out: '', err: 'set temperature failed' };
      }
      return { code: 0, out: '', err: '' };
    }
    return { code: 0, out: '', err: '' };
  };
  const engine = createEngine({ mock: false, env: { DISPLAY: ':0' }, runner,
    xrandrPath: null, gsettingsPath: '/usr/bin/gsettings',
    drmRoot: '/nonexistent-displayforge-drm' });
  const plan = await engine.createNightLightPlan({ enabled: true, temperature: 3000 });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.previous, { enabled: false, temperature: null });
  const applied = await engine.applyPlan(plan.token, true);
  assert.equal(applied.ok, false);
  assert.ok(sets.includes('night-light-enabled=true'), 'enabled was set');
  assert.ok(sets.includes('night-light-enabled=false'), 'known field rolled back');
  assert.match(applied.error, /Previous values were restored/);
  await engine.shutdown();
});

test('plans are capped and concurrent snapshots coalesce', async () => {
  const engine = createEngine({ mock: true });
  for (let i = 0; i < 40; i++) {
    await engine.createNightLightPlan({ enabled: true, temperature: 2700 });
  }
  assert.ok(engine.planCount() <= 16, `plans ${engine.planCount()}`);
  await engine.shutdown();

  let queries = 0;
  const runner = async (cmd, args) => {
    if (args.includes('--query')) {
      queries++;
      await sleep(30);
      return { code: 0, err: '', out:
        'Screen 0: minimum 320 x 200, current 1920 x 1080, maximum 16384 x 16384\n' +
        'eDP-1 connected primary 1920x1080+0+0 (normal) 344mm x 194mm\n' +
        '   1920x1080     60.03*+\n' };
    }
    return { code: 0, out: 'false\n', err: '' };
  };
  const e2 = createEngine({ mock: false, env: { DISPLAY: ':0' }, runner,
    xrandrPath: '/usr/bin/xrandr', gsettingsPath: '/usr/bin/gsettings',
    drmRoot: '/nonexistent-displayforge-drm' });
  const snaps = await Promise.all([e2.snapshot([]), e2.snapshot([]), e2.snapshot([])]);
  assert.equal(queries, 1, 'one xrandr query for three concurrent snapshots');
  assert.ok(snaps.every(s => s.outputs.length === 1));
  await e2.shutdown();
});

test('spawn environment is cleaned and helpers must be trusted', () => {
  const env = sanitizeEnv({ DISPLAY: ':0', LD_PRELOAD: '/tmp/evil.so',
    DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib', GSETTINGS_SCHEMA_DIR: '/tmp/schemas',
    PATH: '/tmp/bin:/usr/bin', HOME: '/home/user' });
  assert.equal(env.DISPLAY, ':0');
  assert.equal(env.HOME, '/home/user');
  assert.equal(env.PATH, '/usr/bin:/bin');
  assert.ok(!('LD_PRELOAD' in env) && !('DYLD_INSERT_LIBRARIES' in env));
  assert.ok(!('GSETTINGS_SCHEMA_DIR' in env));
  const tmp = path.join(os.tmpdir(), `displayforge-fake-helper-${process.pid}`);
  fs.writeFileSync(tmp, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  try { assert.equal(isTrustedExecutable(tmp), false); }
  finally { fs.unlinkSync(tmp); }
  if (fs.existsSync('/usr/bin/gsettings')) {
    assert.equal(isTrustedExecutable('/usr/bin/gsettings'), true);
  }
});

test('report text neutralises hostile monitor labels', () => {
  const text = core.buildReportText({
    generatedAt: '2026-12-25T00:00:00.000Z', session: { kind: 'x11' },
    outputs: [], drm: [],
    electronDisplays: [{ label: '=cmd|calc\nForged: yes', size: { width: 1, height: 2 },
      bounds: { x: 0, y: 0 }, scaleFactor: 1, rotation: 0 }],
    nightLight: {}, scaling: {},
    rejectedModes: 2, truncatedRates: 3,
  });
  assert.ok(!text.split('\n').some(l => l.startsWith('Forged:')));
  assert.match(text, /'=cmd\|calc Forged: yes/);
  assert.match(text, /2 mode line\(s\) not listed/);
  assert.match(text, /3 refresh rate\(s\) beyond the safety cap/);
  const drm = core.shapeDrmConnector('card0-DP-1', 'connected', 'enabled', 'On',
    Array.from({ length: 600 }, (_, i) => `${1000 + i}x700`).join('\n'));
  assert.equal(drm.modeCount, core.MAX_MODES_PER_OUTPUT);
  assert.equal(drm.modesTruncated, 600 - core.MAX_MODES_PER_OUTPUT);
});

test('concurrent shutdown calls share one shutdown', async () => {
  const engine = createEngine({ mock: true, revertMs: 60000 });
  const plan = await engine.createPlan({ output: 'eDP-1', mode: '1280x720', rate: 60 });
  await engine.applyPlan(plan.token, true);
  const [a, b] = await Promise.all([engine.shutdown(), engine.shutdown()]);
  assert.equal(a, b);
  assert.equal(a.reverted, true);
  assert.equal(engine.pendingStatus(), null);
});

test('main process: IPC sender guard, atomic export, busy quit', () => {
  const main = read('main.js');
  assert.match(main, /event\.sender !== win\.webContents/);
  assert.match(main, /senderFrame/);
  assert.match(main, /will-attach-webview/);
  assert.match(main, /setPermissionRequestHandler/);
  assert.match(main, /isSymbolicLink\(\)/);
  assert.match(main, /export read-back mismatch/);
  assert.match(main, /engine\.isBusy\(\)/);
  assert.doesNotMatch(main, /fsp\.writeFile\(filePath/);
});

test('renderer: busy guards, timestamp countdown, pattern exit paths', () => {
  const app = read('app.js');
  assert.match(app, /planBusy/);
  assert.match(app, /pendingBusy/);
  assert.match(app, /refreshSeq/);
  assert.match(app, /result\.revertAt/);
  assert.match(app, /patternStage'\)\.addEventListener\('click', closePattern\)/);
  assert.match(app, /fullscreenchange/);
  assert.match(app, /invalidatePlanPreview/);
  assert.match(app, /invalidateNightPreview/);
  const html = read('index.html');
  assert.match(html, /id="planModeNote"/);
  assert.match(html, /max="10000"/);
  assert.match(read('style.css'), /\.pattern-thumb\{display:block/);
});

test('public docs carry no pending-testing warnings or wrong checksum name', () => {
  for (const f of ['README.md', 'GUIDE.md', 'guide.js', 'CHANGELOG.md', 'RELEASE_NOTES.md']) {
    const text = read(f);
    assert.doesNotMatch(text, /still pending/, f);
    assert.doesNotMatch(text, /SHA256SUMS\.txt/, f);
  }
  assert.ok(fs.existsSync(path.join(root, '.github/workflows/test.yml')));
  assert.match(read('.gitignore'), /node_modules\//);
  assert.match(read('.gitignore'), /dist\//);
});
