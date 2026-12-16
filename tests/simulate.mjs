// DisplayForge simulation by A.R.J. End-to-end journeys in mock mode
// (a real display is never changed), plus a read-only real snapshot.
// Run: node tests/simulate.mjs
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const { createEngine } = require('../engine.js');

let failures = 0, checks = 0;
function check(name, cond, detail = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* Journey 1: preview -> confirm -> apply -> keep. */
{
  const engine = createEngine({ mock: true, revertMs: 15_000 });
  const snap = await engine.snapshot([
    { label: 'Built-in', size: { width: 1920, height: 1080 }, bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      scaleFactor: 1, rotation: 0, primary: true, internal: true, displayFrequency: 60 },
  ]);
  check('mock snapshot has 3 outputs, 2 connected',
    snap.outputs.length === 3 && snap.outputs.filter(o => o.connected).length === 2);
  check('mock snapshot canApply on simulated X11', snap.canApply === true);
  const plan = await engine.createPlan(
    { output: 'HDMI-1', mode: '1280x720', rate: 60, rotation: 'normal', primary: false });
  check('preview shows exact apply command',
    plan.applyCommand === 'xrandr --output HDMI-1 --mode 1280x720 --rate 60.00 --rotate normal --pos 1920x0',
    plan.applyCommand);
  check('preview shows exact revert command',
    plan.revertCommand === 'xrandr --output HDMI-1 --mode 1920x1080 --rate 60.00 --rotate normal --pos 1920x0');
  check('preview executed nothing', engine.appliedCommands().length === 0);
  const applied = await engine.applyPlan(plan.token, true);
  check('apply starts 15s countdown', applied.ok && applied.revertInSeconds === 15);
  check('pending status visible', engine.pendingStatus()?.output === 'HDMI-1');
  const kept = engine.keepPlan(applied.keepToken);
  check('keep succeeds and clears pending', kept.ok && engine.pendingStatus() === null);
  const after = await engine.snapshot([]);
  check('kept mode is current in mock state',
    after.outputs.find(o => o.name === 'HDMI-1').currentMode === '1280x720');
  const report = engine.buildReport(after);
  check('report builds and mentions mock', core.buildReportText(report).includes('mock mode'));
  await engine.shutdown();
  check('no children after shutdown', engine.activeChildCount() === 0);
}

/* Journey 2: apply -> do nothing -> auto-revert. */
{
  const engine = createEngine({ mock: true, revertMs: 150 });
  const plan = await engine.createPlan({ output: 'eDP-1', mode: '1280x720', rate: 60 });
  const applied = await engine.applyPlan(plan.token, true);
  check('auto-revert journey applied', applied.ok);
  await sleep(400);
  check('auto-revert ran', engine.appliedCommands().length === 2 &&
    engine.appliedCommands()[1].join(' ').includes('--mode 1920x1080'));
  const snap = await engine.snapshot([]);
  check('original mode restored', snap.outputs[0].currentMode === '1920x1080');
  await engine.shutdown();
}

/* Journey 3: hostile requests and Wayland refusal. */
{
  const engine = createEngine({ mock: true });
  for (const bad of [
    { output: 'eDP-1; rm -rf /', mode: '1280x720' },
    { output: '--output', mode: '1280x720' },
    { output: 'eDP-1', mode: '9999x9999' },
    { output: 'DP-1', mode: '1920x1080' },
    { output: 'eDP-1', mode: '1280x720', rate: 240 },
    { output: 'eDP-1', mode: '1280x720', rotation: 'diagonal' },
  ]) {
    const plan = await engine.createPlan(bad);
    check(`hostile/invalid plan refused: ${JSON.stringify(bad)}`, plan.ok === false, plan.error);
  }
  check('no hostile command executed', engine.appliedCommands().length === 0);
  await engine.shutdown();

  const wayland = createEngine({ mock: true, mockWayland: true });
  const snap = await wayland.snapshot([]);
  check('Wayland snapshot read-only with info', snap.canApply === false && snap.outputs.length === 3);
  const plan = await wayland.createPlan({ output: 'eDP-1', mode: '1280x720', rate: 60 });
  check('Wayland plan refused', plan.ok === false && /Wayland/.test(plan.error));
  await wayland.shutdown();
}

/* Journey 4: night light preview/apply + scaling info. */
{
  const engine = createEngine({ mock: true });
  const plan = await engine.createNightLightPlan({ enabled: true, temperature: 3000 });
  check('night-light preview commands exact', plan.ok && plan.commands.length === 2);
  const applied = await engine.applyPlan(plan.token, true);
  check('night-light applied in mock', applied.ok);
  const snap = await engine.snapshot([]);
  check('night-light state updated', snap.nightLight.enabled === true && snap.nightLight.temperature === 3000);
  check('scaling info present', snap.scaling.textScalingFactor === 1 &&
    /does not change desktop scaling/.test(snap.scaling.note));
  await engine.shutdown();
}

/* Journey 5: read-only real snapshot on this machine (no changes). */
{
  const engine = createEngine({});
  const started = Date.now();
  const snap = await engine.snapshot([]);
  const elapsed = Date.now() - started;
  check('real snapshot returns', !!snap && !!snap.session,
    `session=${snap.session.kind} canApply=${snap.canApply} outputs=${snap.outputs.length} ` +
    `drm=${snap.drm.length} xrandr=${snap.xrandrAvailable} nightLight=${snap.nightLight.available} in ${elapsed} ms`);
  check('real snapshot applied nothing', engine.appliedCommands().length === 0);
  if (snap.session.kind !== 'x11' || !snap.xrandrAvailable) {
    const plan = await engine.createPlan({ output: 'eDP-1', mode: '1920x1080' });
    check('real plan refused when read-only here', plan.ok === false, plan.error);
  }
  await engine.shutdown();
  check('real engine shutdown clean', engine.activeChildCount() === 0 && engine.pendingStatus() === null);
}

console.log(failures ? `\nSimulation: ${failures}/${checks} FAILURES` : `\nSimulation: all ${checks} checks passed`);
process.exit(failures ? 1 : 0);
