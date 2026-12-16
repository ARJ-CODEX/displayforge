'use strict';
/* DisplayForge engine by A.R.J. All system access for the main process.
   Commands run through spawn with fixed argument arrays: never a shell,
   never string-built commands. Display changes require a single-use,
   expiring plan token plus explicit confirmation, and auto-revert after
   15 seconds unless the user keeps the change. Mock mode
   (DISPLAYFORGE_MOCK=1) simulates everything and never touches a real
   display; tests use it so a real display is never changed in testing. */
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const core = require('./core');

const OUTPUT_CAP = 2_000_000;
const REVERT_MS = 15_000;
const PLAN_TTL_MS = 120_000;

const MOCK_XRANDR = [
  'Screen 0: minimum 320 x 200, current 3840 x 1080, maximum 16384 x 16384',
  'eDP-1 connected primary 1920x1080+0+0 (normal left inverted right x axis y axis) 344mm x 194mm',
  '   1920x1080     60.03*+  59.93',
  '   1680x1050     59.95',
  '   1280x720      60.00',
  'HDMI-1 connected 1920x1080+1920+0 (normal left inverted right x axis y axis) 527mm x 296mm',
  '   1920x1080     60.00*+  59.94  50.00',
  '   1280x720      60.00',
  'DP-1 disconnected (normal left inverted right x axis y axis)',
  '',
].join('\n');

function which(candidates) {
  for (const c of candidates) { try { fs.accessSync(c, fs.constants.X_OK); return c; } catch {} }
  return null;
}

function createEngine(options = {}) {
  const env = options.env || process.env;
  const mock = options.mock != null ? !!options.mock : env.DISPLAYFORGE_MOCK === '1';
  const mockWayland = options.mockWayland != null ? !!options.mockWayland
    : env.DISPLAYFORGE_MOCK_WAYLAND === '1';
  const revertMs = options.revertMs != null ? options.revertMs : REVERT_MS;
  const planTtlMs = options.planTtlMs != null ? options.planTtlMs : PLAN_TTL_MS;
  const now = options.now || (() => Date.now());
  const setTimer = options.setTimeout || setTimeout;
  const clearTimer = options.clearTimeout || clearTimeout;
  const xrandrPath = options.xrandrPath !== undefined ? options.xrandrPath
    : which(['/usr/bin/xrandr', '/bin/xrandr']);
  const gsettingsPath = options.gsettingsPath !== undefined ? options.gsettingsPath
    : which(['/usr/bin/gsettings', '/bin/gsettings']);
  const drmRoot = options.drmRoot || '/sys/class/drm';

  const children = new Set();
  const plans = new Map();       // token -> plan (pre-apply, single-use)
  let pending = null;            // applied change awaiting keep/revert
  const appliedCommands = [];    // mock record + audit trail (args arrays)

  /* Mock state: parsed once, mutated by mock applies so snapshots reflect
     the simulated change. Real mode never uses this. */
  const mockParsed = mock ? core.parseXrandr(options.mockXrandr || MOCK_XRANDR) : null;
  const mockNightLight = { enabled: false, temperature: 2700, scheduleAutomatic: true };
  const mockScaling = { textScalingFactor: 1, interfaceScalingFactor: 0 };

  function session() {
    if (mock) {
      return mockWayland
        ? { kind: 'wayland', canApply: false, mock: true,
            note: 'Mock mode with a simulated Wayland session. DisplayForge is read-only here, exactly as on a real Wayland session.' }
        : { kind: 'x11', canApply: true, mock: true,
            note: 'Mock mode: simulated X11 session and displays. No real display is read or changed.' };
    }
    return core.classifySession(env);
  }

  function run(cmd, args, { timeoutMs = 10000 } = {}) {
    if (options.runner) return options.runner(cmd, args, { timeoutMs });
    return new Promise(resolve => {
      let out = '', err = '', done = false, child = null, timedOut = false;
      try {
        child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
      } catch (e) { return resolve({ code: -1, out, err: String(e && e.message || e), timedOut }); }
      children.add(child);
      const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
      child.stdout.on('data', d => { if (out.length < OUTPUT_CAP) out += d; });
      child.stderr.on('data', d => { if (err.length < 100_000) err += d; });
      child.on('error', e => finish(-1, String(e && e.message || e)));
      child.on('close', code => finish(code == null ? -1 : code));
      function finish(code, e) {
        if (done) return; done = true;
        clearTimeout(timer); children.delete(child);
        resolve({ code, out, err: e || err, timedOut });
      }
    });
  }

  /* Execute one validated argument array whose first element names the tool.
     In mock mode the command is recorded and simulated, never executed. */
  async function execute(args) {
    const tool = args[0];
    const rest = args.slice(1);
    if (mock) {
      appliedCommands.push(args.slice());
      simulateMock(args);
      return { code: 0, out: '', err: '', mock: true };
    }
    const path = tool === 'xrandr' ? xrandrPath : tool === 'gsettings' ? gsettingsPath : null;
    if (!path) return { code: -1, out: '', err: `${tool} is not installed on this device.` };
    appliedCommands.push(args.slice());
    return run(path, rest, { timeoutMs: 15000 });
  }

  function simulateMock(args) {
    if (args[0] === 'xrandr' && args[1] === '--output') {
      const output = mockParsed.outputs.find(o => o.name === args[2]);
      if (!output) return;
      const get = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
      if (args.includes('--off')) {
        output.enabled = false; output.width = null; output.height = null;
        output.currentMode = null; output.currentRate = null;
        for (const m of output.modes) { m.current = false; for (const r of m.rates) r.current = false; }
        return;
      }
      const modeName = get('--mode');
      const rate = get('--rate') ? Number(get('--rate')) : null;
      const rotation = get('--rotate');
      const pos = get('--pos');
      if (modeName) {
        const mode = output.modes.find(m => m.name === modeName);
        output.enabled = true; output.currentMode = modeName;
        output.width = mode ? mode.width : output.width;
        output.height = mode ? mode.height : output.height;
        for (const m of output.modes) {
          m.current = m.name === modeName;
          for (const r of m.rates) r.current = m.current && (rate == null ? r.preferred : Math.abs(r.hz - rate) < 0.005);
        }
        const current = mode && mode.rates.find(r => r.current);
        output.currentRate = current ? current.hz : rate;
      }
      if (rotation) output.rotation = rotation;
      if (pos) { const [x, y] = pos.split('x').map(Number); output.x = x; output.y = y; }
      if (args.includes('--primary')) {
        for (const o of mockParsed.outputs) o.primary = o === output;
      }
      output.dpi = (output.width && output.physicalWidthMm)
        ? Math.round((output.width / (output.physicalWidthMm / 25.4)) * 10) / 10 : null;
    } else if (args[0] === 'gsettings' && args[1] === 'set') {
      const key = args[3], value = args[4];
      if (key === 'night-light-enabled') mockNightLight.enabled = value === 'true';
      if (key === 'night-light-temperature') mockNightLight.temperature = Number(value);
    }
  }

  async function readText(p) { try { return await fsp.readFile(p, 'utf8'); } catch { return ''; } }

  async function drmConnectors() {
    if (mock) {
      return [
        core.shapeDrmConnector('card0-eDP-1', 'connected', 'enabled', 'On', '1920x1080\n1680x1050\n1280x720\n'),
        core.shapeDrmConnector('card0-HDMI-A-1', 'connected', 'enabled', 'On', '1920x1080\n1280x720\n'),
        core.shapeDrmConnector('card0-DP-1', 'disconnected', 'disabled', 'Off', ''),
      ].filter(Boolean);
    }
    let dirs = [];
    try { dirs = await fsp.readdir(drmRoot); } catch { return []; }
    const rows = [];
    for (const dir of dirs.sort().slice(0, 128)) {
      if (!core.parseDrmConnectorDirName(dir)) continue;
      const base = `${drmRoot}/${dir}`;
      const [status, enabled, dpms, modes] = await Promise.all([
        readText(`${base}/status`), readText(`${base}/enabled`),
        readText(`${base}/dpms`), readText(`${base}/modes`)]);
      const shaped = core.shapeDrmConnector(dir, status, enabled, dpms, modes);
      if (shaped) rows.push(shaped);
    }
    return rows;
  }

  async function gsettingsGet(schema, key) {
    if (!gsettingsPath && !options.runner) return { ok: false };
    const r = await run(gsettingsPath || 'gsettings', ['get', schema, key], { timeoutMs: 8000 });
    if (r.code !== 0) return { ok: false };
    return { ok: true, value: core.parseGsettingsValue(r.out) };
  }

  async function nightLightInfo() {
    if (mock) return { available: true, mock: true, ...mockNightLight };
    if (!gsettingsPath && !options.runner) {
      return { available: false, note: 'gsettings is not installed, so night-light settings cannot be read.' };
    }
    const [enabled, temperature, schedule] = await Promise.all([
      gsettingsGet(core.NIGHT_LIGHT_SCHEMA, 'night-light-enabled'),
      gsettingsGet(core.NIGHT_LIGHT_SCHEMA, 'night-light-temperature'),
      gsettingsGet(core.NIGHT_LIGHT_SCHEMA, 'night-light-schedule-automatic'),
    ]);
    if (!enabled.ok && !temperature.ok) {
      return { available: false,
        note: 'The night-light settings schema is not present on this desktop, so night light cannot be read or changed here.' };
    }
    return { available: true,
      enabled: enabled.ok ? enabled.value === true : null,
      temperature: temperature.ok && typeof temperature.value === 'number' ? temperature.value : null,
      scheduleAutomatic: schedule.ok ? schedule.value === true : null };
  }

  async function scalingInfo(electronDisplays) {
    let textScalingFactor = null, interfaceScalingFactor = null;
    if (mock) {
      textScalingFactor = mockScaling.textScalingFactor;
      interfaceScalingFactor = mockScaling.interfaceScalingFactor;
    } else if (gsettingsPath || options.runner) {
      const [text, iface] = await Promise.all([
        gsettingsGet('org.gnome.desktop.interface', 'text-scaling-factor'),
        gsettingsGet('org.gnome.desktop.interface', 'scaling-factor'),
      ]);
      if (text.ok && typeof text.value === 'number') textScalingFactor = text.value;
      if (iface.ok && typeof iface.value === 'number') interfaceScalingFactor = iface.value;
    }
    return {
      textScalingFactor, interfaceScalingFactor,
      displays: (electronDisplays || []).map(d => ({
        label: d.label, scaleFactor: d.scaleFactor,
        size: d.size, bounds: d.bounds,
        note: d.scaleFactor > 1
          ? `Rendered at ${d.scaleFactor}x: logical size ${d.size.width}x${d.size.height}.`
          : 'Rendered at 1x (no fractional or integer upscaling reported).',
      })),
      note: 'Scaling is shown for information. DisplayForge does not change desktop scaling; use your desktop display settings for fractional scaling, which the compositor or desktop environment owns.',
    };
  }

  async function snapshot(electronDisplays = []) {
    const sess = session();
    let screenInfo = null, outputs = [], rejectedOutputs = 0, xrandrNote = '';
    if (mock) {
      // Deep copy so renderer data can never mutate mock state.
      const copy = JSON.parse(JSON.stringify(mockParsed));
      screenInfo = copy.screen; outputs = copy.outputs; rejectedOutputs = copy.rejectedOutputs;
    } else if (xrandrPath || options.runner) {
      const r = await run(xrandrPath || 'xrandr', ['--query'], { timeoutMs: 10000 });
      if (r.code === 0 && r.out) {
        const parsed = core.parseXrandr(r.out);
        screenInfo = parsed.screen; outputs = parsed.outputs; rejectedOutputs = parsed.rejectedOutputs;
        if (sess.kind === 'wayland') {
          xrandrNote = 'xrandr data on Wayland describes the virtual XWayland screen only, not your real displays. Treat it as indicative; DRM and application display data below are closer to the hardware.';
        }
      } else {
        xrandrNote = sess.kind === 'wayland'
          ? 'xrandr returned no usable data on this Wayland session. DRM and application display data are shown instead.'
          : `xrandr could not be read (${core.cleanText(r.err, 200) || 'no output'}). DRM and application display data are shown instead.`;
      }
    } else {
      xrandrNote = 'xrandr is not installed (package x11-xserver-utils), so output modes cannot be listed and changes cannot be applied. DRM and application display data are shown instead.';
    }
    const [drm, nightLight, scaling] = await Promise.all([
      drmConnectors(), nightLightInfo(), scalingInfo(electronDisplays)]);
    return {
      at: now(), hostname: os.hostname(), mock, session: sess,
      canApply: sess.canApply && (mock || !!xrandrPath || !!options.runner),
      xrandrAvailable: mock || !!xrandrPath || !!options.runner,
      xrandrNote, screen: screenInfo, outputs, rejectedOutputs,
      drm, electronDisplays, nightLight, scaling,
      pendingRevert: pending ? {
        output: pending.outputName, revertAt: pending.revertAt,
        secondsLeft: Math.max(0, Math.ceil((pending.revertAt - now()) / 1000)),
      } : null,
    };
  }

  function prunePlans() {
    const t = now();
    for (const [token, plan] of plans) if (plan.expiresAt <= t) plans.delete(token);
  }
  function newToken() { return crypto.randomBytes(24).toString('hex'); }

  /* Create a preview plan. Nothing is executed. The returned token is
     single-use and expires; apply requires it plus explicit confirmation. */
  async function createPlan(input, electronDisplays = []) {
    prunePlans();
    if (pending) {
      return { ok: false, error: 'A display change is waiting for Keep or Revert. Resolve it before planning another change.' };
    }
    const snap = await snapshot(electronDisplays);
    const v = core.validatePlanRequest(input, snap.outputs, snap.session);
    if (!v.ok) return v;
    if (!snap.canApply) return { ok: false, error: 'xrandr is not available, so this change cannot be applied.' };
    const applyArgs = core.buildApplyArgs(v);
    const revertArgs = core.buildRevertArgs(v.output);
    const token = newToken();
    const plan = {
      kind: 'display', token, createdAt: now(), expiresAt: now() + planTtlMs,
      outputName: v.output.name, mode: v.mode.name, rate: v.rate,
      rotation: v.rotation, primary: v.primary,
      applyArgs, revertArgs, warnings: core.planWarnings(v),
      current: { mode: v.output.currentMode, rate: v.output.currentRate,
        rotation: v.output.rotation, primary: v.output.primary, enabled: v.output.enabled },
    };
    plans.set(token, plan);
    return { ok: true, token, expiresAt: plan.expiresAt, ttlSeconds: Math.round(planTtlMs / 1000),
      output: plan.outputName, mode: plan.mode, rate: plan.rate, rotation: plan.rotation,
      primary: plan.primary, current: plan.current, warnings: plan.warnings,
      applyCommand: core.shellPreview(applyArgs), revertCommand: core.shellPreview(revertArgs),
      mock };
  }

  async function createNightLightPlan(input) {
    prunePlans();
    const v = core.validateNightLightRequest(input);
    if (!v.ok) return v;
    const info = await nightLightInfo();
    if (!info.available) return { ok: false, error: info.note || 'Night light is not available on this desktop.' };
    const commands = core.buildNightLightArgs(v);
    const token = newToken();
    const plan = { kind: 'night-light', token, createdAt: now(), expiresAt: now() + planTtlMs,
      enabled: v.enabled, temperature: v.temperature, commands,
      previous: { enabled: info.enabled, temperature: info.temperature } };
    plans.set(token, plan);
    return { ok: true, token, expiresAt: plan.expiresAt, ttlSeconds: Math.round(planTtlMs / 1000),
      enabled: v.enabled, temperature: v.temperature, previous: plan.previous,
      commands: commands.map(core.shellPreview), mock };
  }

  function takePlan(token) {
    prunePlans();
    const valid = core.validateToken(token);
    if (!valid) return { ok: false, error: 'Invalid plan token. Create a new preview first.' };
    const plan = plans.get(valid);
    if (!plan) return { ok: false, error: 'This plan has expired or was already used. Create a new preview first.' };
    plans.delete(valid); // single-use: consumed even if execution then fails
    return { ok: true, plan };
  }

  function cancelPlan(token) {
    const valid = core.validateToken(token);
    if (!valid) return { ok: false, error: 'Invalid plan token.' };
    return { ok: plans.delete(valid) };
  }

  /* Apply a previewed plan. Confirmation must be exactly true. Display
     plans start the auto-revert countdown; night-light plans apply at once
     (they cannot blank the screen) with rollback on partial failure. */
  async function applyPlan(token, confirm) {
    if (confirm !== true) return { ok: false, error: 'Confirmation is required before anything is applied.' };
    const taken = takePlan(token);
    if (!taken.ok) return taken;
    const plan = taken.plan;
    if (plan.kind === 'night-light') {
      for (let i = 0; i < plan.commands.length; i++) {
        const r = await execute(plan.commands[i]);
        if (r.code !== 0) {
          // Roll back to the previous values where they were known.
          if (plan.previous.enabled != null && plan.previous.temperature != null) {
            const back = core.buildNightLightArgs(plan.previous);
            for (const args of back) await execute(args);
          }
          return { ok: false, error: `Night-light change failed (${core.cleanText(r.err, 200) || 'gsettings error'}). Previous values were restored where known.` };
        }
      }
      return { ok: true, kind: 'night-light', enabled: plan.enabled,
        temperature: plan.temperature, mock };
    }
    if (pending) return { ok: false, error: 'Another display change is already waiting for Keep or Revert.' };
    const r = await execute(plan.applyArgs);
    if (r.code !== 0) {
      return { ok: false, error: `xrandr refused the change (${core.cleanText(r.err, 300) || 'unknown error'}). Nothing was kept; your previous mode should still be active.` };
    }
    const keepToken = newToken();
    pending = {
      keepToken, outputName: plan.outputName, revertArgs: plan.revertArgs,
      appliedAt: now(), revertAt: now() + revertMs, timer: null,
    };
    pending.timer = setTimer(() => { void autoRevert(); }, revertMs);
    if (pending.timer && typeof pending.timer.unref === 'function' && options.unrefTimer) {
      pending.timer.unref();
    }
    return { ok: true, kind: 'display', keepToken, output: plan.outputName,
      mode: plan.mode, rate: plan.rate, rotation: plan.rotation,
      revertInSeconds: Math.round(revertMs / 1000), revertAt: pending.revertAt, mock };
  }

  async function autoRevert() {
    if (!pending) return { ok: false };
    const current = pending; pending = null;
    const r = await execute(current.revertArgs);
    return { ok: r.code === 0, reverted: true, output: current.outputName, mock };
  }

  function takePending(keepToken) {
    const valid = core.validateToken(keepToken);
    if (!valid || !pending || pending.keepToken !== valid) return null;
    const current = pending; pending = null;
    if (current.timer) clearTimer(current.timer);
    return current;
  }

  function keepPlan(keepToken) {
    const current = takePending(keepToken);
    if (!current) return { ok: false, error: 'No pending change matches that token. It may already have reverted.' };
    return { ok: true, kept: true, output: current.outputName, mock };
  }

  async function revertNow(keepToken) {
    const current = takePending(keepToken);
    if (!current) return { ok: false, error: 'No pending change matches that token. It may already have reverted.' };
    const r = await execute(current.revertArgs);
    if (r.code !== 0) {
      return { ok: false, error: `Revert failed (${core.cleanText(r.err, 300) || 'xrandr error'}). Use your desktop display settings to restore the previous mode.` };
    }
    return { ok: true, reverted: true, output: current.outputName, mock };
  }

  function pendingStatus() {
    if (!pending) return null;
    return { output: pending.outputName, revertAt: pending.revertAt,
      secondsLeft: Math.max(0, Math.ceil((pending.revertAt - now()) / 1000)) };
  }

  function buildReport(snap) {
    return { app: 'DisplayForge', owner: 'A.R.J', brand: 'FORGE', version: '1.0.0',
      generatedAt: new Date(snap.at).toISOString(), hostname: snap.hostname,
      mock: snap.mock, session: snap.session, screen: snap.screen,
      outputs: snap.outputs, drm: snap.drm, electronDisplays: snap.electronDisplays,
      nightLight: snap.nightLight, scaling: snap.scaling,
      note: 'Generated locally by DisplayForge. No data was sent over the network to create this report.' };
  }

  /* Quit path: revert any pending change, clear every timer, kill every
     child. No zombie processes, timers, or half-applied modes remain. */
  async function shutdown() {
    plans.clear();
    if (pending) {
      const current = pending; pending = null;
      if (current.timer) clearTimer(current.timer);
      try { await execute(current.revertArgs); } catch {}
    }
    for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
    children.clear();
  }
  function killAllChildren() {
    for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
    children.clear();
  }

  return {
    snapshot, createPlan, createNightLightPlan, applyPlan, cancelPlan,
    keepPlan, revertNow, pendingStatus, buildReport, shutdown, killAllChildren,
    nightLightInfo, session,
    activeChildCount: () => children.size,
    planCount: () => plans.size,
    isMock: () => mock,
    appliedCommands: () => appliedCommands.map(a => a.slice()),
  };
}

const defaultEngine = createEngine();
module.exports = { createEngine, MOCK_XRANDR, REVERT_MS, PLAN_TTL_MS, which, ...defaultEngine };
