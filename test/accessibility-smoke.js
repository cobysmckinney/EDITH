// The accessibility check (#759). Run with npm run test:a11y after
// npm run build:site; CI runs it on Windows after the desktop smoke test.
//
// It shows the built website demo (site/public/demo), which is the desktop
// renderer unchanged with the demo backend in place of the bridge, in a
// window of the pinned desktop runtime, and on each screen:
//   - runs axe-core (WCAG 2.0, 2.1 and 2.2 A and AA, and axe's best
//     practices) in the dark and the light theme, and fails on any serious
//     or critical issue;
//   - runs axe's naming rules again with every title attribute taken away:
//     a control's name must not come from its tooltip;
//   - at 200% zoom, checks that the page does not scroll sideways (reflow);
//   - tabs through the screen and checks that each stop is on screen and
//     visibly marked.
// Screens: the chat with a finished reply, a risky approval, every place in
// the sidebar (Settings with each of its tabs, Help, History, Memory,
// Skills, Bots, Upcoming), Browser, Remote Desktop and first-run setup.
//
// Why the demo and not the desktop app: the demo replays recorded runs, so
// every screen looks the same on every run, with no model, network or
// timing in the way. It is served from this checkout on 127.0.0.1; any
// other request is refused, so the check runs offline. A preload
// (test/helpers/demo-a11y-preload.cjs) adds Windows fixtures and first-run setup.
import { app, BrowserWindow, nativeTheme, session } from 'electron';
import os from 'node:os';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import './helpers/machine-guard.js';
import { removeTreeSync } from '../src/core/remove-tree.js';

const ROOT = fileURLToPath(new URL('../site/public/demo/', import.meta.url));
const PRELOAD = fileURLToPath(new URL('./helpers/demo-a11y-preload.cjs', import.meta.url));
const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
// The rules that check a name: run again with the title attributes removed.
const NAME_RULES = ['button-name', 'link-name', 'input-button-name', 'label', 'select-name', 'aria-command-name', 'aria-input-field-name',
  'aria-toggle-field-name', 'aria-meter-name', 'aria-progressbar-name', 'aria-dialog-name', 'aria-treeitem-name', 'image-alt', 'svg-img-alt', 'role-img-alt'];
const FAILING = new Set(['serious', 'critical']);
const MAX_TAB_STOPS = 80;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.ico': 'image/x-icon' };

const fixture = mkdtempSync(join(os.tmpdir(), 'wingman-a11y-'));
app.setPath('userData', join(fixture, 'electron'));
const pause = ms => new Promise(done => setTimeout(done, ms));
const failures = [];
const notes = [];
let window;
let screens = 0;

// The demo's files, and nothing else.
function serveDemo() {
  const server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
    const file = resolve(ROOT, `.${path.endsWith('/') ? `${path}index.html` : path}`);
    if (!file.startsWith(ROOT.endsWith(sep) ? ROOT : ROOT + sep) || !existsSync(file) || !statSync(file).isFile()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' });
    response.end(readFileSync(file));
  });
  return new Promise(done => server.listen(0, '127.0.0.1', () => done(server)));
}

const js = code => window.webContents.executeJavaScript(code, true);
async function until(code, what = code, tries = 400) {
  if (process.env.A11Y_TRACE) console.log(`[${process.uptime().toFixed(1)}s] ${what.slice(0, 90)}`);
  for (let i = 0; i < tries; i++) { if (await js(code)) return; await pause(25); }
  throw new Error(`Timed out: ${what}`);
}
// The page is drawn and nothing in it is still loading.
async function settle() {
  await until("!document.querySelector('[aria-busy=true], .page-loading, .splash')", 'the page settles', 200).catch(() => {});
  await pause(250);
}

function describe(violation) {
  const targets = violation.nodes.slice(0, 4).map(node => node.target.join(' ')).join('; ');
  return `${violation.id} (${violation.impact}): ${violation.help} [${violation.nodes.length}: ${targets}]`;
}

async function axe(options) {
  return js(`axe.run(document, ${JSON.stringify(options)}).then(result => result.violations.map(v => ({ id: v.id, impact: v.impact, help: v.help,
    nodes: v.nodes.map(node => ({ target: node.target })) })))`);
}

// axe in this theme: serious and critical issues fail, the rest are noted.
async function audit(screen, theme) {
  const violations = await axe({ runOnly: { type: 'tag', values: TAGS }, resultTypes: ['violations'] });
  for (const violation of violations) {
    (FAILING.has(violation.impact) ? failures : notes).push(`${screen} (${theme}): ${describe(violation)}`);
  }
}

// The naming rules with every title attribute removed, then put back.
async function namesWithoutTitles(screen) {
  await js("window.a11yTitles = [...document.querySelectorAll('[title]')].filter(node => node.tagName !== 'IFRAME').map(node => [node, node.getAttribute('title')]);"
    + " for (const [node] of window.a11yTitles) node.removeAttribute('title'); true");
  try {
    const violations = await axe({ runOnly: { type: 'rule', values: NAME_RULES }, resultTypes: ['violations'] });
    for (const violation of violations) failures.push(`${screen}: name only in a tooltip: ${describe(violation)}`);
  } finally {
    await js("for (const [node, title] of window.a11yTitles) node.setAttribute('title', title); delete window.a11yTitles; true");
  }
}

// Zoom changes innerWidth before the renderer handles resize. Give the
// responsive controls a frame to update before measuring or tabbing.
async function zoomTo(factor) {
  await js(`window.a11yResized = false;
    window.addEventListener('resize', () => {
      requestAnimationFrame(() => { window.a11yResized = true; });
    }, { once: true }); true`);
  window.webContents.setZoomFactor(factor);
  await until('window.a11yResized', `the viewport resizes at ${factor * 100}% zoom`);
}

// Reflow at 200%: the page does not scroll sideways.
async function reflow(screen) {
  await zoomTo(2);
  try {
    const overflow = await js(`(() => {
      const root = document.documentElement;
      if (root.scrollWidth <= root.clientWidth + 1) return '';
      const wide = [...document.querySelectorAll('body *')].filter(node => node.getBoundingClientRect().right > root.clientWidth + 1 && node.getClientRects().length)
        .slice(0, 3).map(node => node.id ? '#' + node.id : node.tagName.toLowerCase() + '.' + [...node.classList].join('.'));
      return root.scrollWidth + ' > ' + root.clientWidth + ' (' + wide.join(', ') + ')';
    })()`);
    if (overflow) failures.push(`${screen}: scrolls sideways at 200% zoom: ${overflow}`);
  } finally {
    await zoomTo(1);
  }
}

// A key press the page takes as the user's own (trusted).
async function press(key, code = 9) {
  const event = { key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: code };
  await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
  await window.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
}

// Tab through the screen: each stop is on screen and visibly marked (an
// outline or a ring), and the order never stalls. What is found is noted;
// a stop that cannot be seen at all fails.
async function keyboard(screen, required = [], from = 'panel-browser') {
  // Zoom can unmount the focused control. Begin before the section being
  // tested so reaching it never depends on Tab wrapping past the composer.
  await js(`document.activeElement?.blur(); window.scrollTo(0, 0);
    document.getElementById(${JSON.stringify(from)})?.focus();
    window.a11yTabStops = new WeakSet(); true`);
  const stops = [];
  const missing = new Set(required);
  for (let stop = 0; stop < MAX_TAB_STOPS; stop++) {
    await press('Tab');
    const at = await js(`(() => {
      const node = document.activeElement;
      // Scrolling can put different rows at the same coordinates.
      if (!node || node === document.body || window.a11yTabStops.has(node)) return null;
      window.a11yTabStops.add(node);
      const name = node.id ? '#' + node.id : node.tagName.toLowerCase() + (node.className && typeof node.className === 'string' ? '.' + node.className.trim().split(/\\s+/).join('.') : '');
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const ring = item => { const look = getComputedStyle(item); return (look.outlineStyle !== 'none' && parseFloat(look.outlineWidth) > 0) || look.boxShadow !== 'none'; };
      // A field's ring may be drawn on the box around it (:focus-within).
      let marked = ring(node);
      for (let around = node.parentElement, up = 0; !marked && around && up < 3; around = around.parentElement, up++) marked = around.matches(':focus-within') && ring(around);
      const shown = box.width > 0 && box.height > 0 && style.visibility !== 'hidden';
      const matches = ${JSON.stringify(required)}.filter(selector => node.matches(selector));
      return { name, marked, shown, matches };
    })()`);
    if (!at) break;
    stops.push(at.name);
    for (const selector of at.matches) missing.delete(selector);
    if (!at.shown) failures.push(`${screen}: keyboard focus on something not shown: ${at.name}`);
    else if (!at.marked) notes.push(`${screen}: focus not marked by an outline or ring: ${at.name}`);
  }
  await js("delete window.a11yTabStops");
  if (missing.size || process.env.A11Y_TRACE) console.log(screen, 'Tab stops', stops.join(' → '));
  for (const selector of missing) failures.push(`${screen}: Tab did not reach ${selector}`);
  if (stops.length === 0) notes.push(`${screen}: Tab reaches nothing`);
}

async function check(screen, { keys = true, required = [], from } = {}) {
  screens++;
  await settle();
  for (const theme of ['dark', 'light']) {
    nativeTheme.themeSource = theme;
    await pause(150);
    await audit(screen, theme);
  }
  nativeTheme.themeSource = 'dark';
  await namesWithoutTitles(screen);
  await reflow(screen);
  if (keys) await keyboard(screen, required, from);
  console.log(`checked: ${screen}`);
}

// Types a request into the composer and sends it, as the demo's driver does.
async function send(text) {
  await js(`(() => { const input = document.getElementById('input');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return true; })()`);
}
const idle = "document.getElementById('stop')?.hidden === true && !document.getElementById('prompt')";

// After the zoom check the panel may have the whole workspace. Its
// keyboard route back to the chat is then Chat instead of Close.
async function closeDesktopPanel() {
  await until(`(() => {
    const button = document.querySelector('#rdp-panel #panel-close, #rdp-panel #panel-chat');
    if (!button) return false;
    button.focus();
    return document.activeElement === button;
  })()`, 'focus the Remote Desktop panel’s Close or Chat button');
  await press(' ', 32);
  await until("!document.getElementById('rdp-panel')", 'the Remote Desktop panel closes');
}

async function newChat() {
  await js("document.getElementById('new-chat').click()");
  await until("!!document.getElementById('input') && !document.querySelector('#messages .turn')", 'a new chat');
}

async function checkDictation() {
  const previous = await js("document.querySelector('.chat-item.selected').dataset.chatId");
  const select = id => js(`document.querySelector('[data-chat-id="${id}"] .chat-open').click()`);
  await js("window.a11yDemo.enableDictation()");
  await newChat();
  await until("!!document.getElementById('dictate')", 'the simulated microphone');
  const input = "document.getElementById('input')";
  const mic = 'window.a11yDemo.mic';
  const button = "document.getElementById('dictate')";
  const start = () => js(`${input}.setSelectionRange(6, 9); ${button}.click()`);
  const ready = `!${input}.readOnly && ${input}.value === 'Email Bob.'`;
  await js(`Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(${input}, 'Email Bob.');
    ${input}.dispatchEvent(new Event('input', { bubbles: true })); true`);
  await start();
  await until(`${input}.readOnly && !${button}.disabled`, 'starting dictation can be cancelled');
  await press('Escape', 27);
  await until(ready, 'Escape unlocks the original draft');
  await js(`${mic}.devices.resolve([])`);
  await until(`${mic}.opens === 0`, 'a cancelled start leaves the microphone off');
  const speak = async () => {
    await start();
    await until(`${button}.getAttribute('aria-pressed') === 'true'`, 'recording');
    await js(`${mic}.speak()`);
    await until(`${input}.value === 'Email preview.'`, 'live dictation replaces the selection on screen');
  };
  await speak();
  await js(`${button}.click()`);
  await until(`${mic}.stops === 1 && ${input}.readOnly && !${button}.disabled`, 'finishing dictation can be cancelled');
  await check('dictation pending', { keys: false });
  await js(`${button}.click()`);
  await until(ready, 'cancelling the final decode restores the draft');
  await js(`${mic}.words.resolve('late')`);
  await speak();
  const chat = await js("document.querySelector('.chat-item.selected').dataset.chatId");
  await select(previous);
  await until(`${mic}.stops === 2 && ${input}.value === ''`, 'changing chats releases the microphone');
  await select(chat);
  await until(ready, 'partial words were never saved over the original draft');
  await speak();
  await js("window.a11yDemo.deliver({ type: 'dictation-stop' })");
  await until(`${mic}.stops === 3 && ${ready}`, 'closing to the tray releases the microphone and cancels the preview');
  await js(`${mic}.words = Promise.withResolvers(); ${mic}.words.resolve('Ana')`);
  await speak();
  await js(`${button}.click()`);
  await until(`!${input}.readOnly && ${input}.value === 'Email Ana.' && ${mic}.opens === 4`, 'finished dictation keeps the final words');
  await speak();
  await js("document.querySelector('#welcome .starter').click()");
  await until(`${mic}.stops === 5 && !${input}.readOnly && ${input}.value === 'Research ' &&
    ${button}.getAttribute('aria-pressed') === 'false'`, 'a starter replaces the preview and stops recording');
  await js(`${mic}.restore()`);
  await select(previous);
  await until("!!document.querySelector('#messages .turn')", 'back in the original chat');
}

async function checkAttachments() {
  const original = await js("document.querySelector('.chat-item.selected').dataset.chatId");
  const other = await js("document.querySelector('.chat-item:not(.selected)').dataset.chatId");
  const select = async id => {
    await js(`document.querySelector('[data-chat-id="${id}"] .chat-open').click()`);
    await until(`document.querySelector('.chat-item.selected').dataset.chatId === '${id}'`, 'the selected chat');
  };
  const files = 'window.a11yDemo.files';
  const chips = "document.querySelectorAll('#composer .attachment-chip').length";
  await js("window.a11yDemo.enableAttachments(); document.getElementById('attach').click()");
  await until("!!document.getElementById('attach-files')", 'the attach menu');
  await js("document.getElementById('attach-files').click()");
  await until(`${files}.opened`, 'the stand-in picker opens');
  await select(other);
  await js(`${files}.picker.resolve([{ id: 'file1', name: 'agenda.txt', size: 6, kind: 'text' }])`);
  await until(`${chips} === 0`, 'the other chat has no files');
  await select(original);
  await until(`${chips} === 1`, 'a late file returns to its draft');
  await send('/mode ask');
  await until(`${files}.sent[0]?.ids.length === 0 && ${chips} === 1`, 'a control command keeps the attachment');
  await check('chat: staged attachment', { keys: false });
  await send('/skills run ticket-triage Read the agenda');
  await until(`${files}.sent[1]?.ids.join() === 'file1' && ${chips} === 0`, 'a workflow takes the file once');
  await js(`${files}.restore()`);
}

async function run() {
  const server = await serveDemo();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const demoSession = session.fromPartition('a11y-demo');
  // Offline: the demo's own files only.
  demoSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith(`${origin}/`) && !details.url.startsWith('data:') && !details.url.startsWith('devtools:') }));
  demoSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  // The hidden test window needs the same resize events and frames as a
  // visible one, including when the zoom returns to 100%.
  window = new BrowserWindow({ show: false, width: 1280, height: 860, backgroundColor: '#000000',
    webPreferences: { session: demoSession, backgroundThrottling: false, sandbox: true, contextIsolation: false, nodeIntegration: false, preload: PRELOAD } });
  window.webContents.debugger.attach('1.3');
  await window.loadURL(`${origin}/index.html`);
  // Reduced motion, which the app supports: nothing is part way through a
  // transition (a theme change, a panel sliding in) when axe measures it.
  // (Sent once the page is there: before that the command never answers.)
  await window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await until("!!document.getElementById('input') && !document.getElementById('input').disabled && !document.querySelector('.splash')", 'the demo starts');
  await js(`${AXE}\n;true`);

  // The chat, with a finished reply.
  await send("Remember that I prefer morning meetings and never before 9:00.");
  await until(`${idle} && !!document.querySelector('#messages .turn .answer')`, 'a finished reply');
  await check('chat');
  // The chat's menus open over it, and the Activity drawer beside it.
  for (const [toggle, item, screen] of [['chat-menu-toggle', 'copy-conversation', 'chat: its menu'], ['attach', 'folder-pick', 'chat: the attach menu']]) {
    await js(`document.getElementById('${toggle}').click()`);
    await until(`!!document.getElementById('${item}')`, screen);
    await check(screen, { keys: false });
    // Its items move with the arrow keys, as a menu's do.
    await js(`document.getElementById('${item}').focus(); true`);
    await press('ArrowDown', 40);
    const moved = await js(`[document.activeElement?.id !== '${item}', document.activeElement?.getAttribute('role') ?? '']`);
    if (!moved[0] || !moved[1].startsWith('menuitem')) failures.push(`${screen}: ArrowDown does not move to the next item`);
    await js(`document.getElementById('${toggle}').click()`);
    await until(`document.getElementById('${toggle}').getAttribute('aria-expanded') !== 'true'`, `${screen} closes`);
  }
  await js("document.getElementById('chat-menu-toggle').click()");
  await until("!!document.getElementById('activity-toggle')", 'the menu');
  await js("document.getElementById('activity-toggle').click()");
  await until("document.getElementById('activity')?.hidden === false", 'the Activity drawer');
  await check('activity', { keys: false });
  await js("document.querySelector('#activity [aria-label=\"Close activity\"]').click()");
  await until("document.getElementById('activity')?.hidden !== false", 'the Activity drawer closes');

  await checkDictation();
  await checkAttachments();

  // A risky approval, waiting in the chat.
  await newChat();
  await send("Clear out last year's build folders under builds.");
  await until("!!document.getElementById('prompt')", 'the approval');
  await check('approval', { keys: false });
  await keyboard('approval');
  await js("document.getElementById('cancel').click()");
  await until(idle, 'the denied run ends');

  // The Browser panel, empty in the demo.
  await js("document.getElementById('browser-toggle').click()");
  await until("!!document.getElementById('browser-panel')", 'the Browser panel');
  await check('browser panel', { required: ['#panel-files', '#browser-address'] });
  await js("document.getElementById('browser-toggle').click()");
  await until("!document.getElementById('browser-panel')", 'the Browser panel closes');

  // Check the Windows panel's controls. There is no native client in the demo.
  await js("window.a11yDemo.windows = true; window.a11yDemo.deliver({ type: 'schedule-changed' })");
  await until("!!document.getElementById('rdp-toggle')", 'the Windows pack');
  await js("document.getElementById('rdp-toggle').click()");
  await until("!!document.querySelector('#rdp-panel select')", 'the Windows inventory');
  await js(`(() => {
    const picker = document.querySelector('#rdp-panel select');
    picker.value = 'lab';
    picker.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until("!document.getElementById('rdp-connect').disabled", 'the selected computer');
  await check('Remote Desktop sign-in', { required: ['#rdp-panel select', '#rdp-address', '#rdp-port', '#rdp-connect'] });
  await js("document.getElementById('rdp-connect').click()");
  await until(`document.querySelector('#rdp-panel form [role="alert"]')?.textContent === 'Disconnect the current remote desktop first.'`,
    'the connection refusal explains how to proceed');
  const chatId = await js("document.querySelector('.chat-item.selected').dataset.chatId");
  const showDesktop = phase => js(`window.a11yDemo.deliver(${JSON.stringify({ type: 'rdp-state', chatId,
    view: { id: 1, address: 'lab.example.invalid', port: 3389, phase } })})`);
  await showDesktop('signed-in');
  await until("!!document.querySelector('#rdp-panel .rdp-work button')", 'the desktop controls');
  await check('Remote Desktop session', { required: ['.rdp-bar button', '.rdp-work button'] });
  // The real native child sits above the renderer. An overlay should
  // hide the child, and removing the overlay should restore the same chat.
  const visible = `window.a11yDemo.surface?.chatId === ${JSON.stringify(chatId)} && window.a11yDemo.surface.id === 1 && window.a11yDemo.surface.bounds?.width > 250`;
  await until(visible, 'the desktop has a usable surface');
  await js(`(() => {
    const mask = document.createElement('div');
    mask.id = 'desktop-overlay';
    mask.style.cssText = 'position:fixed;inset:0;z-index:5000';
    document.body.append(mask);
  })()`);
  await until("window.a11yDemo.surface?.bounds === null", 'an overlay hides the desktop');
  await js("document.getElementById('desktop-overlay').remove()");
  await until(visible, 'closing the overlay reveals the desktop');
  await closeDesktopPanel();
  await until("!!document.querySelector('.rdp-hidden') && window.a11yDemo.surface?.bounds === null", 'the active session remains visible while hidden');
  // Settings is the last sidebar button before the workspace banners.
  await check('Hidden Remote Desktop', { from: 'settings', required: ['.rdp-hidden button:first-of-type', '.rdp-hidden button:last-of-type'] });
  await js("document.querySelector('.rdp-hidden button').click()");
  await until(visible, 'reopening the same remote desktop');
  await showDesktop('ended');
  // The native surface can disappear before the sign-in form returns.
  await until("window.a11yDemo.surface?.bounds === null && !!document.getElementById('rdp-connect')",
    'disconnect returns to the Remote Desktop sign-in form');
  await closeDesktopPanel();
  await js(`window.a11yDemo.policy = { managed: true, disabledTools: ['run_shell'], requireApproval: ['run_remote'],
      disableRemoteDesktop: true, disableCustomTools: true, disableScheduledRuns: true };
    window.a11yDemo.deliver({ type: 'schedule-changed' })`);
  await until("!!document.querySelector('.managed-notice summary') && !document.getElementById('rdp-toggle')", 'the administrator policy takes effect');
  await js("document.querySelector('.managed-notice summary').click()");
  await check('Managed by your organization', { from: 'settings', required: ['.managed-notice summary'] });
  await js("window.a11yDemo.windows = false; window.a11yDemo.deliver({ type: 'schedule-changed' })");
  await until("!document.querySelector('.managed-notice')", 'the managed policy sample closes');
  await until("!document.getElementById('rdp-toggle') && !document.getElementById('rdp-panel')", 'the demo closes Remote Desktop');

  // Every place in the sidebar; Settings tab by tab.
  const places = await js("[...document.querySelectorAll('#places .place-row, .sidebar-foot .place-row, .bots-group .side-link')].map(row => row.id)");
  if (places.length < 6) failures.push(`only ${places.length} places in the sidebar: ${places.join(', ')}`);
  for (const id of places) {
    await js(`document.getElementById(${JSON.stringify(id)}).click()`);
    await until(`document.getElementById(${JSON.stringify(id)})?.getAttribute('aria-current') === 'page'`, `${id} opens`);
    if (id !== 'settings') { await check(id.replace(/^nav-/, '')); continue; }
    const tabs = await js("[...document.querySelectorAll('.settings-tabs [role=tab]')].map(tab => tab.id)");
    for (const tab of tabs) {
      await js(`document.getElementById(${JSON.stringify(tab)}).click()`);
      await until(`document.getElementById(${JSON.stringify(tab)})?.getAttribute('aria-selected') === 'true'`, `${tab} opens`);
      await check(`settings: ${tab.replace(/^settings-tab-/, '')}`);
    }
  }

  // First-run setup: its screens, as a new install shows them.
  await window.webContents.executeJavaScript("window.a11yDemo.deliver({ type: 'setup-required' }); true");
  await until("document.querySelector('.first-run')?.dataset.screen === 'welcome'", 'first-run setup');
  await check('first run: welcome');
  await js("document.getElementById('first-run-start').click()");
  await until("document.querySelector('.first-run')?.dataset.screen === 'connect'", 'the Connect screen');
  await check('first run: connect');
  await js("document.getElementById('first-run-no-key')?.click(); true");
  await until("document.querySelector('.first-run')?.dataset.screen === 'no-key'", 'the no-key screen');
  await check('first run: no key');
  await js("[...document.querySelectorAll('.first-run button')].find(button => button.textContent === 'Back').click()");
  await until("document.querySelector('.first-run')?.dataset.screen === 'connect'", 'back to Connect');
  await js("document.querySelector('.first-run-service[data-service=codex]').click()");
  await js(`(() => { const input = document.getElementById('first-run-model');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'a11y-model');
    input.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await js("document.getElementById('first-run-continue').click()");
  await until("document.querySelector('.first-run')?.dataset.screen === 'ask'", 'the last screen');
  await check('first run: ask');
  server.close();
}

let code = 0;
// A step that never answers fails the check rather than holding up CI.
setTimeout(() => { console.error('Accessibility check: timed out after 5 minutes.'); app.exit(1); }, 5 * 60_000).unref();
app.whenReady().then(run).catch(error => { failures.push(`the check stopped: ${error.stack ?? error.message}`); }).finally(() => {
  if (notes.length) console.log(`\nNoted (moderate or minor, not failing): ${notes.length}\n  ${[...new Set(notes)].join('\n  ')}`);
  if (failures.length) {
    console.error(`\nAccessibility check failed: ${failures.length}\n  ${[...new Set(failures)].join('\n  ')}`);
    code = 1;
  } else {
    console.log(`\nAccessibility check passed: ${screens} screens, no serious or critical issue.`);
  }
  try { removeTreeSync(fixture); } catch { /* the runtime may still hold a file */ }
  app.exit(code);
});
