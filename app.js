'use strict';
/* DisplayForge renderer by A.R.J. No Node access; narrow preload bridge only.
   All system-supplied strings are escaped before insertion. Display changes
   go through preview, explicit confirmation, and a 15-second keep/revert
   countdown; the renderer never builds commands itself. */
const $ = id => document.getElementById(id);
const api = window.displayForge;
let settings = { reducedMotion: false, showDisconnected: true };
let lastSnap = null;
let currentView = 'overview';
const viewStack = [];
let activePlan = null;        // previewed display plan awaiting confirmation
let activeNightPlan = null;   // previewed night-light plan awaiting confirmation
let pendingKeepToken = null;  // applied change awaiting keep/revert
let countdownTimer = null;
let countdownLeft = 0;
let refreshSeq = 0;           // only the newest snapshot may render
let planBusy = false, nightBusy = false, pendingBusy = false;
let planFormDirty = false, nightFormDirty = false;
let patternOpener = null;

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtInt(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v).toLocaleString('en-US') : '0';
}
function fmtHz(hz) {
  const v = Number(hz);
  return Number.isFinite(v) && v > 0 ? `${v.toFixed(2)} Hz` : 'not reported';
}
let toastTimer = null;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 4200);
}
/* Message shown in the plan area after a banner Retry revert / Keep
   current mode resolves: success replaces any stale revert error text,
   failure replaces it with the fresh error (never the old one). */
function pendingResolveMessage(r, okText) {
  return r && r.ok
    ? { error: false, text: okText }
    : { error: true, text: (r && r.error) || 'Failed.' };
}
/* After the countdown ends, keep polling while the revert is in flight
   OR has not been attempted yet (main-process timer may not have fired
   when the first snapshot lands): reporting "has not completed yet"
   before any attempt is a premature false alarm. Once an attempt has
   failed (lastError recorded), polling stops and the error is shown. */
function pendingPollWaiting(p) {
  return !!p && (p.inFlight === true || (!p.lastError && !(p.attempts > 0)));
}

/* ---------- Navigation: hamburger drawer, Back stack, Close ---------- */
function showView(name, push = true) {
  if (push && name !== currentView) {
    viewStack.push(currentView);
    if (viewStack.length > 32) viewStack.splice(0, viewStack.length - 32);
  }
  currentView = name;
  document.querySelectorAll('.view').forEach(v => { v.hidden = v.id !== 'view-' + name; });
  document.querySelectorAll('.nav-item').forEach(b =>
    b.classList.toggle('active', b.dataset.view === name));
  $('backBtn').disabled = viewStack.length === 0;
  closeDrawer();
}
function openDrawer() {
  $('drawer').hidden = false; $('scrim').hidden = false;
  $('hamburger').setAttribute('aria-expanded', 'true');
  const active = document.querySelector('.nav-item.active') || document.querySelector('.nav-item');
  if (active) active.focus();
}
function closeDrawer(returnFocus = false) {
  const wasOpen = !$('drawer').hidden;
  $('drawer').hidden = true; $('scrim').hidden = true;
  $('hamburger').setAttribute('aria-expanded', 'false');
  if (returnFocus && wasOpen) $('hamburger').focus();
}
$('hamburger').addEventListener('click', () => $('drawer').hidden ? openDrawer() : closeDrawer(true));
$('drawerClose').addEventListener('click', () => closeDrawer(true));
$('scrim').addEventListener('click', () => closeDrawer(true));
$('drawer').addEventListener('keydown', e => {
  if (e.key !== 'Tab') return;
  const items = [...$('drawer').querySelectorAll('button:not([disabled])')];
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});
$('backBtn').addEventListener('click', () => {
  const prev = viewStack.pop();
  if (prev) showView(prev, false);
});
document.querySelectorAll('.nav-item').forEach(b =>
  b.addEventListener('click', () => showView(b.dataset.view)));
document.querySelectorAll('[data-goto]').forEach(b =>
  b.addEventListener('click', () => showView(b.dataset.goto)));
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { closeDrawer(true); closePattern(); }
  if (e.key === 'Tab' && !$('patternOverlay').hidden) {
    e.preventDefault(); $('patternClose').focus();
  }
});

/* ---------- Rendering ---------- */
function card(label, value, sub) {
  return `<div class="card"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div>` +
    `<div class="sub">${esc(sub)}</div></div>`;
}
function visibleOutputs(s) {
  return (s.outputs || []).filter(o => settings.showDisconnected || o.connected);
}
function outputPills(o) {
  const pills = [];
  pills.push(`<span class="pill ${o.connected ? 'up' : 'down'}">${o.connected ? 'connected' : 'disconnected'}</span>`);
  if (o.primary) pills.push('<span class="pill primary">primary</span>');
  if (o.connected && !o.enabled) pills.push('<span class="pill off">off</span>');
  return pills.join(' ');
}
function outputSummaryLine(o) {
  if (!o.connected) return 'No display connected to this output.';
  if (!o.enabled) return 'Connected but currently off.';
  return `${fmtInt(o.width)} x ${fmtInt(o.height)} at ${o.x >= 0 ? '+' : ''}${fmtInt(o.x)}${o.y >= 0 ? '+' : ''}${fmtInt(o.y)} · ` +
    `${esc(o.rotation)} · ${fmtHz(o.currentRate)}` +
    (o.physicalWidthMm ? ` · ${fmtInt(o.physicalWidthMm)} mm x ${fmtInt(o.physicalHeightMm)} mm` : '') +
    (o.dpi ? ` · about ${o.dpi} DPI` : '');
}

function renderSnap(s) {
  lastSnap = s;
  const sessionLabel = s.session.kind === 'x11' ? 'X11' : s.session.kind === 'wayland' ? 'Wayland' : 'Unknown';
  $('subtitle').textContent = `${s.hostname} · ${sessionLabel} session${s.mock ? ' · mock mode' : ''}`;
  $('sourceNote').textContent = s.mock ? 'Mock data: no real display is read or changed.'
    : s.xrandrAvailable ? 'Display data: xrandr + /sys/class/drm' : 'Display data: /sys/class/drm + screen API';
  const connected = (s.outputs || []).filter(o => o.connected);
  const primary = (s.outputs || []).find(o => o.primary);

  const banners = [];
  if (s.mock) {
    banners.push('<div class="banner"><strong>Mock mode.</strong> Simulated displays for testing. ' +
      'No real display is read or changed, and applied commands are only recorded.</div>');
  }
  if (s.session.kind === 'wayland') {
    banners.push(`<div class="banner red"><strong>Wayland: read-only.</strong> ${esc(s.session.note)}</div>`);
  } else if (!s.canApply) {
    banners.push(`<div class="banner red"><strong>Read-only.</strong> ${esc(s.xrandrNote || s.session.note)}</div>`);
  }
  if (s.pendingRevert && !pendingKeepToken) {
    banners.push(`<div class="banner red"><strong>Change pending.</strong> ${esc(s.pendingRevert.output)} ` +
      (s.pendingRevert.lastError
        ? `could not be reverted yet (${esc(s.pendingRevert.lastError)}). ` +
          (s.pendingRevert.willRetry
            ? 'DisplayForge keeps retrying; you can also restore the previous mode in your desktop display settings.'
            : 'Automatic retries are exhausted; restore the previous mode in your desktop display settings.')
        : s.pendingRevert.inFlight
          ? 'is being reverted now.'
          : `reverts automatically in ${fmtInt(s.pendingRevert.secondsLeft)} seconds.`) +
      (s.pendingRevert.inFlight ? '' :
        ' <button class="btn small" id="pendingRetryBtn">Retry revert</button>' +
        ' <button class="btn small" id="pendingResolveBtn">Keep current mode</button>') +
      '</div>');
  }
  if (s.truncatedOutputs || s.truncatedModes || s.truncatedRates ||
      s.rejectedOutputs || s.rejectedModes || s.drmTruncated) {
    banners.push('<div class="banner"><strong>List incomplete.</strong> ' +
      esc([s.truncatedOutputs ? s.truncatedOutputs + ' output(s) beyond the safety cap are not shown' : '',
        s.truncatedModes ? s.truncatedModes + ' mode(s) beyond the safety cap are not shown' : '',
        s.truncatedRates ? s.truncatedRates + ' refresh rate(s) beyond the safety cap are not shown' : '',
        s.rejectedOutputs ? s.rejectedOutputs + ' invalid or duplicate output line(s) were rejected' : '',
        s.rejectedModes ? s.rejectedModes + ' custom or out-of-range mode line(s) are not listed' : '',
        s.drmTruncated ? 'DRM connectors truncated from ' + fmtInt(s.drmTotalConnectors) : '']
        .filter(Boolean).join('; ')) + '.</div>');
  }
  $('banner').innerHTML = banners.join('');
  const wirePending = (id, fn, okText) => {
    const btn = $(id);
    if (!btn) return;
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      let r;
      try { r = await fn(); } catch { r = { ok: false, error: 'The request failed.' }; }
      toast(r.ok ? okText : (r.error || 'Failed.'));
      const msg = pendingResolveMessage(r, okText);
      $('planPending').innerHTML = msg.error
        ? `<p class="error-text">${esc(msg.text)}</p>` : `<p>${esc(msg.text)}</p>`;
      void refresh();
    });
  };
  wirePending('pendingRetryBtn', () => api.planRetry(), 'Previous display mode restored.');
  wirePending('pendingResolveBtn', () => api.planResolve(), 'Current display mode kept.');

  $('statCards').innerHTML = [
    card('Session', s.session.kind === 'x11' ? 'X11' : s.session.kind === 'wayland' ? 'Wayland' : 'Unknown',
      s.canApply ? 'changes allowed with confirmation' : 'read-only'),
    card('Connected outputs', String(connected.length),
      `${(s.outputs || []).length} output(s) reported by xrandr`),
    card('Primary display', primary ? primary.name : '—',
      primary ? outputSummaryLine(primary) : 'none reported'),
    card('Application displays', String((s.electronDisplays || []).length),
      'reported by the screen API'),
    card('Night light', s.nightLight && s.nightLight.available
      ? (s.nightLight.enabled ? 'On' : 'Off') : '—',
      s.nightLight && s.nightLight.available && s.nightLight.temperature != null
        ? `${fmtInt(s.nightLight.temperature)} K` : 'not available on this desktop'),
    card('Screen size', s.screen ? `${fmtInt(s.screen.currentWidth)} x ${fmtInt(s.screen.currentHeight)}` : '—',
      s.screen ? `maximum ${fmtInt(s.screen.maxWidth)} x ${fmtInt(s.screen.maxHeight)}` : 'not reported'),
  ].join('');

  $('outputSummary').innerHTML = visibleOutputs(s).map(o =>
    `<div class="list-row"><div class="grow"><strong>${esc(o.name)}</strong> ${outputPills(o)}
       <div class="muted small">${outputSummaryLine(o)}</div></div>
     <span class="muted">${fmtInt((o.modes || []).length)} mode(s)</span></div>`).join('')
    || '<p class="muted">No outputs reported. On Wayland or without xrandr, see the Displays view for DRM and screen API data.</p>';

  const nl = s.nightLight || {};
  $('nightSummary').innerHTML = nl.available
    ? `<p>Night light is <strong>${nl.enabled ? 'on' : 'off'}</strong>` +
      `${nl.temperature != null ? ` at ${fmtInt(nl.temperature)} K` : ''}.` +
      `${nl.scheduleAutomatic != null ? ` Automatic schedule: ${nl.scheduleAutomatic ? 'on' : 'off'}.` : ''}</p>`
    : `<p class="muted">${esc(nl.note || 'Night light is not available on this desktop.')}</p>`;

  $('sysLine').textContent =
    `${s.session.note} Updated ${new Date(s.at).toLocaleTimeString('en-US')}.`;
  renderDisplays(s);
  renderPlanForm(s);
  renderNight(s);
}

let displaysSignature = null;
function renderDisplays(s) {
  const rows = visibleOutputs(s);
  $('outputCount').textContent = `${rows.length} output(s)`;
  $('xrandrNote').textContent = s.xrandrNote || '';
  // Skip the DOM rebuild when nothing display-shaped changed (a plain
  // Refresh): rebuilding every mode table is the main render cost.
  // The signature is exact JSON, used only at realistic list sizes.
  const totalModes = rows.reduce((a, o) => a + (o.modes || []).length, 0);
  if (totalModes <= 1024) {
    const signature = JSON.stringify([settings.showDisconnected, rows,
      s.drm, s.electronDisplays, s.xrandrNote || '']);
    if (signature === displaysSignature) return;
    displaysSignature = signature;
  } else {
    displaysSignature = null;
  }
  // Total mode-row budget across outputs: 64 outputs x 128 rows is
  // ~33k DOM nodes and a >500 ms render; the full list stays in the
  // exported report and each panel says how many modes it shows.
  let modeRowBudget = 256;
  $('outputList').innerHTML = rows.map(o => {
    const shownModes = (o.modes || []).slice(0, Math.min(128, modeRowBudget));
    modeRowBudget -= shownModes.length;
    const modeRows = shownModes.map(m =>
      `<tr><td>${esc(m.name)}${m.interlaced ? ' (interlaced)' : ''}</td>` +
      `<td>${m.rates.map(r => `${r.hz.toFixed(2)}${r.current ? ' *' : ''}${r.preferred ? ' +' : ''}`).join(', ')} Hz</td>` +
      `<td>${m.current ? '<span class="pill primary">current</span>' : ''} ${m.preferred ? '<span class="pill">preferred</span>' : ''}</td></tr>`).join('');
    return `<div class="panel panel-spaced">
      <div class="detail-head"><h2>${esc(o.name)}</h2><span>${outputPills(o)}</span></div>
      <dl class="kv">
        <dt>State</dt><dd>${outputSummaryLine(o)}</dd>
        <dt>Current mode</dt><dd>${o.currentMode ? `${esc(o.currentMode)} at ${fmtHz(o.currentRate)}` : 'none (off or disconnected)'}</dd>
        <dt>Preferred mode</dt><dd>${esc(o.preferredMode || 'not reported')}</dd>
        <dt>Rotation</dt><dd>${esc(o.rotation)} (available: ${esc((o.rotationsAvailable || []).join(', '))})</dd>
        <dt>Physical size</dt><dd>${o.physicalWidthMm ? `${fmtInt(o.physicalWidthMm)} mm x ${fmtInt(o.physicalHeightMm)} mm` : 'not reported'}${o.dpi ? ` · about ${o.dpi} DPI` : ''}</dd>
      </dl>
      ${modeRows ? `<div class="table-wrap"><table class="mode-table">
        <thead><tr><th>Mode</th><th>Refresh rates (* current, + preferred)</th><th></th></tr></thead>
        <tbody>${modeRows}</tbody></table></div>` +
        ((o.modes || []).length > shownModes.length
          ? `<p class="muted small">Showing ${fmtInt(shownModes.length)} of ${fmtInt(o.modes.length)} modes; the rest are in the exported report.</p>` : '')
        : '<p class="muted small">No modes reported for this output.</p>'}
    </div>`;
  }).join('') || '<p class="muted">No outputs reported by xrandr.</p>';

  const shownDrm = (s.drm || []).slice(0, 64);
  $('drmList').innerHTML = (shownDrm.map(d =>
    `<div class="list-row"><div class="grow"><strong>${esc(d.connector)}</strong>
       <div class="muted small">${esc(d.status)} · ${d.enabled ? 'enabled' : 'disabled'} · DPMS ${esc(d.dpms)} · ${fmtInt(d.modeCount)} mode(s)${d.modesTruncated ? ` (${fmtInt(d.modesTruncated)} more beyond the safety cap)` : ''}${d.modes.length ? `: ${esc(d.modes.slice(0, 8).join(', '))}${d.modes.length > 8 ? ', …' : ''}` : ''}</div></div>
     <span class="pill ${d.connected ? 'up' : 'down'}">${esc(d.status)}</span></div>`).join('') +
    ((s.drm || []).length > shownDrm.length
      ? `<p class="muted small">Showing ${fmtInt(shownDrm.length)} of ${fmtInt(s.drm.length)} DRM connectors; the rest are in the exported report.</p>` : ''))
    || '<p class="muted">No DRM connectors reported under /sys/class/drm.</p>';

  $('electronList').innerHTML = (s.electronDisplays || []).map(d =>
    `<div class="list-row"><div class="grow"><strong>${esc(d.label || 'Display')}</strong>${d.primary ? ' <span class="pill primary">primary</span>' : ''}${d.internal ? ' <span class="pill">internal</span>' : ''}
       <div class="muted small">${fmtInt(d.size.width)} x ${fmtInt(d.size.height)} at ${fmtInt(d.bounds.x)},${fmtInt(d.bounds.y)} ·
       scale factor ${esc(d.scaleFactor)} · rotation ${fmtInt(d.rotation)} degrees · ${fmtHz(d.displayFrequency)}</div></div></div>`).join('')
    || '<p class="muted">No displays reported by the screen API.</p>';
}

/* ---------- Safe apply flow ---------- */
let planOutputSignature = null;
let planModeSignature = null;
function renderPlanForm(s) {
  const select = $('planOutput');
  const previous = select.value;
  const usable = (s.outputs || []).filter(o => o.connected);
  // Rebuilding a select on every Refresh drops focus/open state and
  // costs layout; only rebuild when the choices actually changed.
  const signature = JSON.stringify(usable.map(o => [o.name, o.primary, o.enabled]));
  if (signature !== planOutputSignature) {
    planOutputSignature = signature;
    select.innerHTML = usable.map(o =>
      `<option value="${esc(o.name)}">${esc(o.name)}${o.primary ? ' (primary)' : ''}${o.enabled ? '' : ' (off)'}</option>`).join('');
    if (usable.some(o => o.name === previous)) select.value = previous;
  }
  const disabled = !s.canApply || !usable.length;
  select.disabled = disabled;
  $('planMode').disabled = disabled;
  $('planRotation').disabled = disabled;
  $('planPrimary').disabled = disabled;
  $('planPreviewBtn').disabled = disabled;
  $('planPreviewBtn').textContent = s.session.kind === 'wayland'
    ? 'Apply disabled on Wayland (read-only)' : 'Preview plan';
  fillModes(true);
}
function selectedOutput() {
  if (!lastSnap) return null;
  return (lastSnap.outputs || []).find(o => o.name === $('planOutput').value) || null;
}
function fillModes(preserve = false) {
  const output = selectedOutput();
  const modeSelect = $('planMode');
  if (!output) { modeSelect.innerHTML = ''; planModeSignature = null; return; }
  const previousMode = preserve ? modeSelect.value : '';
  const modeSignature = (output.modes || []).length <= 128
    ? JSON.stringify([output.name, output.modes]) : null;
  if (preserve && modeSignature && modeSignature === planModeSignature &&
      modeSelect.options.length) {
    // Choices unchanged: keep the existing options, selection and focus.
    if ((!planFormDirty && !activePlan)) {
      $('planRotation').value = output.rotation || 'normal';
      $('planPrimary').checked = !!output.primary;
    }
    return;
  }
  planModeSignature = modeSignature;
  const options = [];
  let totalOptions = 0;
  for (const m of output.modes || []) {
    for (const r of m.rates) {
      totalOptions++;
      if (options.length >= 1024) continue;
      options.push(`<option value="${esc(m.name)}@${r.hz.toFixed(2)}"` +
        `${m.current && r.current ? ' selected' : ''}>${esc(m.name)} at ${r.hz.toFixed(2)} Hz` +
        `${r.current ? ' (current)' : ''}${r.preferred ? ' (preferred)' : ''}</option>`);
    }
  }
  modeSelect.innerHTML = options.join('');
  if (previousMode && [...modeSelect.options].some(o => o.value === previousMode)) {
    modeSelect.value = previousMode;
  }
  const note = $('planModeNote');
  if (note) note.textContent = totalOptions > options.length
    ? `Showing ${fmtInt(options.length)} of ${fmtInt(totalOptions)} mode/rate choices for this output.`
    : '';
  // A refresh must never clobber choices the user is in the middle of,
  // nor make the form disagree with a live preview awaiting Apply.
  if (!preserve || (!planFormDirty && !activePlan)) {
    $('planRotation').value = output.rotation || 'normal';
    $('planPrimary').checked = !!output.primary;
  }
}
function invalidatePlanPreview() {
  if (!activePlan) return;
  const token = activePlan.token;
  activePlan = null;
  void api.planCancel(token).catch(() => {});
  $('planPreview').innerHTML =
    '<p class="muted">Choices changed, so the previous preview was discarded. Preview again before applying.</p>';
}
$('planOutput').addEventListener('change', () => {
  planFormDirty = true; invalidatePlanPreview(); fillModes();
});
for (const id of ['planMode', 'planRotation', 'planPrimary']) {
  $(id).addEventListener('change', () => { planFormDirty = true; invalidatePlanPreview(); });
}

$('planPreviewBtn').addEventListener('click', async () => {
  if (planBusy) return;
  const output = selectedOutput();
  const modeValue = $('planMode').value || '';
  const at = modeValue.lastIndexOf('@');
  if (!output || at < 1) { toast('Choose an output and a mode first.'); return; }
  planBusy = true;
  $('planPreviewBtn').disabled = true;
  let result;
  try {
    result = await api.planCreate({
      output: output.name,
      mode: modeValue.slice(0, at),
      rate: Number(modeValue.slice(at + 1)),
      rotation: $('planRotation').value,
      primary: $('planPrimary').checked,
    });
  } catch {
    result = { ok: false, error: 'Preview failed. Nothing was changed.' };
  } finally {
    planBusy = false;
    if (lastSnap) renderPlanForm(lastSnap);
  }
  if (!result.ok) {
    activePlan = null;
    $('planPreview').innerHTML = `<p class="error-text">${esc(result.error)}</p>`;
    return;
  }
  activePlan = result;
  $('planPreview').innerHTML = `
    <h3>Preview: ${esc(result.output)} to ${esc(result.mode)}${result.rate ? ` at ${result.rate.toFixed(2)} Hz` : ''}, rotation ${esc(result.rotation)}${result.primary ? ', primary' : ''}</h3>
    <p class="muted small">Exact command that will run (argument array, no shell):</p>
    <div class="cmd">${esc(result.applyCommand)}</div>
    <p class="muted small">Exact revert command (runs automatically after 15 seconds unless you keep the change):</p>
    <div class="cmd">${esc(result.revertCommand)}</div>
    ${(result.warnings || []).map(w => `<p class="muted small">• ${esc(w)}</p>`).join('')}
    <p class="muted small">This preview expires in ${fmtInt(result.ttlSeconds)} seconds and can be used once.${result.mock ? ' Mock mode: the command is recorded, not executed.' : ''}</p>
    <label class="check block"><input type="checkbox" id="planConfirm">
      I understand the display will change and will revert automatically after 15 seconds unless I keep it.</label>
    <div class="row-gap wrap">
      <button class="btn danger" id="planApplyBtn" disabled>Apply change</button>
      <button class="btn ghost" id="planCancelBtn">Cancel plan</button>
    </div>`;
  $('planConfirm').addEventListener('change', e => { $('planApplyBtn').disabled = !e.target.checked; });
  $('planCancelBtn').addEventListener('click', async () => {
    if (activePlan) { try { await api.planCancel(activePlan.token); } catch {} }
    activePlan = null;
    $('planPreview').innerHTML = '<p class="muted">Plan cancelled. Nothing was changed.</p>';
  });
  $('planApplyBtn').addEventListener('click', applyActivePlan);
});

async function applyActivePlan() {
  if (!activePlan || planBusy) return;
  const confirmEl = $('planConfirm');
  if (!confirmEl || confirmEl.checked !== true) return;
  planBusy = true;
  const applyBtn = $('planApplyBtn');
  if (applyBtn) applyBtn.disabled = true;
  let result;
  try {
    result = await api.planApply(activePlan.token, true);
  } catch {
    result = { ok: false, error: 'Apply failed unexpectedly. Check the banner above: if a change is pending, it reverts automatically; if none is shown, nothing was applied.' };
  } finally { planBusy = false; }
  activePlan = null;
  planFormDirty = false;
  if (!result.ok) {
    $('planPreview').innerHTML = `<p class="error-text">${esc(result.error)}</p>`;
    void refresh();
    return;
  }
  $('planPreview').innerHTML = '';
  pendingKeepToken = result.keepToken;
  // Countdown from the main-process revert timestamp, not local ticks:
  // a throttled/occluded renderer must not show time that is not left.
  const revertAt = result.revertAt || (Date.now() + (result.revertInSeconds || 15) * 1000);
  countdownLeft = Math.max(0, Math.ceil((revertAt - Date.now()) / 1000));
  renderPending(result);
  clearInterval(countdownTimer);
  countdownTimer = setInterval(() => {
    countdownLeft = Math.max(0, Math.ceil((revertAt - Date.now()) / 1000));
    const el = $('countdownNum');
    if (el) el.textContent = String(countdownLeft);
    if (countdownLeft <= 0 && !pendingBusy) {
      clearInterval(countdownTimer); countdownTimer = null;
      pendingKeepToken = null;
      void (async () => {
        // The revert may still be in flight when the countdown ends
        // (pending is taken while it runs): poll until it settles
        // instead of falsely claiming the mode was restored.
        for (let i = 0; i < 80; i++) {
          await refresh();
          const p = lastSnap && lastSnap.pendingRevert;
          if (!pendingPollWaiting(p)) break;
          $('planPending').innerHTML =
            '<p class="muted">Restoring the previous display mode…</p>';
          await new Promise(r => setTimeout(r, 500));
        }
        const pending = lastSnap && lastSnap.pendingRevert;
        $('planPending').innerHTML = pending
          ? '<p class="error-text">Automatic revert has not completed yet' +
            (pending.lastError ? ` (${esc(pending.lastError)})` : '') +
            (pending.willRetry
              ? '. DisplayForge will retry; if the screen is unreadable, wait for the retry or use your desktop display settings.</p>'
              : '. Automatic retries are exhausted; use your desktop display settings to restore the previous mode.</p>')
          : '<p class="muted">No confirmation received, so the previous display mode was restored automatically.</p>';
      })();
    }
  }, 250);
  void refresh();
}
function renderPending(result) {
  $('planPending').innerHTML = `
    <h3>Keep this change?</h3>
    <p>${esc(result.output)} is now ${esc(result.mode)}${result.rate ? ` at ${result.rate.toFixed(2)} Hz` : ''}, rotation ${esc(result.rotation)}.${result.mock ? ' (Mock mode: simulated.)' : ''}</p>
    <div class="countdown" aria-live="polite"><span id="countdownNum">${fmtInt(countdownLeft)}</span> s</div>
    <p class="muted">Reverting automatically when the countdown ends.</p>
    <div class="row-gap wrap">
      <button class="btn primary" id="planKeepBtn">Keep change</button>
      <button class="btn danger" id="planRevertBtn">Revert now</button>
    </div>`;
  const resolvePending = async action => {
    if (pendingBusy || !pendingKeepToken) return;
    pendingBusy = true;
    $('planKeepBtn').disabled = true;
    $('planRevertBtn').disabled = true;
    let r;
    try {
      r = action === 'keep' ? await api.planKeep(pendingKeepToken)
        : await api.planRevert(pendingKeepToken);
    } catch {
      r = { ok: false, error: 'The request failed. The change still reverts automatically unless it was kept.' };
    } finally { pendingBusy = false; }
    clearInterval(countdownTimer); countdownTimer = null; pendingKeepToken = null;
    $('planPending').innerHTML = r.ok
      ? (action === 'keep' ? '<p>Change kept.</p>' : '<p>Reverted to the previous display mode.</p>')
      : `<p class="error-text">${esc(r.error)}</p>`;
    void refresh();
  };
  $('planKeepBtn').addEventListener('click', () => resolvePending('keep'));
  $('planRevertBtn').addEventListener('click', () => resolvePending('revert'));
}

/* ---------- Night light and scaling ---------- */
function renderNight(s) {
  const nl = s.nightLight || {};
  $('nightInfo').innerHTML = nl.available
    ? `<p>Night light is <strong>${nl.enabled ? 'on' : 'off'}</strong>${nl.temperature != null ? ` at ${fmtInt(nl.temperature)} K` : ''}.` +
      `${nl.scheduleAutomatic != null ? ` Automatic schedule: ${nl.scheduleAutomatic ? 'on' : 'off'}.` : ''}</p>`
    : `<p class="muted">${esc(nl.note || 'Night light is not available on this desktop.')}</p>`;
  $('nightForm').hidden = !nl.available;
  if (nl.available && !activeNightPlan && !nightFormDirty) {
    $('nightEnabled').checked = !!nl.enabled;
    if (nl.temperature != null) {
      $('nightTemp').value = String(Math.min(10000, Math.max(1000, nl.temperature)));
      $('nightTempLabel').textContent = `${fmtInt($('nightTemp').value)} K`;
    }
  }
  const sc = s.scaling || {};
  $('scalingInfo').innerHTML =
    `<dl class="kv">
      <dt>Text scaling factor</dt><dd>${sc.textScalingFactor == null ? 'not reported' : esc(sc.textScalingFactor)}</dd>
      <dt>Interface scaling factor</dt><dd>${sc.interfaceScalingFactor == null ? 'not reported' : esc(sc.interfaceScalingFactor)}${sc.interfaceScalingFactor === 0 ? ' (0 means automatic)' : ''}</dd>
    </dl>` +
    (sc.displays || []).map(d =>
      `<div class="list-row"><div class="grow"><strong>${esc(d.label || 'Display')}</strong>
        <div class="muted small">${esc(d.note)}</div></div>
       <span class="pill">${esc(d.scaleFactor)}x</span></div>`).join('') +
    `<p class="muted small">${esc(sc.note || '')}</p>`;
}
function invalidateNightPreview() {
  if (!activeNightPlan) return;
  const token = activeNightPlan.token;
  activeNightPlan = null;
  void api.planCancel(token).catch(() => {});
  $('nightPreview').innerHTML =
    '<p class="muted">Choices changed, so the previous preview was discarded. Preview again before applying.</p>';
}
$('nightTemp').addEventListener('input', e => {
  nightFormDirty = true;
  $('nightTempLabel').textContent = `${fmtInt(e.target.value)} K`;
  invalidateNightPreview();
});
$('nightEnabled').addEventListener('change', () => {
  nightFormDirty = true; invalidateNightPreview();
});
$('nightPreviewBtn').addEventListener('click', async () => {
  if (nightBusy) return;
  nightBusy = true;
  $('nightPreviewBtn').disabled = true;
  let result;
  try {
    result = await api.nightPlanCreate({
      enabled: $('nightEnabled').checked,
      temperature: Number($('nightTemp').value),
    });
  } catch {
    result = { ok: false, error: 'Preview failed. Nothing was changed.' };
  } finally {
    nightBusy = false;
    $('nightPreviewBtn').disabled = false;
  }
  if (!result.ok) {
    activeNightPlan = null;
    $('nightPreview').innerHTML = `<p class="error-text">${esc(result.error)}</p>`;
    return;
  }
  activeNightPlan = result;
  $('nightPreview').innerHTML = `
    <h3>Preview: night light ${result.enabled ? 'on' : 'off'} at ${fmtInt(result.temperature)} K</h3>
    <p class="muted small">Exact commands that will run (argument arrays, no shell):</p>
    ${(result.commands || []).map(c => `<div class="cmd">${esc(c)}</div>`).join('')}
    <p class="muted small">Previous values: ${result.previous.enabled == null ? 'unknown' : result.previous.enabled ? 'on' : 'off'}` +
    `${result.previous.temperature != null ? ` at ${fmtInt(result.previous.temperature)} K` : ''}. ` +
    `This preview expires in ${fmtInt(result.ttlSeconds)} seconds and can be used once.${result.mock ? ' Mock mode: recorded, not executed.' : ''}</p>
    <label class="check block"><input type="checkbox" id="nightConfirm"> I want to apply this night-light change.</label>
    <div class="row-gap wrap">
      <button class="btn primary" id="nightApplyBtn" disabled>Apply night-light change</button>
      <button class="btn ghost" id="nightCancelBtn">Cancel plan</button>
    </div>`;
  $('nightConfirm').addEventListener('change', e => { $('nightApplyBtn').disabled = !e.target.checked; });
  $('nightCancelBtn').addEventListener('click', async () => {
    if (activeNightPlan) { try { await api.planCancel(activeNightPlan.token); } catch {} }
    activeNightPlan = null;
    $('nightPreview').innerHTML = '<p class="muted">Plan cancelled. Nothing was changed.</p>';
  });
  $('nightApplyBtn').addEventListener('click', async () => {
    if (!activeNightPlan || nightBusy) return;
    const confirmEl = $('nightConfirm');
    if (!confirmEl || confirmEl.checked !== true) return;
    nightBusy = true;
    $('nightApplyBtn').disabled = true;
    let r;
    try {
      r = await api.planApply(activeNightPlan.token, true);
    } catch {
      r = { ok: false, error: 'Apply failed unexpectedly.' };
    } finally { nightBusy = false; }
    activeNightPlan = null;
    nightFormDirty = false;
    $('nightPreview').innerHTML = r.ok
      ? `<p>Night light is now ${r.enabled ? 'on' : 'off'} at ${fmtInt(r.temperature)} K.${r.mock ? ' (Mock mode: simulated.)' : ''}</p>`
      : `<p class="error-text">${esc(r.error)}</p>`;
    void refresh();
  });
});

/* ---------- Test patterns (drawn locally, no screenshot) ---------- */
const PATTERNS = {
  bars: {
    title: 'Colour bars',
    html: '<div class="pattern-bars">' +
      [0, 1, 2, 3, 4, 5, 6]
        .map(i => `<div class="pattern-bar-${i}"></div>`).join('') + '</div>',
  },
  gray: { title: 'Gray gradient', html: '<div class="pattern-gray"></div>' },
  text: {
    title: 'Text sharpness',
    html: '<div class="pattern-text"><p class="big">DisplayForge Aa 123</p>' +
      [32, 24, 18, 16, 14].map(size =>
        `<p class="pattern-size-${size}">The quick brown fox jumps over the lazy dog 0123456789 (${size} px)</p>`).join('') +
      '<p>Text should be crisp with no colour fringing. If it looks blurred, check that the mode matches the display native resolution and that scaling is correct.</p></div>',
  },
};
function openPattern(name, opener) {
  const pattern = PATTERNS[name];
  if (!pattern) return;
  patternOpener = opener || null;
  $('patternStage').innerHTML = pattern.html;
  $('patternTitle').textContent = pattern.title;
  $('patternOverlay').hidden = false;
  $('patternClose').focus();
  const root = document.documentElement;
  if (root.requestFullscreen) root.requestFullscreen().catch(() => {});
}
function closePattern() {
  if ($('patternOverlay').hidden) return;
  $('patternOverlay').hidden = true;
  $('patternStage').innerHTML = '';
  if (document.fullscreenElement && document.exitFullscreen) {
    document.exitFullscreen().catch(() => {});
  }
  if (patternOpener) { patternOpener.focus(); patternOpener = null; }
}
document.querySelectorAll('[data-pattern]').forEach(b =>
  b.addEventListener('click', () => openPattern(b.dataset.pattern, b)));
$('patternClose').addEventListener('click', closePattern);
// A pattern must never trap the user: clicking the stage, pressing
// Escape, or leaving full-screen (which consumes the Escape key)
// all close it.
$('patternStage').addEventListener('click', closePattern);
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) closePattern();
});

/* ---------- Export, settings, guide, pro ---------- */
let exporting = false;
async function exportReport(kind) {
  if (exporting) return;
  exporting = true;
  $('exportText').disabled = true;
  $('exportJson').disabled = true;
  try {
    const r = await api.exportReport(kind);
    if (r.ok) toast(`Report saved to ${r.filePath}`);
    else if (!r.canceled) toast(r.error || 'Export failed.');
  } catch {
    toast('Export failed.');
  } finally {
    exporting = false;
    $('exportText').disabled = false;
    $('exportJson').disabled = false;
  }
}
$('exportText').addEventListener('click', () => exportReport('text'));
$('exportJson').addEventListener('click', () => exportReport('json'));
$('refreshBtn').addEventListener('click', () => refresh());
$('githubBtn').addEventListener('click', async () => {
  try {
    const r = await api.openGithub();
    if (r && !r.ok) toast(r.error || 'Could not open the browser.');
  } catch { toast('Could not open the browser.'); }
});
$('saveSettings').addEventListener('click', async () => {
  $('saveSettings').disabled = true;
  try {
    settings = await api.settingsSet({
      reducedMotion: $('optMotion').checked,
      showDisconnected: $('optDisconnected').checked,
    });
    applySettings();
    $('settingsMsg').textContent = 'Settings saved.';
    if (lastSnap) renderSnap(lastSnap);
  } catch {
    $('settingsMsg').textContent = 'Settings could not be saved.';
  } finally { $('saveSettings').disabled = false; }
});
function applySettings() {
  document.body.classList.toggle('reduced-motion', !!settings.reducedMotion);
  $('optMotion').checked = !!settings.reducedMotion;
  $('optDisconnected').checked = settings.showDisconnected !== false;
}
function renderGuide() {
  $('guideBody').innerHTML = (window.DISPLAYFORGE_GUIDE || []).map(([title, body]) =>
    `<div class="guide-item"><h3>${esc(title)}</h3><p>${esc(body)}</p></div>`).join('');
}

async function refresh() {
  const seq = ++refreshSeq;
  try {
    const snap = await api.snapshot();
    if (seq !== refreshSeq) return lastSnap; // a newer refresh superseded this one
    renderSnap(snap);
    $('liveDot').classList.remove('paused');
    return snap;
  } catch (e) {
    if (seq === refreshSeq) {
      $('liveDot').classList.add('paused');
      toast('Could not read display data.');
    }
    return lastSnap;
  }
}

(async function init() {
  renderGuide();
  try { settings = await api.settingsGet(); } catch {}
  applySettings();
  showView('overview', false);
  await refresh();
})();

/* Back/close law (2026-12-17): report unsaved/running state to the
   main process, which asks Stay/Exit before the window closes. */
window.__arjCloseState = () => {
  const details = [];
  let running = false;
  if (pendingKeepToken) { running = true;
    details.push('A display change is waiting for Keep/Revert. If you exit, the previous display mode is restored automatically first.'); }
  if (activePlan || activeNightPlan)
    details.push('A previewed display or night-light plan has not been applied; exiting discards that preview and changes nothing.');
  if ($('optMotion').checked !== !!settings.reducedMotion ||
      $('optDisconnected').checked !== !!settings.showDisconnected)
    details.push('Settings changes have not been saved.');
  return { dirty: details.length > 0 && !running, running, detail: details.join(' ') };
};
