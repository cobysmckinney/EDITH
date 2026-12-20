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
// Screens: a new chat, a finished reply, a risky approval, every place in
// the sidebar (Usage, Help and each Settings tab), bot menus and their
// settings, tasks, memory and skills, Browser and first-run setup.
//
// The offline demo starts from local files in a fresh, sandboxed window.
// The same fixtures drive the design gallery.
import { nativeTheme } from 'electron';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runDemo } from './helpers/demo-window.js';

const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
// The rules that check a name: run again with the title attributes removed.
const NAME_RULES = ['button-name', 'link-name', 'input-button-name', 'label', 'select-name', 'aria-command-name', 'aria-input-field-name',
  'aria-toggle-field-name', 'aria-meter-name', 'aria-progressbar-name', 'aria-dialog-name', 'aria-treeitem-name', 'image-alt', 'svg-img-alt', 'role-img-alt'];
const FAILING = new Set(['serious', 'critical']);
const MAX_TAB_STOPS = 80;
const pause = ms => new Promise(done => setTimeout(done, ms));
const failures = [];
const notes = [];
let window;
let screens = 0;

const js = code => window.webContents.executeJavaScript(code, true);
async function until(code, what = code, tries = 400) {
  if (process.env.A11Y_TRACE) console.log(`[${process.uptime().toFixed(1)}s] ${what.slice(0, 90)}`);
  for (let i = 0; i < tries; i++) { if (await js(code)) return; await pause(25); }
  throw new Error(`Timed out: ${what}`);
}
// A turn stays busy while it waits for the approval under test. Everything
// else must finish loading before we inspect the page.
async function settle(approval = false) {
  const busy = approval ? '[aria-busy=true]:not(.turn)' : '[aria-busy=true]';
  await until(`!document.querySelector('${busy}, .page-loading, .splash')`, 'the page settles');
  await nextPaint();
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

// A hidden window can draw just once a second. Request a paint from the
// offline demo, discarding the single pixel, then wait for two real frames.
async function nextPaint() {
  await window.webContents.capturePage({ x: 0, y: 0, width: 1, height: 1 });
  await js("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))");
}

// A pending window resize can arrive before the zoom's own resize. Wait
// for the actual dimensions, then let the responsive controls catch up.
async function zoomTo(factor) {
  const [width, height] = window.getContentSize();
  window.webContents.setZoomFactor(factor);
  await until(`Math.abs(innerWidth - ${width / factor}) <= 1 && Math.abs(innerHeight - ${height / factor}) <= 1`,
    `the ${width}×${height} viewport at ${factor * 100}% zoom`);
  await nextPaint();
}

// Reflow at 200%: the page does not scroll sideways.
async function reflow(screen) {
  // A check can be nested inside a keyboard scenario already at 200%.
  const originalZoom = window.webContents.getZoomFactor();
  await zoomTo(2);
  try {
    const overflow = await js(`(() => {
      // The app shell clips overflow. A page can be too wide even when
      // the document itself has no horizontal scrollbar.
      const root = [...document.querySelectorAll('html, .app-shell, .workspace, .place, .page, dialog[open]')].find(el => el.scrollWidth > el.clientWidth + 1);
      if (!root) return '';
      const edge = root.getBoundingClientRect().right;
      const wide = [...root.querySelectorAll('*')].filter(node => node.getBoundingClientRect().right > edge + 1 && node.getClientRects().length)
        .slice(0, 3).map(node => node.id ? '#' + node.id : node.tagName.toLowerCase() + '.' + [...node.classList].join('.'));
      return root.scrollWidth + ' > ' + root.clientWidth + ' (' + wide.join(', ') + ')';
    })()`);
    if (overflow) failures.push(`${screen}: scrolls sideways at 200% zoom: ${overflow}`);
  } finally {
    await zoomTo(originalZoom);
  }
}

function shortcut(key, shiftKey = false) {
  const chord = { key, shiftKey, [process.platform === 'darwin' ? 'metaKey' : 'ctrlKey']: true, cancelable: true };
  return js(`window.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify(chord)}))`);
}

// A key press the page takes as the user's own (trusted).
async function press(key, code = 9, modifiers = 0) {
  const event = { key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: code, modifiers };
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

async function check(screen, { keys = true, required = [], from, approval = false } = {}) {
  screens++;
  await settle(approval);
  for (const theme of ['dark', 'light']) {
    nativeTheme.themeSource = theme;
    await until(`matchMedia('(prefers-color-scheme: ${theme})').matches`, `${theme} theme applied`);
    await audit(screen, theme);
  }
  nativeTheme.themeSource = 'dark';
  await namesWithoutTitles(screen);
  await reflow(screen);
  if (keys) await keyboard(screen, required, from);
  console.log(`checked: ${screen}`);
}

const botRow = id => `#bots-list [data-bot-id="${id}"]`;
const botMenu = id => `${botRow(id)} [role=menu]`;

// Right-click a bot even while another one is open. The first menu item
// gets focus and the built-in context menu must be suppressed.
async function openBotMenu(id) {
  const prevented = await js(`(() => {
    const row = document.querySelector('${botRow(id)} .chat-open');
    row.scrollIntoView({ block: 'nearest' });
    const { left, top, width, height } = row.getBoundingClientRect();
    return !row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true,
      button: 2, clientX: left + width / 2, clientY: top + height / 2 }));
  })()`);
  if (!prevented) failures.push('bot options: right click also opened the system menu');
  await until(`document.activeElement.matches('${botMenu(id)} [role=menuitem]:first-child')`, 'focus enters the requested bot’s menu');
}

async function botAction(id, label) {
  await openBotMenu(id);
  const action = `[...document.querySelectorAll('${botMenu(id)} [role=menuitem]')].find(item => item.textContent.trim() === ${JSON.stringify(label)})`;
  await until(`!!${action}`, `${label} is offered for this bot`);
  await js(`${action}.click()`);
  await until(`!document.querySelector('${botMenu(id)}')`, `${label} closes the menu`);
}

async function checkBotMenuKeys() {
  const row = botRow('main');
  const menu = botMenu('main');
  const items = `document.querySelectorAll('${menu} [role=menuitem]')`;
  await press('F10', 121, 8); // Shift+F10, the keyboard equivalent of right-click.
  await until(`document.activeElement === ${items}[0]`, 'Shift+F10 opens bot options');
  const actions = await js(`[...${items}].map(item => item.textContent.trim())`);
  if (actions.join() !== 'Bot settings,Scheduled tasks,Skills,Memory,Computer') failures.push(`Unexpected Orion menu: ${actions.join()}`);
  await check('bot menu at 200%', { keys: false });
  for (const [key, code, index] of [['ArrowDown', 40, 1], ['End', 35, actions.length - 1], ['Home', 36, 0]]) {
    await press(key, code);
    await until(`document.activeElement === ${items}[${index}]`, `${key} focuses ${actions[index]}`);
    const visible = await js(`(() => {
      const { x, y, width, height } = document.activeElement.getBoundingClientRect();
      return document.activeElement.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })()`);
    if (!visible) failures.push(`bot options: ${actions[index]} is obscured at 200% zoom`);
  }
  await press('Escape', 27);
  await until(`document.activeElement.matches('${row} .chat-open[aria-expanded=false]') && !document.querySelector('${menu}')`,
    'Escape returns focus to the bot without closing the sidebar');
}

// A centered composer has much less space below it at large text sizes.
// Its menus must fit in the chat, even when the toolbar wraps.
async function checkNewChat() {
  await until("!!document.getElementById('mode-chip') && !!document.querySelector('.model-trigger')", 'the chat controls load');
  await check('new chat', { from: 'settings', required: ['#input', '#attach', '#invite-bot', '.model-trigger', '.starter', '.brief-row'] });
  if (!await js("document.querySelector('#mode-chip')?.textContent.trim() === 'Works on its own' && document.querySelector('#mode-chip').tabIndex < 0")) {
    failures.push('new chat: the permanent behavior should be a static label');
  }
  // Reusing an empty chat schedules focus for its next frame. Opening a
  // menu in that frame takes precedence over the older focus request.
  await js(`document.querySelector('[data-bot-id=main] .chat-open').click();
    document.getElementById('attach').click()`);
  await nextPaint();
  await until("document.activeElement.id === 'attach-files'", 'the next frame keeps focus in the open menu');
  await press('Escape', 27);
  await until("!document.querySelector('.attach-menu')", 'the attachment menu closes');
  const size = window.getContentSize();
  const draft = 'Arrange a meeting with the supplier team. '.repeat(5);
  let compactHeight;
  window.setContentSize(680, 860);
  await zoomTo(2);
  try {
    const compactWidth = await js('innerWidth');
    await until("!!document.querySelector('.show-sidebar')", 'the compact sidebar gives way to the chat');
    await js("document.querySelector('.show-sidebar').focus()");
    await shortcut('K', true);
    await until("document.activeElement.id === 'sidebar-search' && document.querySelector('.workspace').inert", 'the search shortcut opens the overlay');
    await check('Find a bot at 200%', { keys: false });
    await press('ArrowDown', 40);
    await until("document.activeElement.matches('[data-bot-id=main] .chat-open')", 'Down moves to the first match');
    await press('Escape', 27);
    await until("document.activeElement.matches('.show-sidebar') && !document.querySelector('.workspace').inert", 'the search shortcut returns focus');
    await press(' ', 32);
    const sidebarFocus = "document.activeElement.matches('.sidebar-top button')";
    await until(`${sidebarFocus} && document.querySelector('.workspace').inert`, 'the overlay has focus');
    await press('Tab');
    await until("document.activeElement.id === 'sidebar-search'", 'Find a bot follows Hide sidebar');
    await press('Tab');
    await until("document.activeElement.id === 'new-bot'", 'New bot follows search');
    await press('Tab');
    await until("document.activeElement.matches('[data-bot-id=main] .chat-open')", 'Orion is first in the roster');
    await checkBotMenuKeys();
    await press('Tab');
    await until("document.activeElement.getAttribute('aria-label') === 'Options for Orion'", 'Orion options follow the bot');
    await press(' ', 32);
    await until("document.activeElement.matches('#bots-list [role=menuitem]')", 'Space opens bot options from the visible button');
    await press('Escape', 27);
    await until("!document.querySelector('#bots-list [role=menu]')", 'the bot menu closes');
    await js("document.getElementById('settings').focus()");
    await press('Tab');
    await until(sidebarFocus, 'Tab wraps inside the sidebar');
    await press('Escape', 27);
    await until("document.activeElement.matches('.show-sidebar') && !document.querySelector('.workspace').inert",
      'Escape closes the sidebar and returns focus');
    for (const [button, popup, target, selection] of [
      ['#attach', '.attach-menu', '#attach-files'],
      ['.model-trigger', '.model-menu', 'input[type=search]', '.model-option[aria-selected=true]'],
      ['#chat-menu-toggle', '.header-menu', '#copy-conversation'],
    ]) {
      await js(`document.querySelector('${button}').focus()`);
      await press(' ', 32);
      await until(`!!document.querySelector('${popup}')`);
      await until(`document.activeElement.matches('${popup} ${target}')`, `opening ${popup} focuses ${target}`);
      const fits = await js(`(() => {
        const menu = document.querySelector('${popup}');
        const bounds = menu.getBoundingClientRect();
        const chat = document.querySelector('.chat').getBoundingClientRect();
        return bounds.left >= chat.left && bounds.right <= chat.right && bounds.top >= 0 &&
          bounds.bottom <= innerHeight && bounds.height > 0 && menu.scrollWidth <= menu.clientWidth + 1;
      })()`);
      if (!fits) failures.push(`new chat: ${popup} does not fit at 200% zoom`);
      await press('Escape', 27);
      await until(`!document.querySelector('${popup}') && document.activeElement.matches('${button}')`, `Escape returns to ${button}`);
      if (selection) {
        await press(' ', 32);
        await until(`!!document.querySelector('${popup} ${selection}')`, `the current choice in ${popup}`);
        await js(`document.querySelector('${popup} ${selection}').focus()`);
        await press(' ', 32);
        await until(`!document.querySelector('${popup}') && document.activeElement.matches('${button}')`, `choosing returns to ${button}`);
      }
    }
    await js("document.getElementById('attach').focus()");
    await press(' ', 32);
    await until("document.activeElement.id === 'attach-files'", 'the attachment actions reopen');
    await press('Tab');
    await until("document.activeElement.id === 'invite-bot' && !document.querySelector('.attach-menu')", 'Tab reaches Invite a bot');
    await press('Tab');
    await until("document.activeElement.matches('.model-trigger')", 'Tab skips the static behavior label');
    await js("document.getElementById('invite-bot').focus()");
    await press(' ', 32);
    await until("document.activeElement.id === 'input' && !!document.querySelector('#suggestions.bot-options')", 'invite a bot by keyboard');
    await press('Escape', 27);
    await until("!document.getElementById('suggestions') && document.activeElement.id === 'input' && !document.activeElement.value", 'Escape removes the temporary @');
    await js("document.getElementById('invite-bot').click()");
    await until("!!document.querySelector('#suggestions.bot-options')", 'the invitation picker reopens');
    await press('Tab');
    await until("!!document.querySelector('.invited-bots li')", 'Tab invites the selected bot');
    await window.webContents.insertText(draft.repeat(3));
    await settle();
    await js("document.querySelector('.landing').scrollTop = 0");
    if (!await js("document.getElementById('composer').getBoundingClientRect().bottom <= innerHeight")) {
      failures.push('an invitation and a long draft push Send below the compact window');
    }
    await js("document.getElementById('input').select()");
    await press('Backspace', 8);
    await until("!document.querySelector('.invited-bots') && !document.getElementById('input').value", 'clearing a draft removes its invitation');
    await window.webContents.insertText('/');
    await until("!!document.getElementById('suggestions')", 'the command list');
    if (!await js("document.getElementById('suggestions').scrollWidth <= document.getElementById('suggestions').clientWidth + 1")) {
      failures.push('new chat: commands scroll sideways at 200% zoom');
    }
    await press('Escape', 27);
    await until("!document.getElementById('suggestions')", 'Escape closes commands');
    await send('/btw What can I do here?');
    await until("document.querySelector('#side-panel')?.getAttribute('aria-busy') === 'false'", 'the side answer');
    const reachable = await js(`(() => {
      const close = document.querySelector('.side-close');
      const { x, y, width, height } = close.getBoundingClientRect();
      return close.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })()`);
    if (!reachable) failures.push('new chat: side answer Close is out of reach');
    await press('Escape', 27);
    await until("!document.getElementById('side-panel') && document.activeElement.id === 'input'", 'Escape closes the answer');
    await js("document.getElementById('input').select()");
    await window.webContents.insertText(draft);
    await until(`innerWidth === ${compactWidth} && document.getElementById('input').value === ${JSON.stringify(draft)}`, 'the draft at 200% zoom');
    compactHeight = await js("document.getElementById('input').clientHeight");
  } finally {
    await zoomTo(1);
    window.setContentSize(...size);
    await until("!document.querySelector('.show-sidebar')", 'the wide sidebar comes back');
  }
  const field = "document.getElementById('input')";
  await until(`${field}.value === ${JSON.stringify(draft)} && ${field}.clientHeight < ${compactHeight} && ${field}.scrollHeight <= ${field}.clientHeight + 1`,
    'the same draft shrinks to fit a wider message box');
  await js(`${field}.focus(); ${field}.select()`);
  await press('Backspace', 8);
  await until(`!${field}.value`, 'clear the draft');
}

// Types a request into the composer, as the demo's driver does.
async function compose(text, send = false) {
  await js(`(() => { const input = document.getElementById('input');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    if (${send}) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return true; })()`);
}
const send = text => compose(text, true);
const idle = "document.getElementById('stop')?.hidden === true && !document.getElementById('prompt')";

async function selectWork(id) {
  await openBotMenu('main');
  const drafts = `document.querySelectorAll('${botMenu('main')} [role=menuitem] small')`;
  await until(`${drafts}.length === 1`, 'Orion offers the other unfinished conversation');
  await js(`${drafts}[0].closest('[role=menuitem]').click()`);
  await until(`!!document.querySelector('[data-chat-id="${id}"].selected') && !!document.getElementById('input')`, 'the selection opens in Orion');
}

async function checkDictation() {
  const previous = await js("document.querySelector('[data-chat-id].selected').dataset.chatId");
  await js("window.a11yDemo.enableDictation()");
  // Simulate two drafts left open by an earlier version. The same bot's
  // options offer the unfinished conversation when switching either way.
  await compose('Notes to finish');
  const active = await js("window.orion.chats.create().then(item => item.id)");
  await until(`!!document.querySelector('[data-chat-id="${active}"].selected') && !!document.getElementById('dictate')`, 'the simulated microphone');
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
  const chat = await js("document.querySelector('[data-chat-id].selected').dataset.chatId");
  await selectWork(previous);
  await until(`${mic}.stops === 2 && ${input}.value === 'Notes to finish'`, 'changing chats releases the microphone');
  await selectWork(chat);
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
  await until(`${mic}.stops === 5 && !${input}.readOnly && ${input}.value === 'Email Ana.\\n\\nResearch ' &&
    ${button}.getAttribute('aria-pressed') === 'false'`, 'a starter stops recording and keeps the previously completed words');
  await js("document.getElementById('settings').click()");
  const devices = "document.querySelector('#settings-dictation select[aria-label=Microphone]')";
  await until(`!!${devices}`, 'dictation controls in General');
  await js(`${mic}.devices = Promise.withResolvers();
    ${mic}.devices.resolve([{ kind: 'audioinput', deviceId: 'test', label: 'Desk microphone' }]);
    navigator.mediaDevices.dispatchEvent(new Event('devicechange')); true`);
  await until(`${devices}?.textContent.includes('Desk microphone')`, 'the microphone list refreshes');
  await check('dictation settings', { keys: false });
  await js("document.getElementById('place-back').click()");
  await until(`${input}?.value === 'Email Ana.\\n\\nResearch ' && ${mic}.opens === 5`, 'settings leave the microphone off and the draft intact');
  await js(`${mic}.restore()`);
  await selectWork(previous);
  await until("!!document.querySelector('#messages .turn')", 'back in the original chat');
  await compose('');
}

// A long range still takes one Tab stop. Use the same horizontal keys a
// toolbar uses and leave the selected column visible at both edges.
async function checkUsageKeys() {
  const bars = "document.querySelectorAll('.usage-bar')";
  await js("document.querySelector('#usage-report .segmented button:last-child').click()");
  await until(`${bars}.length === 90`, '90 days of usage');
  await js("document.querySelector('#usage-report .segmented button:last-child').focus()");
  for (const [key, code, index] of [['Tab', 9, 0], ['ArrowRight', 39, 1], ['End', 35, 89], ['ArrowLeft', 37, 88], ['Home', 36, 0]]) {
    await press(key, code);
    await until(`document.activeElement === ${bars}[${index}] && document.activeElement.classList.contains('active')`, `${key} focuses day ${index + 1}`);
    const fits = await js(`(() => {
      const plot = document.querySelector('.usage-plot').getBoundingClientRect();
      const tip = document.querySelector('.usage-tooltip').getBoundingClientRect();
      const bar = document.activeElement.getBoundingClientRect();
      return tip.left >= plot.left && tip.right <= plot.right && (tip.left >= bar.right || tip.right <= bar.left);
    })()`);
    if (!fits) failures.push(`usage: tooltip hides day ${index + 1} or extends outside the chart`);
  }
  await press('Tab');
  if (await js("!!document.activeElement.closest('.usage-plot')")) failures.push('usage: Tab stays in the chart');
}

async function checkAttachments() {
  const original = await js("document.querySelector('#bots-list .bot-item.selected').dataset.botId");
  const other = await js("document.querySelector('#bots-list .bot-item:not(.selected)').dataset.botId");
  const select = async id => {
    await js(`document.querySelector('[data-bot-id="${id}"] .chat-open').click()`);
    await until(`document.querySelector('.bot-item.selected')?.dataset.botId === '${id}' && !!document.getElementById('input')`, 'the selected bot');
  };
  const files = 'window.a11yDemo.files';
  const chips = "document.querySelectorAll('#composer .attachment-chip').length";
  await js("window.a11yDemo.enableAttachments(); document.getElementById('attach').click()");
  await until("!!document.getElementById('attach-files')", 'the attach menu');
  await js("document.getElementById('attach-files').click()");
  await until(`${files}.opened`, 'the stand-in picker opens');
  await js('window.a11yDemo.holdBotOpen()');
  await select(other);
  await compose('Unfinished note');
  await js(`${files}.picker.resolve([{ id: 'file1', name: 'agenda.txt', size: 6, kind: 'text' }])`);
  await until(`${chips} === 0`, 'the other chat has no files');
  await select(original);
  await until(`${chips} === 1`, 'a late file returns to its draft');
  await js("window.a11yDemo.releaseOpen()");
  await settle();
  if (!await js(`document.querySelector('.bot-item.selected')?.dataset.botId === '${original}' && ${chips} === 1`)) {
    failures.push('the late reply to opening a specialist stole focus from Orion');
  }
  // A preference belongs with the specialist's draft. Nothing is sent.
  await select(other);
  await until("document.querySelector('#input')?.value === 'Unfinished note'", 'the specialist kept its own draft');
  await js("[...document.querySelectorAll('#welcome .starter')].find(b => b.textContent.includes('Set a preference')).click()");
  await until(`document.querySelector('.bot-item.selected')?.dataset.botId === '${other}' &&
    document.querySelector('#input')?.value.startsWith('Unfinished note\\n\\nFrom now on,') && ${chips} === 0`, 'a preference preserves its bot’s draft');
  // A failed schedule read must not relabel a specialist as Orion.
  const recipient = await js(`(() => {
    const saved = orion.bots.view;
    orion.bots.view = async () => {
      orion.bots.view = saved;
      return { bots: [], error: 'Schedule is busy.' };
    };
    a11yDemo.deliver({ type: 'schedule-changed' });
    return document.getElementById('chat-title').textContent;
  })()`);
  await until("!!document.querySelector('.load-error button')", 'retry the roster');
  await check('bot directory unavailable', { keys: false, required: ['.load-error button', '#input'] });
  if (await js("document.getElementById('chat-title').textContent") !== recipient) failures.push('a failed read changed the recipient');
  await js("document.querySelector('.load-error button').click()");
  await until("!document.querySelector('.load-error') && document.getElementById('input').value.startsWith('Unfinished note')", 'retry kept the draft');
  await select(original);
  await until(`${chips} === 1 && !document.getElementById('input').value && !${files}.sent.length`, 'no preference lands in the original draft');
  // Two identical names must remain distinct before and after Tab.
  const second = await js(`(async () => {
    const saved = orion.bots.view, view = await saved();
    const bots = view.bots.slice(0, 2).map(bot => ({ ...bot, name: 'Regional planning team for the quarterly review' }));
    orion.bots.view = async () => { orion.bots.view = saved; return { ...view, bots }; };
    a11yDemo.deliver({ type: 'schedule-changed' });
    document.getElementById('input').focus();
    return bots[1].id;
  })()`);
  await compose('@Regional');
  await until("document.querySelectorAll('.bot-options .main-label').length === 2", 'each suggestion shows its suffix');
  await press('ArrowDown', 40);
  await press('Tab');
  await until(`document.querySelector('.invited-bots .main-label')?.textContent === '~${second}' &&
    document.getElementById('invite-scope')?.textContent.includes('attachments')`, 'the chosen bot and sharing scope are explicit');
  await js("document.querySelector('.invited-bots button').click(); a11yDemo.deliver({ type: 'schedule-changed' })");
  await until(`${chips} === 1 && !document.getElementById('input').value`, 'removing the invitation leaves the file');
  await send('/status');
  await until(`${files}.sent[0]?.ids.length === 0 && ${chips} === 1`, 'a control command keeps the attachment');
  await check('chat: staged attachment', { keys: false });
  await send('/skills run ticket-triage Read the agenda');
  await until(`${files}.sent[1]?.ids.join() === 'file1' && ${chips} === 0`, 'a workflow takes the file once');
  await js(`${files}.restore()`);
}

async function checkBrowserBookmarks() {
  const toggle = "document.getElementById('browser-toggle').click()";
  const address = "document.activeElement.id === 'browser-address'";
  const rows = "document.querySelectorAll('.browser-bookmark').length";
  await js(`a11yDemo.deliver({ type: 'browser-bookmarks', bookmarks: Array.from({ length: 10 }, (_, i) => ({
    id: 'b' + (i + 1), title: 'Supplier ' + i, url: 'https://example.invalid/' + i, folder: 'Team ' + i,
  })) })`);
  await until(`${rows} === 4 && !document.querySelector('.browser-empty .search-field')`, 'only recent bookmarks on the start page');
  await js("document.getElementById('browser-library-toggle').click()");
  await until(`${rows} === 10 && !document.getElementById('browser-address')`, 'the whole collection with a single search field');
  await check('browser bookmarks', { required: ['#browser-library-page', 'select.browser-bookmark-filter'] });
  await js("document.querySelector('#browser-library input').focus()");
  await window.webContents.insertText('Supplier 9');
  await until(`${rows} === 1 && document.querySelector('.browser-bookmark').dataset.bookmarkId === 'b10'`, 'search past recent bookmarks');
  await js("a11yDemo.deliver({ type: 'browser-shortcut', action: 'address' })");
  await until(address, 'Ctrl+L goes back to the address');
  await js(toggle);
  await until("!document.getElementById('browser-panel')", 'browser closes');
  await js("a11yDemo.deliver({ type: 'browser-bookmarks', bookmarks: [] }); document.getElementById('input').focus()");
  await js(toggle);
  await until("!!document.getElementById('browser-address')", 'browser reopens');
  await settle();
  if (!await js("document.activeElement.id === 'input'")) throw new Error('An old Ctrl+L took focus from the message box.');
}

// Each title also matches the next query. Filtering the previous result a
// second time would still show it while waiting for this bot's history.
async function checkAddressSuggestions() {
  const field = "document.getElementById('browser-address')";
  const calls = 'window.a11yDemo.calls';
  const results = "document.getElementById('browser-suggest')?.textContent";
  const search = async text => {
    await js(`${field}.focus(); ${field}.select()`);
    await window.webContents.insertText(text);
    await until(`${calls}.last === '${text}'`, 'history for ' + text);
  };
  const answer = (index, title) => js(`${calls}[${index}]([{ title: '${title}', url: 'https://example.invalid/${index}', at: new Date().toISOString() }])`);
  await js("window.a11yDemo.holdRequests('history')");
  try {
    await search('jan');
    await search('feb');
    await answer(1, 'feb report');
    await until(`${results}?.includes('feb report')`, 'new suggestions');
    await answer(0, 'jan feb report');
    await check('browser suggestions', { keys: false });
    if (!await js(`${results}?.includes('feb report') && !${results}?.includes('jan feb report')`)) throw new Error('A late result replaced the current suggestion.');
    await search('report');
    if (await js(`${results}?.includes('feb report') || ${calls}.length !== 3`)) throw new Error('Previous suggestions survived the query change or reloaded on a redraw.');
    await answer(2, 'Latest report');
    await until(`${results}?.includes('Latest report')`, 'last suggestion');
    await press('Escape', 27);
    await until(`!${results}`, 'Escape dismisses suggestions');
  } finally { await js(`${calls}.restore()`); }
}

// A second click can put back the original choice before the first save returns.
async function checkThemeChanges() {
  const calls = 'window.a11yDemo.calls';
  const theme = "document.querySelector('#setting-theme [aria-pressed=true]')?.textContent";
  await js("window.a11yDemo.holdRequests('preferences')");
  try {
    await js("document.querySelector('#setting-theme button:last-child').click()");
    await until(`${calls}.length === 1 && ${theme} === 'Dark'`, 'preview dark theme');
    await js("document.querySelector('#setting-theme button:first-child').click()");
    await until(`${calls}.length === 2 && ${theme} === 'System'`, 'restore system before the first save');
    await js(`${calls}[0]({ theme: 'dark' })`);
    await settle();
    if (await js(`${theme} !== 'System'`)) failures.push('the first save reversed the second theme choice');
    await js(`window.orion.preferences().then(original => ${calls}[1](original))`);
    await until("document.querySelector('.settings-status')?.textContent.includes('Saved')", 'theme saved');
  } finally { await js(`${calls}.restore()`); }
  const motion = "document.getElementById('animate-bots')";
  const wasOn = await js(`${motion}.checked`);
  await js(`${motion}.focus()`);
  for (const enabled of [!wasOn, wasOn]) {
    await press(' ', 32);
    await until(`window.orion.preferences().then(value => value.animateBots === ${enabled} && ${motion}.checked === ${enabled}
      && localStorage.getItem('orion.animateBots') === '${enabled ? 1 : 0}')`, 'motion choice persists with the desktop preferences');
  }
}

// A failed read must leave the rule editor locked until the list is known.
// Double-clicking Retry makes one request and never submits a rule.
async function checkRulesRetry() {
  const calls = 'window.a11yDemo.calls';
  const retry = "document.querySelector('#settings-permissions .load-error button')";
  const add = "document.querySelector('#settings-permissions .settings-group-head button')";
  await js("window.a11yDemo.holdRequests('rules')");
  try {
    await js("document.getElementById('settings-tab-permissions').click()");
    await until(`${calls}.length === 1`, 'read saved rules');
    await js(`${calls}[0](null)`);
    await until(`${retry} && ${add}?.disabled`, 'offer a retry before editing rules');
    await check('settings: retry rules', { from: 'place-back', required: ['#settings-permissions .load-error button'] });
    await js(`${retry}.click(); ${retry}.click()`);
    await until(`${calls}.length === 2 && ${retry}?.disabled`, 'one retry in progress');
    await js(`${calls}.restore(); window.orion.permissions().then(value => ${calls}[1](value))`);
    await until(`!${retry} && !${add}.disabled`, 'the loaded list can be edited');
  } finally { await js(`${calls}.restore()`); }
}

async function checkSettingsSearch() {
  const size = window.getContentSize();
  window.setContentSize(320, 430);
  try {
    await until("innerWidth <= 321", 'compact settings');
    const focus = async () => {
      await shortcut(',');
      await until(`document.activeElement.id === 'settings-search'
        && document.activeElement.getBoundingClientRect().top >= document.querySelector('.settings-page').getBoundingClientRect().top`,
        'settings search is focused and visible');
    };
    await focus();
    await window.webContents.insertText('bot animations');
    await until("document.querySelector('.settings-results button')?.textContent.includes('Animate bot avatars')", 'search by phrase');
    await check('settings search', { keys: false });
    await press('Enter', 13);
    await until(`document.activeElement.id === 'animate-bots'
      && document.activeElement.closest('.setting-toggle').getBoundingClientRect().bottom <= innerHeight`, 'jump to motion preferences');
    await js("document.querySelector('.settings-panel').scrollTop = 10000");
    await until(`document.querySelector('.settings-panel').scrollTop > 0
      && document.querySelector('.settings-compact').getBoundingClientRect().top >= document.querySelector('.place-nav').getBoundingClientRect().bottom`,
      'compact navigation stays visible at the bottom');
    // The data page can grow after the transfer section has been focused.
    await js("a11yDemo.holdRequests('storage')");
    try {
      await focus();
      await window.webContents.insertText('import and export');
      await until("document.querySelector('.settings-results button')?.textContent.includes('Import and export')", 'find data transfer');
      await press('Enter', 13);
      const result = "document.activeElement.id === 'settings-transfer-title'";
      await until(`${result} && a11yDemo.calls.length === 1`, 'data transfer before storage loads');
      await js(`a11yDemo.calls.restore(); orion.diagnostics().then(data => a11yDemo.calls[0]({ ...data, dataFolder: 'Long folder name '.repeat(16) }))`);
      await until(`document.getElementById('settings-storage').textContent.includes('Long folder name')
        && ${result} && document.activeElement.getBoundingClientRect().bottom <= innerHeight`, 'result stays in view after storage loads');
    } finally { await js("a11yDemo.calls.restore()"); }
    await focus();
    await window.webContents.insertText('custom tools');
    await until("!!document.querySelector('.settings-results button')", 'find custom tools');
    await press('Enter', 13);
    await until("document.activeElement.id === 'settings-custom-tools-title' && document.querySelector('.settings-tabs details').open",
      'search opens the matching advanced section');
    await focus();
    await window.webContents.insertText('dark mode');
    await until("document.querySelector('.settings-results button')?.textContent.includes('Appearance')", 'search again');
    await press('Escape', 27);
    await until("document.activeElement.id === 'settings-search' && !document.activeElement.value", 'clear search');
    await press('Escape', 27);
    await until("!!document.getElementById('input')", 'return to bot from empty search');
  } finally { window.setContentSize(...size); }
  await until("innerWidth > 760", 'restore the main window');
}

// The release guide can open in a wide window and stay open as it narrows.
// A direct jump must return to that topic without a stale spotlight.
async function checkReleaseGuide() {
  const size = window.getContentSize();
  await js("document.getElementById('settings-tab-updates').click()");
  await until("!!document.querySelector('#settings-tour .tour-news')", 'release guide');
  await js("document.querySelector('#settings-tour .tour-news').click()");
  const topic = "document.querySelector('.tour-list li:last-child button')";
  await until(`!!${topic}`, 'selectable release topics');
  await check('release guide', { keys: false });
  window.setContentSize(320, 430);
  try {
    await until(`innerWidth <= 320 && (() => {
      const r = document.querySelector('.tour-card').getBoundingClientRect();
      return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
    })()`, 'the whole guide stays in view');
    await js(`${topic}.focus()`);
    await press(' ', 32);
    await until("!!document.querySelector('.tour-back') && document.activeElement?.matches('.tour-next')", 'jump straight to a topic');
    await press('ArrowLeft', 37);
    await until(`${topic} === document.activeElement && !document.querySelector('.tour-spotlight')`, 'Back restores the topic without highlighting the old target');
    await press('Escape', 27);
    await until("!document.querySelector('.tour-layer')", 'close guide');
  } finally { window.setContentSize(...size); }
  await until("innerWidth > 760", 'restore the setup window');
}

async function checkCreation(kind, botId) {
  const saves = 'window.a11yDemo.calls';
  const selector = { task: '.task-dialog[open] .bot-editor', bot: '.bot-editor', memory: 'form[aria-label="Add a memory"]' }[kind];
  const form = `document.querySelector(${JSON.stringify(selector)})`;
  const name = `${form}.querySelector('input')`;
  await js(`window.a11yDemo.holdRequests(${JSON.stringify(kind)}); ${name}.focus(); ${name}.select()`);
  await window.webContents.insertText('Morning review');
  try {
    for (const attempt of [1, 2]) {
      if (attempt === (kind === 'bot' ? 2 : 1)) {
        await js(`${form}.querySelector('textarea').focus()`);
        await window.webContents.insertText('Review the morning list.');
      }
      await js(`${form}.requestSubmit(); ${form}.requestSubmit()`);
      await until(`${name}.matches(':disabled') && !${form}.querySelector('.form-error')`, 'pending save protects the draft');
      if (kind !== 'bot') await press('Escape', 27);
      if (await js(`${saves}.length !== ${attempt}`)) throw new Error('Repeated submission added a duplicate.');
      if (kind === 'task' && await js(`${saves}.last.botId`) !== botId) throw new Error('A task was sent to the wrong bot.');
      if (kind === 'memory' && await js(`${saves}.last`) !== botId) throw new Error('A memory was sent to the wrong bot.');
      if (kind === 'bot' && !await js(`${saves}.last.schedule === null && ${saves}.last.firstTask === null &&
        ${saves}.last.mission.startsWith('${attempt === 1 ? 'Help with requests' : 'Review the morning list.'}')`)) {
        throw new Error('A custom bot should start on demand, with default instructions only when left blank.');
      }
      await js(`${saves}[${attempt - 1}]()`);
      await until(`${form}.querySelector('[role=alert]')?.textContent === 'Sample refusal' &&
        ${name}.matches(':enabled') && ${name}.value === 'Morning review'`, 'a failed save keeps the form open for retry');
    }
  } finally { await js(`${saves}.restore()`); }
}

async function click(selector) {
  const node = `document.querySelector(${JSON.stringify(selector)})`;
  await until(`!!${node}`, selector);
  await js(`${node}.click()`);
}

async function checkTaskEditor(id, name) {
  await js("document.getElementById('new-task').focus()");
  await press(' ', 32);
  await until("!!document.querySelector('.task-dialog[open] .when-fields')", 'new task dialog');
  if (await js("document.querySelector('.task-dialog[open] h2').textContent.trim()") !== name) {
    failures.push('new task: the owner does not match the selected bot');
  }
  await check(`new scheduled task for ${name}`, { keys: false });
  await checkCreation('task', id === 'main' ? null : id);
  await press('Escape', 27);
  await until("!document.querySelector('dialog[open]') && document.activeElement.matches('#new-task')", 'Escape returns to the bot’s task list');
}

async function checkPstack(id) {
  const dialog = 'dialog[open] .skill-editor';
  const owners = 'window.a11yDemo.owners';
  await js("[...document.querySelectorAll('main[aria-label=Skills] .page-header button')].find(button => button.textContent.includes('pstack')).focus()");
  await press(' ', 32);
  await until(`document.querySelector('${dialog} select')?.options.length === 2 && document.querySelector('${dialog} .primary-button')?.disabled`,
    'adding a skill requires a review');
  await js(`(() => { const select = document.querySelector('${dialog} select');
    select.value = 'example'; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await until(`document.querySelector('${dialog} textarea[readonly]')?.value.includes('<strong>exact text</strong>')
    && !document.querySelector('${dialog} .primary-button').disabled && ${owners}.preview === '${id}'`, 'the skill preview shows literal Markdown for the right bot');
  await check('pstack review', { keys: false });
  await js(`document.querySelector('${dialog} .primary-button').focus()`);
  await press(' ', 32);
  await until(`!document.querySelector('dialog[open]') && ${owners}.install?.id === '${id}' && ${owners}.install?.review === 'review'`,
    'adding a skill uses the reviewed version and owner');
}

async function selectBotTab(label) {
  const button = `[...document.querySelectorAll('.bot-sections button')].find(item => item.textContent === ${JSON.stringify(label)})`;
  await js(`${button}.click()`);
  await until(`document.querySelector('.place')?.dataset.place === 'bots' && ${button}?.getAttribute('aria-pressed') === 'true'`,
    `${label} stays selected in bot settings`);
}

async function checkLibraryTabs(id) {
  const main = id === 'main';
  const owner = JSON.stringify(main ? null : id);
  const owners = 'window.a11yDemo.owners';
  await botAction(id, 'Bot settings');
  await until("!!document.querySelector('.bot-sections')", 'the bot settings tabs');
  const profileName = "document.querySelector('.bot-editor .bot-fields input')";
  if (!main) {
    await js(`${profileName}.focus(); ${profileName}.select()`);
    await window.webContents.insertText('Unsaved bot name');
  }
  for (const [label, method] of [['Skills', 'skills'], ['Memory', 'memories']]) {
    await js(`delete ${owners}.learning; delete ${owners}.${method}`);
    await selectBotTab(label);
    const panel = `.bots-page section[aria-label="${label}"]`;
    await until(`document.querySelector('${panel}')?.offsetWidth && ${owners}.${method} === ${owner} && ${owners}.learning === ${owner}`,
      `${label} and suggestions belong to the selected bot`);
    assert.equal(await js("document.querySelectorAll('.place main').length"), 1);
    await check(`${main ? 'Orion' : 'specialist'} settings · ${label}`, { from: 'place-back', required: [panel + ' .page-header .primary-button'] });
  }
  if (main) return;
  await click('.bots-page section[aria-label="Memory"] .page-header .primary-button');
  const summary = 'document.querySelector(\'form[aria-label="Add a memory"] input\')';
  await until(`${summary} === document.activeElement`, 'the memory summary receives focus');
  await window.webContents.insertText('Unsaved memory');
  await selectBotTab('Profile');
  assert.equal(await js(`${profileName}.value`), 'Unsaved bot name');
  await selectBotTab('Memory');
  assert.equal(await js(`${summary}.value`), 'Unsaved memory');
}

async function checkBotLibraries(id, name) {
  const owners = 'window.a11yDemo.owners';
  await js('window.a11yDemo.watchLibraries()');
  try {
    await checkLibraryTabs(id);
    await checkLibraryTabs('main');
    assert.equal(await js('!!document.querySelector(\'form[aria-label="Add a memory"]\')'), false, 'changing bots clears drafts');
    for (const [label, method] of [['Skills', 'skills'], ['Memory', 'memories']]) {
      await js(`delete ${owners}.learning`);
      await botAction(id, label);
      await until(`document.querySelector('.place-nav h1')?.textContent === ${JSON.stringify(name + ' · ' + label)}
        && ${owners}.${method} === '${id}' && ${owners}.learning === '${id}'`, `${name}’s ${label} and learning suggestions`);
      await check(`${name}’s ${label}`, { from: 'place-back', required: ['.page-header .primary-button'] });
      if (label === 'Skills') {
        await checkPstack(id);
        await click('main[aria-label=Skills] .page-header .primary-button');
        await until(`document.querySelector('.bot-item.selected')?.dataset.botId === '${id}'
          && document.getElementById('input')?.value.startsWith('Unfinished note')
          && document.getElementById('input').value.includes('/author-skill ')`, 'teaching opens the correct bot and preserves its draft');
      } else {
        await click('main[aria-label=Memory] .page-header .primary-button');
        await until("!!document.querySelector('form[aria-label=\"Add a memory\"]')", 'memory editor');
        await checkCreation('memory', id);
        // Changing the menu owner on the same page must drop this unsaved draft.
        await botAction('main', 'Memory');
        await until(`${owners}.memories === null && ${owners}.learning === null
          && !document.querySelector('form[aria-label="Add a memory"]')`, 'Orion’s memory opens without the specialist’s draft');
        await check('Orion memory', { from: 'place-back' });
      }
    }
    await js(`delete ${owners}.learning`);
    await botAction('main', 'Skills');
    await until(`${owners}.skills === null && ${owners}.learning === null`, 'Orion’s skills load separately');
    await check('Orion skills', { from: 'place-back' });
  } finally { await js(`${owners}.restore()`); }
}

async function checkBotProfiles() {
  await click('#new-bot');
  await until("!!document.querySelector('.bot-editor input')", 'the profile loads');
  await check('new bot', { from: 'place-back', required: ['.bot-starters button', '.bot-editor input', '.preview-button', '.avatar-shapes button', '.custom-shape', '.avatar-colors button', '.custom-color', '.bot-editor [type=submit]'] });
  await click('.bot-editor details summary');
  await check('bot computer options', { from: 'place-back', required: ['#bot-own-folder', '#bot-own-browser'] });
  await js("document.querySelector('.preview-button').focus()");
  await press(' ', 32);
  await until("!!document.querySelector('dialog[open] .avatar-editor')", 'the avatar preview');
  await check('avatar preview', { keys: false });
  await js("document.querySelector('.avatar-dialog .avatar-shapes button').focus()");
  await press('ArrowDown', 40);
  await until("document.activeElement.matches('.avatar-shapes [aria-label=Kite][aria-pressed=true]')", 'arrow keys follow the shape grid');
  await press('Tab');
  await until("document.activeElement.matches('.custom-shape')", 'Tab skips the rest of the shape grid');
  await press(' ', 32);
  await until("document.activeElement.matches('.look-controls select')", 'custom shape starts on its base');
  await press('Tab');
  await press('ArrowLeft', 37);
  await until("document.activeElement.matches('input[aria-label=Width]') && document.activeElement.value === '99'", 'fine adjustment by keyboard');
  await check('custom shape', { keys: false });
  await press('Escape', 27);
  await until("document.activeElement.matches('.avatar-dialog .custom-shape')", 'cancel only the shape edit');
  await press('Tab');
  await press('Tab');
  await until("document.activeElement.matches('.avatar-dialog .custom-color')", 'custom color follows one preset stop');
  await press(' ', 32);
  await until("document.activeElement.matches('.color-wheel')", 'the color wheel takes focus');
  const initial = await js("document.querySelector('.hex-input').value");
  await press('ArrowRight', 39);
  await until(`document.querySelector('.hex-input').value !== ${JSON.stringify(initial)}`, 'hue changes the live preview');
  await check('custom color', { keys: false });
  await press('Escape', 27);
  await until("document.activeElement.matches('.avatar-dialog .custom-color')", 'cancel only the color edit');
  await press('Escape', 27);
  await until("!document.querySelector('dialog[open]') && document.activeElement.matches('.preview-button')", 'Escape returns to the profile');
  await checkCreation('bot');
  await click('#place-back');
  const { id, name } = await js("window.orion.bots.view().then(data => data.bots[0])");
  await botAction(id, 'Bot settings');
  await until("!!document.querySelector('.bot-sections')", 'a bot opens for editing');
  const profileSize = window.getContentSize();
  window.setContentSize(520, 800);
  try { await reflow('compact bot settings'); } finally { window.setContentSize(...profileSize); }
  await until("innerWidth > 760", 'restore the bot settings window');
  for (const section of ['Profile', 'Tasks', 'Notebook', 'Computer']) {
    await selectBotTab(section);
    await check('bot ' + section, { from: 'place-back', required: section === 'Tasks' ? ['#new-task'] : [] });
    if (section === 'Profile') {
      await js("document.querySelector('.delete-profile').focus()");
      await press(' ', 32);
      await until("document.activeElement.id === 'delete-bot-browser'", 'review starts on the optional switch, away from Delete');
      await press(' ', 32);
      await until("document.getElementById('delete-bot-browser').checked", 'only the separate browser is selected');
      const size = window.getContentSize();
      window.setContentSize(660, 860);
      try { await check('delete bot review', { keys: false }); } finally { window.setContentSize(...size); }
      await press('Escape', 27);
      await until("!document.querySelector('dialog[open]') && document.activeElement.matches('.delete-profile')", 'Escape keeps the bot and returns focus');
    }
    if (section === 'Tasks') await checkTaskEditor(id, name);
  }
  await checkBotLibraries(id, name);
  await click('#place-back');
  // Leave a creation pending, then save Orion’s own look first. Both
  // choices must survive, even when the two completions arrive out of order.
  await click('#new-bot');
  const saves = 'window.a11yDemo.calls';
  const looks = "JSON.parse(localStorage.getItem('orion.botLooks'))";
  await js("window.a11yDemo.holdRequests('bot')");
  try {
    await click('.bot-starters button:first-child');
    await until("document.querySelector('.bot-editor input').value === 'Inbox'", 'Inbox template');
    await click('.bot-editor button[type=submit]');
    await until(`${saves}.length === 1`, 'pending bot creation');
    await click('#place-back');
    await botAction('main', 'Bot settings');
    await until("!!document.querySelector('.avatar-editor')", 'Orion’s profile');
    await check('Orion appearance', { from: 'place-back', required: ['.avatar-expressions button', '.avatar-editor .primary-button'] });
    await click('.avatar-editor [aria-label=Lime]');
    await click('.avatar-editor .primary-button');
    await until(`${looks}?.main?.color > 0`, 'the main appearance is saved');
    const saved = await js(`JSON.stringify(${looks}.main)`);
    await js(`window.orion.bots.view().then(data => ${saves}[0]({ ...data, created: 'bb77cc33' }))`);
    await until(`!!${looks}?.bb77cc33`, 'the earlier bot finishes saving');
    if (await js(`JSON.stringify(${looks}.main)`) !== saved) throw new Error('Late creation lost the newer look.');
    await until(`window.orion.preferences().then(value => JSON.stringify(value.botLooks) === JSON.stringify(${looks}))`,
      'both appearances are saved in transferable preferences');
  } finally { await js(`${saves}.restore()`); }
  await botAction('main', 'Scheduled tasks');
  await until("!!document.getElementById('new-task')", 'Orion’s scheduled tasks');
  await check('Orion tasks', { from: 'place-back', required: ['#new-task'] });
  await checkTaskEditor('main', 'Orion');
  await js("document.querySelector('.task-shortcuts button').focus()");
  await press(' ', 32);
  await until("!!document.querySelector('.watch-fields select')", 'Outlook conversation picker');
  await js(`(() => {
    const field = document.querySelector('.watch-fields select');
    field.value = 'conversation';
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await until("!!document.querySelector('.watch-fields .schedule-preview')", 'check time and maximum checks');
  await check('Outlook reply watch', { keys: false });
  await press('Escape', 27);
  await until("!document.querySelector('dialog[open]') && document.activeElement.matches('.task-shortcuts button')", 'Escape returns to the watch shortcut');
  await click('.task-shortcuts button:last-child');
  await until("document.querySelector('.task-dialog textarea')?.value.includes('Decide today')", 'daily brief');
  await check('daily brief schedule', { keys: false });
  await press('Escape', 27);
  await until("!document.querySelector('dialog[open]')", 'close brief editor');
}

async function selectOption(id, value) {
  await js(`(() => {
    const field = document.getElementById(${JSON.stringify(id)});
    field.value = ${JSON.stringify(value)};
    field.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}

// An older answer must not populate the edited address's status or model choices.
async function checkProviderEdit() {
  await js("document.querySelector('.add-provider')?.click()");
  await until("!!document.getElementById('provider-service')", 'provider editor');
  const services = await js("[...document.querySelectorAll('#provider-service option')].map(item => item.value)");
  if (services.join() !== 'openai,openrouter,anthropic,google,palantir,ollama,lmstudio,other') failures.push(`Unexpected providers: ${services.join()}`);
  await selectOption('provider-service', 'other');
  const address = "document.querySelector('.editor input[type=url]')";
  await until(`!!${address} && !!document.getElementById('provider-service-format')`, 'custom server address and format');
  await js(`${address}.focus()`);
  await window.webContents.insertText('https://first.example/v1');
  const calls = 'window.a11yDemo.calls';
  await js("window.a11yDemo.holdRequests('provider')");
  try {
    await click('.editor .check-row button');
    await until(`${calls}.length === 1 && !!document.querySelector('.editor .check-result')`, 'the check is running');
    await js(`${address}.focus(); ${address}.select()`);
    await window.webContents.insertText('https://second.example/v1');
    await until(`${address}.value === 'https://second.example/v1' && !document.querySelector('.editor .check-result')`, 'the address changed');
    await js(`${calls}[0]({ message: 'Earlier reply', models: ['earlier-model'] })`);
    await settle();
    if (await js("!!document.querySelector('.editor .check-result, .editor select#provider-model')")) failures.push('an earlier provider check reached the edited address');
    await js("document.querySelector('.editor input[type=password]').focus()");
    await window.webContents.insertText('offline-fixture');
    await until(`${calls}.length === 2 && !${calls}.last.model`, 'the completed address and key automatically request models');
    await js(`${calls}[1]({ message: 'Models listed', models: ['sample-a', 'sample-b'] })`);
    await until("!!document.querySelector('select#provider-model option[value=sample-b]')", 'available models appear as choices');
    await check('provider model list', { from: 'place-back', required: ['#provider-service-format', 'select#provider-model'] });
    await selectOption('provider-model', 'sample-b');
    await until(`${calls}.length === 3 && ${calls}.last.model === 'sample-b'`, 'the selected model is checked');
    await js(`${calls}[2]({ message: 'Available' })`);
    await selectOption('provider-service', 'ollama');
    await until(`${calls}.length === 4 && !${calls}.last.model && ${calls}.last.apiKey !== 'offline-fixture'`, 'a local provider starts its own discovery');
    await js(`${calls}[3]({ message: 'No models', models: [] })`);
    await until("!!document.querySelector('input#provider-model') && document.querySelector('.editor .check-result')?.textContent === 'No models'",
      'manual model entry is available for an empty list');
    await check('provider manual model ID', { from: 'place-back', required: ['input#provider-model'] });
  } finally { await js(`${calls}.restore()`); }
}

async function checkSignedInAccounts() {
  await click('#settings-tab-general');
  await until("!document.getElementById('settings-connection-microsoft')", 'the signed-out account list closes');
  await js("window.a11yDemo.sampleAccounts()");
  try {
    await click('#settings-tab-connections');
    await until(`document.getElementById('settings-connection-microsoft')?.textContent.includes('Avery Reed')
      && document.getElementById('settings-connection-github')?.textContent.includes('avery-reed')`, 'signed-in accounts load');
    await check('settings: signed-in accounts', {
      from: 'place-back', required: ['#settings-connection-microsoft button', '#settings-connection-github button'],
    });
  } finally { await js("window.a11yDemo.restoreAccounts()"); }
}

// A snapshot from the first save must not reset the second control or
// announce that everything has been saved. A refusal rolls back its own edit.
// Holding the save open catches duplicate submissions before React disables the button.
async function checkSaving() {
  const edits = 'window.a11yDemo.edits';
  const limit = "document.querySelector('[data-setting=MAX_WORKING_CHATS] select')";
  const scheduler = "document.querySelector('[data-setting=SCHEDULER_ENABLED] input')";
  const status = "document.querySelector('.settings-status')";
  const prior = await js(`${scheduler}.checked`);
  const original = await js(`Number(${limit}.value)`);
  const next = original === 2 ? 3 : 2;
  const changeLimit = number => `${limit}.value = ${number}; ${limit}.dispatchEvent(new Event('change', { bubbles: true }))`;
  await js("window.a11yDemo.holdSettings()");
  try {
    await js(`${changeLimit(next)}; ${scheduler}.click()`);
    await until(`${edits}.length === 2 && ${edits}[0].changes.maxWorkingChats === ${next} && ${edits}[1].changes.schedulerEnabled === ${!prior}`, 'two typed settings changes');
    await js(`${edits}[0].save()`);
    await settle();
    if (!await js(`${status}.textContent.includes('Saving') && ${scheduler}.checked === ${!prior}`)) failures.push('the first save lost the pending change');
    await js(`document.querySelector('.settings-page').scrollTop = 10000;
      ${edits}[1].reject(new Error('Sample refusal. ' + 'Long message '.repeat(120)))`);
    await until(`${status}.role === 'alert' && ${scheduler}.checked === ${prior} && Number(${limit}.value) === ${next}`, 'the refused change alone reverts');
    if (!await js(`(() => {
      const note = ${status}, line = document.createRange();
      line.setStart(note.firstChild, 0);
      line.setEnd(note.firstChild, 1);
      const text = line.getBoundingClientRect(), box = note.getBoundingClientRect();
      return text.top >= Math.max(0, box.top) && text.bottom <= Math.min(innerHeight, box.bottom);
    })()`)) failures.push('the start of a Settings error is out of view');
    await js(`${edits}.holdRead(); document.getElementById('nav-help').click()`);
    await until("!document.querySelector('.settings-panel')", 'leaving Settings');
    await js("document.getElementById('settings').click()");
    await until(`${edits}.read && Number(${limit}?.value) === ${next}`, 'returning to the same tab during a delayed refresh');
    await js(changeLimit(original));
    await until(`${edits}.length === 3`, 'restoring the chat limit');
    await js(`${edits}[2].save()`);
    await until(`${status}.textContent.includes('Saved') && Number(${limit}.value) === ${original}`, 'the next save clears the error');
    await js(`${edits}.release()`);
    await settle();
    if (!await js(`Number(${limit}.value) === ${original}`)) failures.push('an old Settings snapshot reversed the latest save');
  } finally {
    await js(`${edits}.restore()`);
  }
}

// Exercise transfer from the keyboard without opening a folder picker,
// reading any files or asking the runtime to restart.
async function checkTransfer() {
  const calls = 'window.a11yDemo.calls';
  const keys = "document.getElementById('export-keys')";
  const result = "document.querySelector('#settings-transfer .transfer-result')";
  const sample = {
    folder: 'Copies/Orion setup for another computer', dataFolder: 'Local data', keysIncluded: false,
    categories: [{ label: 'Bots', files: 2 }, { label: 'Desktop preferences', files: 1, conflict: true }],
    notMoved: ['Account sign-ins'], command: 'orion import "Copies/Orion setup for another computer"',
  };
  if (await js(`${keys}.checked`)) failures.push('transfer: API keys are enabled by default');
  for (const [kind, selector] of [['export', '.folder-list button:first-child'], ['preview', '.folder-list button:last-child'], ['import', '.transfer-result .primary-button']]) {
    await js(`window.a11yDemo.holdRequests('${kind}'); document.querySelector('#settings-transfer ${selector}').focus()`);
    try {
      await press(' ', 32);
      await until(`${calls}.length === 1 && ${keys}.disabled`, `one pending transfer request (${kind})`);
      if (kind === 'export') {
        if (await js(`${calls}.last`) !== false) failures.push('transfer: the export did not honor the key setting');
        await js(`${calls}[0](${JSON.stringify(sample)})`);
        await until(`${result}?.role === 'status' && ${result}.textContent.includes('Bots (2 files)')`, 'the completed export is announced');
        await check('export summary', { from: 'place-back', required: ['#export-keys'] });
      } else if (kind === 'preview') {
        await js(`${calls}[0](${JSON.stringify({ ...sample, id: 'reviewed' })})`);
        await until(`${result}?.textContent.includes('replaces data here') && !${keys}.disabled`, 'import preview identifies existing data');
        await js(`${result}.querySelectorAll('summary').forEach(item => item.click()); true`);
        await check('import review', { from: 'place-back', required: ['.transfer-result .primary-button', '.transfer-result summary'] });
      } else {
        if (await js(`${calls}.last`) !== 'reviewed') failures.push('transfer: import did not identify the reviewed folder');
        await js(`${calls}[0]()`);
        await until(`document.querySelector('#settings-transfer [role=alert]')?.textContent.includes('Sample refusal')
          && !${keys}.disabled && !!${result}`, 'a refused import leaves the review open');
      }
    } finally { await js(`${calls}.restore()`); }
  }
}

// Reverting a pending price is itself an edit. A rejection must not erase
// a new value that hasn't left the input yet.
async function checkTextEdits() {
  const edits = 'window.a11yDemo.edits';
  const field = "document.querySelector('[aria-label=\"Input price\"]')";
  const original = await js(`${field}.value`);
  const type = async (value, leave = true) => {
    await js(`(() => {
      const input = ${field};
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    if (leave) await js(`${field}.blur()`);
  };
  await js("window.a11yDemo.holdSettings()");
  try {
    await type('13.75');
    await type(original);
    await until(`${edits}.length === 2 && ${edits}[1].changes.priceInput === ${JSON.stringify(original)}`, 'revert a pending price');
    await js(`${edits}[0].save(); ${edits}[1].save()`);
    await until("document.querySelector('.settings-status')?.textContent.includes('Saved')", 'price restored');
    await type('5.25');
    await type('3.20', false);
    await js(`${edits}[2].reject(new Error("Sample refusal"))`);
    await settle();
    if (await js(`${field}.value !== '3.20'`)) failures.push('an earlier refusal erased unsent typing');
    await js(`${field}.blur(); ${edits}[3].save()`);
    await type(original);
    await js(`${edits}[4].save()`);
    await until(`${field}.value === ${JSON.stringify(original)} && ${edits}.length === 5`, 'reset test price');
  } finally { await js(`${edits}.restore()`); }
}

const media = forced => window.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [
  { name: 'prefers-reduced-motion', value: 'reduce' },
  { name: 'forced-colors', value: forced ? 'active' : 'none' },
] });

// Native controls carry the checked state when the system replaces our fills.
async function checkForcedColors(selector) {
  await media(true);
  try {
    await until("matchMedia('(forced-colors: active)').matches", 'high contrast is active');
    const visible = await js(`(() => {
      const controls = [...document.querySelectorAll('${selector}')];
      return controls.length > 0 && controls.every(control => control.checkVisibility({ checkOpacity: true }));
    })()`);
    if (!visible) failures.push(`high contrast: missing ${selector}`);
  } finally {
    await media(false);
  }
}

async function run() {
  // Reduced motion, which the app supports: nothing is part way through a
  // transition (a theme change, a panel sliding in) when axe measures it.
  // (Sent once the page is there: before that the command never answers.)
  await media(false);
  await until("!!document.getElementById('input') && !document.getElementById('input').disabled && !document.querySelector('.splash')", 'the demo starts');
  await js(`${AXE}\n;true`);
  await checkNewChat();

  // The chat, with a finished reply.
  await send("Remember that I prefer morning meetings and never before 9:00.");
  await until(`${idle} && !!document.querySelector('#messages .turn .answer')`, 'a finished reply');
  await check('chat');
  const summary = "document.querySelector('.turn .message-author button.work-summary')";
  await js(`${summary}.focus(); true`);
  await press(' ', 32);
  await until(`${summary}.getAttribute('aria-expanded') === 'true' && !!document.querySelector('.turn .work-list')`, 'the step summary opens');
  await press(' ', 32);
  await until(`document.activeElement === ${summary} && !document.querySelector('.turn .work-list')`, 'folding the steps keeps focus');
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

  // Finish this work before asking Orion for something else.
  await js("document.getElementById('settle-chat').click()");
  await until("!!document.getElementById('input') && !document.querySelector('#messages .turn')", 'Orion is ready again');
  await until("!!document.getElementById('done-undo')", 'Undo appears');
  await check('finished work', { from: 'settings', required: ['#done-undo', '.done-toast [aria-label=Dismiss]'] });
  await js("document.querySelector('.done-toast [aria-label=Dismiss]').click()");
  await until("!document.getElementById('done-undo')", 'the Undo notice closes');
  await send("Clear out last year's build folders under builds.");
  await until("!!document.getElementById('prompt')", 'the approval');
  await check('approval', { keys: false, approval: true });
  await keyboard('approval');
  await click('#nav-review');
  await until("!!document.querySelector('.review-wait button')", 'the pending approval appears in Needs review');
  await check('waiting now', { keys: false });
  await click('.review-wait button');
  await until("!!document.getElementById('prompt')", 'opening a waiting request leaves it unanswered');
  // Every full-width panel keeps the route to a waiting approval in view.
  const size = window.getContentSize();
  await js("document.getElementById('browser-toggle').click()");
  await until("!!document.getElementById('panel-close')", 'Browser beside the approval');
  window.setContentSize(1010, 760);
  const split = "!!document.querySelector('#prompt')?.offsetHeight && !!document.getElementById('panel-close') && !!document.querySelector('#sidebar.collapsed')";
  await until(`innerWidth < 1180 && ${split}`, 'the sidebar makes room when an open panel gets narrower');
  for (const route of ['#panel-chat', '.browser-waiting-bar button']) {
    await js("document.querySelector('.chat-header .show-sidebar').click()");
    await until(`!!document.querySelector('${route}')?.offsetHeight`, `opening the sidebar reveals ${route}`);
    await js(`document.querySelector('${route}').focus()`);
    await press(' ', 32);
    await until(`${split} && document.activeElement.id === 'prompt'`, `${route} brings back the question without selecting an answer`);
  }
  window.setContentSize(...size);
  await until("innerWidth >= 1180 && !document.querySelector('#sidebar.collapsed')", 'the sidebar returns when there is room');
  window.setContentSize(620, 640);
  await until("innerWidth <= 620", 'a narrow workspace');
  await until("!!document.querySelector('.browser-solo .browser-waiting-bar[role=alert]')?.offsetHeight", 'a reminder above the browser');
  await js("document.getElementById('panel-files').click()");
  await until("!!document.getElementById('artifact-panel') && !!document.querySelector('.browser-waiting-bar')?.offsetHeight", 'a reminder above Files');
  await js("document.querySelector('.browser-waiting-bar button').click()");
  await until("!!document.getElementById('prompt')?.offsetHeight && !document.querySelector('.browser-waiting-bar')", 'the unanswered approval is visible again');
  window.setContentSize(...size);
  await until("innerWidth > 760", 'the full workspace');
  await js("document.getElementById('cancel').click()");
  await until(idle, 'the denied run ends');

  // Browser controls without loading any pages or opening a real profile.
  await js("document.getElementById('browser-toggle').click()");
  await until("!!document.getElementById('browser-panel')", 'the Browser panel');
  await check('browser panel', { required: ['#panel-files', '#browser-address', '#browser-library-toggle'] });
  await checkBrowserBookmarks();
  await js("document.getElementById('browser-profile').click()");
  await until("!!document.getElementById('browser-more')", 'profile options');
  await check('browser sign-ins', { required: ['#browser-more .outline-button', '#browser-more .danger-button'] });
  await js("document.getElementById('browser-profile').click()");
  await js(`(async () => {
    const { activeChatId: chatId } = await window.orion.chats.list();
    const tabs = Array.from({ length: 16 }, (_, i) => ({
      id: 't' + (i + 1), title: 'Order ' + i, url: 'https://store.example.invalid/' + i, byAgent: i < 8,
    }));
    tabs[0].zoom = 125;
    tabs[7].handoff = { reason: 'Check the order.', waiting: true };
    window.a11yDemo.deliver({ type: 'browser-state', view: { chatId, tabs, activeTabId: 't1' } });
  })()`);
  await until("!!document.getElementById('browser-attention')", 'the offscreen tab requests help');
  await check('browser waiting tab', { required: ['#browser-attention', '#browser-more-tabs', '#browser-library-toggle'] });
  await checkAddressSuggestions();
  await js("window.a11yDemo.deliver({type:'browser-state', view:{tabs:[]}})");
  await js("document.getElementById('browser-toggle').click()");
  await until("!document.getElementById('browser-panel')", 'the Browser panel closes');

  // Administrator settings come from the host.
  await js(`window.a11yDemo.policy = { managed: true, disabledTools: ['run_shell'], requireApproval: ['run_remote'],
      disableCustomTools: true, disableScheduledRuns: true };
    window.a11yDemo.deliver({ type: 'schedule-changed' })`);
  await until("!!document.querySelector('.managed-notice summary')", 'the administrator policy');
  await js("document.querySelector('.managed-notice summary').click()");
  await check('Managed by your organization', { from: 'settings', required: ['.managed-notice summary'] });
  await js("window.a11yDemo.policy = null; window.a11yDemo.deliver({ type: 'schedule-changed' })");
  await until("!document.querySelector('.managed-notice')", 'the managed policy sample closes');

  await checkBotProfiles();
  // Only app-wide destinations belong in the sidebar's navigation.
  const places = await js("[...document.querySelectorAll('#places > .place-row, .sidebar-foot .place-row')].map(row => row.id)");
  if (places.join() !== 'nav-review,nav-usage,nav-help,settings') failures.push(`Unexpected sidebar: ${places.join()}`);
  for (const id of places) {
    await js(`document.getElementById(${JSON.stringify(id)}).click()`);
    const place = id.replace(/^nav-/, '');
    await until(`document.querySelector('.place')?.dataset.place === '${place}'`, `${id} opens`);
    if (id !== 'settings') {
      await check(place);
      if (id === 'nav-usage') await checkUsageKeys();
      continue;
    }
    const tabs = await js("[...document.querySelectorAll('.settings-tabs [role=tab]')].map(tab => tab.value)");
    if (tabs.join() !== 'general,models,connections,updates,system,permissions,behavior,model-details,web,subagents') {
      failures.push(`Unexpected Settings sections: ${tabs.join()}`);
    }
    for (const tab of tabs) {
      if (tab === 'behavior') {
        await js("document.querySelector('.settings-tabs summary').focus()");
        await press(' ', 32);
        await until("document.querySelector('.settings-tabs details').open", 'Space expands advanced settings');
      }
      if (tab === 'permissions') await checkRulesRetry();
      else await click(`#settings-tab-${tab}`);
      await until(`document.getElementById('settings-tab-${tab}')?.getAttribute('aria-selected') === 'true'`, `${tab} opens`);
      await check(`settings: ${tab}`);
      if (tab === 'general') {
        await checkForcedColors('.setting-toggle input');
        await checkThemeChanges();
      }
      if (tab === 'behavior') await checkSaving();
      if (tab === 'models') await checkProviderEdit();
      if (tab === 'connections') await checkSignedInAccounts();
      if (tab === 'system') await checkTransfer();
      if (tab === 'model-details') await checkTextEdits();
      if (tab === 'updates') await checkForcedColors('.channel-option input');
    }
  }

  await checkReleaseGuide();
  await checkSettingsSearch();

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
  const calls = 'window.a11yDemo.calls';
  await js("window.a11yDemo.holdRequests('provider')");
  try {
    await selectOption('first-run-service', 'ollama');
    await until(`${calls}.length === 1 && !${calls}.last.model`, 'setup lists the local models automatically');
    await js(`${calls}[0]({ message: 'Available', models: ['sample-model'] })`);
    await until("!!document.querySelector('select#first-run-model option[value=sample-model]')", 'setup offers the provider’s model');
    await check('first run: choose model', { required: ['select#first-run-model'] });
    await selectOption('first-run-model', 'sample-model');
    await until(`${calls}.length === 2 && ${calls}.last.model === 'sample-model'`, 'setup checks the chosen model');
    await js(`${calls}[1]({ message: 'Available', reachable: true })`);
    await until("!document.getElementById('first-run-continue').disabled", 'the model is ready');
    await click('#first-run-continue');
    await until("document.querySelector('.first-run')?.dataset.screen === 'ready'", 'the last screen');
    await check('first run: ready', { required: ['#first-run-finish'] });
  } finally { await js(`${calls}.restore()`); }
}

runDemo(async view => {
  window = view;
  try { await run(); } catch (error) { failures.push(`the check stopped: ${error.stack ?? error.message}`); }
  if (notes.length) console.log(`\nNoted (moderate or minor, not failing): ${notes.length}\n  ${[...new Set(notes)].join('\n  ')}`);
  if (failures.length) throw new Error(`Accessibility check failed: ${failures.length}\n  ${[...new Set(failures)].join('\n  ')}`);
  console.log(`\nAccessibility check passed: ${screens} screens, no serious or critical issue.`);
});
