'use strict';
/* DisplayForge UI-smoke stub preload by A.R.J. Seeded mock-shaped data,
   including hostile strings that must render escaped, never as markup.
   Plan flow is simulated in the stub; no real display is touched. */
const { contextBridge } = require('electron');
const hostile = '<script>alert(1)</script>';
const LONG = 'X'.repeat(90); // overflow-audit hostile unbroken token

function output(name, primary, enabled, x) {
  return {
    name, connected: true, primary, enabled,
    width: enabled ? 1920 : null, height: enabled ? 1080 : null,
    x: enabled ? x : null, y: enabled ? 0 : null, rotation: 'normal',
    rotationsAvailable: ['normal', 'left', 'inverted', 'right'],
    physicalWidthMm: 9999, physicalHeightMm: 8888, dpi: 12345.678,
    currentMode: enabled ? '1920x1080' : null, currentRate: enabled ? 60.03 : null,
    preferredMode: '1920x1080',
    modes: [
      { name: '1920x1080', width: 1920, height: 1080, interlaced: false, current: enabled, preferred: true,
        rates: [{ hz: 60.03, current: enabled, preferred: true }, { hz: 59.93, current: false, preferred: false }] },
      { name: '1280x720', width: 1280, height: 720, interlaced: false, current: false, preferred: false,
        rates: [{ hz: 60, current: false, preferred: false }] },
      { name: '15360x8640', width: 15360, height: 8640, interlaced: false, current: false, preferred: false,
        rates: [{ hz: 999.99, current: false, preferred: false }] },
    ],
  };
}
let nightLight = { available: true, mock: true, enabled: false, temperature: 2700, scheduleAutomatic: true };
function snapshot() {
  return {
    at: Date.now(), hostname: 'smoke-' + hostile + '-' + LONG, mock: true,
    session: { kind: 'x11', canApply: true, mock: true, note: 'Mock mode: simulated X11 session and displays.' },
    canApply: true, xrandrAvailable: true, xrandrNote: '',
    screen: { minWidth: 320, minHeight: 200, currentWidth: 15360, currentHeight: 8640, maxWidth: 123456, maxHeight: 123456 },
    outputs: [
      output('eDP-1', true, true, 0),
      output('HDMI-1-' + hostile + '-' + LONG, false, true, 1920),
      { name: 'DP-1', connected: false, primary: false, enabled: false, width: null, height: null,
        x: null, y: null, rotation: 'normal', rotationsAvailable: ['normal'],
        physicalWidthMm: null, physicalHeightMm: null, dpi: null,
        currentMode: null, currentRate: null, preferredMode: null, modes: [] },
    ],
    rejectedOutputs: 0,
    drm: [
      { connector: 'eDP-1', status: 'connected', connected: true, enabled: true, dpms: 'On', modes: ['1920x1080'], modeCount: 1 },
      { connector: 'DP-1-' + LONG, status: 'disconnected', connected: false, enabled: false, dpms: 'Off', modes: ['15360x8640'], modeCount: 123456 },
    ],
    electronDisplays: [
      { id: 1, label: 'Built-in ' + hostile + ' ' + LONG, bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        size: { width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 },
        scaleFactor: 1.25, rotation: 0, internal: true, primary: true, displayFrequency: 60 },
    ],
    nightLight,
    scaling: { textScalingFactor: 2.75, interfaceScalingFactor: 0,
      displays: [{ label: 'Built-in', scaleFactor: 1.25, size: { width: 1920, height: 1080 },
        bounds: { x: 0, y: 0 }, note: 'Rendered at 1.25x: logical size 1920x1080. ' + LONG }],
      note: 'Scaling is shown for information. DisplayForge does not change desktop scaling.' },
    pendingRevert: null,
  };
}
let settings = { reducedMotion: false, showDisconnected: true };
let planCounter = 0;
contextBridge.exposeInMainWorld('displayForge', {
  snapshot: async () => snapshot(),
  settingsGet: async () => settings,
  settingsSet: async s => { settings = { ...settings, ...s }; return settings; },
  planCreate: async req => {
    if (/[;|&$`]/.test(req.output)) return { ok: false, error: 'Choose a valid display output.' };
    planCounter++;
    return { ok: true, token: 'a'.repeat(47) + planCounter, ttlSeconds: 120,
      output: req.output, mode: req.mode, rate: req.rate, rotation: req.rotation, primary: req.primary,
      current: { mode: '1920x1080', rate: 60.03, rotation: 'normal', primary: true, enabled: true },
      warnings: ['If the new mode leaves the screen unreadable, do nothing: DisplayForge reverts automatically after 15 seconds.'],
      applyCommand: `xrandr --output ${req.output} --mode ${req.mode} --rate ${Number(req.rate).toFixed(2)} --rotate ${req.rotation}`,
      revertCommand: `xrandr --output ${req.output} --mode 1920x1080 --rate 60.03 --rotate normal`,
      mock: true };
  },
  nightPlanCreate: async req => ({
    ok: true, token: 'b'.repeat(48), ttlSeconds: 120,
    enabled: req.enabled, temperature: req.temperature,
    previous: { enabled: nightLight.enabled, temperature: nightLight.temperature },
    commands: [
      `gsettings set org.gnome.settings-daemon.plugins.color night-light-enabled ${req.enabled}`,
      `gsettings set org.gnome.settings-daemon.plugins.color night-light-temperature ${req.temperature}`,
    ],
    mock: true,
  }),
  planApply: async (token, confirm) => {
    if (confirm !== true) return { ok: false, error: 'Confirmation is required before anything is applied.' };
    if (token.startsWith('b')) {
      nightLight = { ...nightLight, enabled: true, temperature: 2700 };
      return { ok: true, kind: 'night-light', enabled: true, temperature: 2700, mock: true };
    }
    return { ok: true, kind: 'display', keepToken: 'c'.repeat(48), output: 'eDP-1',
      mode: '1280x720', rate: 60, rotation: 'normal', revertInSeconds: 15, mock: true };
  },
  planCancel: async () => ({ ok: true }),
  planKeep: async () => ({ ok: true, kept: true, output: 'eDP-1', mock: true }),
  planRevert: async () => ({ ok: true, reverted: true, output: 'eDP-1', mock: true }),
  exportReport: async () => ({ ok: true, filePath: '/tmp/displayforge-report.txt' }),
  openGithub: async () => {},
});
