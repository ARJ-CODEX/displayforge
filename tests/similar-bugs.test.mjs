// Similar-bug audit regression tests by A.R.J (2026-12-17).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createEngine } = require('../engine.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));

const GRANDCHILD = "const {spawn}=require('child_process');" +
  "const g=spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'inherit'});" +
  "g.unref(); console.log('GPID '+g.pid);";
async function assertDead(pid) {
  for (let i = 0; i < 30; i++) {
    try { process.kill(pid, 0); } catch { return; }
    await sleep(100);
  }
  assert.fail('grandchild ' + pid + ' still alive (orphaned)');
}
function gpid(out) { const m = String(out).match(/GPID (\d+)/); assert.ok(m, out); return Number(m[1]); }

test('runner settles on exit and group-kills pipe-holding grandchild', async () => {
  const engine = createEngine({ mock: true });
  const started = Date.now();
  const r = await engine.runProcess(process.execPath, ['-e', GRANDCHILD], { timeoutMs: 10000 });
  assert.ok(Date.now() - started < 5000);
  assert.equal(r.code, 0);
  await assertDead(gpid(r.out));
  await engine.shutdown();
});
test('concurrent applies cannot overwrite the pending-revert record', async () => {
  const engine = createEngine({ mock: true, revertMs: 60000 });
  const p1 = await engine.createPlan({ output: 'eDP-1', mode: '1280x720' });
  const p2 = await engine.createPlan({ output: 'HDMI-1', mode: '1280x720' });
  assert.ok(p1.ok && p2.ok);
  const [r1, r2] = await Promise.all([
    engine.applyPlan(p1.token, true), engine.applyPlan(p2.token, true)]);
  assert.equal([r1, r2].filter(r => r.ok).length, 1, 'exactly one concurrent apply succeeds');
  const pending = engine.pendingStatus();
  assert.ok(pending, 'pending revert record exists');
  assert.equal(pending.output, r1.ok ? 'eDP-1' : 'HDMI-1');
  await engine.shutdown();
  assert.equal(engine.pendingStatus(), null);
});
test('failed auto-revert is retained with error and retried, not silent', async () => {
  let revertCalls = 0; let appliedMode = false;
  const runner = async (cmd, args) => {
    if (args.includes('--query')) {
      const mode = appliedMode ? '1280x720' : '1920x1080';
      return { code: 0, err: '', out:
        'Screen 0: minimum 320 x 200, current 1920 x 1080, maximum 16384 x 16384\n' +
        `eDP-1 connected primary ${mode}+0+0 (normal left inverted right x axis y axis) 344mm x 194mm\n` +
        `   ${mode}     60.03*+\n   1920x1080     60.03+\n   1280x720     60.00\n` };
    }
    if (args.includes('--mode') && args.includes('1280x720')) appliedMode = true;
    if (args.includes('--mode') && args.includes('1920x1080')) {
      revertCalls++;
      if (revertCalls === 1) return { code: 1, out: '', err: 'xrandr: revert boom' };
      appliedMode = false;
    }
    return { code: 0, out: '', err: '' };
  };
  const engine = createEngine({ mock: false, env: { DISPLAY: ':0' }, runner,
    xrandrPath: '/usr/bin/xrandr', gsettingsPath: '/usr/bin/gsettings',
    drmRoot: '/nonexistent-displayforge-drm', revertMs: 60000, revertRetryMs: 200 });
  const plan = await engine.createPlan({ output: 'eDP-1', mode: '1280x720' });
  assert.ok(plan.ok, JSON.stringify(plan));
  const applied = await engine.applyPlan(plan.token, true);
  assert.ok(applied.ok && applied.verified, JSON.stringify(applied));
  const first = await engine.autoRevert();
  assert.equal(first.ok, false, 'first revert attempt fails');
  const pending = engine.pendingStatus();
  assert.ok(pending, 'pending record retained after failed revert');
  assert.match(pending.lastError, /revert boom/);
  await sleep(600); // bounded retry fires and succeeds
  assert.equal(engine.pendingStatus(), null, 'retry reverted and cleared pending');
  assert.ok(revertCalls >= 2);
  await engine.shutdown();
});
test('CSP: style-src self kept, pattern bars and sizes are stylesheet classes', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const app = fs.readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.match(html, /style-src 'self'/);
  assert.doesNotMatch(app + html, /style="/, 'inline style attributes are blocked by CSP');
  for (let i = 0; i < 7; i++) assert.match(css, new RegExp('\\.pattern-bar-' + i + '\\{background:'));
  for (const size of [32, 24, 18, 16, 14])
    assert.match(css, new RegExp('\\.pattern-size-' + size + '\\{font-size:' + size + 'px\\}'));
  assert.match(css, /\.error-text\{color:var\(--red2\)/);
});

test('apply during an in-flight revert cannot overwrite the pending record', async () => {
  let appliedMode = false; let releaseRevert; let revertStarted;
  const revertGate = new Promise(r => { releaseRevert = r; });
  const started = new Promise(r => { revertStarted = r; });
  const runner = async (cmd, args) => {
    if (args.includes('--query')) {
      const mode = appliedMode ? '1280x720' : '1920x1080';
      return { code: 0, err: '', out:
        'Screen 0: minimum 320 x 200, current 1920 x 1080, maximum 16384 x 16384\n' +
        `eDP-1 connected primary ${mode}+0+0 (normal left inverted right x axis y axis) 344mm x 194mm\n` +
        `   ${mode}     60.03*+\n   1920x1080     60.03+\n   1280x720     60.00\n` };
    }
    if (args.includes('--mode') && args.includes('1280x720')) appliedMode = true;
    if (args.includes('--mode') && args.includes('1920x1080')) {
      revertStarted();
      await revertGate; // hold the revert open
      return { code: 1, out: '', err: 'xrandr: revert boom' };
    }
    return { code: 0, out: '', err: '' };
  };
  const engine = createEngine({ mock: false, env: { DISPLAY: ':0' }, runner,
    xrandrPath: '/usr/bin/xrandr', gsettingsPath: '/usr/bin/gsettings',
    drmRoot: '/nonexistent-displayforge-drm', revertMs: 60000, revertRetryMs: 20 });
  const p1 = await engine.createPlan({ output: 'eDP-1', mode: '1280x720' });
  const p2 = await engine.createPlan({ output: 'eDP-1', mode: '1280x720' });
  assert.ok(p1.ok && p2.ok);
  assert.ok((await engine.applyPlan(p1.token, true)).ok);
  const reverting = engine.autoRevert();
  await started; // revert in flight, pending temporarily taken
  const during = await engine.applyPlan(p2.token, true);
  assert.equal(during.ok, false, 'apply refused while revert is in flight');
  releaseRevert();
  assert.equal((await reverting).ok, false);
  const pending = engine.pendingStatus();
  assert.ok(pending && /revert boom/.test(pending.lastError),
    'failed revert record retained, not overwritten');
  const shut = await engine.shutdown();
  assert.equal(shut.ok, false, 'failed quit-revert reported, record retained');
  await sleep(200); // bounded retries exhaust; no ref'd timer left behind
});
