// Deep self bug-hunt regression tests by A.R.J (2026-12-26, fresh2).
// Every test here pins a bug verified against the pre-fix source with a
// probe: stale primary restore, enabled-without-current-mode reverting
// to off, partial apply failure left unreverted, verify-failure revert
// claimed restored on exit codes alone, night-light rollback claimed
// restored without read-back, exhausted retries still promised, failed
// shutdown dropping the pending record, duplicate-mode current flags
// lost, one-line rate truncation uncounted, coalesced stale snapshot
// answering post-mutation requests, IPC file-URL encoding, and
// signal-killed children stalling quit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const { createEngine } = require('../engine.js');
const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const THREE = [
  'Screen 0: minimum 320 x 200, current 5760 x 1080, maximum 16384 x 16384',
  'eDP-1 connected primary 1920x1080+0+0 (normal left inverted right) 344mm x 194mm',
  '   1920x1080     60.00*+', '   1280x720     60.00',
  'HDMI-1 connected 1920x1080+1920+0 (normal left inverted right) 527mm x 296mm',
  '   1920x1080     60.00*+', '   1280x720     60.00',
  'DP-1 connected 1920x1080+3840+0 (normal left inverted right) 527mm x 296mm',
  '   1920x1080     60.00*+', '   1280x720     60.00', '',
].join('\n');

test('stale plan refused when the primary display changed since preview', async () => {
  const engine = createEngine({ mock: true, mockXrandr: THREE, revertMs: 60000 });
  const stale = await engine.createPlan(
    { output: 'HDMI-1', mode: '1280x720', rate: 60, primary: true });
  assert.equal(stale.ok, true);
  const other = await engine.createPlan(
    { output: 'DP-1', mode: '1920x1080', rate: 60, primary: true });
  const applied = await engine.applyPlan(other.token, true);
  assert.equal(applied.ok, true);
  assert.equal(engine.keepPlan(applied.keepToken).ok, true);
  const refused = await engine.applyPlan(stale.token, true);
  assert.equal(refused.ok, false, 'primary drift must refuse the stale plan');
  assert.match(refused.error, /primary display changed since the preview/);
  const snap = await engine.snapshot([]);
  assert.deepEqual(snap.outputs.filter(o => o.primary).map(o => o.name), ['DP-1'],
    'intervening primary untouched');
  assert.equal(snap.outputs[1].currentMode, '1920x1080', 'stale mode not applied');
  await engine.shutdown();
});

test('enabled output without a reported current mode cannot be planned', async () => {
  const parsed = core.parseXrandr(
    'eDP-1 connected primary 1920x1080+0+0 (normal) 344mm x 194mm\n' +
    '   1920x1080     60.00+\n   1280x720     60.00\n');
  assert.equal(parsed.outputs[0].enabled, true);
  assert.equal(parsed.outputs[0].currentMode, null);
  const engine = createEngine({ mock: true, revertMs: 60000, mockXrandr:
    'Screen 0: minimum 320 x 200, current 1920 x 1080, maximum 16384 x 16384\n' +
    'eDP-1 connected primary 1920x1080+0+0 (normal) 344mm x 194mm\n' +
    '   1920x1080     60.00+\n   1280x720     60.00\n' });
  const plan = await engine.createPlan({ output: 'eDP-1', mode: '1280x720', rate: 60 });
  assert.equal(plan.ok, false);
  assert.match(plan.error, /cannot guarantee an exact auto-revert/);
  await engine.shutdown();
});

function modeRunner(state) {
  return async (cmd, args) => {
    if (args.includes('--query')) {
      const m = state.mode;
      return { code: 0, err: '', out:
        'Screen 0: minimum 320 x 200, current 1920 x 1080, maximum 16384 x 16384\n' +
        `eDP-1 connected primary ${m}+0+0 (normal) 344mm x 194mm\n` +
        `   1920x1080     60.00${m === '1920x1080' ? '*+' : '+'}\n` +
        `   1280x720     60.00${m === '1280x720' ? '*' : ''}\n` +
        `   1024x768     60.00${m === '1024x768' ? '*' : ''}\n` };
    }
    return state.onCommand(args);
  };
}
function runnerEngine(runner, extra = {}) {
  return createEngine({ mock: false, env: { DISPLAY: ':0' }, runner,
    xrandrPath: '/usr/bin/xrandr', gsettingsPath: '/usr/bin/gsettings',
    drmRoot: '/nonexistent-displayforge-drm', revertMs: 60000,
    revertRetryMs: 60000, ...extra });
}

test('partial apply failure restores and verifies the previous mode', async () => {
  const state = { mode: '1920x1080', onCommand(args) {
    if (args.includes('1280x720')) { state.mode = '1280x720'; return { code: 1, out: '', err: 'primary failed after mode' }; }
    if (args.includes('1920x1080')) { state.mode = '1920x1080'; return { code: 0, out: '', err: '' }; }
    return { code: 0, out: 'false\n', err: '' };
  } };
  const engine = runnerEngine(modeRunner(state));
  const plan = await engine.createPlan({ output: 'eDP-1', mode: '1280x720', rate: 60 });
  const refused = await engine.applyPlan(plan.token, true);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /refused/);
  assert.match(refused.error, /previous mode was verified/);
  assert.equal(state.mode, '1920x1080', 'partial change reverted');
  assert.equal(engine.pendingStatus(), null);
  await engine.shutdown();
});

test('verify-failure revert is verified by read-back, retained on failure', async () => {
  const state = { mode: '1920x1080', onCommand(args) {
    if (args.includes('1280x720')) { state.mode = '1024x768'; return { code: 0, out: '', err: '' }; }
    if (args.includes('1920x1080')) return { code: 0, out: '', err: '' }; // lies: mode stays
    return { code: 0, out: 'false\n', err: '' };
  } };
  const engine = runnerEngine(modeRunner(state), { revertRetryMs: 20 });
  const plan = await engine.createPlan({ output: 'eDP-1', mode: '1280x720', rate: 60 });
  const refused = await engine.applyPlan(plan.token, true);
  assert.equal(refused.ok, false);
  assert.doesNotMatch(refused.error, /was restored/);
  assert.match(refused.error, /will retry automatically/);
  assert.ok(engine.pendingStatus(), 'pending record retained for retry');
  assert.equal(engine.pendingStatus().willRetry, true);
  const shut = await engine.shutdown();
  assert.equal(shut.ok, false, 'shutdown cannot revert either and says so');
  await sleep(200); // bounded retries exhaust; no ref'd timer left behind
  assert.equal(engine.pendingStatus().willRetry, false);
});

test('night-light rollback is verified by read-back, not exit codes', async () => {
  const vals = { 'night-light-enabled': 'false',
    'night-light-temperature': '2700', 'night-light-schedule-automatic': 'true' };
  const runner = async (cmd, args) => {
    if (args[0] === 'get') return { code: 0, out: vals[args[2]] + '\n', err: '' };
    if (args[0] === 'set') {
      if (args[2] === 'night-light-temperature' && args[3] === '3000') {
        return { code: 1, out: '', err: 'temp fail' };
      }
      if (args[2] === 'night-light-enabled' && args[3] === 'true') vals[args[2]] = 'true';
      if (args[2] === 'night-light-temperature') vals[args[2]] = args[3];
      // Rollback enabled=false lies: exit 0, value unchanged.
      return { code: 0, out: '', err: '' };
    }
    return { code: 0, out: '', err: '' };
  };
  const engine = createEngine({ mock: false, env: { DISPLAY: ':0' }, runner,
    xrandrPath: null, gsettingsPath: '/usr/bin/gsettings',
    drmRoot: '/nonexistent-displayforge-drm' });
  const plan = await engine.createNightLightPlan({ enabled: true, temperature: 3000 });
  const refused = await engine.applyPlan(plan.token, true);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /could not be fully restored/);
  assert.equal(vals['night-light-enabled'], 'true');
  await engine.shutdown();
});

test('exhausted revert retries are reported honestly, shutdown retains record', async () => {
  const state = { mode: '1920x1080', onCommand(args) {
    if (args.includes('1280x720')) { state.mode = '1280x720'; return { code: 0, out: '', err: '' }; }
    if (args.includes('1920x1080')) return { code: 1, out: '', err: 'revert boom' };
    return { code: 0, out: 'false\n', err: '' };
  } };
  const engine = runnerEngine(modeRunner(state), { revertMs: 20, revertRetryMs: 20 });
  const plan = await engine.createPlan({ output: 'eDP-1', mode: '1280x720', rate: 60 });
  const applied = await engine.applyPlan(plan.token, true);
  assert.equal(applied.ok, true);
  await sleep(300);
  const pending = engine.pendingStatus();
  assert.ok(pending, 'record retained after retries exhausted');
  assert.equal(pending.willRetry, false);
  assert.ok(pending.attempts >= 3);
  const manual = await engine.revertNow(applied.keepToken);
  assert.equal(manual.ok, false);
  assert.match(manual.error, /retries are exhausted/);
  const first = await engine.shutdown();
  assert.equal(first.ok, false, 'failed shutdown reported, not hidden');
  assert.ok(engine.pendingStatus(), 'pending record retained after failed shutdown');
  const second = await engine.shutdown();
  assert.equal(second.ok, false, 'later shutdown retries instead of replaying memo');
  assert.ok(engine.pendingStatus());
});

test('parseXrandr: duplicate-mode markers merge, one current, rates counted', () => {
  const dup = core.parseXrandr(
    'eDP-1 connected 1920x1080+0+0 (normal) 344mm x 194mm\n' +
    '   1920x1080     60.00  59.94\n   1920x1080     60.00*+  50.00\n');
  assert.deepEqual(dup.outputs[0].modes[0].rates.map(r => [r.hz, r.current, r.preferred]),
    [[60, true, true], [59.94, false, false], [50, false, false]]);
  const multi = core.parseXrandr(
    'eDP-1 connected 1920x1080+0+0 (normal) 344mm x 194mm\n' +
    '   1920x1080     60.00*\n   1280x720     60.00*\n');
  assert.deepEqual(multi.outputs[0].modes.map(m => m.current), [false, true]);
  assert.equal(multi.outputs[0].currentMode, '1280x720');
  const rates = Array.from({ length: 100 }, (_, i) => (10 + i * 0.5).toFixed(2)).join(' ');
  const capped = core.parseXrandr(
    `eDP-1 connected 1920x1080+0+0 (normal) 344mm x 194mm\n   1920x1080     ${rates}\n`);
  assert.equal(capped.outputs[0].modes[0].rates.length, core.MAX_RATES_PER_MODE);
  assert.ok(capped.truncatedRates >= 36, `truncatedRates ${capped.truncatedRates}`);
});

test('snapshot after a mutation is never answered by a pre-mutation snapshot', async () => {
  let mode = '1920x1080';
  const runner = async (cmd, args) => {
    if (args.includes('--query')) {
      const m = mode;
      await sleep(50);
      return { code: 0, err: '', out:
        'Screen 0: minimum 320 x 200, current 1920 x 1080, maximum 16384 x 16384\n' +
        `eDP-1 connected primary ${m}+0+0 (normal) 344mm x 194mm\n` +
        `   1920x1080     60.00${m === '1920x1080' ? '*+' : '+'}\n` +
        `   1280x720     60.00${m === '1280x720' ? '*' : ''}\n` };
    }
    if (args.includes('1280x720')) { mode = '1280x720'; return { code: 0, out: '', err: '' }; }
    return { code: 0, out: 'false\n', err: '' };
  };
  const engine = runnerEngine(runner, { revertRetryMs: 20 });
  const plan = await engine.createPlan({ output: 'eDP-1', mode: '1280x720', rate: 60 });
  const stalePromise = engine.snapshot([]);
  const applied = await engine.applyPlan(plan.token, true);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const fresh = await engine.snapshot([]);
  assert.equal(fresh.outputs[0].currentMode, '1280x720',
    'post-mutation snapshot reads post-mutation state');
  await stalePromise;
  await engine.shutdown(); // revert cannot verify in this stub; retries exhaust
  await sleep(200);
});

test('main/renderer: file-URL IPC guard, failed-revert dialog, retry wording', () => {
  const main = read('main.js');
  assert.match(main, /pathToFileURL/);
  assert.match(main, /arjConfirmExitDespiteFailedRevert/);
  assert.match(main, /buttons: \['Stay', 'Exit anyway'\]/);
  assert.match(main, /snapshotFresh/);
  const app = read('app.js');
  assert.match(app, /willRetry/);
  assert.match(app, /modeRowBudget = 256/);
  assert.match(app, /displaysSignature/);
  assert.doesNotMatch(read('style.css'), /backdrop-filter/);
});
