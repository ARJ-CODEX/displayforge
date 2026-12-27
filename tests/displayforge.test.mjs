// DisplayForge unit tests by A.R.J. Mock mode only: a real display is
// never read for changes and never changed by these tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const core = require('../core.js');
const { createEngine, MOCK_XRANDR } = require('../engine.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));

const MULTI = [
  'Screen 0: minimum 320 x 200, current 4480 x 1440, maximum 16384 x 16384',
  'eDP-1 connected primary 1920x1080+0+360 (normal left inverted right x axis y axis) 344mm x 194mm',
  '   1920x1080     60.03*+  59.93  48.00',
  '   1280x720      60.00',
  'DP-1 connected 2560x1440+1920+0 left (normal left inverted right x axis y axis) 597mm x 336mm',
  '   2560x1440    165.00*+  144.00  60.00',
  '   1920x1080     60.00',
  'HDMI-1 connected (normal left inverted right x axis y axis) 527mm x 296mm',
  '   1920x1080     60.00+',
  'DP-2 disconnected (normal left inverted right x axis y axis)',
  'Virtual-1 connected 1280x720+0+0 (normal left inverted right x axis y axis)',
  '   1280x720      60.00*',
  '',
].join('\n');

test('parseXrandr: multi-monitor, primary, rotation, off, disconnected', () => {
  const parsed = core.parseXrandr(MULTI);
  assert.equal(parsed.screen.currentWidth, 4480);
  assert.equal(parsed.outputs.length, 5);
  const [edp, dp, hdmi, dp2, virt] = parsed.outputs;
  assert.equal(edp.primary, true);
  assert.equal(edp.currentMode, '1920x1080');
  assert.equal(edp.currentRate, 60.03);
  assert.equal(edp.preferredMode, '1920x1080');
  assert.equal(edp.y, 360);
  assert.ok(edp.dpi > 140 && edp.dpi < 145, `dpi ${edp.dpi}`);
  assert.equal(dp.rotation, 'left');
  assert.equal(dp.currentRate, 165);
  assert.equal(hdmi.connected, true);
  assert.equal(hdmi.enabled, false);
  assert.equal(hdmi.preferredMode, '1920x1080');
  assert.equal(dp2.connected, false);
  assert.equal(virt.name, 'Virtual-1');
  const mode = edp.modes.find(m => m.name === '1920x1080');
  assert.deepEqual(mode.rates.map(r => r.hz), [60.03, 59.93, 48]);
  assert.equal(mode.current, true);
  assert.equal(mode.preferred, true);
});

test('parseXrandr: hostile output names are rejected and counted', () => {
  const hostile = [
    'Screen 0: minimum 320 x 200, current 1920 x 1080, maximum 16384 x 16384',
    'eDP-1;rm connected primary 1920x1080+0+0 (normal left inverted right x axis y axis) 344mm x 194mm',
    '   1920x1080     60.03*+',
    '--output connected 1920x1080+0+0 (normal left inverted right x axis y axis)',
    '   1920x1080     60.00*',
    '$(id) connected 1920x1080+0+0 (normal left inverted right x axis y axis)',
    'HDMI-1 connected primary 1920x1080+0+0 (normal left inverted right x axis y axis) 527mm x 296mm',
    '   1920x1080     60.00*+',
    '   99999x99999   60.00',
    '   1920x1080     99999.00',
    '',
  ].join('\n');
  const parsed = core.parseXrandr(hostile);
  assert.equal(parsed.rejectedOutputs, 3);
  assert.deepEqual(parsed.outputs.map(o => o.name), ['HDMI-1']);
  assert.equal(parsed.outputs[0].modes.length, 1);
  assert.equal(parsed.outputs[0].modes[0].rates.length, 1);
});

test('validators reject shell metacharacters and option-like input', () => {
  for (const bad of ['HDMI-1; id', '--output', '-HDMI-1', 'HDMI 1', 'HDMI-1$(id)',
    'HDMI-1|cat', '', 'a'.repeat(40), 'HDMI..1', 'HDMI-1.', null, 42, {}]) {
    assert.equal(core.isOutputName(bad), false, JSON.stringify(bad));
  }
  for (const good of ['eDP-1', 'HDMI-A-1', 'DP-1-1', 'Virtual-1', 'XWAYLAND0']) {
    assert.equal(core.isOutputName(good), true, good);
  }
  assert.equal(core.parseModeName('1920x1080').width, 1920);
  assert.equal(core.parseModeName('1920x1080i').interlaced, true);
  for (const bad of ['1920', '1920x', 'x1080', '0x0', '99999x99999', '1920x1080;id', '', null]) {
    assert.equal(core.parseModeName(bad), null, JSON.stringify(bad));
  }
  assert.equal(core.validateToken('a'.repeat(48)), 'a'.repeat(48));
  assert.equal(core.validateToken('not-a-token'), null);
  assert.equal(core.validateToken('../../etc/passwd'), null);
});

test('classifySession fails closed on Wayland and unknown sessions', () => {
  assert.equal(core.classifySession({ XDG_SESSION_TYPE: 'wayland', DISPLAY: ':0' }).canApply, false);
  assert.equal(core.classifySession({ WAYLAND_DISPLAY: 'wayland-1', DISPLAY: ':0' }).kind, 'wayland');
  assert.equal(core.classifySession({ XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }).canApply, true);
  assert.equal(core.classifySession({ DISPLAY: ':0' }).canApply, true);
  assert.equal(core.classifySession({}).canApply, false);
  assert.equal(core.classifySession({ XDG_SESSION_TYPE: 'tty' }).canApply, false);
});

test('DRM and gsettings parsers', () => {
  assert.equal(core.parseDrmConnectorDirName('card0-HDMI-A-1'), 'HDMI-A-1');
  assert.equal(core.parseDrmConnectorDirName('card1-eDP-1'), 'eDP-1');
  assert.equal(core.parseDrmConnectorDirName('renderD128'), null);
  assert.equal(core.parseDrmConnectorDirName('card0-../evil'), null);
  assert.deepEqual(core.parseDrmModes('1920x1080\n1920x1080\nbad\n1280x720\n'),
    ['1920x1080', '1280x720']);
  const shaped = core.shapeDrmConnector('card0-DP-1', 'connected\n', 'enabled\n', 'On\n', '2560x1440\n');
  assert.equal(shaped.connected, true);
  assert.equal(shaped.modeCount, 1);
  assert.equal(core.parseGsettingsValue('true'), true);
  assert.equal(core.parseGsettingsValue('uint32 2700'), 2700);
  assert.equal(core.parseGsettingsValue('1.25'), 1.25);
  assert.equal(core.parseGsettingsValue("'prefer-dark'"), 'prefer-dark');
});

test('plan validation: only reported modes/rates/rotations, connected only', () => {
  const { outputs } = core.parseXrandr(MULTI);
  const x11 = core.classifySession({ DISPLAY: ':0' });
  const ok = core.validatePlanRequest(
    { output: 'DP-1', mode: '1920x1080', rate: 60, rotation: 'normal', primary: true }, outputs, x11);
  assert.equal(ok.ok, true);
  assert.deepEqual(core.buildApplyArgs(ok),
    ['xrandr', '--output', 'DP-1', '--mode', '1920x1080', '--rate', '60.00',
     '--rotate', 'normal', '--pos', '1920x0', '--primary']);
  assert.deepEqual(core.buildRevertArgs(ok.output),
    ['xrandr', '--output', 'DP-1', '--mode', '2560x1440', '--rate', '165.00',
     '--rotate', 'left', '--pos', '1920x0']);
  for (const bad of [
    { output: 'DP-2', mode: '1920x1080' },                    // disconnected
    { output: 'DP-1', mode: '3840x2160' },                    // mode not offered
    { output: 'DP-1', mode: '2560x1440', rate: 999 },         // rate not offered
    { output: 'DP-1', mode: '2560x1440', rotation: 'sideways' },
    { output: 'DP-1;id', mode: '2560x1440' },
    { output: 'NOPE-1', mode: '1920x1080' },
    { output: 'DP-1', mode: '1920x1080;id' },
  ]) {
    assert.equal(core.validatePlanRequest(bad, outputs, x11).ok, false, JSON.stringify(bad));
  }
  const wayland = core.classifySession({ WAYLAND_DISPLAY: 'wayland-1' });
  const refused = core.validatePlanRequest({ output: 'DP-1', mode: '1920x1080' }, outputs, wayland);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /Wayland/);
  // Off output: apply turns on, revert turns off.
  const off = core.validatePlanRequest({ output: 'HDMI-1', mode: '1920x1080', rate: 60 }, outputs, x11);
  assert.equal(off.ok, true);
  assert.deepEqual(core.buildRevertArgs(off.output), ['xrandr', '--output', 'HDMI-1', '--off']);
  assert.ok(core.planWarnings(off).some(w => /currently off/.test(w)));
});

test('night-light validation and command building', () => {
  assert.equal(core.validateNightLightRequest({ enabled: true, temperature: 2700 }).ok, true);
  for (const bad of [{ enabled: 'yes', temperature: 2700 }, { enabled: true, temperature: 999 },
    { enabled: true, temperature: 10001 }, { enabled: true, temperature: 2700.5 },
    { enabled: true }, null]) {
    assert.equal(core.validateNightLightRequest(bad).ok, false, JSON.stringify(bad));
  }
  assert.deepEqual(core.buildNightLightArgs({ enabled: true, temperature: 2700 }), [
    ['gsettings', 'set', 'org.gnome.settings-daemon.plugins.color', 'night-light-enabled', 'true'],
    ['gsettings', 'set', 'org.gnome.settings-daemon.plugins.color', 'night-light-temperature', '2700'],
  ]);
});

test('settings validation and report text', () => {
  assert.deepEqual(core.validateSettings(null), { reducedMotion: false, showDisconnected: true });
  assert.deepEqual(core.validateSettings({ reducedMotion: 'yes', showDisconnected: false }),
    { reducedMotion: false, showDisconnected: false });
  const text = core.buildReportText({
    generatedAt: '2026-12-16T00:00:00.000Z', mock: true, session: { kind: 'x11' },
    screen: { currentWidth: 3840, currentHeight: 1080, minWidth: 320, minHeight: 200, maxWidth: 16384, maxHeight: 16384 },
    outputs: core.parseXrandr(MOCK_XRANDR).outputs, drm: [], electronDisplays: [],
    nightLight: { available: true, enabled: false, temperature: 2700 },
    scaling: { textScalingFactor: 1, interfaceScalingFactor: 0 },
  });
  assert.match(text, /DisplayForge report/);
  assert.match(text, /eDP-1: connected, primary/);
  assert.match(text, /mock mode/);
  assert.match(text, /3,840 x 1,080/); // en-US numerals
});

test('mock engine: snapshot, plan preview executes nothing', async () => {
  const engine = createEngine({ mock: true });
  const snap = await engine.snapshot([]);
  assert.equal(snap.mock, true);
  assert.equal(snap.canApply, true);
  assert.equal(snap.outputs.length, 3);
  assert.equal(snap.nightLight.available, true);
  assert.equal(snap.drm.length, 3);
  const plan = await engine.createPlan(
    { output: 'HDMI-1', mode: '1280x720', rate: 60, rotation: 'left', primary: true });
  assert.equal(plan.ok, true);
  assert.equal(plan.applyCommand,
    'xrandr --output HDMI-1 --mode 1280x720 --rate 60.00 --rotate left --pos 1920x0 --primary');
  // Revert also restores eDP-1 as primary (the plan made HDMI-1 primary).
  assert.equal(plan.revertCommand,
    'xrandr --output HDMI-1 --mode 1920x1080 --rate 60.00 --rotate normal --pos 1920x0' +
    ' && xrandr --output eDP-1 --primary');
  assert.equal(engine.appliedCommands().length, 0, 'preview must not execute');
  await engine.shutdown();
});

test('mock engine: apply requires confirmation, token is single-use', async () => {
  const engine = createEngine({ mock: true, revertMs: 60_000 });
  const plan = await engine.createPlan({ output: 'eDP-1', mode: '1280x720', rate: 60 });
  const noConfirm = await engine.applyPlan(plan.token, false);
  assert.equal(noConfirm.ok, false);
  assert.equal(engine.appliedCommands().length, 0);
  // Token was not consumed by the unconfirmed attempt? Confirmation is
  // checked before the token is taken, so a confirmed retry still works.
  const applied = await engine.applyPlan(plan.token, true);
  assert.equal(applied.ok, true);
  assert.equal(applied.revertInSeconds, 60);
  assert.equal(engine.appliedCommands().length, 1);
  const replay = await engine.applyPlan(plan.token, true);
  assert.equal(replay.ok, false, 'single-use token must not replay');
  const kept = engine.keepPlan(applied.keepToken);
  assert.equal(kept.ok, true);
  assert.equal(engine.pendingStatus(), null);
  const snap = await engine.snapshot([]);
  assert.equal(snap.outputs[0].currentMode, '1280x720');
  await engine.shutdown();
});

test('mock engine: auto-revert after countdown, keep token then invalid', async () => {
  const engine = createEngine({ mock: true, revertMs: 120 });
  const plan = await engine.createPlan({ output: 'eDP-1', mode: '1680x1050', rate: 59.95 });
  const applied = await engine.applyPlan(plan.token, true);
  assert.equal(applied.ok, true);
  assert.ok(engine.pendingStatus());
  await sleep(300);
  assert.equal(engine.pendingStatus(), null);
  const commands = engine.appliedCommands();
  assert.equal(commands.length, 2);
  assert.match(commands[1].join(' '), /--mode 1920x1080/);
  assert.equal(engine.keepPlan(applied.keepToken).ok, false);
  const snap = await engine.snapshot([]);
  assert.equal(snap.outputs[0].currentMode, '1920x1080');
  await engine.shutdown();
});

test('mock engine: revert now and cancel plan', async () => {
  const engine = createEngine({ mock: true, revertMs: 60_000 });
  const cancelled = await engine.createPlan({ output: 'eDP-1', mode: '1280x720', rate: 60 });
  assert.equal(engine.cancelPlan(cancelled.token).ok, true);
  assert.equal((await engine.applyPlan(cancelled.token, true)).ok, false);
  const plan = await engine.createPlan({ output: 'HDMI-1', mode: '1280x720', rate: 60 });
  const applied = await engine.applyPlan(plan.token, true);
  // A second plan cannot be created while a change is pending.
  const blocked = await engine.createPlan({ output: 'eDP-1', mode: '1280x720', rate: 60 });
  assert.equal(blocked.ok, false);
  const reverted = await engine.revertNow(applied.keepToken);
  assert.equal(reverted.ok, true);
  assert.equal(engine.pendingStatus(), null);
  const snap = await engine.snapshot([]);
  assert.equal(snap.outputs[1].currentMode, '1920x1080');
  await engine.shutdown();
});

test('mock engine: plan expiry', async () => {
  let t = 1_000_000;
  const engine = createEngine({ mock: true, planTtlMs: 1000, now: () => t });
  const plan = await engine.createPlan({ output: 'eDP-1', mode: '1280x720', rate: 60 });
  assert.equal(plan.ok, true);
  t += 2000;
  const applied = await engine.applyPlan(plan.token, true);
  assert.equal(applied.ok, false);
  assert.match(applied.error, /expired|already used/);
  assert.equal(engine.appliedCommands().length, 0);
  await engine.shutdown();
});

test('mock Wayland engine is read-only and refuses plans', async () => {
  const engine = createEngine({ mock: true, mockWayland: true });
  const snap = await engine.snapshot([]);
  assert.equal(snap.session.kind, 'wayland');
  assert.equal(snap.canApply, false);
  assert.ok(snap.outputs.length > 0, 'read-only info still shown');
  const plan = await engine.createPlan({ output: 'eDP-1', mode: '1280x720', rate: 60 });
  assert.equal(plan.ok, false);
  assert.match(plan.error, /Wayland/);
  assert.equal(engine.appliedCommands().length, 0);
  await engine.shutdown();
});

test('mock night-light plan: preview, confirm, apply, single-use', async () => {
  const engine = createEngine({ mock: true });
  const plan = await engine.createNightLightPlan({ enabled: true, temperature: 3200 });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.commands, [
    'gsettings set org.gnome.settings-daemon.plugins.color night-light-enabled true',
    'gsettings set org.gnome.settings-daemon.plugins.color night-light-temperature 3200',
  ]);
  assert.equal(engine.appliedCommands().length, 0);
  assert.equal((await engine.applyPlan(plan.token, false)).ok, false);
  const applied = await engine.applyPlan(plan.token, true);
  assert.equal(applied.ok, true);
  const snap = await engine.snapshot([]);
  assert.equal(snap.nightLight.enabled, true);
  assert.equal(snap.nightLight.temperature, 3200);
  assert.equal((await engine.applyPlan(plan.token, true)).ok, false);
  await engine.shutdown();
});

test('shutdown reverts a pending change and clears timers', async () => {
  const engine = createEngine({ mock: true, revertMs: 60_000 });
  const plan = await engine.createPlan({ output: 'eDP-1', mode: '1280x720', rate: 60 });
  await engine.applyPlan(plan.token, true);
  await engine.shutdown();
  const commands = engine.appliedCommands();
  assert.equal(commands.length, 2);
  assert.match(commands[1].join(' '), /--mode 1920x1080/);
  assert.equal(engine.pendingStatus(), null);
  assert.equal(engine.activeChildCount(), 0);
});

test('real engine without xrandr/gsettings reports honestly, never applies', async () => {
  const engine = createEngine({
    mock: false, env: { DISPLAY: ':99' }, xrandrPath: null, gsettingsPath: null,
    drmRoot: '/nonexistent-displayforge-drm',
  });
  const snap = await engine.snapshot([]);
  assert.equal(snap.canApply, false);
  assert.equal(snap.xrandrAvailable, false);
  assert.match(snap.xrandrNote, /not installed/);
  assert.equal(snap.nightLight.available, false);
  assert.deepEqual(snap.drm, []);
  const plan = await engine.createPlan({ output: 'eDP-1', mode: '1920x1080' });
  assert.equal(plan.ok, false);
  await engine.shutdown();
});

test('injected runner: xrandr failure is reported, apply failure keeps nothing', async () => {
  const calls = [];
  const runner = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args.includes('--query')) return { code: 0, out: MULTI, err: '' };
    if (args.includes('--mode')) return { code: 1, out: '', err: 'xrandr: Configure crtc failed' };
    return { code: 0, out: 'true\n', err: '' };
  };
  const engine = createEngine({
    mock: false, env: { DISPLAY: ':0' }, runner,
    xrandrPath: '/usr/bin/xrandr', gsettingsPath: '/usr/bin/gsettings',
    drmRoot: '/nonexistent-displayforge-drm', revertMs: 60_000,
  });
  const plan = await engine.createPlan({ output: 'DP-1', mode: '1920x1080', rate: 60 });
  assert.equal(plan.ok, true);
  const applied = await engine.applyPlan(plan.token, true);
  assert.equal(applied.ok, false);
  assert.match(applied.error, /refused/);
  assert.equal(engine.pendingStatus(), null, 'failed apply must not start a countdown');
  await engine.shutdown();
});
