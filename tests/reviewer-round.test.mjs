// Reviewer-round regressions (Qwen SEND-with-findings, 2026-12-26).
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

const XR = [
  'Screen 0: minimum 320 x 200, current 1920 x 1080, maximum 16384 x 16384',
  'eDP-1 connected primary 1920x1080+0+0 (normal left inverted right) 344mm x 194mm',
  '   1920x1080     60.00*+', '   1280x720     60.00',
  'HDMI-1 connected (normal left inverted right) 527mm x 296mm',
  '   1920x1080     60.00+', '   1280x720     60.00', '',
].join('\n');

test('Bug1: snapshot shows in-flight revert, never a false restored state', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  let calls = 0, hdmiOn = false;
  const engine = createEngine({ mock: false, env: { DISPLAY: ':0' },
    xrandrPath: 'xrandr', revertMs: 60000, revertRetryMs: 60000,
    runner: async (cmd, args) => {
      calls++;
      if (args[0] === '--query') return { code: 0, err: '', out: hdmiOn
        ? XR.replace('HDMI-1 connected (normal', 'HDMI-1 connected 1280x720+0+0 (normal')
            .replace(/1280x720     60\.00\n$/, '1280x720     60.00*\n')
        : XR };
      if (args.includes('--off')) { await gate; hdmiOn = false; return { code: 0, out: '', err: '' }; }
      if (args.includes('--mode')) hdmiOn = true;
      return { code: 0, out: '', err: '' };
    } });
  const plan = await engine.createPlan({ output: 'HDMI-1', mode: '1280x720', rate: 60 });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  const applied = await engine.applyPlan(plan.token, true);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const reverting = engine.autoRevert();
  await sleep(30);
  const snap = await engine.snapshot([]);
  assert.ok(snap.pendingRevert, 'pending record visible while revert runs');
  assert.equal(snap.pendingRevert.inFlight, true);
  assert.equal(engine.pendingStatus().inFlight, true);
  release();
  await reverting;
  assert.ok(calls > 0);
  await engine.shutdown();
});

test('Bug2: retained failed revert can be retried or resolved in-app', async () => {
  let failRevert = true;
  const engine = createEngine({ mock: false, env: { DISPLAY: ':0' },
    xrandrPath: 'xrandr', revertMs: 60000, revertRetryMs: 60000,
    runner: async (cmd, args) => {
      if (args[0] === '--query') return { code: 0, out: XR, err: '' };
      if (args.includes('--off') && failRevert) return { code: 1, out: '', err: 'nope' };
      return { code: 0, out: '', err: '' };
    } });
  const plan = await engine.createPlan({ output: 'HDMI-1', mode: '1280x720', rate: 60 });
  const applied = await engine.applyPlan(plan.token, true);
  // Apply verify fails against static XR (HDMI still off) -> revert fails -> retained.
  assert.equal(applied.ok, false);
  assert.ok(engine.pendingStatus(), 'record retained');
  const blocked = await engine.createPlan({ output: 'HDMI-1', mode: '1280x720', rate: 60 });
  assert.equal(blocked.ok, false, 'locked while retained');
  const retryFail = await engine.retryPending();
  assert.equal(retryFail.ok, false);
  assert.ok(engine.pendingStatus(), 'still retained after failed manual retry');
  failRevert = false;
  const retryOk = await engine.retryPending();
  assert.equal(retryOk.ok, true, JSON.stringify(retryOk));
  assert.equal(engine.pendingStatus(), null, 'lock cleared by manual retry');
  // Resolve path: retain again, then keep current mode.
  failRevert = true;
  const plan2 = await engine.createPlan({ output: 'HDMI-1', mode: '1280x720', rate: 60 });
  await engine.applyPlan(plan2.token, true);
  assert.ok(engine.pendingStatus());
  assert.equal(engine.resolvePending().ok, true);
  assert.equal(engine.pendingStatus(), null, 'lock cleared by resolve');
  await engine.shutdown();
});

test('Bug3: shutdown past wait while applying reports failure, not clean exit', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const engine = createEngine({ mock: false, env: { DISPLAY: ':0' },
    xrandrPath: 'xrandr', revertMs: 60000, shutdownWaitMs: 60,
    runner: async (cmd, args) => {
      if (args[0] === '--query') return { code: 0, out: XR, err: '' };
      if (args[0] === '--output') await gate;
      return { code: 0, out: '', err: '' };
    } });
  const plan = await engine.createPlan({ output: 'HDMI-1', mode: '1280x720', rate: 60 });
  const applying = engine.applyPlan(plan.token, true);
  await sleep(30);
  const shut = await engine.shutdown();
  assert.equal(shut.ok, false, 'mid-apply shutdown must not claim clean exit');
  assert.match(shut.error, /still being applied or reverted/);
  release();
  await applying;
  await engine.shutdown();
});

test('minor: enabling an off output carries explicit --pos 0x0', () => {
  const { outputs } = core.parseXrandr(XR);
  const v = core.validatePlanRequest(
    { output: 'HDMI-1', mode: '1280x720', rate: 60 }, outputs,
    core.classifySession({ DISPLAY: ':0' }));
  assert.equal(v.ok, true);
  assert.ok(core.buildApplyArgs(v).join(' ').includes('--pos 0x0'));
});

test('minor: reportName neutralises every formula lead incl. -5', () => {
  for (const s of ['=1+1', '+1+1', '-5', '-x', '@SUM(A1)', '|calc', '%x', '\t=1+1', '  =1+1']) {
    assert.ok(core.reportName(s).startsWith("'"), JSON.stringify(s));
  }
  assert.equal(core.reportName('HDMI-1'), 'HDMI-1');
});

test('minor: rust rate-token cap, app catch text, banner controls wired', () => {
  assert.match(read('rust/src/main.rs'), /\.take\(64\)/);
  const app = read('app.js');
  assert.doesNotMatch(app, /reverts automatically within 15 seconds/);
  assert.match(app, /pendingRetryBtn/);
  assert.match(app, /pendingResolveBtn/);
  assert.match(app, /Restoring the previous display mode/);
  assert.match(read('preload.js'), /planRetry/);
  assert.match(read('main.js'), /df:plan-resolve/);
});
