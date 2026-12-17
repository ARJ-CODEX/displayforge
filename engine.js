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

/* Process runner (GameBoostForge similar-bug audit, 2026-12-17).
   A wrapper that settles only on 'close' hangs forever when a grandchild
   inherits the stdout/stderr pipes, and killing only the direct child
   orphans that grandchild. This runner spawns the child in its own
   process group, settles on 'exit' after a short pipe-drain grace (or on
   'close', whichever comes first), group-kills any pipe-holding
   grandchild, and on timeout escalates SIGTERM -> SIGKILL to the whole
   group and always settles. */
function killProcessGroup(child, signal) {
  if (!child) return false;
  if (child.pid != null) {
    try { process.kill(-child.pid, signal); return true; } catch {}
  }
  try { return child.kill(signal); } catch { return false; }
}
function runProcess(cmd, args, opts = {}) {
  const { spawn } = require('child_process');
  const timeoutMs = opts.timeoutMs == null ? 30000 : opts.timeoutMs;
  const maxBuffer = opts.maxBuffer || 4_000_000;
  return new Promise(resolve => {
    let out = '', err = '', done = false, timedOut = false;
    let exitCode = null, exitSignal = null, spawnError = null;
    let child = null;
    const timers = [];
    const later = (ms, fn) => { const t = setTimeout(fn, ms); timers.push(t); return t; };
    function settle() {
      if (done) return; done = true;
      for (const t of timers) clearTimeout(t);
      if (child) {
        try { if (child.stdout) child.stdout.destroy(); } catch {}
        try { if (child.stderr) child.stderr.destroy(); } catch {}
      }
      if (opts.onSettle && child) { try { opts.onSettle(child); } catch {} }
      resolve({ code: spawnError ? -1 : (exitCode == null ? -1 : exitCode),
        signal: exitSignal, out, err: spawnError || err, timedOut,
        maxBufferExceeded: !!settle.maxBufferExceeded });
    }
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'],
        shell: false, detached: true, env: opts.env || process.env,
        windowsHide: true });
    } catch (e) { spawnError = String(e && e.message || e); return settle(); }
    if (opts.onSpawn) { try { opts.onSpawn(child); } catch {} }
    if (child.stdout) child.stdout.on('data', d => {
      if (opts.onStdout) { try { opts.onStdout(d); } catch {} }
      else if (out.length < maxBuffer) out += d;
      if (!opts.onStdout && out.length >= maxBuffer && !settle.maxBufferExceeded) {
        settle.maxBufferExceeded = true;
        killProcessGroup(child, 'SIGTERM');
        later(500, () => killProcessGroup(child, 'SIGKILL'));
        later(1200, settle);
      }
    });
    if (child.stderr) child.stderr.on('data', d => {
      const text = d.toString();
      if (err.length < 400_000) err += text;
      if (opts.onStderr) { try { opts.onStderr(text); } catch {} }
    });
    child.on('error', e => { spawnError = String(e && e.message || e); settle(); });
    child.on('exit', (code, signal) => {
      exitCode = code; exitSignal = signal;
      /* 'close' normally follows at once (pipes drained). If it does not,
         a grandchild is holding the pipes: kill the whole group so it is
         not orphaned, then settle without waiting for 'close'. */
      later(200, () => {
        killProcessGroup(child, 'SIGTERM');
        later(300, () => { killProcessGroup(child, 'SIGKILL'); settle(); });
      });
    });
    child.on('close', (code, signal) => {
      if (exitCode == null) exitCode = code;
      if (!exitSignal) exitSignal = signal;
      settle();
    });
    if (timeoutMs > 0) {
      later(timeoutMs, () => {
        timedOut = true;
        killProcessGroup(child, 'SIGTERM');
        later(700, () => killProcessGroup(child, 'SIGKILL'));
        later(1600, settle); // never hang, even if exit never arrives
      });
    }
  });
}
/* Bounded group kill for quit paths: SIGTERM every group, wait briefly,
   SIGKILL survivors, wait briefly again. Always resolves. */
async function killGroupsAndWait(children, { termMs = 700, killMs = 500 } = {}) {
  const list = [...children].filter(c => c && c.exitCode == null && !c.__arjExited);
  if (!list.length) return;
  const exited = list.map(c => new Promise(res => {
    if (c.exitCode != null) return res();
    const done = () => { c.__arjExited = true; res(); };
    c.once('exit', done); c.once('error', done);
  }));
  for (const c of list) killProcessGroup(c, 'SIGTERM');
  await Promise.race([Promise.all(exited), new Promise(r => setTimeout(r, termMs))]);
  const survivors = list.filter(c => !c.__arjExited && c.exitCode == null);
  for (const c of survivors) killProcessGroup(c, 'SIGKILL');
  if (survivors.length) {
    await Promise.race([Promise.all(exited), new Promise(r => setTimeout(r, killMs))]);
  }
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
  let applying = false;          // an apply is in flight (claimed synchronously)
  let reverting = false;         // a revert attempt is in flight (pending taken)
  let closed = false;            // shutdown started: no new pending records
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
    return runProcess(cmd, args, { timeoutMs, maxBuffer: OUTPUT_CAP,
      onSpawn: child => children.add(child),
      onSettle: child => children.delete(child),
    }).then(r => ({ code: r.code, out: r.out, err: r.err, timedOut: r.timedOut }));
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
    // Connector dirs first, cap second: slicing raw /sys entries first
    // could sample away real connectors behind unrelated entries.
    const connectorDirs = dirs.sort().filter(d => core.parseDrmConnectorDirName(d));
    rows.truncated = connectorDirs.length > 128;
    rows.totalConnectors = connectorDirs.length;
    for (const dir of connectorDirs.slice(0, 128)) {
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
    let truncatedOutputs = 0, truncatedModes = 0;
    if (mock) {
      // Deep copy so renderer data can never mutate mock state.
      const copy = JSON.parse(JSON.stringify(mockParsed));
      screenInfo = copy.screen; outputs = copy.outputs; rejectedOutputs = copy.rejectedOutputs;
      truncatedOutputs = copy.truncatedOutputs || 0; truncatedModes = copy.truncatedModes || 0;
    } else if (xrandrPath || options.runner) {
      const r = await run(xrandrPath || 'xrandr', ['--query'], { timeoutMs: 10000 });
      if (r.code === 0 && r.out) {
        const parsed = core.parseXrandr(r.out);
        screenInfo = parsed.screen; outputs = parsed.outputs; rejectedOutputs = parsed.rejectedOutputs;
        truncatedOutputs = parsed.truncatedOutputs || 0; truncatedModes = parsed.truncatedModes || 0;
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
      truncatedOutputs, truncatedModes,
      drm: [...drm], drmTruncated: drm.truncated === true,
      drmTotalConnectors: drm.totalConnectors || drm.length,
      electronDisplays, nightLight, scaling,
      pendingRevert: pending ? {
        output: pending.outputName, revertAt: pending.revertAt,
        secondsLeft: Math.max(0, Math.ceil((pending.revertAt - now()) / 1000)),
        lastError: pending.lastError || null,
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
    if (pending || applying || reverting) {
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

  /* Read-back verification: re-read the output list and check EVERY field
     of the expected state (enabled, mode, rate, rotation, primary), never
     a single sampled field. */
  async function readOutputs() {
    if (mock) return JSON.parse(JSON.stringify(mockParsed.outputs));
    if (!xrandrPath && !options.runner) return null;
    const r = await run(xrandrPath || 'xrandr', ['--query'], { timeoutMs: 10000 });
    if (r.code !== 0 || !r.out) return null;
    return core.parseXrandr(r.out).outputs;
  }
  async function verifyDisplayState(outputName, expected) {
    const outputs = await readOutputs();
    if (!outputs) return false;
    const o = outputs.find(x => x.name === outputName);
    if (!o) return false;
    if (expected.enabled != null && o.enabled !== expected.enabled) return false;
    if (expected.enabled) {
      if (expected.mode && o.currentMode !== expected.mode) return false;
      if (expected.rate != null &&
          (o.currentRate == null || Math.abs(o.currentRate - expected.rate) >= 0.01)) return false;
      if (expected.rotation && o.rotation !== expected.rotation) return false;
      if (expected.primary && !o.primary) return false;
    }
    return true;
  }
  async function verifyNightLight(expected) {
    const info = await nightLightInfo();
    return !!(info.available && info.enabled === expected.enabled &&
      info.temperature === expected.temperature);
  }

  /* Apply a previewed plan. Confirmation must be exactly true. The apply
     slot is claimed synchronously before any await, so two concurrent
     applies can never overwrite the single pending-revert record (the
     first change would lose its auto-revert timer). Display plans start
     the auto-revert countdown; night-light plans apply at once (they
     cannot blank the screen) with rollback on partial failure. */
  async function applyPlan(token, confirm) {
    if (confirm !== true) return { ok: false, error: 'Confirmation is required before anything is applied.' };
    if (closed) return { ok: false, error: 'DisplayForge is shutting down; nothing was applied.' };
    if (applying || reverting) return { ok: false, error: 'Another change is being applied or reverted. Wait for it to finish.' };
    applying = true;
    try { return await applyPlanInner(token); }
    finally { applying = false; }
  }
  async function applyPlanInner(token) {
    const taken = takePlan(token);
    if (!taken.ok) return taken;
    const plan = taken.plan;
    if (plan.kind === 'night-light') {
      for (let i = 0; i < plan.commands.length; i++) {
        const r = await execute(plan.commands[i]);
        if (r.code !== 0) {
          if (plan.previous.enabled != null && plan.previous.temperature != null) {
            const back = core.buildNightLightArgs(plan.previous);
            for (const args of back) await execute(args);
          }
          return { ok: false, error: `Night-light change failed (${core.cleanText(r.err, 200) || 'gsettings error'}). Previous values were restored where known.` };
        }
      }
      if (!(await verifyNightLight(plan))) {
        if (plan.previous.enabled != null && plan.previous.temperature != null) {
          const back = core.buildNightLightArgs(plan.previous);
          for (const args of back) await execute(args);
        }
        return { ok: false, error: 'Night-light read-back verification failed: the values read back do not match the preview. Previous values were restored where known.' };
      }
      return { ok: true, kind: 'night-light', enabled: plan.enabled,
        temperature: plan.temperature, mock, verified: true };
    }
    if (pending) return { ok: false, error: 'Another display change is already waiting for Keep or Revert.' };
    const r = await execute(plan.applyArgs);
    if (r.code !== 0) {
      return { ok: false, error: `xrandr refused the change (${core.cleanText(r.err, 300) || 'unknown error'}). Nothing was kept; your previous mode should still be active.` };
    }
    const verified = await verifyDisplayState(plan.outputName, {
      enabled: true, mode: plan.mode, rate: plan.rate,
      rotation: plan.rotation, primary: plan.primary });
    if (!verified || closed) {
      const back = await execute(plan.revertArgs);
      return { ok: false, error: closed
        ? 'DisplayForge is shutting down, so the change was reverted immediately.'
        : `Display read-back verification failed: ${plan.outputName} does not report the previewed mode. ` +
          (back.code === 0 ? 'The previous mode was restored.' : 'Restoring the previous mode also failed; use your desktop display settings.') };
    }
    const keepToken = newToken();
    pending = {
      keepToken, outputName: plan.outputName, revertArgs: plan.revertArgs,
      previous: plan.current, attempts: 0, lastError: null,
      appliedAt: now(), revertAt: now() + revertMs, timer: null,
    };
    /* The auto-revert timer is always ref'd: an unref'd timer can be lost
       when the event loop drains, silently leaving the new mode in place. */
    pending.timer = setTimer(() => { void autoRevert(); }, revertMs);
    return { ok: true, kind: 'display', keepToken, output: plan.outputName,
      mode: plan.mode, rate: plan.rate, rotation: plan.rotation,
      revertInSeconds: Math.round(revertMs / 1000), revertAt: pending.revertAt, mock,
      verified: true };
  }

  const REVERT_RETRY_MS = options.revertRetryMs != null ? options.revertRetryMs : 5000;
  const MAX_REVERT_ATTEMPTS = 3;
  /* One revert attempt with full read-back verification. On failure the
     pending record is RETAINED (never silently dropped) with the error
     recorded and a bounded retry scheduled, so Keep/Revert/exit can still
     act on it and the snapshot can report the failure. */
  async function attemptRevert(current) {
    const r = await execute(current.revertArgs);
    if (r.code !== 0) return { ok: false, error: core.cleanText(r.err, 300) || 'xrandr error' };
    const prev = current.previous || {};
    const verified = await verifyDisplayState(current.outputName, {
      enabled: prev.enabled, mode: prev.mode, rate: prev.rate,
      rotation: prev.rotation, primary: prev.primary });
    if (!verified) return { ok: false, error: 'read-back does not report the previous mode' };
    return { ok: true };
  }
  function retainPending(current, error) {
    current.attempts = (current.attempts || 0) + 1;
    current.lastError = error;
    if (!pending) pending = current;
    if (current.attempts < MAX_REVERT_ATTEMPTS && !closed) {
      current.revertAt = now() + REVERT_RETRY_MS;
      current.timer = setTimer(() => { void autoRevert(); }, REVERT_RETRY_MS);
    }
  }
  async function autoRevert() {
    if (!pending || reverting) return { ok: false };
    const current = pending; pending = null;
    if (current.timer) clearTimer(current.timer);
    /* While the attempt runs, pending is null: without this guard a new
       apply could claim the slot and the retained record (and its retry
       timer) would then collide with the new pending record. */
    reverting = true;
    let result;
    try { result = await attemptRevert(current); } finally { reverting = false; }
    if (!result.ok) {
      retainPending(current, result.error);
      return { ok: false, reverted: false, output: current.outputName,
        error: result.error, willRetry: current.attempts < MAX_REVERT_ATTEMPTS, mock };
    }
    return { ok: true, reverted: true, output: current.outputName, mock };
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
    if (reverting) return { ok: false, error: 'A revert is already in progress. Wait for it to finish.' };
    const current = takePending(keepToken);
    if (!current) return { ok: false, error: 'No pending change matches that token. It may already have reverted.' };
    reverting = true;
    let result;
    try { result = await attemptRevert(current); } finally { reverting = false; }
    if (!result.ok) {
      retainPending(current, result.error);
      return { ok: false, error: `Revert failed (${result.error}). DisplayForge will retry automatically; you can also use your desktop display settings to restore the previous mode.` };
    }
    return { ok: true, reverted: true, output: current.outputName, mock };
  }

  function pendingStatus() {
    if (!pending) return null;
    return { output: pending.outputName, revertAt: pending.revertAt,
      secondsLeft: Math.max(0, Math.ceil((pending.revertAt - now()) / 1000)),
      lastError: pending.lastError || null };
  }

  function buildReport(snap) {
    return { app: 'DisplayForge', owner: 'A.R.J', brand: 'FORGE', version: '1.0.1',
      generatedAt: new Date(snap.at).toISOString(), hostname: snap.hostname,
      mock: snap.mock, session: snap.session, screen: snap.screen,
      outputs: snap.outputs, drm: snap.drm, electronDisplays: snap.electronDisplays,
      nightLight: snap.nightLight, scaling: snap.scaling,
      note: 'Generated locally by DisplayForge. No data was sent over the network to create this report.' };
  }

  /* Quit path: revert any pending change (with one retry and read-back
     verification), clear every timer, group-kill every child with a
     bounded wait. Always resolves; a failed revert is reported in the
     result instead of being silently dropped. */
  async function shutdown() {
    closed = true;
    plans.clear();
    const deadline = Date.now() + 30000;
    while ((applying || reverting) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 50));
    }
    let result = { ok: true, reverted: false };
    if (pending) {
      const current = pending; pending = null;
      if (current.timer) clearTimer(current.timer);
      let attempt = await attemptRevert(current);
      if (!attempt.ok) attempt = await attemptRevert(current);
      result = attempt.ok
        ? { ok: true, reverted: true, output: current.outputName }
        : { ok: false, reverted: false, output: current.outputName, error: attempt.error };
    }
    const list = [...children];
    await killGroupsAndWait(list);
    children.clear();
    return result;
  }
  async function killAllChildren() {
    const list = [...children];
    children.clear();
    await killGroupsAndWait(list);
  }

  return {
    snapshot, createPlan, createNightLightPlan, applyPlan, cancelPlan,
    keepPlan, revertNow, pendingStatus, buildReport, shutdown, killAllChildren,
    nightLightInfo, session,
    activeChildCount: () => children.size,
    runProcess, killProcessGroup, autoRevert,
    planCount: () => plans.size,
    isMock: () => mock,
    appliedCommands: () => appliedCommands.map(a => a.slice()),
  };
}

const defaultEngine = createEngine();
module.exports = { createEngine, MOCK_XRANDR, REVERT_MS, PLAN_TTL_MS, which, ...defaultEngine };
