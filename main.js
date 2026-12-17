'use strict';
/* DisplayForge main process by A.R.J. Least-privilege IPC, no shell,
   sandboxed renderer, single instance, pending display changes reverted
   on quit, tracked child processes killed on quit. */
const { app, BrowserWindow, ipcMain, shell, dialog, screen } = require('electron');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const core = require('./core');
const engine = require('./engine');

let win = null;
let settings = core.validateSettings(null);
let quitting = false;

function settingsPath() { return path.join(app.getPath('userData'), 'settings.json'); }
async function loadSettings() {
  try { settings = core.validateSettings(JSON.parse(await fsp.readFile(settingsPath(), 'utf8'))); }
  catch { settings = core.validateSettings(null); }
  return settings;
}
async function saveSettings(next) {
  settings = core.validateSettings(next);
  await fsp.mkdir(path.dirname(settingsPath()), { recursive: true });
  const tmp = settingsPath() + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 10); // unique: concurrent saves never overwrite each other
  await fsp.writeFile(tmp, JSON.stringify(settings, null, 2), { mode: 0o600 });
  await fsp.rename(tmp, settingsPath());
  return settings;
}

function electronDisplays() {
  try {
    const primary = screen.getPrimaryDisplay();
    return screen.getAllDisplays().slice(0, 32).map(d => ({
      id: d.id,
      label: core.cleanText(d.label, 80) || 'Display',
      bounds: d.bounds, size: d.size, workArea: d.workArea,
      scaleFactor: d.scaleFactor, rotation: d.rotation,
      internal: !!d.internal, primary: primary && d.id === primary.id,
      displayFrequency: d.displayFrequency || null,
      colorDepth: d.colorDepth || null,
    }));
  } catch { return []; }
}


/* ---------- Back/close law (2026-12-17) ----------
   Closing the window from the root screen always asks Stay/Exit first
   (Stay is the default). Unsaved data or a running operation gets
   stronger wording naming exactly what would be lost or stopped.
   Cleanup (child processes, timers, auto-revert/restore) runs only
   after Exit is confirmed, so a confirmed exit leaves no zombie or
   orphaned processes behind. Internal navigation stays immediate
   unless unsaved data or a running operation is involved. */
let arjAllowClose = false;
let arjClosePromptOpen = false;
const arjMainCloseState = () => {
    const pending = engine.pendingStatus();
    if (pending) return { running: true, detail: 'A display change on ' + pending.output +
      ' is waiting for Keep/Revert (' + pending.secondsLeft + ' seconds left). ' +
      'If you exit, the previous display mode is restored automatically first.' };
    if (engine.activeChildCount() > 0)
      return { running: true, detail: 'A display command is still running and will be stopped.' };
    return null;
  };
const arjCleanupBeforeExit = async () => { await engine.shutdown(); };
async function arjRendererCloseState(target) {
  try {
    if (!target || target.isDestroyed() || target.webContents.isDestroyed()) return null;
    return await Promise.race([
      target.webContents.executeJavaScript(
        'window.__arjCloseState ? window.__arjCloseState() : null'),
      new Promise(resolve => setTimeout(() => resolve(null), 1500)),
    ]);
  } catch { return null; }
}
function installCloseGuard(target) {
  target.on('close', event => {
    if (arjAllowClose) return;
    event.preventDefault();
    if (arjClosePromptOpen) return;
    arjClosePromptOpen = true;
    void (async () => {
      try {
        const states = [await arjRendererCloseState(target)];
        try { states.push(arjMainCloseState ? arjMainCloseState() : null); } catch {}
        const details = [];
        let dirty = false;
        let running = false;
        for (const state of states) {
          if (!state || typeof state !== 'object') continue;
          if (state.dirty) dirty = true;
          if (state.running) running = true;
          if (typeof state.detail === 'string' && state.detail.trim() &&
              !details.includes(state.detail.trim())) details.push(state.detail.trim());
        }
        const atRisk = dirty || running || details.length > 0;
        const { response } = await dialog.showMessageBox(target, {
          type: atRisk ? 'warning' : 'question',
          title: 'Exit DisplayForge?',
          message: atRisk
            ? 'Exit DisplayForge and discard or stop what is in progress?'
            : 'Exit DisplayForge?',
          detail: details.length ? details.join('\n\n')
            : 'Choose Stay to keep using DisplayForge, or Exit to close it.',
          buttons: ['Stay', 'Exit'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (response !== 1) return;
        try { await arjCleanupBeforeExit(); } catch {}
        arjAllowClose = true;
        if (!target.isDestroyed()) target.close();
      } finally {
        arjClosePromptOpen = false;
      }
    })();
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1220, height: 860, minWidth: 380, minHeight: 560,
    backgroundColor: '#0a0a0c', title: 'DisplayForge',
    icon: path.join(__dirname, 'icon-512.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'index.html'));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.on('closed', () => { win = null; });
  installCloseGuard(win);
  if (process.env.DISPLAYFORGE_UI_SMOKE === '1') {
    win.webContents.once('did-finish-load', () => { void uiSmoke(); });
  }
}

/* Packaged/dev GUI smoke (DISPLAYFORGE_UI_SMOKE=1, normally with
   DISPLAYFORGE_MOCK=1): renders every view at 420/760/1180 px, checks
   horizontal overflow, prints one JSON line, exits 0 or 1. It never
   applies a display change; plan preview only. */
async function uiSmoke() {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const js = code => win.webContents.executeJavaScript(code);
  const results = [];
  try {
    await sleep(1200);
    const views = ['overview', 'displays', 'plan', 'night', 'patterns', 'guide', 'settings', 'pro'];
    for (const width of [1180, 760, 420]) {
      win.setSize(width, 860);
      await sleep(300);
      for (const view of views) {
        await js(`document.querySelector('[data-view="${view}"]')?.click()`);
        await sleep(180);
        const overflow = await js(
          'Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - document.documentElement.clientWidth');
        results.push({ view, width, overflow });
      }
    }
    const title = await js('document.title');
    const bodyHasBrand = await js(`document.body.innerText.includes('DisplayForge')`);
    const failures = results.filter(r => r.overflow > 1);
    console.log('DISPLAYFORGE_UI_SMOKE ' + JSON.stringify(
      { title, bodyHasBrand, checks: results.length, failures, results }));
    await engine.shutdown();
    app.exit(failures.length || !bodyHasBrand ? 1 : 0);
  } catch (e) {
    console.log('DISPLAYFORGE_UI_SMOKE ' + JSON.stringify({ error: String(e && e.message || e) }));
    app.exit(1);
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.whenReady().then(async () => {
    await loadSettings();
    ipcMain.handle('df:snapshot', () => engine.snapshot(electronDisplays()));
    ipcMain.handle('df:settings-get', () => settings);
    ipcMain.handle('df:settings-set', (_e, input) => saveSettings(input));
    ipcMain.handle('df:plan-create', (_e, input) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, error: 'Invalid plan request.' };
      }
      return engine.createPlan({
        output: input.output, mode: input.mode, rate: input.rate,
        rotation: input.rotation, primary: input.primary === true,
      }, electronDisplays());
    });
    ipcMain.handle('df:night-plan-create', (_e, input) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, error: 'Invalid night-light request.' };
      }
      return engine.createNightLightPlan({
        enabled: input.enabled, temperature: input.temperature,
      });
    });
    ipcMain.handle('df:plan-apply', (_e, input) => {
      if (!input || typeof input !== 'object') return { ok: false, error: 'Invalid apply request.' };
      return engine.applyPlan(input.token, input.confirm === true);
    });
    ipcMain.handle('df:plan-cancel', (_e, input) => engine.cancelPlan(input && input.token));
    ipcMain.handle('df:plan-keep', (_e, input) => engine.keepPlan(input && input.keepToken));
    ipcMain.handle('df:plan-revert', (_e, input) => engine.revertNow(input && input.keepToken));
    ipcMain.handle('df:export', async (_e, input) => {
      const kind = input && input.kind;
      if (!['json', 'text'].includes(kind)) return { ok: false, error: 'Invalid export type.' };
      // The report is generated in the main process from fresh system data,
      // never from renderer-supplied content.
      const report = engine.buildReport(await engine.snapshot(electronDisplays()));
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        title: 'Export DisplayForge report',
        defaultPath: kind === 'json' ? 'displayforge-report.json' : 'displayforge-report.txt',
        filters: [{ name: kind === 'json' ? 'JSON' : 'Text', extensions: [kind === 'json' ? 'json' : 'txt'] }],
      });
      if (canceled || !filePath) return { ok: false, canceled: true };
      const body = kind === 'json' ? JSON.stringify(report, null, 2) + '\n' : core.buildReportText(report);
      await fsp.writeFile(filePath, body, 'utf8');
      return { ok: true, filePath };
    });
    ipcMain.handle('df:open-github', () => shell.openExternal('https://github.com/ARJ-CODEX'));
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
}
app.on('before-quit', event => {
  if (quitting) return;
  // A pending auto-revert must run before exit so quitting never leaves a
  // half-confirmed mode behind.
  if (engine.pendingStatus()) {
    event.preventDefault();
    quitting = true;
    engine.shutdown().finally(() => app.quit());
  } else {
    quitting = true;
    void engine.shutdown();
  }
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
