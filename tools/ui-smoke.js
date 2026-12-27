'use strict';
/* DisplayForge UI smoke by A.R.J: renders every view at desktop/tablet/
   phone sizes with hostile seeded data, checks horizontal overflow
   (including at large font size), navigation with Back/Close, the safe
   apply preview/confirm/keep flow, night-light preview, test patterns,
   XSS escaping, reduced motion, and animation frame budget.
   Run: xvfb-run -a npx electron tools/ui-smoke.js */
const { app, BrowserWindow } = require('electron');
const path = require('path');
const fs = require('fs');

const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0, checks = 0;
function check(name, cond, detail = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 1180, height: 860, show: true,
    webPreferences: {
      preload: path.join(__dirname, 'ui-stub-preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  await win.loadFile(path.join(__dirname, '..', 'index.html'));
  await sleep(900);
  const js = code => win.webContents.executeJavaScript(code);
  // xvfb window-size race: poll until the renderer really has the width.
  const waitInnerWidth = async w => {
    for (let i = 0; i < 24; i++) {
      await sleep(150);
      if (await js('innerWidth') >= w - 2) return;
    }
  };

  check('overview renders session and primary',
    await js(`document.body.innerText.includes('X11') && document.body.innerText.includes('eDP-1')`));
  check('mock banner shown', await js(`document.body.innerText.includes('Mock mode')`));
  check('no script injection from hostile hostname/output/label',
    await js(`!document.querySelector('main script') && document.body.innerText.includes('<script>alert(1)</script>')`));

  const sizes = [[1180, 860], [760, 900], [420, 850], [360, 740]];
  const views = ['overview', 'displays', 'plan', 'night', 'patterns', 'guide', 'settings', 'pro'];
  for (const [w, h] of sizes) {
    win.setSize(w, h); await waitInnerWidth(w);
    for (const v of views) {
      await js(`document.querySelector('[data-view="${v}"]')?.click()`);
      await sleep(130);
      const overflow = await js(
        `Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - document.documentElement.clientWidth`);
      check(`no horizontal overflow ${v} @${w}px`, overflow <= 1, `overflow ${overflow}px`);
    }
  }
  // Large-font pass at phone width.
  win.setSize(420, 850); await waitInnerWidth(420);
  await js(`document.documentElement.style.fontSize = '22px'`);
  for (const v of views) {
    await js(`document.querySelector('[data-view="${v}"]')?.click()`);
    await sleep(130);
    const overflow = await js(
      `Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - document.documentElement.clientWidth`);
    check(`no horizontal overflow ${v} @420px large font`, overflow <= 1, `overflow ${overflow}px`);
  }
  await js(`document.documentElement.style.fontSize = ''`);

  // --- Overflow audit (2026-12-17): 800x600 / 1024x768 / 1280x800, each at
  // default root font and root font-size 22px, every view, hostile stub data.
  // Asserts doc scrollWidth<=clientWidth+1, no visible bbox beyond viewport
  // horizontally (scroll/ellipsis wrappers allowed), text containers not
  // overflowing, and big numbers/gauges inside their cards.
  // Failure screenshots: ~/workspace/desktop-overflow-audit-2026-12-17-shots/<app>/
  {
    const auditJs = `(() => {
      const vw = innerWidth, viol = [];
      const docOver = Math.max(document.documentElement.scrollWidth,
        document.body.scrollWidth) - document.documentElement.clientWidth;
      if (docOver > 1) viol.push('doc-overflow ' + docOver + 'px vw=' + vw);
      const clipped = el => {
        for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
          const o = getComputedStyle(a).overflowX;
          if (o === 'auto' || o === 'scroll' || o === 'hidden') {
            const r = a.getBoundingClientRect();
            if (r.left >= -1 && r.right <= vw + 1) return true;
          }
        } return false;
      };
      const desc = el => {
        const r = el.getBoundingClientRect();
        const id = el.id ? '#' + el.id : '';
        const cls = (typeof el.className === 'string' && el.className)
          ? '.' + el.className.trim().split(/\\s+/).join('.') : '';
        const txt = (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 48);
        return el.tagName.toLowerCase() + id + cls + ' [' +
          Math.round(r.left) + '..' + Math.round(r.right) + 'x' +
          Math.round(r.width) + '] "' + txt + '"';
      };
      for (const el of document.querySelectorAll('body *')) {
        if (el.closest('[hidden]')) continue;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 2 || r.height <= 2) continue; // sr-only / collapsed
        if ((r.left < -1 || r.right > vw + 1) && !clipped(el))
          viol.push('bbox-out ' + desc(el));
        const direct = [...el.childNodes].some(
          n => n.nodeType === 3 && n.textContent.trim());
        if (direct && cs.display !== 'inline' &&
            el.scrollWidth > el.clientWidth + 2 &&
            cs.textOverflow !== 'ellipsis' &&
            !['auto', 'scroll', 'hidden'].includes(cs.overflowX) && !clipped(el))
          viol.push('text-overflow sw=' + el.scrollWidth + ' cw=' +
            el.clientWidth + ' ' + desc(el));
        const big = (direct && parseFloat(cs.fontSize) >= 28) ||
          el.matches('svg,canvas,progress,meter,.bar,[class*="gauge"],[class*="meter"]');
        if (big) {
          const card = el.closest('.card,.panel,.tip,[class*="card"]');
          if (card && card !== el) {
            const cr = card.getBoundingClientRect();
            if (r.left < cr.left - 2 || r.right > cr.right + 2)
              viol.push('big-outside-card ' + desc(el) +
                ' card[' + Math.round(cr.left) + '..' + Math.round(cr.right) + ']');
          }
        }
        if (viol.length >= 14) break;
      }
      return viol;
    })()`;
    const appName = path.basename(path.join(__dirname, '..'));
    const shotDir = process.env.OVERFLOW_SHOT_DIR ||
      path.join(__dirname, '..', '..',
        'desktop-overflow-audit-2026-12-17-shots', appName);
    for (const rootFont of ['', '22px']) {
      await js("document.documentElement.style.fontSize = '" + rootFont + "'");
      for (const [w, h] of [[800, 600], [1024, 768], [1280, 800]]) {
        win.setSize(w, h); await waitInnerWidth(w);
        for (const v of views) {
          await js(`document.querySelector('[data-view="${v}"]')?.click()`);
          await sleep(170);
          const viol = await js(auditJs);
          check(`overflow-audit ${v} @${w}x${h}${rootFont ? ' root22px' : ''}`,
            viol.length === 0, viol.join(' | '));
          if (viol.length) {
            try {
              fs.mkdirSync(shotDir, { recursive: true });
              const img = await win.capturePage();
              fs.writeFileSync(path.join(shotDir,
                `${v}-${w}x${h}${rootFont ? '-root22px' : ''}.png`), img.toPNG());
            } catch (e) { console.log('screenshot failed: ' + e.message); }
          }
        }
      }
    }
    await js(`document.documentElement.style.fontSize = ''`);
  }

  // Displays view: modes, DRM, screen API.
  win.setSize(1180, 860); await sleep(250);
  await js(`document.querySelector('[data-view="displays"]').click()`);
  await sleep(250);
  check('displays render modes and preferred marker', await js(
    `document.body.innerText.includes('1920x1080') && document.body.innerText.includes('preferred')`));
  check('DRM and screen API sections render', await js(
    `document.body.innerText.includes('DRM connectors') && document.body.innerText.includes('scale factor 1.25')`));

  // Safe apply journey: preview -> confirm gate -> apply -> countdown -> keep.
  await js(`document.querySelector('[data-view="plan"]').click()`);
  await sleep(250);
  await js(`const m=document.querySelector('#planMode'); m.value='1280x720@60.00';
            document.querySelector('#planPreviewBtn').click()`);
  await sleep(350);
  check('plan preview shows exact commands', await js(
    `document.querySelector('#planPreview').innerText.includes('xrandr --output eDP-1 --mode 1280x720') &&
     document.querySelector('#planPreview').innerText.includes('revert')`));
  check('apply disabled until confirmation ticked', await js(
    `document.querySelector('#planApplyBtn').disabled === true`));
  await js(`document.querySelector('#planConfirm').click()`);
  await sleep(150);
  check('apply enabled after confirmation', await js(
    `document.querySelector('#planApplyBtn').disabled === false`));
  await js(`document.querySelector('#planApplyBtn').click()`);
  await sleep(400);
  check('countdown and keep/revert shown after apply', await js(
    `document.querySelector('#planPending').innerText.includes('Keep this change') &&
     !!document.querySelector('#countdownNum')`));
  await js(`document.querySelector('#planKeepBtn').click()`);
  await sleep(350);
  check('keep confirms', await js(
    `document.querySelector('#planPending').innerText.includes('Change kept')`));

  // Night-light journey.
  await js(`document.querySelector('[data-view="night"]').click()`);
  await sleep(250);
  check('scaling info renders', await js(
    `document.body.innerText.includes('Text scaling factor') && document.body.innerText.includes('does not change desktop scaling')`));
  await js(`document.querySelector('#nightEnabled').click();
            document.querySelector('#nightPreviewBtn').click()`);
  await sleep(350);
  check('night-light preview shows gsettings commands', await js(
    `document.querySelector('#nightPreview').innerText.includes('gsettings set org.gnome.settings-daemon.plugins.color')`));
  await js(`document.querySelector('#nightConfirm').click()`);
  await sleep(150);
  await js(`document.querySelector('#nightApplyBtn').click()`);
  await sleep(400);
  check('night-light apply confirms', await js(
    `document.querySelector('#nightPreview').innerText.includes('Night light is now on')`));

  // Test patterns: open each, close with button and Escape.
  await js(`document.querySelector('[data-view="patterns"]').click()`);
  await sleep(250);
  for (const pattern of ['bars', 'gray', 'text']) {
    await js(`document.querySelector('[data-pattern="${pattern}"]').click()`);
    await sleep(300);
    check(`pattern ${pattern} opens full-screen`, await js(
      `!document.querySelector('#patternOverlay').hidden`));
    await js(`document.querySelector('#patternClose').click()`);
    await sleep(200);
    check(`pattern ${pattern} closes`, await js(
      `document.querySelector('#patternOverlay').hidden`));
  }
  await js(`document.querySelector('[data-pattern="bars"]').click()`);
  await sleep(300);
  await js(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(200);
  check('Escape closes pattern', await js(`document.querySelector('#patternOverlay').hidden`));

  // Hamburger, drawer Close, Back navigation at phone size.
  win.setSize(380, 800); await sleep(280);
  await js(`document.querySelector('#hamburger').click()`);
  await sleep(300);
  check('drawer opens', await js(`!document.querySelector('#drawer').hidden`));
  // A.R.J link icons: menu footer only, circular, labelled, loaded,
  // inside the drawer, overlapping no nav item, © A.R.J below them.
  const icons = await js(`(() => {
    const links = [...document.querySelectorAll('.arj-links a')];
    const drawer = document.querySelector('#drawer').getBoundingClientRect();
    const copy = document.querySelector('.arj-copy');
    const overlap = (a, b) => a.left < b.right && a.right > b.left &&
      a.top < b.bottom && a.bottom > b.top;
    const navs = [...document.querySelectorAll('.nav-item')]
      .map(e => e.getBoundingClientRect());
    return {
      count: links.length,
      hrefs: links.map(a => a.href),
      labels: links.map(a => a.getAttribute('aria-label')),
      sizes: links.map(a => { const r = a.getBoundingClientRect();
        return [Math.round(r.width), Math.round(r.height)]; }),
      inside: links.every(a => { const r = a.getBoundingClientRect();
        return r.left >= drawer.left && r.right <= drawer.right &&
          r.top >= drawer.top && r.bottom <= drawer.bottom; }),
      overlapsNav: links.some(a => navs.some(n =>
        overlap(a.getBoundingClientRect(), n))),
      imgsLoaded: [...document.querySelectorAll('.arj-links img')]
        .every(i => i.complete && i.naturalWidth > 0),
      copy: copy && copy.textContent.trim(),
      copyBelow: !!copy && links.every(a =>
        copy.getBoundingClientRect().top >= a.getBoundingClientRect().bottom - 1),
      focusable: links.every(a => { a.focus();
        return document.activeElement === a; }),
    };
  })()`);
  check('three A.R.J icons in menu footer with labels and targets >=44px',
    icons.count === 3 && icons.labels.every(Boolean) &&
    icons.sizes.every(([w, h]) => w >= 44 && h >= 44),
    JSON.stringify(icons.sizes));
  check('A.R.J icon hrefs exact', JSON.stringify(icons.hrefs) === JSON.stringify([
    'https://github.com/ARJ-CODEX', 'https://arj-apps.pages.dev/',
    'https://arj-donate.pages.dev/']), icons.hrefs.join(' '));
  check('A.R.J icons inside drawer, no nav overlap, images loaded',
    icons.inside && !icons.overlapsNav && icons.imgsLoaded);
  check('© A.R.J below icons, icons keyboard-focusable',
    icons.copy === '© A.R.J' && icons.copyBelow && icons.focusable);
  const drawerImg = await win.capturePage();
  fs.writeFileSync(path.join(__dirname, '..', 'ui-smoke-drawer.png'), drawerImg.toPNG());
  await js(`document.querySelector('#drawerClose').click()`);
  await sleep(200);
  check('drawer Close button closes', await js(`document.querySelector('#drawer').hidden`));
  await js(`document.querySelector('#hamburger').click()`);
  await sleep(250);
  await js(`document.querySelector('[data-view="guide"]').click()`);
  await sleep(250);
  check('drawer closes after navigation, guide renders', await js(
    `document.querySelector('#drawer').hidden && document.body.innerText.includes('Data safety')`));
  await js(`document.querySelector('#backBtn').click()`);
  await sleep(250);
  check('Back returns to previous view', await js(
    `!document.querySelector('#view-patterns').hidden`));

  // Rapid view switching + frame budget.
  win.setSize(1180, 860); await sleep(250);
  const frames = await js(`new Promise(resolve => {
    const times = []; let last = performance.now();
    function tick(now) { times.push(now - last); last = now;
      if (times.length < 60) requestAnimationFrame(tick); else resolve(times); }
    requestAnimationFrame(tick);
    const views = ['displays','plan','night','patterns','guide','overview','displays','overview'];
    views.forEach((v, i) => setTimeout(() =>
      document.querySelector('[data-view="' + v + '"]')?.click(), i * 90));
  })`);
  const idle = await js(`new Promise(resolve => {
    const times = []; let last = performance.now();
    function tick(now) { times.push(now - last); last = now;
      if (times.length < 60) requestAnimationFrame(tick); else resolve(times); }
    requestAnimationFrame(tick);
  })`);
  const p95 = a => [...a].sort((x, y) => x - y)[Math.floor(a.length * 0.95)];
  console.log(`      idle frame p95 ${p95(idle).toFixed(1)}ms (headless baseline)`);
  check('rapid view-switch frames within 2.5x idle baseline',
    p95(frames) < Math.max(50, p95(idle) * 2.5),
    `p95 ${p95(frames).toFixed(1)}ms vs idle ${p95(idle).toFixed(1)}ms, max ${Math.max(...frames).toFixed(1)}ms`);

  // Reduced motion.
  await js(`document.querySelector('[data-view="settings"]').click()`);
  await sleep(200);
  await js(`document.querySelector('#optMotion').click(); document.querySelector('#saveSettings').click()`);
  await sleep(300);
  check('reduced-motion class applied and saved', await js(
    `document.body.classList.contains('reduced-motion') && document.querySelector('#settingsMsg').textContent.includes('saved')`));

  // Screenshot for visual inspection.
  win.setSize(1180, 860);
  await js(`document.querySelector('[data-view="overview"]').click()`);
  await sleep(900);
  const img = await win.capturePage();
  const shot = path.join(__dirname, '..', 'ui-smoke-overview.png');
  fs.writeFileSync(shot, img.toPNG());
  console.log(`screenshot: ${shot}`);

  console.log(failures ? `\nUI smoke: ${failures}/${checks} FAILURES` : `\nUI smoke: all ${checks} checks passed`);
  app.exit(failures ? 1 : 0);
});
