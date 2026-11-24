// Run with npm run test:desktop. Uses the actual desktop entrypoint, isolated
// configuration and a local fake provider; never touches the user's credentials.
import { app, BrowserWindow } from 'electron';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';

async function runSmoke() {
const fixture = mkdtempSync(join(os.tmpdir(), 'edith-desktop-smoke-'));
const originalHome = os.homedir;
os.homedir = () => fixture;
syncBuiltinESMExports();
app.setPath('userData', join(fixture, 'electron'));
const server = createServer((request, response) => {
  let body = '';
  request.on('data', chunk => { body += chunk; });
  request.on('end', () => {
    if (request.url.endsWith('/models')) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: 'fixture' }] }));
      return;
    }
    if (body.includes('Wait for cancellation')) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(': waiting\n\n');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '## Ready\n\nA **clean** reply.\n\n- First item\n- Second item\n\n```js\nconst ready = true;\n```\n\n<img src=x onerror=alert(1)>' } }] })}\n\n`);
    response.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
mkdirSync(join(fixture, '.edith'));
const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
if (!process.argv.includes('--setup')) {
  writeFileSync(join(fixture, '.edith/config'), `API_URL=${endpoint}\nAPI_KEY=smoke-fixture\nMODEL=fixture\nTOOL_MODE=native\nRECOVERY_ENABLED=0\n`);
}
// Fixture memory and schedule so the pages have something to show.
mkdirSync(join(fixture, '.edith/memory'), { recursive: true });
writeFileSync(join(fixture, '.edith/memory/prefers-short-replies.md'),
  '---\nname: prefers-short-replies\ndescription: Prefers short, direct replies\ntype: preference\nupdated: 2026-09-20T10:00:00.000Z\n---\n\nKeep answers under ten lines unless asked for detail.\n');
writeFileSync(join(fixture, '.edith/schedule.json'), JSON.stringify({ jobs: [{
  id: 'fixture1', name: 'Morning inbox summary', schedule: '0 8 * * 1-5', prompt: 'Summarize unread email.', workspace: fixture,
  allow_computer: false, enabled: true, created_at: '2026-09-20T10:00:00.000Z', next_run_at: '2099-01-01T08:00:00.000Z',
  last_run_at: null, last_status: null, runs: 0 }] }));
// These are fixture settings, never inherited live credentials.
for (const key of ['API_URL', 'API_KEY', 'MODEL']) delete process.env[key];
const timeout = setTimeout(() => { console.error('Desktop smoke test timed out'); app.exit(1); }, 45000);
let result = 1;
try {
  await import('../src/desktop/main.js');
  await app.whenReady();
  for (let i = 0; !BrowserWindow.getAllWindows().length && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 25));
  const window = BrowserWindow.getAllWindows()[0];
  if (window.webContents.isLoading()) await new Promise(resolve => window.webContents.once('did-finish-load', resolve));
  const errors = [];
  window.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message); });
  const js = code => window.webContents.executeJavaScript(code);
  const fill = (selector, value) => js(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    const setter = Object.getOwnPropertyDescriptor(field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value').set;
    setter.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  async function until(code) {
    for (let i = 0; i < 200; i++) { if (await js(code)) return; await new Promise(resolve => setTimeout(resolve, 25)); }
    throw new Error(`Timed out: ${code}`);
  }
  const shot = async name => {
    const directory = process.env.EDITH_DESKTOP_SCREENSHOT_DIR ||
      (process.argv.includes('--screenshots') ? join(os.tmpdir(), 'edith-desktop-review') : null);
    if (directory) { mkdirSync(directory, { recursive: true }); writeFileSync(join(directory, name + '.png'), (await window.webContents.capturePage()).toPNG()); }
  };
  if (process.argv.includes('--setup')) {
    await until("document.getElementById('prompt')?.open === true");
    await js("document.getElementById('dismiss').click()");
    await until("document.getElementById('status').textContent.includes('Setup incomplete')");
    await js("document.getElementById('settings').click()");
    // First run: adding the first provider also starts the agent.
    await until("!!document.querySelector('#settings-providers form.editor')");
    await fill('#settings-providers input[type="url"]', endpoint);
    await fill('#settings-providers input[type="password"]', 'smoke-fixture');
    await fill('#provider-model', 'fixture');
    await js("document.querySelector('#settings-providers form.editor').requestSubmit()");
  }
  await until("document.getElementById('status')?.textContent === ''");
  await js("document.getElementById('new-chat').click()");
  assert.equal(await js('typeof window.require'), 'undefined');
  assert.equal(await js('typeof window.process'), 'undefined');
  await shot('empty');
  await fill('#input', '/sa');
  assert.ok(await js("document.querySelectorAll('#suggestions button').length >= 1"));
  await js("document.getElementById('input').dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true}))");
  assert.match(await js("document.getElementById('input').value"), /^\/save /);
  await fill('#input', 'Hello');
  await js("document.getElementById('input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))");
  await until("document.querySelector('#messages strong')?.textContent === 'clean' && document.getElementById('status').textContent === ''");
  assert.equal(await js("document.querySelectorAll('#messages img, #messages script').length"), 0);
  assert.equal(await js("document.querySelectorAll('#messages li').length"), 2);
  assert.equal(await js("document.getElementById('activity').hidden"), true);
  await shot('conversation');
  // The chat model picker lists the provider's models and marks the current one.
  await js("document.querySelector('.model-picker .model-trigger').click()");
  await until("document.querySelector('.model-option[aria-selected=true]')?.textContent.includes('fixture')");
  await shot('model-picker');
  await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
  await until("!document.querySelector('.model-menu')");
  await js("document.getElementById('save-conversation').click()");
  const manualRows = "[...document.querySelectorAll('.session-row')].filter(row => !row.textContent.includes('Recovery'))";
  await until(`${manualRows}.length === 1`);
  await fill('.session-search input', 'Hello');
  assert.equal(await js(`${manualRows}.length`), 1);
  await fill('.session-search input', 'No matching session');
  assert.equal(await js("document.querySelectorAll('.session-row').length"), 0);
  await fill('.session-search input', '');
  await js(`${manualRows}[0].querySelector('.session-open').click()`);
  await until("document.getElementById('messages').textContent.includes('Hello') && document.getElementById('messages').textContent.includes('Resumed')");
  await js(`${manualRows}[0].querySelector('.session-delete').click()`);
  await until("!!document.querySelector('.delete-confirm')");
  await js("document.querySelector('.delete-confirm button:last-child').click()");
  await until(`${manualRows}.length === 0`);
  await fill('#input', 'Wait for cancellation'); await js("document.getElementById('composer').requestSubmit()");
  await until("!document.getElementById('stop').hidden");
  await until("document.getElementById('input')?.getAttribute('aria-label') === 'Update running task'");
  await fill('#input', 'Change destination while running');
  await js("document.getElementById('input').form.requestSubmit()");
  await until("document.querySelector('#messages')?.textContent.includes('update received')");
  await js("document.getElementById('stop').click()");
  await until("document.getElementById('stop').hidden && document.getElementById('status').textContent === ''");
  // Concurrent chats: a second chat answers while the first keeps working.
  assert.match(await js("window.edith.chats.submit('chat-zzzz', 'x').then(() => 'accepted', error => error.message)"), /Invalid chat/);
  assert.match(await js("window.edith.chats.submit('chat-000000000000', 'x').then(() => 'accepted', error => error.message)"), /closed/);
  const firstChat = await js('window.edith.chats.shown()');
  await fill('#input', 'Wait for cancellation'); await js("document.getElementById('composer').requestSubmit()");
  await until("!document.getElementById('stop').hidden");
  await js("document.getElementById('new-chat').click()");
  await until(`window.edith.chats.shown() !== ${JSON.stringify(firstChat)} && document.getElementById('stop').hidden`);
  await until("document.querySelectorAll('.chat-row').length >= 2");
  await fill('#input', 'Hello from the second chat');
  await js("document.getElementById('input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))");
  await until("document.querySelector('#messages strong')?.textContent === 'clean' && document.getElementById('status').textContent === ''");
  const statusOf = id => js(`window.edith.chats.list().then(view => view.chats.find(chat => chat.id === ${JSON.stringify(id)})?.status)`);
  assert.equal(await statusOf(firstChat), 'working');
  assert.match(await js("window.edith.useModel('fixture', 'fixture').then(() => 'changed', error => error.message)"), /every chat/);
  await shot('two-chats');
  await js(`[...document.querySelectorAll('.chat-row')].find(row => row.classList.contains('selected') === false && row.querySelector('.chat-status.chat-working')).querySelector('.chat-open').click()`);
  await until(`window.edith.chats.shown() === ${JSON.stringify(firstChat)} && !document.getElementById('stop').hidden`);
  assert.equal(await js("document.getElementById('messages').textContent.includes('Hello from the second chat')"), false);
  await js("document.getElementById('stop').click()");
  await until("document.getElementById('stop').hidden && document.getElementById('status').textContent === ''");
  await until(`window.edith.chats.list().then(view => view.working === 0)`);
  const secondChat = await js(`window.edith.chats.list().then(view => view.chats.find(chat => chat.id !== ${JSON.stringify(firstChat)}).id)`);
  await js(`window.edith.chats.close(${JSON.stringify(secondChat)})`);
  await until(`window.edith.chats.list().then(view => !view.chats.some(chat => chat.id === ${JSON.stringify(secondChat)}))`);
  await js("document.getElementById('settings').click()");
  await until("!!document.getElementById('settings-form') && !!document.querySelector('#settings-providers')");
  assert.equal(await js("document.querySelectorAll('.provider-row').length"), 1);
  assert.equal(await js("window.edith.getSettings().then(value => JSON.stringify(value).includes('smoke-fixture'))"), false);
  assert.equal(await js("window.edith.providers().then(value => JSON.stringify(value).includes('smoke-fixture'))"), false);
  await shot('settings');
  await js("document.getElementById('nav-chat').click()");
  await until("!!document.getElementById('conversation')");
  await js("document.getElementById('new-chat').click()");
  await until("document.querySelectorAll('#messages .message').length === 0");
  await until("document.querySelector('.brief')?.textContent.includes('Morning inbox summary')");
  await shot('welcome');
  // Every section is reachable and renders its data.
  await js("document.getElementById('nav-memory').click()");
  await until("document.querySelector('main[aria-label=Memory] .row-title')?.textContent.includes('Prefers short')");
  await js("document.querySelector('main[aria-label=Memory] .row-head').click()");
  await shot('memory');
  await js("document.getElementById('nav-schedule').click()");
  await until("document.querySelector('main[aria-label=Schedule] .row-sub')?.textContent === 'Weekdays at 8:00 AM' || document.querySelector('main[aria-label=Schedule] .row-sub')?.textContent.startsWith('Weekdays at')");
  await js("[...document.querySelectorAll('.page-actions button')].at(-1).click()");
  await until("!!document.querySelector('.editor')");
  await shot('schedule');
  await js("document.getElementById('nav-skills').click()");
  await until("document.querySelectorAll('main[aria-label=Skills] .row').length >= 6");
  await shot('skills');
  await js("document.getElementById('settings').click()");
  await until("!!document.querySelector('#settings-permissions')");
  await js("document.getElementById('activity-toggle').click()");
  await until("!document.getElementById('activity').hidden && !!document.querySelector('.usage-table')");
  await shot('activity');
  await js("document.getElementById('activity-toggle').click()");
  await js("document.getElementById('nav-chat').click()");
  window.setSize(520, 650);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await js('document.documentElement.scrollWidth <= innerWidth'), true);
  assert.equal(await js("document.getElementById('composer').getBoundingClientRect().bottom < innerHeight"), true);
  await shot('narrow');
  assert.deepEqual(errors, []);
  console.log('Desktop smoke passed: streaming, cancellation, isolated IPC, safe Markdown, sessions, settings, providers, model picker, connections, commands, responsive composer.');
  result = 0;
} catch (error) { console.error(error); }
finally {
  clearTimeout(timeout); server.closeAllConnections(); server.close();
  os.homedir = originalHome; syncBuiltinESMExports();
  try { rmSync(fixture, { recursive: true, force: true }); }
  catch { /* Windows may retain Electron profile locks until process exit. */ }
  app.exit(result);
}

}
runSmoke().catch(error => { console.error(error); app.exit(1); });
