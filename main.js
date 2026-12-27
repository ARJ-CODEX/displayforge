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
  try {
    const st = await fsp.stat(settingsPath());
    if (!st.isFile() || st.size > 65536) throw new Error('settings file out of bounds');
    settings = core.validateSettings(JSON.parse(await fsp.readFile(settingsPath(), 'utf8')));
  } catch { settings = core.validateSettings(null); }
  return settings;
}
let settingsQueue = Promise.resolve();
function saveSettings(next) {
  // Serialised: concurrent saves can never rename out of order and
  // resurrect stale values; the in-memory copy commits only after the
  // atomic write + read-back verification succeeds.
  const run = settingsQueue.then(async () => {
    const validated = core.validateSettings(next);
    const body = JSON.stringify(validated, null, 2);
    await fsp.mkdir(path.dirname(settingsPath()), { recursive: true });
    const tmp = settingsPath() + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 10);
    try {
      const handle = await fsp.open(tmp, 'wx', 0o600);
      try { await handle.writeFile(body); await handle.sync(); }
      finally { await handle.close(); }
      await fsp.rename(tmp, settingsPath());
      const back = await fsp.readFile(settingsPath(), 'utf8');
      if (back !== body) throw new Error('settings read-back mismatch');
    } catch (e) {
      try { await fsp.unlink(tmp); } catch {}
      throw e;
    }
    settings = validated;
    return settings;
  });
  settingsQueue = run.catch(() => {});
  return run;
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
let arjExitAnywayConfirmed = false;
const arjMainCloseState = () => {
    const pending = engine.pendingStatus();
    if (pending) return { running: true, detail: 'A display change on ' + pending.output +
      ' is waiting for Keep/Revert (' + pending.secondsLeft + ' seconds left). ' +
      'If you exit, the previous display mode is restored automatically first.' };
    if (engine.activeChildCount() > 0)
      return { running: true, detail: 'A display command is still running and will be stopped.' };
    return null;
  };
const arjCleanupBeforeExit = async () => engine.shutdown();
/* A failed quit-revert must never be reported as a clean exit: the
   user chooses Stay (DisplayForge keeps retrying) or Exit anyway
   (restore the previous mode in desktop display settings). */
async function arjConfirmExitDespiteFailedRevert(target, result) {
  const { response } = await dialog.showMessageBox(target, {
    type: 'warning',
    title: 'Previous display mode not restored',
    message: 'DisplayForge could not restore the previous display mode.',
    detail: `Reverting ${core.cleanText(result.output, 64)} failed ` +
      `(${core.cleanText(result.error, 300) || 'unknown error'}). ` +
      'Choose Stay to keep DisplayForge retrying, or Exit anyway and ' +
      'restore the previous mode in your desktop display settings.',
    buttons: ['Stay', 'Exit anyway'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  return response === 1;
}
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
    // quitting: an app-level quit already ran cleanup; never re-prompt.
    if (arjAllowClose || quitting) return;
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
          const detail = typeof state.detail === 'string'
            ? core.cleanText(state.detail, 500) : '';
          if (detail && !details.includes(detail)) details.push(detail);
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
        let cleanupResult = null;
        try { cleanupResult = await arjCleanupBeforeExit(); } catch {}
        if (cleanupResult && !cleanupResult.ok) {
          const exitAnyway =
            await arjConfirmExitDespiteFailedRevert(target, cleanupResult);
          if (!exitAnyway) return;
          arjExitAnywayConfirmed = true;
        }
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
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (['https://github.com/ARJ-CODEX', 'https://arj-apps.pages.dev', 'https://arj-donate.pages.dev'].includes(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.webContents.on('will-attach-webview', e => e.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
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
    // IPC sender guard: only this app's own window, on its own page, may
    // invoke any handler. A stray frame/webview can never reach them.
    // pathToFileURL percent-encodes spaces/#/? in install paths the
    // same way Chromium reports senderFrame.url; string concatenation
    // would reject every IPC call from such a path.
    const indexUrl = require('url').pathToFileURL(
      path.join(__dirname, 'index.html')).href;
    const handle = (channel, fn) => ipcMain.handle(channel, (event, input) => {
      const frameUrl = event.senderFrame && event.senderFrame.url;
      if (!win || win.isDestroyed() || event.sender !== win.webContents ||
          frameUrl !== indexUrl) {
        return { ok: false, error: 'Request rejected.' };
      }
      return fn(input);
    });
    handle('df:snapshot', () => engine.snapshot(electronDisplays()));
    handle('df:settings-get', () => settings);
    handle('df:settings-set', input => saveSettings(input));
    handle('df:plan-create', input => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, error: 'Invalid plan request.' };
      }
      return engine.createPlan({
        output: input.output, mode: input.mode, rate: input.rate,
        rotation: input.rotation, primary: input.primary === true,
      }, electronDisplays());
    });
    handle('df:night-plan-create', input => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, error: 'Invalid night-light request.' };
      }
      return engine.createNightLightPlan({
        enabled: input.enabled, temperature: input.temperature,
      });
    });
    handle('df:plan-apply', input => {
      if (!input || typeof input !== 'object') return { ok: false, error: 'Invalid apply request.' };
      return engine.applyPlan(input.token, input.confirm === true);
    });
    handle('df:plan-cancel', input => engine.cancelPlan(input && input.token));
    handle('df:plan-keep', input => engine.keepPlan(input && input.keepToken));
    handle('df:plan-revert', input => engine.revertNow(input && input.keepToken));
    handle('df:plan-retry', () => engine.retryPending());
    handle('df:plan-resolve', () => engine.resolvePending());
    let exporting = false;
    handle('df:export', async input => {
      const kind = input && input.kind;
      if (!['json', 'text'].includes(kind)) return { ok: false, error: 'Invalid export type.' };
      if (exporting) return { ok: false, error: 'An export is already in progress.' };
      exporting = true;
      try {
        // The report is generated in the main process from fresh system
        // data, never from renderer-supplied content.
        const report = engine.buildReport(await engine.snapshotFresh(electronDisplays()));
        const { canceled, filePath } = await dialog.showSaveDialog(win, {
          title: 'Export DisplayForge report',
          defaultPath: kind === 'json' ? 'displayforge-report.json' : 'displayforge-report.txt',
          filters: [{ name: kind === 'json' ? 'JSON' : 'Text', extensions: [kind === 'json' ? 'json' : 'txt'] }],
        });
        if (canceled || !filePath) return { ok: false, canceled: true };
        // Never write through a symlink: the chosen path itself is the
        // destination, or the export refuses honestly.
        try {
          const st = await fsp.lstat(filePath);
          if (st.isSymbolicLink()) {
            return { ok: false, error: 'That path is a symbolic link. Choose a regular file path for the report.' };
          }
          if (!st.isFile()) return { ok: false, error: 'That path is not a regular file.' };
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
        const body = kind === 'json' ? JSON.stringify(report, null, 2) + '\n' : core.buildReportText(report);
        // Atomic write + read-back: a failed export never leaves a
        // partial report behind a success message.
        const tmp = filePath + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 10);
        try {
          const handleFile = await fsp.open(tmp, 'wx', 0o600);
          try { await handleFile.writeFile(body); await handleFile.sync(); }
          finally { await handleFile.close(); }
          await fsp.rename(tmp, filePath);
          const back = await fsp.readFile(filePath, 'utf8');
          if (back !== body) throw new Error('export read-back mismatch');
        } catch (e) {
          try { await fsp.unlink(tmp); } catch {}
          throw e;
        }
        return { ok: true, filePath };
      } catch (e) {
        return { ok: false, error: 'Export failed: ' + core.cleanText(e && e.message || e, 200) };
      } finally { exporting = false; }
    });
    handle('df:open-github', async () => {
      try { await shell.openExternal('https://github.com/ARJ-CODEX'); return { ok: true }; }
      catch { return { ok: false, error: 'Could not open the browser.' }; }
    });
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
}
app.on('before-quit', event => {
  if (quitting) return;
  // A pending auto-revert — or an apply still in flight, which could
  // finish after exit and leave a changed mode with no timer — must
  // settle before exit so quitting never leaves a half-confirmed mode.
  if (engine.isBusy()) {
    event.preventDefault();
    quitting = true;
    engine.shutdown().then(async result => {
      if (result && !result.ok && !arjExitAnywayConfirmed &&
          win && !win.isDestroyed()) {
        const exitAnyway =
          await arjConfirmExitDespiteFailedRevert(win, result);
        if (!exitAnyway) { quitting = false; return; }
        arjExitAnywayConfirmed = true;
      }
      app.quit();
    }).catch(() => app.quit());
  } else {
    quitting = true;
    void engine.shutdown();
  }
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
