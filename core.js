'use strict';
/* DisplayForge core by A.R.J. Pure parsers, validators, plan builders, and
   report formatting. No I/O, no shell, no network access in this module.
   Every value that can reach a command argument is validated here first. */

const OUTPUT_RE = /^[A-Za-z][A-Za-z0-9._-]{0,31}$/;
const MODE_RE = /^(\d{3,5})x(\d{3,5})(i)?$/;
const ROTATIONS = ['normal', 'left', 'inverted', 'right'];
const MAX_OUTPUTS = 64;
const MAX_MODES_PER_OUTPUT = 512;

function clamp(v, lo, hi) { v = Number(v); if (!Number.isFinite(v)) return lo; return Math.min(hi, Math.max(lo, v)); }
function cleanText(v, cap = 300) {
  return String(v == null ? '' : v).replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, cap);
}
function fmtInt(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v).toLocaleString('en-US') : '0';
}
function fmtHz(hz) {
  const v = Number(hz);
  if (!Number.isFinite(v) || v <= 0) return 'not reported';
  return `${v.toFixed(2)} Hz`;
}

/* ---------- Strict validators (hostile input is rejected, never sanitised
   into a command). Output names become a single execFile argument, and a
   leading dash is impossible, so a name can never be read as an option. --- */
function isOutputName(s) {
  return typeof s === 'string' && OUTPUT_RE.test(s) && !s.startsWith('-') &&
    !s.includes('..') && !s.endsWith('.') && !s.endsWith('-');
}
function parseModeName(s) {
  if (typeof s !== 'string') return null;
  const m = s.match(MODE_RE);
  if (!m) return null;
  const width = Number(m[1]), height = Number(m[2]);
  if (width < 320 || width > 16384 || height < 200 || height > 16384) return null;
  return { name: s, width, height, interlaced: !!m[3] };
}
function isRate(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 && n <= 1000;
}
function validateToken(v) {
  return typeof v === 'string' && /^[a-f0-9]{32,64}$/.test(v) ? v : null;
}

/* ---------- Session classification ---------- */
/* Fail-closed rule: display changes are only ever attempted on a real X11
   session with xrandr present. Wayland compositors own display layout, and
   xrandr there only sees a virtual XWayland screen, so applying through it
   would be wrong. Unknown/headless sessions are read-only too. */
function classifySession(env) {
  const e = env || {};
  const type = cleanText(e.XDG_SESSION_TYPE, 32).toLowerCase();
  if (type === 'wayland' || e.WAYLAND_DISPLAY) {
    return { kind: 'wayland', canApply: false,
      note: 'Wayland session detected. The compositor owns display layout, and xrandr would only see a virtual XWayland screen, so DisplayForge is read-only here and will not apply changes. Use your desktop display settings to change modes on Wayland.' };
  }
  if (type === 'x11' || e.DISPLAY) {
    return { kind: 'x11', canApply: true,
      note: 'X11 session. Display changes use xrandr with an exact preview, your confirmation, and a 15-second auto-revert countdown.' };
  }
  return { kind: 'unknown', canApply: false,
    note: 'No graphical session was detected (no DISPLAY or WAYLAND_DISPLAY). DisplayForge is read-only in this environment.' };
}

/* ---------- xrandr parsing ---------- */
/* Parses `xrandr --query` output. Lines whose output name fails strict
   validation are skipped and counted, never trusted. */
function parseXrandr(text) {
  const result = { screen: null, outputs: [], rejectedOutputs: 0,
    truncatedOutputs: 0, truncatedModes: 0 };
  let current = null;
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    const screen = line.match(/^Screen \d+: minimum (\d+) x (\d+), current (\d+) x (\d+), maximum (\d+) x (\d+)/);
    if (screen) {
      result.screen = {
        minWidth: Number(screen[1]), minHeight: Number(screen[2]),
        currentWidth: Number(screen[3]), currentHeight: Number(screen[4]),
        maxWidth: Number(screen[5]), maxHeight: Number(screen[6]),
      };
      continue;
    }
    if (/^\S/.test(line)) {
      const m = line.match(/^(\S+) (connected|disconnected)( primary)?(?: (\d+)x(\d+)\+(-?\d+)\+(-?\d+))?(?: (normal|left|inverted|right))?(?: \(([^)]*)\))?(?: (\d+)mm x (\d+)mm)?\s*$/);
      if (!m) { current = null; continue; }
      const name = m[1];
      if (!isOutputName(name)) { result.rejectedOutputs++; current = null; continue; }
      if (result.outputs.length >= MAX_OUTPUTS) { result.truncatedOutputs++; current = null; continue; }
      const hasGeometry = m[4] != null;
      current = {
        name,
        connected: m[2] === 'connected',
        primary: !!m[3],
        enabled: hasGeometry,
        width: hasGeometry ? Number(m[4]) : null,
        height: hasGeometry ? Number(m[5]) : null,
        x: hasGeometry ? Number(m[6]) : null,
        y: hasGeometry ? Number(m[7]) : null,
        rotation: m[8] || 'normal',
        rotationsAvailable: cleanText(m[9], 80).split(' ').filter(r => ROTATIONS.includes(r)),
        physicalWidthMm: m[10] ? Number(m[10]) : null,
        physicalHeightMm: m[11] ? Number(m[11]) : null,
        currentMode: null, currentRate: null, preferredMode: null,
        modes: [],
      };
      if (!current.rotationsAvailable.length) current.rotationsAvailable = ['normal'];
      result.outputs.push(current);
      continue;
    }
    // Indented mode line: "   1920x1080     60.03*+  59.93"
    if (current && /^\s+\d/.test(line)) {
      const parts = line.trim().split(/\s+/);
      const mode = parseModeName(parts[0]);
      if (!mode) continue;
      const rates = [];
      for (const token of parts.slice(1, 65)) {
        const rm = token.match(/^(\d+(?:\.\d+)?)([*+]*)?$/);
        if (!rm) continue;
        const hz = Number(rm[1]);
        if (!isRate(hz)) continue;
        rates.push({ hz, current: (rm[2] || '').includes('*'), preferred: (rm[2] || '').includes('+') });
      }
      if (!rates.length) continue;
      // Index map keeps duplicate-mode merging O(1); a linear find made
      // parsing quadratic on outputs with hundreds of modes.
      if (!current._modeIndex) current._modeIndex = new Map();
      let entry = current._modeIndex.get(mode.name);
      if (!entry) {
        if (current.modes.length >= MAX_MODES_PER_OUTPUT) { result.truncatedModes++; continue; }
        entry = { name: mode.name, width: mode.width, height: mode.height,
          interlaced: mode.interlaced, rates: [], current: false, preferred: false };
        current.modes.push(entry);
        current._modeIndex.set(mode.name, entry);
      }
      for (const r of rates) {
        if (!entry.rates.some(x => x.hz === r.hz)) entry.rates.push(r);
        if (r.current) { entry.current = true; current.currentMode = entry.name; current.currentRate = r.hz; }
        if (r.preferred) { entry.preferred = true; current.preferredMode = entry.name; }
      }
    }
  }
  for (const o of result.outputs) {
    delete o._modeIndex;
    o.dpi = (o.width && o.physicalWidthMm)
      ? Math.round((o.width / (o.physicalWidthMm / 25.4)) * 10) / 10 : null;
  }
  return result;
}

/* ---------- /sys/class/drm parsing ---------- */
function parseDrmConnectorDirName(dir) {
  // card0-HDMI-A-1, card1-DP-2, card0-eDP-1, renderD128 (ignored)
  const m = String(dir || '').match(/^card\d+-(.+)$/);
  if (!m) return null;
  const name = m[1];
  return isOutputName(name) ? name : null;
}
function parseDrmModes(text) {
  const modes = [];
  for (const line of String(text || '').split('\n')) {
    const mode = parseModeName(line.trim());
    if (mode && !modes.includes(mode.name)) modes.push(mode.name);
    if (modes.length >= MAX_MODES_PER_OUTPUT) break;
  }
  return modes;
}
function shapeDrmConnector(dir, status, enabled, dpms, modesText) {
  const name = parseDrmConnectorDirName(dir);
  if (!name) return null;
  const modes = parseDrmModes(modesText);
  return {
    connector: name,
    status: cleanText(status, 24).toLowerCase() || 'unknown',
    connected: cleanText(status, 24).toLowerCase() === 'connected',
    enabled: cleanText(enabled, 24).toLowerCase() === 'enabled',
    dpms: cleanText(dpms, 24) || 'unknown',
    modes, modeCount: modes.length,
  };
}

/* ---------- gsettings value parsing ---------- */
function parseGsettingsValue(text) {
  const s = String(text || '').trim();
  if (s === 'true') return true;
  if (s === 'false') return false;
  const uint = s.match(/^uint32 (\d+)$/);
  if (uint) return Number(uint[1]);
  if (/^-?\d+$/.test(s)) return Number(s);
  if (/^-?\d+\.\d+$/.test(s)) return Number(s);
  const quoted = s.match(/^'([^']*)'$/);
  if (quoted) return cleanText(quoted[1], 120);
  return s ? cleanText(s, 120) : null;
}

/* ---------- Plan building (pure; engine owns tokens and execution) ---------- */
function shellPreview(args) {
  // Arguments are strictly validated, so plain joining is exact. The preview
  // is display text only; execution always uses an argument array, no shell.
  return args.join(' ');
}
function validatePlanRequest(input, outputs, session) {
  if (!session || !session.canApply) {
    return { ok: false, error: session && session.kind === 'wayland'
      ? 'Display changes are disabled on Wayland. DisplayForge is read-only in this session.'
      : 'Display changes are unavailable in this session. DisplayForge is read-only here.' };
  }
  const name = input && input.output;
  if (!isOutputName(name)) return { ok: false, error: 'Choose a valid display output.' };
  const output = (outputs || []).find(o => o.name === name);
  if (!output) return { ok: false, error: `Output ${name} was not reported by xrandr.` };
  if (!output.connected) return { ok: false, error: `Output ${name} is disconnected and cannot be configured.` };
  const mode = parseModeName(input && input.mode);
  if (!mode) return { ok: false, error: 'Choose a valid resolution mode.' };
  const modeEntry = output.modes.find(m => m.name === mode.name);
  if (!modeEntry) return { ok: false, error: `Mode ${mode.name} is not offered by ${name}. DisplayForge only applies modes the display itself reports.` };
  let rate = null;
  if (input.rate != null && input.rate !== '') {
    rate = Number(input.rate);
    if (!isRate(rate) || !modeEntry.rates.some(r => Math.abs(r.hz - rate) < 0.005)) {
      return { ok: false, error: `Refresh rate ${cleanText(input.rate, 24)} Hz is not offered for ${mode.name} on ${name}.` };
    }
    rate = modeEntry.rates.find(r => Math.abs(r.hz - rate) < 0.005).hz;
  }
  const rotation = input.rotation == null ? output.rotation : String(input.rotation);
  if (!ROTATIONS.includes(rotation)) return { ok: false, error: 'Rotation must be normal, left, inverted, or right.' };
  if (!output.rotationsAvailable.includes(rotation)) {
    return { ok: false, error: `Rotation ${rotation} is not available on ${name}.` };
  }
  const primary = input.primary === true;
  return { ok: true, output, mode: modeEntry, rate, rotation, primary };
}

function buildApplyArgs(v) {
  const args = ['xrandr', '--output', v.output.name, '--mode', v.mode.name];
  if (v.rate != null) args.push('--rate', v.rate.toFixed(2));
  args.push('--rotate', v.rotation);
  if (v.output.enabled) args.push('--pos', `${v.output.x}x${v.output.y}`);
  if (v.primary) args.push('--primary');
  return args;
}
function buildRevertArgs(output) {
  if (!output.enabled || !output.currentMode) {
    return ['xrandr', '--output', output.name, '--off'];
  }
  const args = ['xrandr', '--output', output.name, '--mode', output.currentMode];
  if (output.currentRate != null) args.push('--rate', Number(output.currentRate).toFixed(2));
  args.push('--rotate', ROTATIONS.includes(output.rotation) ? output.rotation : 'normal');
  args.push('--pos', `${output.x}x${output.y}`);
  if (output.primary) args.push('--primary');
  return args;
}
function planWarnings(v) {
  const warnings = [];
  const o = v.output;
  if (!o.enabled) warnings.push(`${o.name} is currently off. Applying turns it on; auto-revert turns it off again.`);
  if (o.primary && !v.primary) {
    warnings.push(`${o.name} is currently the primary display. xrandr cannot unset primary directly, so it stays primary unless another output is made primary.`);
  }
  if (v.primary && !o.primary) warnings.push(`${o.name} will become the primary display.`);
  if (v.rotation !== o.rotation) warnings.push(`Rotation changes from ${o.rotation} to ${v.rotation}.`);
  if (o.currentMode && v.mode.name !== o.currentMode) {
    warnings.push(`Resolution changes from ${o.currentMode} to ${v.mode.name}. Windows may move or resize.`);
  }
  warnings.push('If the new mode leaves the screen unreadable, do nothing: DisplayForge reverts automatically after 15 seconds.');
  return warnings;
}

/* ---------- Night-light plan validation ---------- */
const NIGHT_LIGHT_SCHEMA = 'org.gnome.settings-daemon.plugins.color';
function validateNightLightRequest(input) {
  if (!input || typeof input.enabled !== 'boolean') {
    return { ok: false, error: 'Choose whether night light should be on or off.' };
  }
  const temperature = Number(input.temperature);
  if (!Number.isInteger(temperature) || temperature < 1000 || temperature > 10000) {
    return { ok: false, error: 'Night-light temperature must be a whole number between 1,000 K and 10,000 K.' };
  }
  return { ok: true, enabled: input.enabled, temperature };
}
function buildNightLightArgs(v) {
  return [
    ['gsettings', 'set', NIGHT_LIGHT_SCHEMA, 'night-light-enabled', v.enabled ? 'true' : 'false'],
    ['gsettings', 'set', NIGHT_LIGHT_SCHEMA, 'night-light-temperature', String(v.temperature)],
  ];
}

/* ---------- Settings ---------- */
const DEFAULT_SETTINGS = Object.freeze({ reducedMotion: false, showDisconnected: true });
function validateSettings(input) {
  const s = (input && typeof input === 'object' && !Array.isArray(input)) ? input : {};
  return {
    reducedMotion: s.reducedMotion === true,
    showDisconnected: s.showDisconnected !== false,
  };
}

/* ---------- Report ---------- */
function buildReportText(report) {
  const r = report || {};
  const lines = [];
  lines.push('DisplayForge report', 'Owner: A.R.J', `Generated: ${r.generatedAt || ''}`,
    `Session: ${r.session ? r.session.kind : 'unknown'}${r.mock ? ' (mock mode: simulated data, no real display was read or changed)' : ''}`, '');
  if (r.screen) {
    lines.push(`Screen: current ${fmtInt(r.screen.currentWidth)} x ${fmtInt(r.screen.currentHeight)}, ` +
      `minimum ${fmtInt(r.screen.minWidth)} x ${fmtInt(r.screen.minHeight)}, ` +
      `maximum ${fmtInt(r.screen.maxWidth)} x ${fmtInt(r.screen.maxHeight)}`, '');
  }
  lines.push('Outputs (xrandr):');
  for (const o of r.outputs || []) {
    lines.push(`- ${o.name}: ${o.connected ? 'connected' : 'disconnected'}${o.primary ? ', primary' : ''}` +
      `${o.enabled ? `, ${o.width}x${o.height} at +${o.x}+${o.y}, rotation ${o.rotation}` : ', off'}` +
      `${o.currentMode ? `, mode ${o.currentMode} at ${fmtHz(o.currentRate)}` : ''}` +
      `${o.physicalWidthMm ? `, ${o.physicalWidthMm} mm x ${o.physicalHeightMm} mm` : ''}` +
      `${o.dpi ? `, about ${o.dpi} DPI` : ''}`);
    const modes = (o.modes || []).map(m =>
      `${m.name} (${m.rates.map(x => x.hz.toFixed(2)).join(', ')} Hz)${m.current ? ' [current]' : ''}${m.preferred ? ' [preferred]' : ''}`);
    if (modes.length) lines.push(`    modes: ${modes.join('; ')}`);
  }
  if (!(r.outputs || []).length) lines.push('- none reported');
  lines.push('', 'DRM connectors (/sys/class/drm):');
  for (const d of r.drm || []) {
    lines.push(`- ${d.connector}: ${d.status}, ${d.enabled ? 'enabled' : 'disabled'}, DPMS ${d.dpms}, ${fmtInt(d.modeCount)} mode(s)`);
  }
  if (!(r.drm || []).length) lines.push('- none reported');
  lines.push('', 'Application displays (Electron screen API):');
  for (const d of r.electronDisplays || []) {
    lines.push(`- ${d.label || 'Display'}: ${fmtInt(d.size.width)} x ${fmtInt(d.size.height)} at ${fmtInt(d.bounds.x)},${fmtInt(d.bounds.y)}, ` +
      `scale factor ${d.scaleFactor}, rotation ${d.rotation} degrees${d.primary ? ', primary' : ''}${d.internal ? ', internal' : ''}` +
      `${d.displayFrequency ? `, ${fmtHz(d.displayFrequency)}` : ''}`);
  }
  if (!(r.electronDisplays || []).length) lines.push('- none reported');
  const nl = r.nightLight || {};
  lines.push('', nl.available
    ? `Night light: ${nl.enabled ? 'on' : 'off'}, temperature ${nl.temperature == null ? 'not reported' : fmtInt(nl.temperature) + ' K'}`
    : 'Night light: not available (gsettings schema not present)');
  const sc = r.scaling || {};
  lines.push(`Scaling: text scaling factor ${sc.textScalingFactor == null ? 'not reported' : sc.textScalingFactor}, ` +
    `interface scaling factor ${sc.interfaceScalingFactor == null ? 'not reported' : sc.interfaceScalingFactor}`);
  lines.push('', 'Generated locally by DisplayForge. No data was sent over the network to create this report.');
  return lines.join('\n') + '\n';
}

module.exports = {
  clamp, cleanText, fmtInt, fmtHz, isOutputName, parseModeName, isRate, validateToken,
  ROTATIONS, MAX_OUTPUTS, MAX_MODES_PER_OUTPUT,
  classifySession, parseXrandr, parseDrmConnectorDirName, parseDrmModes, shapeDrmConnector,
  parseGsettingsValue, shellPreview, validatePlanRequest, buildApplyArgs, buildRevertArgs,
  planWarnings, NIGHT_LIGHT_SCHEMA, validateNightLightRequest, buildNightLightArgs,
  DEFAULT_SETTINGS, validateSettings, buildReportText,
};
