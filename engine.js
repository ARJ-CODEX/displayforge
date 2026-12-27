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

/* Only fixed system paths are ever executed, and only when the binary
   (and its realpath target) is a root-owned regular file in a directory
   group/other cannot write. A user-writable helper planted at a system
   path must never run with the app's privileges. */
function isTrustedExecutable(p) {
  try {
    for (const target of [p, fs.realpathSync(p)]) {
      const st = fs.statSync(target);
      if (!st.isFile() || st.uid !== 0 || (st.mode & 0o022) !== 0) return false;
      const dir = fs.statSync(require('path').dirname(target));
      if (dir.uid !== 0 || (dir.mode & 0o022) !== 0) return false;
    }
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch { return false; }
}
function which(candidates) {
  for (const c of candidates) if (isTrustedExecutable(c)) return c;
  return null;
}
/* Spawned helpers inherit a cleaned environment: loader injection
   (LD_ and DYLD_ variables), schema/module redirection, PATH hijack stripped;
   session variables gsettings/xrandr legitimately need are kept. */
function sanitizeEnv(source) {
  const out = {};
  for (const [k, v] of Object.entries(source || {})) {
    if (/^(LD_|DYLD_)/.test(k)) continue;
    if (['GSETTINGS_SCHEMA_DIR', 'GIO_MODULE_DIR', 'GIO_EXTRA_MODULES',
      'GTK_PATH', 'QT_PLUGIN_PATH', 'PYTHONPATH', 'NODE_OPTIONS'].includes(k)) continue;
    out[k] = v;
  }
  out.PATH = '/usr/bin:/bin';
  return out;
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
  const { StringDecoder } = require('string_decoder');
  const timeoutMs = opts.timeoutMs == null ? 30000 : opts.timeoutMs;
  const maxBuffer = opts.maxBuffer || 4_000_000;
  return new Promise(resolve => {
    let out = '', err = '', done = false, timedOut = false;
    let outBytes = 0, errBytes = 0;
    // Per-chunk String(d) corrupts multi-byte UTF-8 split across pipe
    // chunks (the DiskForge blocker); decode through StringDecoder and
    // flush the tail at settle.
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    let exitCode = null, exitSignal = null, spawnError = null;
    let child = null;
    const timers = [];
    const later = (ms, fn) => { const t = setTimeout(fn, ms); timers.push(t); return t; };
    function settle() {
      if (done) return; done = true;
      out += outDecoder.end();
      err += errDecoder.end();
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
        shell: false, detached: true, env: sanitizeEnv(opts.env || process.env),
        windowsHide: true });
    } catch (e) { spawnError = String(e && e.message || e); return settle(); }
    if (opts.onSpawn) { try { opts.onSpawn(child); } catch {} }
    if (child.stdout) child.stdout.on('data', d => {
      if (opts.onStdout) { try { opts.onStdout(d); } catch {} return; }
      outBytes += d.length;
      if (outBytes <= maxBuffer) out += outDecoder.write(d);
      else if (!settle.maxBufferExceeded) {
        settle.maxBufferExceeded = true;
        // Keep only the bytes up to the cap; the flag (not silent
        // truncation) is what callers must act on.
        const keep = d.length - (outBytes - maxBuffer);
        if (keep > 0) out += outDecoder.write(d.subarray(0, keep));
        killProcessGroup(child, 'SIGTERM');
        later(500, () => killProcessGroup(child, 'SIGKILL'));
        later(1200, settle);
      }
    });
    if (child.stderr) child.stderr.on('data', d => {
      errBytes += d.length;
      let text = '';
      if (errBytes <= 400_000) text = errDecoder.write(d);
      else {
        const keep = d.length - (errBytes - 400_000);
        if (keep > 0) text = errDecoder.write(d.subarray(0, keep));
      }
      err += text;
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
  // A signal-killed child has exitCode null but signalCode set and its
  // 'exit' already fired; waiting for it again would stall quit paths.
  const alive = c => c && c.exitCode == null && c.signalCode == null && !c.__arjExited;
  const list = [...children].filter(alive);
  if (!list.length) return;
  const exited = list.map(c => new Promise(res => {
    if (!alive(c)) return res();
    const done = () => { c.__arjExited = true; res(); };
    c.once('exit', done); c.once('error', done);
  }));
  for (const c of list) killProcessGroup(c, 'SIGTERM');
  await Promise.race([Promise.all(exited), new Promise(r => setTimeout(r, termMs))]);
  const survivors = list.filter(alive);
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
  let revertingRecord = null;    // record being reverted (snapshot must show it)
  let closed = false;            // shutdown started: no new pending records
  let stateVersion = 0;          // bumped by every mutation (snapshot freshness)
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

  async function run(cmd, args, { timeoutMs = 10000 } = {}) {
    if (options.runner) {
      try { return await options.runner(cmd, args, { timeoutMs }); }
      catch (e) { return { code: -1, out: '', err: String(e && e.message || e) }; }
    }
    const r = await runProcess(cmd, args, { timeoutMs, maxBuffer: OUTPUT_CAP,
      onSpawn: child => children.add(child),
      onSettle: child => children.delete(child),
    });
    // Truncated output is a failure, never data to parse as complete.
    if (r.maxBufferExceeded) {
      return { code: -1, out: '', timedOut: r.timedOut, maxBufferExceeded: true,
        err: 'Command output exceeded the safety cap and was discarded.' };
    }
    return { code: r.code, out: r.out, err: r.err, timedOut: r.timedOut };
  }
  function recordCommand(args) {
    appliedCommands.push(args.slice());
    if (appliedCommands.length > 200) appliedCommands.splice(0, appliedCommands.length - 200);
  }

  /* Execute one validated argument array whose first element names the tool.
     In mock mode the command is recorded and simulated, never executed. */
  async function execute(args) {
    const tool = args[0];
    const rest = args.slice(1);
    try {
      if (mock) {
        recordCommand(args);
        simulateMock(args);
        stateVersion++;
        return { code: 0, out: '', err: '', mock: true };
      }
      const path = tool === 'xrandr' ? xrandrPath : tool === 'gsettings' ? gsettingsPath : null;
      if (!path) return { code: -1, out: '', err: `${tool} is not installed on this device.` };
      recordCommand(args);
      const result = await run(path, rest, { timeoutMs: 15000 });
      stateVersion++;
      return result;
    } catch (e) {
      // A thrown runner must become a failed command, never an exception
      // that loses the pending auto-revert record.
      return { code: -1, out: '', err: String(e && e.message || e) };
    }
  }

  function simulateMock(args) {
    if (args[0] === 'xrandr' && args[1] === '--output') {
      const output = mockParsed.outputs.find(o => o.name === args[2]);
      if (!output) return;
      const get = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; };
      if (args.includes('--off')) {
        output.enabled = false; output.width = null; output.height = null;
        output.x = null; output.y = null;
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

  async function readText(p) {
    // Bounded read: a hostile or broken /sys file must not be slurped whole.
    let handle = null;
    try {
      handle = await fsp.open(p, 'r');
      const buf = Buffer.alloc(262144);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } catch { return ''; }
    finally { if (handle) { try { await handle.close(); } catch {} } }
  }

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
    const scanTruncated = dirs.length > 4096;
    if (scanTruncated) dirs = dirs.slice(0, 4096);
    // Connector dirs first, cap second: slicing raw /sys entries first
    // could sample away real connectors behind unrelated entries.
    const connectorDirs = dirs.sort().filter(d => core.parseDrmConnectorDirName(d));
    rows.truncated = scanTruncated || connectorDirs.length > 128;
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

  let snapshotInFlight = null;
  function snapshot(electronDisplays = []) {
    // Coalesce concurrent snapshots: each one spawns several helpers, so
    // a renderer refresh loop must not fork-bomb the session. A snapshot
    // started before a mutation must never answer a request made after
    // that mutation, though: queue a fresh one behind it instead.
    const key = JSON.stringify(electronDisplays || []);
    if (snapshotInFlight && snapshotInFlight.key === key) {
      if (snapshotInFlight.version === stateVersion) return snapshotInFlight.promise;
      return snapshotInFlight.promise.catch(() => {}).then(() => snapshot(electronDisplays));
    }
    const promise = snapshotInner(electronDisplays).finally(() => {
      if (snapshotInFlight && snapshotInFlight.promise === promise) snapshotInFlight = null;
    });
    snapshotInFlight = { key, promise, version: stateVersion };
    return promise;
  }
  /* A snapshot that starts after any in-flight one finishes, so plan
     previews and exported reports are built from state read after the
     request, never from a coalesced pre-request snapshot. */
  async function snapshotFresh(electronDisplays = []) {
    while (snapshotInFlight) {
      try { await snapshotInFlight.promise; } catch {}
    }
    return snapshot(electronDisplays);
  }
  async function snapshotInner(electronDisplays = []) {
    const sess = session();
    let screenInfo = null, outputs = [], rejectedOutputs = 0, xrandrNote = '';
    let rejectedModes = 0, truncatedOutputs = 0, truncatedModes = 0, truncatedRates = 0;
    if (mock) {
      // Deep copy so renderer data can never mutate mock state.
      const copy = JSON.parse(JSON.stringify(mockParsed));
      screenInfo = copy.screen; outputs = copy.outputs; rejectedOutputs = copy.rejectedOutputs;
      rejectedModes = copy.rejectedModes || 0;
      truncatedOutputs = copy.truncatedOutputs || 0; truncatedModes = copy.truncatedModes || 0;
      truncatedRates = copy.truncatedRates || 0;
    } else if (xrandrPath || options.runner) {
      const r = await run(xrandrPath || 'xrandr', ['--query'], { timeoutMs: 10000 });
      if (r.code === 0 && r.out) {
        const parsed = core.parseXrandr(r.out);
        screenInfo = parsed.screen; outputs = parsed.outputs; rejectedOutputs = parsed.rejectedOutputs;
        rejectedModes = parsed.rejectedModes || 0;
        truncatedOutputs = parsed.truncatedOutputs || 0; truncatedModes = parsed.truncatedModes || 0;
        truncatedRates = parsed.truncatedRates || 0;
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
      at: now(), hostname: core.cleanText(os.hostname(), 80) || 'this device', mock, session: sess,
      canApply: sess.canApply && (mock || !!xrandrPath || !!options.runner),
      xrandrAvailable: mock || !!xrandrPath || !!options.runner,
      xrandrNote, screen: screenInfo, outputs, rejectedOutputs, rejectedModes,
      truncatedOutputs, truncatedModes, truncatedRates,
      drm: [...drm], drmTruncated: drm.truncated === true,
      drmTotalConnectors: drm.totalConnectors || drm.length,
      electronDisplays, nightLight, scaling,
      pendingRevert: (pending || revertingRecord) ? (() => {
        const rec = pending || revertingRecord;
        return {
          output: rec.outputName, revertAt: rec.revertAt,
          secondsLeft: Math.max(0, Math.ceil((rec.revertAt - now()) / 1000)),
          lastError: rec.lastError || null,
          attempts: rec.attempts || 0,
          inFlight: !pending && !!revertingRecord,
          willRetry: (rec.attempts || 0) < MAX_REVERT_ATTEMPTS && !closed,
        };
      })() : null,
    };
  }

  function prunePlans() {
    const t = now();
    for (const [token, plan] of plans) if (plan.expiresAt <= t) plans.delete(token);
    // Bounded: preview spam cannot grow memory without limit; the oldest
    // unused previews are evicted first.
    while (plans.size >= 16) plans.delete(plans.keys().next().value);
  }
  function newToken() { return crypto.randomBytes(24).toString('hex'); }

  /* Create a preview plan. Nothing is executed. The returned token is
     single-use and expires; apply requires it plus explicit confirmation. */
  async function createPlan(input, electronDisplays = []) {
    prunePlans();
    if (closed) return { ok: false, error: 'DisplayForge is shutting down; no new plan was created.' };
    if (pending || applying || reverting) {
      return { ok: false, error: 'A display change is waiting for Keep or Revert. Resolve it before planning another change.' };
    }
    const snap = await snapshotFresh(electronDisplays);
    // The snapshot awaited: a change may have started meanwhile.
    if (pending || applying || reverting || closed) {
      return { ok: false, error: 'A display change is waiting for Keep or Revert. Resolve it before planning another change.' };
    }
    const v = core.validatePlanRequest(input, snap.outputs, snap.session);
    if (!v.ok) return v;
    if (!snap.canApply) return { ok: false, error: 'xrandr is not available, so this change cannot be applied.' };
    const applyArgs = core.buildApplyArgs(v);
    const revertArgs = core.buildRevertArgs(v.output);
    // Making another output primary must be undone by auto-revert too:
    // remember who was primary and restore them after the mode revert.
    const previousPrimary = snap.outputs.find(o => o.primary && o.name !== v.output.name);
    const revertCommands = [revertArgs];
    if (v.primary && !v.output.primary && previousPrimary) {
      const restore = core.buildPrimaryArgs(previousPrimary.name);
      if (restore) revertCommands.push(restore);
    }
    const token = newToken();
    const plan = {
      kind: 'display', token, createdAt: now(), expiresAt: now() + planTtlMs,
      outputName: v.output.name, mode: v.mode.name, rate: v.rate,
      rotation: v.rotation, primary: v.primary,
      applyArgs, revertArgs, revertCommands, warnings: core.planWarnings(v),
      // Who is primary at preview time, so apply can refuse if that
      // changed meanwhile (revert would otherwise restore a stale
      // primary over the intervening one) and revert can verify the
      // previous primary really is primary again.
      primaryBefore: snap.outputs.filter(o => o.primary).map(o => o.name),
      previousPrimaryName: v.primary && !v.output.primary && previousPrimary
        ? previousPrimary.name : null,
      current: { mode: v.output.currentMode, rate: v.output.currentRate,
        rotation: v.output.rotation, reflection: v.output.reflection || null,
        primary: v.output.primary, enabled: v.output.enabled,
        x: v.output.x, y: v.output.y },
    };
    plans.set(token, plan);
    return { ok: true, token, expiresAt: plan.expiresAt, ttlSeconds: Math.round(planTtlMs / 1000),
      output: plan.outputName, mode: plan.mode, rate: plan.rate, rotation: plan.rotation,
      primary: plan.primary, current: plan.current, warnings: plan.warnings,
      applyCommand: core.shellPreview(applyArgs),
      revertCommand: revertCommands.map(core.shellPreview).join(' && '),
      mock };
  }

  async function createNightLightPlan(input) {
    prunePlans();
    if (closed) return { ok: false, error: 'DisplayForge is shutting down; no new plan was created.' };
    const v = core.validateNightLightRequest(input);
    if (!v.ok) return v;
    const info = await nightLightInfo();
    if (closed) return { ok: false, error: 'DisplayForge is shutting down; no new plan was created.' };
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
    if (expected.primary != null && o.primary !== expected.primary) return false;
    if (expected.enabled) {
      if (expected.mode && o.currentMode !== expected.mode) return false;
      if (expected.rate != null &&
          (o.currentRate == null || Math.abs(o.currentRate - expected.rate) >= 0.01)) return false;
      if (expected.rotation && o.rotation !== expected.rotation) return false;
      if (expected.reflection !== undefined &&
          (o.reflection || null) !== expected.reflection) return false;
      if (expected.x != null && o.x !== expected.x) return false;
      if (expected.y != null && o.y !== expected.y) return false;
    }
    return true;
  }
  /* Exact previous-state verification for a pending/plan record: the
     target output AND the previous primary display, never exit codes
     alone. */
  async function verifyPreviousState(record) {
    const prev = record.previous || {};
    const targetOk = await verifyDisplayState(record.outputName, {
      enabled: prev.enabled, mode: prev.mode, rate: prev.rate,
      rotation: prev.rotation,
      reflection: prev.enabled ? (prev.reflection || null) : undefined,
      primary: record.verifyPrimary !== undefined ? record.verifyPrimary : prev.primary,
      x: prev.enabled ? prev.x : null, y: prev.enabled ? prev.y : null });
    if (!targetOk) return false;
    if (record.previousPrimaryName) {
      return verifyDisplayState(record.previousPrimaryName, { primary: true });
    }
    return true;
  }
  function makePending(plan) {
    stateVersion++;
    return {
      keepToken: newToken(), outputName: plan.outputName,
      revertArgs: plan.revertArgs,
      revertCommands: plan.revertCommands || [plan.revertArgs],
      // Exact primary check only when this plan changed primary status.
      verifyPrimary: plan.primary && !plan.current.primary ? false
        : plan.current.primary ? true : null,
      previousPrimaryName: plan.previousPrimaryName || null,
      previous: plan.current, attempts: 0, lastError: null,
      appliedAt: now(), revertAt: now() + revertMs, timer: null,
    };
  }
  /* Preview/execution drift recheck: between preview and apply the
     monitor may be unplugged, the mode list may change, or another tool
     may change the current mode. Executing stale arguments then would
     apply something the user never confirmed, and auto-revert would
     restore a state that is no longer the previous one. Fail closed. */
  async function checkDisplayDrift(plan) {
    const sess = session();
    if (!sess.canApply) return 'The session is no longer able to apply display changes. Nothing was applied; create a new preview.';
    const outputs = await readOutputs();
    if (!outputs) return 'Display state could not be re-read before applying, so nothing was applied. Create a new preview.';
    const o = outputs.find(x => x.name === plan.outputName);
    if (!o || !o.connected) return `${plan.outputName} is no longer connected, so nothing was applied. Create a new preview.`;
    const modeEntry = o.modes.find(m => m.name === plan.mode);
    if (!modeEntry || (plan.rate != null &&
        !modeEntry.rates.some(r => Math.abs(r.hz - plan.rate) < 0.005))) {
      return `${plan.mode} is no longer offered by ${plan.outputName}, so nothing was applied. Create a new preview.`;
    }
    if (!o.rotationsAvailable.includes(plan.rotation)) {
      return `Rotation ${plan.rotation} is no longer available on ${plan.outputName}, so nothing was applied. Create a new preview.`;
    }
    const c = plan.current || {};
    const rateDrift = (c.rate == null) !== (o.currentRate == null) ||
      (c.rate != null && Math.abs(c.rate - o.currentRate) >= 0.01);
    if (o.enabled !== c.enabled || o.currentMode !== c.mode || rateDrift ||
        o.rotation !== c.rotation || o.primary !== c.primary ||
        (c.enabled && ((o.reflection || null) !== (c.reflection || null) ||
          o.x !== c.x || o.y !== c.y))) {
      return `The current state of ${plan.outputName} changed since the preview, so nothing was applied. Create a new preview.`;
    }
    // A plan that takes over primary must not revert to a stale
    // previous primary: if who is primary changed since the preview
    // (another tool, another plan), refuse and ask for a new preview.
    if (plan.primary && !c.primary) {
      const primaryNow = outputs.filter(x => x.primary).map(x => x.name).sort();
      const primaryBefore = [...(plan.primaryBefore || [])].sort();
      if (JSON.stringify(primaryNow) !== JSON.stringify(primaryBefore)) {
        return `The primary display changed since the preview, so nothing was applied. Create a new preview.`;
      }
    }
    return null;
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
      // Drift recheck: never overwrite values changed since the preview,
      // and never roll back to stale previous values.
      const info = await nightLightInfo();
      if (!info.available) {
        return { ok: false, error: 'Night light is no longer available, so nothing was applied. Create a new preview.' };
      }
      if ((plan.previous.enabled != null && info.enabled !== plan.previous.enabled) ||
          (plan.previous.temperature != null && info.temperature !== plan.previous.temperature)) {
        return { ok: false, error: 'Night-light values changed since the preview, so nothing was applied. Create a new preview.' };
      }
      // Per-field rollback: restore whichever previous values are known,
      // even when only one of them could be read at preview time. The
      // result is verified by read-back, and a field that was changed
      // but whose previous value was unknown makes the rollback
      // incomplete by definition — never claim it was restored.
      const rollback = async changed => {
        let complete = true;
        const cmds = [];
        if (plan.previous.enabled != null) {
          cmds.push(['gsettings', 'set', core.NIGHT_LIGHT_SCHEMA,
            'night-light-enabled', plan.previous.enabled ? 'true' : 'false']);
        } else if (changed.includes('enabled')) complete = false;
        if (plan.previous.temperature != null) {
          cmds.push(['gsettings', 'set', core.NIGHT_LIGHT_SCHEMA,
            'night-light-temperature', String(plan.previous.temperature)]);
        } else if (changed.includes('temperature')) complete = false;
        for (const args of cmds) {
          const back = await execute(args);
          if (back.code !== 0) complete = false;
        }
        const after = await nightLightInfo();
        if (!after.available) complete = false;
        else {
          if (plan.previous.enabled != null && after.enabled !== plan.previous.enabled) {
            complete = false;
          }
          if (plan.previous.temperature != null &&
              after.temperature !== plan.previous.temperature) complete = false;
        }
        return complete
          ? 'Previous values were restored.'
          : 'Previous values could not be fully restored; check night light in your desktop settings.';
      };
      const changed = [];
      for (let i = 0; i < plan.commands.length; i++) {
        const r = await execute(plan.commands[i]);
        if (r.code !== 0) {
          return { ok: false, error: `Night-light change failed (${core.cleanText(r.err, 200) || 'gsettings error'}). ${await rollback(changed)}` };
        }
        changed.push(i === 0 ? 'enabled' : 'temperature');
      }
      if (!(await verifyNightLight(plan))) {
        return { ok: false, error: `Night-light read-back verification failed: the values read back do not match the preview. ${await rollback(changed)}` };
      }
      return { ok: true, kind: 'night-light', enabled: plan.enabled,
        temperature: plan.temperature, mock, verified: true };
    }
    if (pending) return { ok: false, error: 'Another display change is already waiting for Keep or Revert.' };
    const drift = await checkDisplayDrift(plan);
    if (drift) return { ok: false, error: drift };
    if (closed) return { ok: false, error: 'DisplayForge is shutting down; nothing was applied.' };
    const r = await execute(plan.applyArgs);
    if (r.code !== 0) {
      // A failed xrandr invocation can still have partially applied
      // (mode set, primary refused). Never assume the previous mode is
      // active: verify it, restore it if needed, and retain a pending
      // auto-revert record with retries if restoring fails too.
      const record = makePending(plan);
      let restored = false;
      try { restored = await verifyPreviousState(record); } catch { restored = false; }
      if (!restored) {
        const attempt = await attemptRevert(record);
        restored = attempt.ok;
        if (!restored) { pending = record; retainPending(record, attempt.error); }
      }
      return { ok: false, error: `xrandr refused the change (${core.cleanText(r.err, 300) || 'unknown error'}). ` +
        (restored
          ? 'The previous mode was verified still active.'
          : 'Restoring the previous mode also failed; DisplayForge will retry automatically, and you can also use your desktop display settings.') };
    }
    let verified = false;
    try {
      verified = await verifyDisplayState(plan.outputName, {
        enabled: true, mode: plan.mode, rate: plan.rate, rotation: plan.rotation,
        reflection: plan.current.enabled ? (plan.current.reflection || null) : undefined,
        primary: plan.primary ? true : null,
        x: plan.current.enabled ? plan.current.x : 0,
        y: plan.current.enabled ? plan.current.y : 0 });
    } catch { verified = false; }
    if (!verified || closed) {
      const record = makePending(plan);
      const attempt = await attemptRevert(record);
      if (!attempt.ok) { pending = record; retainPending(record, attempt.error); }
      return { ok: false, error: closed
        ? (attempt.ok
          ? 'DisplayForge is shutting down, so the change was reverted immediately.'
          : 'DisplayForge is shutting down and reverting the change failed; it will be retried before exit completes.')
        : `Display read-back verification failed: ${plan.outputName} does not report the previewed mode. ` +
          (attempt.ok
            ? 'The previous mode was restored and verified.'
            : 'Restoring the previous mode also failed; DisplayForge will retry automatically, and you can also use your desktop display settings.') };
    }
    pending = makePending(plan);
    const keepToken = pending.keepToken;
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
    try {
      for (const args of current.revertCommands || [current.revertArgs]) {
        const r = await execute(args);
        if (r.code !== 0) return { ok: false, error: core.cleanText(r.err, 300) || 'xrandr error' };
      }
      const verified = await verifyPreviousState(current);
      if (!verified) return { ok: false, error: 'read-back does not report the previous mode' };
      return { ok: true };
    } catch (e) {
      // Never throw: callers retain the pending record on {ok:false};
      // an exception here used to lose it and the auto-revert with it.
      return { ok: false, error: core.cleanText(e && e.message || e, 300) || 'revert error' };
    }
  }
  function retainPending(current, error) {
    current.attempts = (current.attempts || 0) + 1;
    current.lastError = error;
    stateVersion++;
    if (!pending) pending = current;
    // Only the record that actually holds the pending slot may schedule
    // a retry timer; a colliding record's timer would otherwise revert
    // whichever change holds the slot when it fires.
    if (pending === current && current.attempts < MAX_REVERT_ATTEMPTS && !closed) {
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
    reverting = true; revertingRecord = current; stateVersion++;
    let result;
    try { result = await attemptRevert(current); }
    finally { reverting = false; revertingRecord = null; stateVersion++; }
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
    stateVersion++;
    return { ok: true, kept: true, output: current.outputName, mock };
  }

  async function revertNow(keepToken) {
    if (reverting) return { ok: false, error: 'A revert is already in progress. Wait for it to finish.' };
    const current = takePending(keepToken);
    if (!current) return { ok: false, error: 'No pending change matches that token. It may already have reverted.' };
    reverting = true; revertingRecord = current; stateVersion++;
    let result;
    try { result = await attemptRevert(current); }
    finally { reverting = false; revertingRecord = null; stateVersion++; }
    if (!result.ok) {
      retainPending(current, result.error);
      const willRetry = current.attempts < MAX_REVERT_ATTEMPTS && !closed;
      return { ok: false, willRetry, error: `Revert failed (${result.error}). ` +
        (willRetry
          ? 'DisplayForge will retry automatically; you can also use your desktop display settings to restore the previous mode.'
          : 'Automatic retries are exhausted; use your desktop display settings to restore the previous mode.') };
    }
    return { ok: true, reverted: true, output: current.outputName, mock };
  }

  function pendingStatus() {
    const rec = pending || revertingRecord;
    if (!rec) return null;
    return { output: rec.outputName, revertAt: rec.revertAt,
      secondsLeft: Math.max(0, Math.ceil((rec.revertAt - now()) / 1000)),
      lastError: rec.lastError || null,
      attempts: rec.attempts || 0,
      inFlight: !pending && !!revertingRecord,
      willRetry: (rec.attempts || 0) < MAX_REVERT_ATTEMPTS && !closed };
  }
  /* Manual recovery for a retained failed-revert record: without this,
     exhausted automatic retries locked display-apply for the whole
     session with no in-app way out. Retry attempts once more now;
     Resolve keeps the current mode and clears the record. */
  async function retryPending() {
    if (reverting || applying) return { ok: false, error: 'A change is already being applied or reverted.' };
    if (!pending) return { ok: false, error: 'No pending change to retry.' };
    const current = pending; pending = null;
    if (current.timer) clearTimer(current.timer);
    reverting = true; revertingRecord = current; stateVersion++;
    let result;
    try { result = await attemptRevert(current); }
    finally { reverting = false; revertingRecord = null; stateVersion++; }
    if (!result.ok) {
      retainPending(current, result.error);
      return { ok: false, error: `Revert failed again (${result.error}). You can retry, keep the current mode, or restore the previous mode in your desktop display settings.` };
    }
    return { ok: true, reverted: true, output: current.outputName, mock };
  }
  function resolvePending() {
    if (reverting) return { ok: false, error: 'A revert is in progress. Wait for it to finish.' };
    if (!pending) return { ok: false, error: 'No pending change to resolve.' };
    if (pending.timer) clearTimer(pending.timer);
    const output = pending.outputName;
    pending = null; stateVersion++;
    return { ok: true, kept: true, output, mock };
  }

  function buildReport(snap) {
    let version = '1.0.2';
    try { version = require('./package.json').version || version; } catch {}
    return { app: 'DisplayForge', owner: 'A.R.J', brand: 'FORGE', version,
      generatedAt: new Date(snap.at).toISOString(), hostname: snap.hostname,
      mock: snap.mock, session: snap.session, screen: snap.screen,
      outputs: snap.outputs, drm: snap.drm, electronDisplays: snap.electronDisplays,
      nightLight: snap.nightLight, scaling: snap.scaling,
      rejectedOutputs: snap.rejectedOutputs || 0, rejectedModes: snap.rejectedModes || 0,
      truncatedOutputs: snap.truncatedOutputs || 0, truncatedModes: snap.truncatedModes || 0,
      truncatedRates: snap.truncatedRates || 0, drmTruncated: snap.drmTruncated === true,
      note: 'Generated locally by DisplayForge. No data was sent over the network to create this report.' };
  }

  /* Quit path: revert any pending change (with one retry and read-back
     verification), clear every timer, group-kill every child with a
     bounded wait. Always resolves; a failed revert is reported in the
     result instead of being silently dropped. */
  let shutdownPromise = null;
  function shutdown() {
    // Memoised while in flight: concurrent shutdown calls (close guard
    // + before-quit) must not kill each other's revert child or race
    // the pending record. A FAILED shutdown is not memoised forever,
    // though: the pending record is retained (see below) and a later
    // shutdown call must be able to retry the revert.
    if (!shutdownPromise) {
      shutdownPromise = shutdownInner().then(result => {
        if (!result.ok) shutdownPromise = null;
        return result;
      });
    }
    return shutdownPromise;
  }
  async function shutdownInner() {
    closed = true;
    plans.clear();
    const startedAt = Date.now();
    const deadline = startedAt + (options.shutdownWaitMs != null ? options.shutdownWaitMs : 30000);
    while ((applying || reverting) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 50));
    }
    if (applying || reverting) {
      // Still mid-apply/recovery past the wait: never report a clean
      // exit. Reopen so Stay is real; the caller asks Stay/Exit anyway.
      closed = false; stateVersion++;
      return { ok: false, reverted: false,
        output: revertingRecord ? revertingRecord.outputName : null,
        error: 'a display change is still being applied or reverted' };
    }
    let result = { ok: true, reverted: false };
    if (pending) {
      const current = pending; pending = null;
      if (current.timer) clearTimer(current.timer);
      let attempt = await attemptRevert(current);
      // Bound the slow quit error path: a second full attempt only when
      // the first failed fast enough that quit is not already dragging.
      if (!attempt.ok && Date.now() - startedAt < 20000) {
        attempt = await attemptRevert(current);
      }
      if (attempt.ok) {
        result = { ok: true, reverted: true, output: current.outputName };
      } else {
        // Never drop the record on a failed quit-revert: retain it,
        // reopen the engine so Stay is a real choice (previews were
        // cleared, nothing else is lost), and keep retrying.
        pending = current;
        current.lastError = attempt.error;
        closed = false;
        stateVersion++;
        if ((current.attempts || 0) < MAX_REVERT_ATTEMPTS) {
          current.revertAt = now() + REVERT_RETRY_MS;
          current.timer = setTimer(() => { void autoRevert(); }, REVERT_RETRY_MS);
        }
        result = { ok: false, reverted: false, output: current.outputName, error: attempt.error };
      }
    }
    const list = [...children];
    await killGroupsAndWait(list);
    children.clear();
    return result;
  }
  async function killAllChildren() {
    const list = [...children];
    await killGroupsAndWait(list);
    for (const c of list) children.delete(c);
  }

  return {
    snapshot, snapshotFresh, createPlan, createNightLightPlan, applyPlan, cancelPlan,
    keepPlan, revertNow, pendingStatus, retryPending, resolvePending,
    buildReport, shutdown, killAllChildren,
    nightLightInfo, session,
    activeChildCount: () => children.size,
    isBusy: () => !!(pending || applying || reverting || children.size > 0),
    runProcess, killProcessGroup, autoRevert,
    planCount: () => plans.size,
    isMock: () => mock,
    appliedCommands: () => appliedCommands.map(a => a.slice()),
  };
}

const defaultEngine = createEngine();
module.exports = { createEngine, MOCK_XRANDR, REVERT_MS, PLAN_TTL_MS, which,
  isTrustedExecutable, sanitizeEnv, ...defaultEngine };
