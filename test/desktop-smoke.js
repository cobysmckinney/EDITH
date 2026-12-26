// Run with npm run test:desktop. Uses the actual desktop entrypoint, isolated
// configuration and a local fake provider; never touches the user's credentials.
// --setup starts without configuration and goes through first-run setup.
// --review exercises the cross-bot list, run receipts, Undo and schedule preview.
// --artifacts runs just the focused Files panel checks after setup.
// Screenshots: set ORION_TEST_SCREENSHOT_DIR, or pass --screenshots.
// Focus: checks use the page's own focus (document.activeElement), so the
// run passes with another window in front, such as another session's smoke
// test. --os-focus (CI) also checks what needs the operating system's focus:
// the system clipboard and typing into a page. --window-in-front puts a
// window of its own in front of the app's, to check that the run passes so.
import { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, nativeTheme, webContents } from 'electron';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { removeTreeSync } from '../src/core/remove-tree.js';
import { desktopFixtureFolder, useDesktopFixture } from '../scripts/desktop-fixture.js';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';

const REPLY = '## Ready\n\nA **clean** reply with [the docs](https://example.com/docs) and [bad](javascript:alert(1)).\n\n- First item\n- Second item\n\n' +
  '| Name | Count |\n| --- | ---: |\n| alpha | 1 |\n| beta | 2 |\n\n```js\nconst ready = true;\n```\n\n<img src=x onerror=alert(1)>';
// Flagged by the command-safety filter (recursive delete); the smoke test
// always denies it, and the folder does not exist anyway.
const RISKY_COMMAND = 'Remove-Item -Recurse -Force .\\edith-smoke-nonexistent';

// Prints a line every 700 ms so the running step shows live output; the
// markup must stay text.
const STREAM_COMMAND = process.platform === 'win32'
  ? "1..6 | ForEach-Object { \"live line $_ <b>bold</b>\"; Start-Sleep -Milliseconds 700 }"
  : "for i in 1 2 3 4 5 6; do echo \"live line $i <b>bold</b>\"; sleep 0.7; done";

// A small site for Orion's browser: a form whose Save shows what was entered.
const SITE_FORM = `<!doctype html><html><head><title>Smoke portal</title></head><body>
<h1>Supplier portal</h1><p>Three open orders.</p>
<form onsubmit="event.preventDefault();document.getElementById('out').textContent='Saved: '+document.getElementById('name').value">
<label for="name">Full name</label> <input id="name" value="Old name">
<button type="submit">Save</button></form>
<button id="del" onclick="document.getElementById('out').textContent = confirm('Delete order 1042?') ? 'Deleted' : 'Kept'">Delete order</button>
<p id="out"></p><a href="/site/orders">Orders</a>
<script>window.typedTrusted = null; document.getElementById('name').addEventListener('input', event => { window.typedTrusted = event.isTrusted; });</script>
</body></html>`;
const SITE_ORDERS = '<!doctype html><title>Orders</title><h1>Orders</h1><p>Order 1042 is open.</p>';
// A page that asks for what would open a window of the system's: a new tab,
// a file chooser, printing, a color chooser.
const SITE_WINDOWS = `<!doctype html><html><head><title>Smoke windows</title></head><body>
<a href="/site/first" target="_blank" style="position:absolute;left:10px;top:10px;width:160px;height:30px">Open order</a>
<input id="file" type="file" style="position:absolute;left:10px;top:60px;width:240px;height:30px">
<button style="position:absolute;left:10px;top:110px;width:160px;height:30px" onclick="window.print(); document.getElementById('out').textContent = 'Printed'">Print</button>
<p id="out" style="position:absolute;top:160px"></p>
<input id="color" type="color" style="position:absolute;left:10px;top:200px;width:100px;height:30px">
<script>document.getElementById('file').addEventListener('change', event => { document.getElementById('out').textContent = 'Chose ' + event.target.files[0].name; });</script>
</body></html>`;
// The first page of a tab that a page opened says what its first script found.
const SITE_FIRST = `<!doctype html><title>First</title><script>document.title = 'First page: print '
  + (String(window.print).includes('[native code]') ? 'native' : 'replaced') + ', file picker ' + typeof window.showOpenFilePicker;</script>`;
// A form Orion fills in one call; Save shows what arrived.
const SITE_FILL = `<!doctype html><html><head><title>Smoke profile</title></head><body><main><form id="f">
<label for="n">Full name</label> <input id="n" value="Old name">
<label for="p">Password</label> <input id="p" type="password">
<label for="c">Country</label> <select id="c"><option value="">Choose</option><option value="ca">Canada</option><option value="fr">France</option></select>
<label><input id="s" type="checkbox"> Subscribe</label>
<button type="submit">Save</button></form><p id="out"></p></main>
<script>let trusted = null; n.addEventListener('input', event => { trusted = event.isTrusted; });
f.addEventListener('submit', event => { event.preventDefault(); out.textContent = 'Saved ' + n.value + ', ' + p.value.length + ' characters, ' + c.value + ', ' + (s.checked ? 'subscribed' : 'not subscribed') + ', ' + (trusted ? 'trusted' : 'untrusted'); });</script>
</body></html>`;
// A table of invoices whose links are downloads, one of them slow.
const SITE_INVOICES = `<!doctype html><title>Smoke invoices</title><h1>Invoices</h1><table aria-label="Invoices">
<tr><th>Invoice</th><th>File</th></tr><tr><td>INV-1</td><td><a href="/site/report.csv">report.csv</a></td></tr>
<tr><td>INV-2</td><td><a href="/site/slow.bin">slow.bin</a></td></tr></table>`;
// A checkout whose card form is another site's frame (localhost inside
// 127.0.0.1), with a shipping list the page draws itself, a menu that opens
// on hover, and a Pay that takes a moment.
const siteCheckout = cardOrigin => `<!doctype html><html><head><title>Smoke checkout</title><style>#m{display:none} nav:hover #m{display:block}</style></head><body>
<nav><a href="#">Account</a><ul id="m"><li><a href="/site/orders">Order history</a></li></ul></nav>
<label for="who">Name on order</label> <input id="who">
<p>Shipping: <button id="ship" aria-haspopup="listbox" aria-expanded="false">Choose</button></p>
<iframe title="Card details" src="${cardOrigin}/site/card" style="width:420px;height:120px"></iframe>
<button id="pay">Pay</button><p id="out"></p>
<script>const ship = document.getElementById('ship'), out = document.getElementById('out');
ship.onclick = () => { ship.setAttribute('aria-expanded', 'true'); setTimeout(() => { const list = document.createElement('ul'); list.setAttribute('role', 'listbox');
  for (const name of ['Standard', 'Express']) { const item = document.createElement('li'); item.setAttribute('role', 'option'); item.textContent = name;
    item.onclick = () => { ship.textContent = name; ship.setAttribute('aria-expanded', 'false'); list.remove(); }; list.append(item); }
  document.body.append(list); }, 200); };
document.getElementById('pay').onclick = () => { out.textContent = 'Loading…'; setTimeout(() => { out.textContent = 'Paid by ' + document.getElementById('who').value; }, 600); };</script>
</body></html>`;
const SITE_CARD = `<!doctype html><title>Card</title><label for="c">Card number</label> <input id="c">
<button onclick="document.getElementById('r').textContent = 'Card ends ' + document.getElementById('c').value.slice(-4)">Check card</button><p id="r"></p>`;
const SITE_PAGES = { '/site/orders': SITE_ORDERS, '/site/card': SITE_CARD, '/site/windows': SITE_WINDOWS, '/site/first': SITE_FIRST, '/site/fill': SITE_FILL, '/site/invoices': SITE_INVOICES };
// Files the invoice page's links download; slow.bin ends when the test
// calls finishSlowDownload().
let finishSlowDownload = () => {};
function siteDownload(request, response) {
  const name = request.url === '/site/report.csv' ? 'report.csv' : 'slow.bin';
  response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${name}"` });
  if (name === 'report.csv') { response.end('Invoice,Amount\n1,10\n'); return; }
  response.write('first part ');
  finishSlowDownload = () => response.end('last part');
}

const toolCall = (response, id, name, args) => sse(response,
  { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] },
  { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
const say = (response, text) => sse(response, { choices: [{ index: 0, delta: { content: text } }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });

// The model's side of the browser checks: each step follows the result of
// the one before (the tab id from open, a ref from the snapshot).
let screenshotSeen = false;
// A tab of the user's that the scheduled run must not see.
let smokeOtherTab = 't1';
// The tab the user takes over while Orion reads it ("Pause check", #848).
let smokePauseTab = 't1';
// The file the "Write the summary file" reply creates: an absolute path.
let summaryPath = '';
function browserScript(messages, response, site) {
  const users = messages.filter(message => message.role === 'user').map(message => JSON.stringify(message.content ?? ''));
  const results = new Map(messages.filter(message => message.role === 'tool').map(message => [message.tool_call_id, String(message.content ?? '')]));
  const tabOf = id => /"tab":\s*"(t\d+)"/.exec(results.get(id) ?? '')?.[1];
  const refOf = (id, label) => new RegExp(`\\[(e\\d+)\\] ${label}`).exec(results.get(id) ?? '')?.[1];
  // The newest request this script answers (Orion adds messages of its own after it).
  const lastUser = users.findLast(text => /Hand the browser to me|Portal run check|Pause check|Use the browser/.test(text)) ?? '';
  // A read in a tab the user has taken over: it waits for the hand-back
  // (#848). The note handed back while the chat was idle came with the message.
  if (lastUser.includes('Pause check')) {
    if (!results.has('call_pause_read')) return toolCall(response, 'call_pause_read', 'browser', { operation: 'read', tab: smokePauseTab });
    const read = results.get('call_pause_read');
    return say(response, `Pause check: first note sent: ${lastUser.includes('Use the blue folder')}; second note in result: ${/"note":\s*"Second note"/.test(read)}.`);
  }
  // Orion hands a tab to the user for a sign-in and waits for it back.
  if (lastUser.includes('Hand the browser to me')) {
    if (!results.has('call_ho_open')) return toolCall(response, 'call_ho_open', 'browser', { operation: 'open', url: `${site}/site/login` });
    if (!results.has('call_ho_show')) return toolCall(response, 'call_ho_show', 'browser', { operation: 'show', tab: tabOf('call_ho_open'), reason: 'Sign in to the smoke portal', wait: true });
    const back = results.get('call_ho_show');
    return say(response, `Handed back: ${/"handed_back":\s*true/.test(back)}; navigated: ${/"navigated":\s*true/.test(back)}; now ${/"url":\s*"([^"]+)"/.exec(back)?.[1]}.`);
  }
  // A scheduled run in the desktop's browser: the user's sign-in, its own tab only.
  if (lastUser.includes('Portal run check')) {
    if (!results.has('call_run_open')) return toolCall(response, 'call_run_open', 'browser', { operation: 'open', url: `${site}/site/account` });
    const own = tabOf('call_run_open');
    if (!results.has('call_run_tabs')) return toolCall(response, 'call_run_tabs', 'browser', { operation: 'tabs' });
    if (!results.has('call_run_other')) return toolCall(response, 'call_run_other', 'browser', { operation: 'read', tab: smokeOtherTab });
    if (!results.has('call_run_read')) return toolCall(response, 'call_run_read', 'browser', { operation: 'read', tab: own });
    if (!results.has('call_run_show')) return toolCall(response, 'call_run_show', 'browser', { operation: 'show', tab: own, reason: 'Sign in', wait: true });
    const account = /Signed in as (\w+)/.exec(results.get('call_run_read'))?.[0] ?? 'not signed in';
    const listed = (results.get('call_run_tabs').match(/"tab":/g) ?? []).length;
    const other = /There is no tab/.test(results.get('call_run_other')) ? 'hidden' : 'visible';
    const show = /not_executed/.test(results.get('call_run_show')) && /unattended run/.test(results.get('call_run_show')) ? 'refused' : 'shown';
    return say(response, `Run report: ${account}; tabs ${listed}; other tab ${other}; show ${show}.`);
  }
  if (users.some(text => text.includes('Use the browser while it is closed'))) {
    if (!results.has('call_bh_open')) return toolCall(response, 'call_bh_open', 'browser', { operation: 'open', url: `${site}/site/orders` });
    if (!results.has('call_bh_read')) return toolCall(response, 'call_bh_read', 'browser', { operation: 'read', tab: tabOf('call_bh_open') });
    const seen = /Order 1042 is open/.test(results.get('call_bh_read')) ? 'Order 1042 is open' : 'nothing';
    return say(response, `Read in the closed browser: ${seen}.`);
  }
  if (!users.some(text => text.includes('Use the browser'))) return false;
  if (!results.has('call_bv_bad')) return toolCall(response, 'call_bv_bad', 'browser', { operation: 'click', tab: 't1' });
  if (!results.has('call_bv_open')) return toolCall(response, 'call_bv_open', 'browser', { operation: 'open', url: `${site}/site/form` });
  const tab = tabOf('call_bv_open');
  if (!results.has('call_bv_snap')) return toolCall(response, 'call_bv_snap', 'browser', { operation: 'snapshot', tab });
  if (!results.has('call_bv_type')) return toolCall(response, 'call_bv_type', 'browser', { operation: 'type', tab, ref: refOf('call_bv_snap', 'textbox'), text: 'Ada Lovelace', replace: true });
  if (!results.has('call_bv_click')) return toolCall(response, 'call_bv_click', 'browser', { operation: 'click', tab, ref: refOf('call_bv_snap', 'button') });
  if (!results.has('call_bv_shot')) return toolCall(response, 'call_bv_shot', 'browser', { operation: 'screenshot', tab });
  const hasImage = messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'));
  if (!results.has('call_bv_read')) {
    // The screenshot arrives as an image with the request right after it.
    screenshotSeen = hasImage;
    return toolCall(response, 'call_bv_read', 'browser', { operation: 'read', tab });
  }
  if (!results.has('call_bv_mark')) return toolCall(response, 'call_bv_mark', 'browser', { operation: 'bookmark', url: `${site}/site/orders`, title: 'Open orders', note: 'Check order 1042' });
  const saved = /Saved: Ada Lovelace/.test(results.get('call_bv_read')) ? 'Saved: Ada Lovelace' : 'nothing saved';
  // The image is sent once: it is not in the conversation afterwards.
  return say(response, `Browser result: ${saved}, ${screenshotSeen ? 'with' : 'without'} a screenshot${hasImage ? ' kept in the conversation' : ''}.`);
}

const sse = (response, ...chunks) => {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const chunk of chunks.slice(0, -1)) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  response.end(`data: ${JSON.stringify(chunks.at(-1))}\n\ndata: [DONE]\n\n`);
};

// The model's side of the artifact checks: one document of each kind, after
// a request the host refuses, then a revision of the page.
const ARTIFACT_PAGE = version => `<!doctype html><html><head><meta charset="utf-8"><title>Smoke page</title>
<style>body{font-family:sans-serif;padding:24px} h1{color:#0f766e}</style></head><body><h1 id="title">Supplier summary v${version}</h1>
<p id="out">pending</p><a id="link" href="https://example.com/suppliers?from=artifact">Supplier list</a>
<script src="https://cdn.example.com/chart.js"></script>
<script>window.checks = { bridge: typeof window.orion, require: typeof require };
fetch('https://example.com/').then(() => { window.checks.fetch = 'loaded'; }, () => { window.checks.fetch = 'blocked'; });
document.getElementById('out').textContent = 'script ran';</script></body></html>`;
// Where the workbook of the artifact checks is saved (inside the fixture).
let workbookPath = '';
const previewClaims = new Map();
const ARTIFACT_CALLS = [
  ['call_art_bad', { type: 'pptx', title: 'Broken deck', slides: [{ title: 'Chart', chart: { categories: ['a'], series: [{ name: 's', values: [1, 2] }] } }] }],
  ['call_art_html', { type: 'html', title: 'Supplier summary', html: ARTIFACT_PAGE(1) }],
  // A workbook is write_document's; saving one shows it as an artifact too.
  ['call_art_xlsx', () => ({ path: workbookPath, sheets: [{ name: 'Spend', header: true, rows: [['Supplier', 'Q1', 'Q2'], ['Northwind', 1200, 1500], ['Fabrikam', 800, 760.5]] },
    { name: 'Notes', rows: [['<b>not markup</b>', true]] }] }), 'write_document'],
  ['call_art_pptx', { type: 'pptx', title: 'Supplier review', slides: [{ title: 'Supplier review', subtitle: 'Smoke test' },
    { title: 'Highlights', bullets: ['Spend is up 13%', '- Northwind leads', '<img src=x onerror=alert(1)>'], notes: 'Mention Fabrikam.' },
    { title: 'Spend by supplier', chart: { type: 'bar', categories: ['Northwind', 'Fabrikam'], series: [{ name: 'Q1', values: [1200, 800] }, { name: 'Q2', values: [1500, 760] }] } }] }],
  ['call_art_pdf', { type: 'pdf', title: 'Supplier report', page: { size: 'A4' }, html: '<!doctype html><html><body><h1>Supplier report</h1><p>Two suppliers.</p><div style="page-break-before:always"><h1>Appendix</h1></div></body></html>' }],
];
function artifactScript(messages, response) {
  const users = messages.filter(message => message.role === 'user').map(message => JSON.stringify(message.content ?? ''));
  const results = new Map(messages.filter(message => message.role === 'tool').map(message => [message.tool_call_id, String(message.content ?? '')]));
  if (users.some(text => text.includes('Ask before making it'))) {
    if (!results.has('call_art_ask')) return toolCall(response, 'call_art_ask', 'create_artifact', { type: 'html', title: 'Approval check', html: '<p>content-not-shown-in-approval</p>' });
    return say(response, 'Approved and made.');
  }
  if (users.some(text => text.includes('Revise the page'))) {
    if (!results.has('call_art_revise')) {
      const path = JSON.parse(results.get('call_art_html')).path;
      return toolCall(response, 'call_art_revise', 'create_artifact', { type: 'html', title: 'Supplier summary', path, overwrite: true, html: ARTIFACT_PAGE(2) });
    }
    return say(response, `Revised: ${JSON.parse(results.get('call_art_revise')).action}.`);
  }
  if (!users.some(text => text.includes('Make the artifacts'))) return false;
  for (const [id, args, tool = 'create_artifact'] of ARTIFACT_CALLS) if (!results.has(id)) return toolCall(response, id, tool, typeof args === 'function' ? args() : args);
  const refused = /not_executed|Nothing was created/.test(results.get('call_art_bad')) ? 'one refused' : 'none refused';
  const pages = JSON.parse(results.get('call_art_pdf')).pages;
  for (const [id] of ARTIFACT_CALLS.slice(1)) {
    const { preview_status, shown_to_user } = JSON.parse(results.get(id));
    previewClaims.set(id, { status: preview_status, shown: shown_to_user });
  }
  const warned = /not_loaded/.test(results.get('call_art_html')) ? 'offline warning given' : 'no warning';
  return say(response, `Made the documents: ${refused}, PDF of ${pages} pages, ${warned}.`);
}

function fakeProvider(request, response, body) {
  if (request.url.startsWith('/site/login') || request.url.startsWith('/site/account')) {
    const signIn = new URL(request.url, 'http://smoke').searchParams.get('user');
    const user = request.url.startsWith('/site/login') ? signIn : /smoke_user=(\w+)/.exec(request.headers.cookie ?? '')?.[1];
    response.writeHead(200, { 'Content-Type': 'text/html', ...(signIn ? { 'Set-Cookie': `smoke_user=${signIn}; Path=/` } : {}) });
    response.end(`<!doctype html><title>Smoke account</title><p>${user ? `Signed in as ${user}` : 'Please sign in'}</p>`);
    return;
  }
  if (request.url === '/site/report.csv' || request.url === '/site/slow.bin') { siteDownload(request, response); return; }
  if (request.url === '/site/checkout') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(siteCheckout(`http://localhost:${request.headers.host.split(':').pop()}`));
    return;
  }
  if (request.url.startsWith('/site/')) {
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end(SITE_PAGES[request.url.split('?')[0]] ?? SITE_FORM);
    return;
  }
  if (request.url.endsWith('/models')) {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ data: [{ id: 'fixture' }] }));
    return;
  }
  const messages = (() => { try { return JSON.parse(body).messages ?? []; } catch { return []; } })();
  const lastUser = messages.findLast(message => message.role === 'user')?.content;
  const lastText = typeof lastUser === 'string' ? lastUser : JSON.stringify(lastUser ?? '');
  if (lastText.includes('Ask a review question')) {
    return messages.some(message => message.tool_call_id === 'call_review_question')
      ? say(response, 'Question closed.')
      : toolCall(response, 'call_review_question', 'ask_user', { question: 'Which day should I check?' });
  }
  if (lastText.includes('Check my inbox for the day ahead')) {
    return say(response, [
      '## Decide today', '- Review the [quote](https://example.org/quote). Checked 2026-12-01 08:05.',
      '## Meeting prep', '- Vendor call moved to 14:30. Read the [agenda](https://example.org/agenda). Checked 2026-12-01 08:06.',
      '## Waiting on others', '- Overdue [shipping promise](https://example.org/thread). Checked 2026-12-01 08:07.',
      '  Draft: Could you confirm the shipping date?',
      '## Could not check', '- The shared calendar was unavailable.',
    ].join('\n'));
  }
  const answeredTool = messages.some(message => message.role === 'tool' && message.tool_call_id === 'call_risky');
  if (body.includes('Review the price with @Price-watch-bot')) {
    const text = messages.map(message => message.content).join('\n');
    if (text.includes('ORION BOT BOARD\nYou are @Price-watch-bot.')) {
      return say(response, text.includes('when was it updated?') ? 'The quote was updated today.' : 'The <b>quoted</b> price is $4.');
    }
    if (text.includes('ORION BOT BOARD\nYou are @Orion.')) {
      return say(response, text.includes('price is $4') ? '@Price-watch-bot when was it updated?' : 'Missing the price.');
    }
    return say(response, text.includes('The quote was updated today.') ? 'The quote is current.' : 'Missing an update.');
  }
  // The provider form's connection check asks for one list_files call.
  if (lastText.includes('Check the Orion tool connection') && !messages.some(message => message.role === 'tool')) {
    sse(response,
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_probe', type: 'function', function: { name: 'list_files', arguments: JSON.stringify({ path: '.' }) } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    return;
  }
  if (browserScript(messages, response, `http://${request.headers.host}`) !== false) return;
  if (artifactScript(messages, response) !== false) return;
  // A reply that writes a file, listed under it with Show in folder (#215).
  // The path is absolute, inside the chat's folder (#342).
  if (lastText.includes('Update the shipping estimate') || messages.some(message => message.tool_call_id === 'call_estimate')) {
    if (!messages.some(message => message.role === 'tool' && message.tool_call_id === 'call_estimate')) {
      toolCall(response, 'call_estimate', 'edit_file', { path: summaryPath, old_str: 'Friday', new_str: 'Thursday' });
    } else if (messages.some(message => message.role === 'assistant' && message.content === 'Updated the shipping estimate.')) {
      say(response, 'I haven’t checked the saved file yet.');
    } else say(response, 'Updated the shipping estimate.');
    return;
  }
  if (lastText.includes('Write the summary file')) {
    if (!messages.some(message => message.role === 'tool' && message.tool_call_id === 'call_write')) {
      toolCall(response, 'call_write', 'edit_file', { path: summaryPath, old_str: '', new_str: '# Summary\n' });
    } else say(response, 'Saved **smoke-summary.md**.');
    return;
  }
  // Done by Orion (#748): the final reply marks the work finished, with
  // mark_done beside its text, when the chat is offered it.
  if (lastText.includes('Finish the smoke errand')) {
    const offered = (() => { try { return (JSON.parse(body).tools ?? []).some(tool => tool.function?.name === 'mark_done'); } catch { return false; } })();
    sse(response, { choices: [{ index: 0, delta: { content: 'The errand is finished.' } }] },
      ...(offered ? [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_done', type: 'function', function: { name: 'mark_done', arguments: '{}' } }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }] : [{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }]));
    return;
  }
  if (lastText.includes('Wait for cancellation') && !answeredTool) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write(': waiting\n\n');
    return;
  }
  if (lastText.includes('Run the risky command') && !answeredTool) {
    sse(response,
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_risky', type: 'function', function: { name: 'run_shell', arguments: JSON.stringify({ command: RISKY_COMMAND }) } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    return;
  }
  if (messages.some(message => message.role === 'user' && JSON.stringify(message.content ?? '').includes('Stream live output'))) {
    if (!messages.some(message => message.role === 'tool' && message.tool_call_id === 'call_stream')) {
      sse(response,
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_stream', type: 'function', function: { name: 'run_shell', arguments: JSON.stringify({ command: STREAM_COMMAND }) } }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    } else sse(response, { choices: [{ index: 0, delta: { content: 'Streaming finished.' } }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    return;
  }
  // Token counts feed the Usage page and the conversation's usage line.
  sse(response, { choices: [{ index: 0, delta: { content: answeredTool ? 'The command was not run.' : REPLY } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1200, completion_tokens: 300 } });
}

// Exercise selection through the real bridge and request builder without
// signing in, sending a token anywhere or changing the test user's mail.
async function withOutlookMailbox(check) {
  const { sharedGraphConnection } = await import('../src/graph/connection.js');
  const { cloudNamed } = await import('../src/graph/clouds.js');
  const { session } = sharedGraphConnection();
  const { status, accessToken } = session;
  const account = { username: 'work@example.org', tenant: 'test', cloud: 'Global', signed_in_at: new Date().toISOString() };
  const fetch = globalThis.fetch;
  const requests = [];
  try {
    session.status = () => ({ signedIn: true, persistent: true, account });
    session.accessToken = async () => ({ account, token: 'fixture', cloud: cloudNamed(), permissions: ['Mail.Read', 'User.Read'] });
    globalThis.fetch = async (url, options) => {
      const { pathname, hostname } = new URL(url);
      if (hostname !== 'graph.microsoft.com') return fetch(url, options);
      requests.push(options.method);
      if (pathname.endsWith('/sentitems')) return Response.json({ id: 'sent' });
      if (pathname.endsWith('/me')) return Response.json({ mail: account.username });
      return Response.json({ value: [{ id: 'one', conversationId: 'private', isDraft: false, subject: 'Quote for delivery',
        receivedDateTime: new Date().toISOString(), from: { emailAddress: { address: 'vendor@example.org' } },
        parentFolderId: 'inbox', webLink: 'https://outlook.office.com/mail/inbox/id/one' }] });
    };
    await check();
    assert.deepEqual(requests, ['GET', 'GET', 'GET', 'GET']);
  } finally {
    session.status = status;
    session.accessToken = accessToken;
    globalThis.fetch = fetch;
  }
}

async function runSmoke() {
const setupMode = process.argv.includes('--setup');
const osFocus = process.argv.includes('--os-focus');
const windowInFront = process.argv.includes('--window-in-front');
if (osFocus && windowInFront) throw new Error('--os-focus and --window-in-front contradict each other.');
const { fixture, release: releaseFixture } = desktopFixtureFolder('edith-desktop-smoke-');
const screenshotDirectory = process.env.ORION_TEST_SCREENSHOT_DIR ||
  (process.argv.includes('--screenshots') ? join(os.tmpdir(), 'edith-desktop-review') : null);
const originalHome = os.homedir;
os.homedir = () => fixture;
syncBuiltinESMExports();
useDesktopFixture(app, fixture);
// Opening Accounts may run gh auth status. Keep it off real sign-ins.
process.env.GH_CONFIG_DIR = join(fixture, 'gh');
for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) delete process.env[key];
const server = createServer((request, response) => {
  let body = '';
  request.on('data', chunk => { body += chunk; });
  request.on('end', () => fakeProvider(request, response, body));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
mkdirSync(join(fixture, '.edith'));
const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
if (!setupMode) {
  const disableScheduler = process.argv.includes('--review') ? 'SCHEDULER_ENABLED=0\n' : '';
  writeFileSync(join(fixture, '.edith/config'), `API_URL=${endpoint}\nAPI_KEY=smoke-fixture\nMODEL=fixture\nTOOL_MODE=native\nRECOVERY_ENABLED=0\n${disableScheduler}`);
}
// Fixture memory and schedule so the pages have something to show.
mkdirSync(join(fixture, '.edith/memory'), { recursive: true });
writeFileSync(join(fixture, '.edith/memory/prefers-short-replies.md'),
  '---\nname: prefers-short-replies\ndescription: Prefers short, direct replies\ntype: preference\nupdated: 2026-09-20T10:00:00.000Z\n---\n\nKeep answers under ten lines unless asked for detail.\n');
// Older memories with their origin: a guess, and a stated one that replaced an earlier guess.
const memoryFixture = (name, lines, text) => writeFileSync(join(fixture, `.edith/memory/${name}.md`), `---\nname: ${name}\n${lines.join('\n')}\n---\n\n${text}\n`);
memoryFixture('uses-helix', ['description: Edits in Helix', 'type: preference', 'updated: 2026-09-19T10:00:00.000Z', 'provenance: inferred', 'application: terminal', 'learned_from: conversation-no-longer-saved'], 'Seems to edit files in Helix.');
memoryFixture('office-city', ['description: Office is in Berlin', 'type: fact', 'updated: 2026-09-10T10:00:00.000Z', 'provenance: inferred'], 'The office is in Berlin.');
memoryFixture('office-city-2', ['description: Office is in Austin', 'type: fact', 'updated: 2026-09-18T10:00:00.000Z', 'provenance: user-explicit', 'replaces: office-city'], 'The office moved to Austin.');
// A memory Orion proposed while learning was set to "suggest".
mkdirSync(join(fixture, '.edith/learning'), { recursive: true });
writeFileSync(join(fixture, '.edith/learning/suggestions.json'), JSON.stringify([{ id: 's-0123456789ab', createdAt: '2026-09-20T09:00:00.000Z', kind: 'memory', sessionId: '', reason: '',
  memory: { name: 'prefers-tea', description: 'Prefers green tea', type: 'preference', content: 'Green tea, no sugar.' } }]));
// Saved as 6.4 saves them: allow_computer stays in the file and is ignored (#828).
writeFileSync(join(fixture, '.edith/schedule.json'), JSON.stringify({ jobs: [{
  id: 'f1f1f1f1', name: 'Morning inbox summary', schedule: '0 8 * * 1-5', prompt: 'Summarize unread email.', workspace: fixture,
  allow_computer: false, enabled: true, created_at: '2026-09-20T10:00:00.000Z',
  next_run_at: process.argv.includes('--review') ? '2026-12-18T16:00:00.000Z' : '2099-01-01T08:00:00.000Z',
  last_run_at: null, last_status: null, runs: 0 }, {
  id: 'b0b0b0b0', kind: 'bot', name: 'Supplier portal bot', schedule: null, prompt: 'Check the supplier portal for new orders.', workspace: fixture,
  allow_computer: true, enabled: true, created_at: '2026-09-20T10:00:00.000Z', next_run_at: null,
  last_run_at: '2026-09-21T09:00:00.000Z', last_status: 'Finished', runs: 3 }, {
  id: 'b1b1b1b1', kind: 'bot', name: 'Price watch bot', schedule: null, prompt: 'Report the widget price.', workspace: fixture,
  allow_computer: false, enabled: true, created_at: '2026-09-20T10:00:00.000Z', next_run_at: null,
  last_run_at: '2026-09-21T09:00:00.000Z', last_status: 'Finished', runs: 1 }] }));
// A run of the second bot that its chat has not been given yet.
mkdirSync(join(fixture, '.edith/schedule-runs/b1b1b1b1'), { recursive: true });
writeFileSync(join(fixture, '.edith/schedule-runs/b1b1b1b1/2026-09-21T09-00-00-000Z.md'),
  '# Price watch bot\n\n- Started: 2026-09-21T09:00:00.000Z\n- Finished: 2026-09-21T09:01:00.000Z\n- Outcome: Finished\n- Session: not saved\n\n## Report\n\nWidgets cost $4 today.\n');
// The bot's notebook contains markup that must show as text.
mkdirSync(join(fixture, '.edith/bots'), { recursive: true });
writeFileSync(join(fixture, '.edith/bots/b0b0b0b0.md'), '## Where things are\n- Orders tab, sorted newest first <b>bold?</b>\n');
// A hand-written personal skill for the Skills page editor.
mkdirSync(join(fixture, '.edith/skills'), { recursive: true });
writeFileSync(join(fixture, '.edith/skills/smoke-steps.md'), '# Smoke steps\n\nA fixture skill.\n\n1. Open the report\n');
// Give individual operations a review rule in this disposable home. The
// same interactive chat stays autonomous before, during and after the test.
const askFor = (...rules) => writeFileSync(join(fixture, '.edith/approvals.json'),
  JSON.stringify({ rules: rules.map(rule => ({ decision: 'ask', ...rule })) }));
// These are fixture settings, never inherited live credentials.
for (const key of ['API_DIALECT', 'API_URL', 'API_KEY', 'MODEL', 'CONFIRM_TOOLS', 'MODEL_RUNTIME']) delete process.env[key];
let lastWait = '';
const timeout = setTimeout(() => { console.error(`Desktop smoke test timed out${lastWait ? ` waiting for: ${lastWait}` : ''}`); app.exit(1); }, 180000);
let result = 1;
try {
  await import('../src/desktop/main.js');
  await app.whenReady();
  for (let i = 0; !BrowserWindow.getAllWindows().length && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 25));
  const window = BrowserWindow.getAllWindows()[0];
  if (window.webContents.isLoading()) await new Promise(resolve => window.webContents.once('did-finish-load', resolve));
  // A window other windows cover is hidden to its page (Chromium tracks what
  // is covered): it draws nothing, and a resize never reaches it, so the
  // layout checks would wait forever. Without --os-focus another window may
  // be in front, so the page keeps drawing; CI keeps the app's own setting.
  if (!osFocus) {
    const keepPainting = () => { window.webContents.setBackgroundThrottling(false); window.webContents.invalidate(); };
    keepPainting();
    window.webContents.on('did-finish-load', keepPainting);
  }
  // --window-in-front: an empty window of the smoke test's own over the app's,
  // as another program would be, for the whole run. It loads nothing.
  // stayBehind() waits until it is in front, before the checks that would notice.
  let frontWindow = null;
  const stayBehind = async () => {
    if (!frontWindow) return;
    frontWindow.focus();
    for (let i = 0; i < 80 && window.isFocused(); i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(window.isFocused(), false, "with --window-in-front the app's window is not the focused one");
  };
  if (windowInFront) {
    frontWindow = new BrowserWindow({ width: 480, height: 360, title: 'In front of Orion', webPreferences: { sandbox: true, contextIsolation: true } });
    // The app focuses its own window at times (the find bar, a page's
    // dialog); another program in front would keep the front, so this does.
    window.on('focus', () => setImmediate(() => { if (!frontWindow.isDestroyed()) frontWindow.focus(); }));
    await stayBehind();
  }
  const errors = [];
  window.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
  const js = code => window.webContents.executeJavaScript(code);
  // An error nothing caught in the main process (this script's fake provider
  // included) ends the run at once with that error, rather than as a step
  // that never finishes. One thrown on purpose shows the app keeps working:
  // Electron's own handler would stop the main process with a modal box (#342).
  let expectedUncaught = null;
  process.on('uncaughtExceptionMonitor', error => {
    if (error === expectedUncaught) { expectedUncaught = 'seen'; return; }
    console.error('Uncaught error in the main process during the desktop smoke test:', error);
    app.exit(1);
  });
  assert.ok(process.listenerCount('uncaughtException') > 0, 'the desktop handles uncaught errors itself');
  expectedUncaught = new Error('Thrown on purpose by the desktop smoke test');
  const thrown = expectedUncaught;
  setTimeout(() => { throw thrown; }, 0);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(expectedUncaught, 'seen');
  assert.equal(await js('1 + 1'), 2, 'the window still answers after an uncaught error');
  const key = (init, target = 'window') => js(`${target}.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ bubbles: true, cancelable: true, ...init })}))`);
  const fill = (selector, value) => js(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)});
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set;
    setter.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  })()`);
  async function until(code, tries = 400) {
    lastWait = code;
    if (process.env.SMOKE_TRACE) console.error(`[${process.uptime().toFixed(1)}s] ${code.slice(0, 100)}`);
    for (let i = 0; i < tries; i++) { if (await js(code)) return; await new Promise(resolve => setTimeout(resolve, 25)); }
    throw new Error(`Timed out: ${code}`);
  }
  // A template sets up a profile without starting a job. The appearance
  // dialog previews changes locally and returns to the same editor.
  async function chooseAvatar() {
    assert.deepEqual(await js("[...document.querySelectorAll('.bot-starters button')].map(b => b.textContent)"), ['Inbox', 'Writing', 'Research', 'Briefing', 'Custom']);
    await until("document.querySelector('.bot-starters button[aria-pressed=true]')?.textContent === 'Custom'");
    assert.equal(await js("document.querySelector('.bot-editor input').value"), '');
    await fill('.bot-editor input', 'My planner');
    assert.ok(await js("document.querySelector('.bot-editor').checkValidity()"), 'a name is enough for a bot');
    await fill('.bot-editor textarea', 'Help me plan.');
    await clickBot('.bot-starters button:nth-child(4)');
    await until("document.querySelector('.brief-schedule input[type=time]')?.value === '08:00'");
    await fill('.brief-schedule input[type=time]', '07:35');
    await shot('bot-briefing');
    await key({ key: 'n', ctrlKey: true });
    await clickBot('#settings');
    await until("!!document.querySelector('.settings-tabs')");
    await key({ key: 'n', ctrlKey: true });
    await until("document.querySelector('.brief-schedule input[type=time]')?.value === '07:35'");
    await clickBot('#schedule-brief');
    await until("!document.querySelector('.brief-schedule input[type=time]')");
    await clickBot('.bot-starters button:nth-child(3)');
    await until("!document.querySelector('.brief-schedule')");
    await until("document.querySelector('.bot-editor input')?.value === 'Research'");
    await clickBot('.preview-button');
    await key({ key: 'n', ctrlKey: true });
    await key({ key: '1', code: 'Digit1', ctrlKey: true });
    assert.ok(await js("!!document.querySelector('dialog[open] .avatar-shapes')"), 'a shortcut cannot discard the preview or the draft profile');
    await clickBot('dialog[open] .avatar-shapes [aria-label=Kite]');
    await clickBot('dialog[open] .avatar-colors [aria-label=Mint]');
    await clickBot('dialog[open] .avatar-expressions button:last-child');
    await until("!!document.querySelector('dialog .avatar-preview .face-done')");
    assert.ok(await js(`(async () => {
      const preview = () => document.querySelector('dialog .avatar-preview .face-done');
      const animations = () => preview().getAnimations({ subtree: true });
      const first = animations();
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) return !first.length;
      first.forEach(animation => animation.finish());
      document.querySelector('dialog .avatar-expressions button:last-child').click();
      await new Promise(requestAnimationFrame);
      return animations().some(animation => !first.includes(animation) && animation.playState === 'running');
    })()`), 'selecting Done again replays the preview unless motion is reduced');
    await clickBot('dialog[open] .primary-button');
    await until("!document.querySelector('dialog[open]') && !!document.querySelector('.avatar-shapes [aria-label=Kite][aria-pressed=true]')");
    await clickBot('.bot-starters button:last-child');
    await until("document.querySelector('.bot-editor input').value === 'My planner' && document.querySelector('.bot-editor textarea').value === 'Help me plan.'");
    await clickBot('.bot-starters button:nth-child(4)');
    await until("document.querySelector('#schedule-brief')?.checked === false");
    await clickBot('#schedule-brief');
    await until("document.querySelector('.brief-schedule input[type=time]')?.value === '07:35'");
    await clickBot('.bot-starters button:nth-child(3)');
    await until("!document.querySelector('.brief-schedule') && !!document.querySelector('.avatar-shapes [aria-label=Kite][aria-pressed=true]')");
    await clickBot('.preview-button');
    await clickBot('dialog[open] .avatar-colors [aria-label=Rose]');
    await clickBot('dialog[open] .text-button');
    await until("!document.querySelector('dialog[open]') && !!document.querySelector('.avatar-colors [aria-label=Mint][aria-pressed=true]')");
    assert.equal(await js("document.querySelector('.bot-editor input').value"), 'Research');
    assert.ok(await js(`(() => {
      const path = where => document.querySelector(where + ' .bot-avatar path')?.outerHTML;
      return path('.avatar-preview') === path('.bot-starters [aria-pressed=true]');
    })()`), 'the starter shows its customized face');
    await shot('bot-new');
  }
  const clickBot = async selector => {
    const node = `document.querySelector(${JSON.stringify(selector)})`;
    await until(`!!${node}`);
    await js(`${node}.click()`);
  };

  // A specialist invites another specialist and the main bot. Only
  // explicit composer invitations cross the bridge. Their contributions
  // fold into one reply and the optional board stays plain text.
  async function checkBotBoard() {
    const input = "document.getElementById('input')";
    await js(input + ".focus()");
    await fill('#input', 'Draft @Price-watch-bot actual plan and @Price-watch-bot later.');
    await js(input + ".setSelectionRange(23, 29, 'backward')");
    await clickBot('.invited-bots button');
    await until(`${input}.value === 'Draft actual plan and later.'`);
    const selection = `[${input}.selectionStart, ${input}.selectionEnd, ${input}.selectionDirection]`;
    assert.deepEqual(await js(selection), [6, 12, 'backward']);
    await clickBot('#invite-bot');
    await until("!!document.querySelector('#suggestions.bot-options')");
    await key({ key: 'Escape' }, input);
    await until(`${input}.value === 'Draft actual plan and later.'`);
    assert.deepEqual(await js(selection), [6, 12, 'backward']);
    await fill('#input', 'Review the price with @pr');
    await until("document.querySelector('#suggestions.bot-options strong')?.textContent === 'Price watch bot'");
    await key({ key: 'Tab' }, input);
    await until(`${input}.value === 'Review the price with @Price-watch-bot '`);
    await clickBot('#invite-bot');
    await until("!!document.querySelector('#suggestions.bot-options')");
    assert.equal(await js("document.getElementById('suggestions').textContent.includes('Price watch bot')"), false);
    await shot('invite-a-bot');
    await key({ key: 'Escape' }, input);
    assert.equal(await js(input + '.value'), 'Review the price with @Price-watch-bot ');
    await fill('#input', 'Review the price with @Price-watch-bot and @Ori');
    await key({ key: 'Enter' }, input);
    await until("document.querySelectorAll('.invited-bots li').length === 2");
    await shot('bots-invited');
    await clickBot('#send');
    await until("!!document.querySelector('.work-summary .board-team') && " + idle);
    assert.equal(await js("document.querySelectorAll('.work-summary .board-team .bot-avatar').length"), 2);
    assert.ok(await js("[...document.querySelectorAll('#messages .answer')].at(-1).textContent.includes('The quote is current.')"));
    await clickBot('.work-summary:has(.board-team)');
    await until("document.querySelectorAll('.step .step-icon .bot-avatar').length === 3");
    assert.equal(await js("document.querySelectorAll('.board-post').length"), 3);
    assert.ok(await js("document.querySelector('.board-post')?.textContent.includes('<b>quoted</b>')"));
    assert.equal(await js("!!document.querySelector('.board-post b')"), false);
    await shot('bot-board');
  }

  const browserState = () => js('window.orion.browser.state()');
  const tabContents = url => webContents.getAllWebContents().find(contents => !contents.isDestroyed() && contents.getURL() === url);

  // Compare the actual Electron sessions without reading a site's data.
  // Changing the computer must retire the old tabs, keep the draft and
  // restore the same folder and browser when switching back.
  async function checkBotComputer(id, saved, bot) {
    const row = `#bots-list [data-bot-id="${id}"] .chat-open`;
    const directory = "window.orion.chats.list().then(view => window.orion.chats.snapshot(view.activeChatId)).then(view => view.events.findLast(event => event.type === 'meta')?.meta.directory)";
    const history = "window.orion.browser.history('', 200).then(items => items.map(item => item.url))";
    const visit = async (name, path = '/site/orders?bot=') => {
      const url = new URL(path + name, endpoint).href;
      const tab = await js(`window.orion.browser.open(${JSON.stringify(url)})`);
      const opened = `window.orion.browser.state().then(view => view.tabs.some(tab => tab.url === ${JSON.stringify(url)}))`;
      try { await until(opened); }
      catch (error) {
        const { tabs, ownBrowser } = await browserState();
        const states = tabs.map(({ id, loading, failed, crashed, unloaded, loadStage }) => ({
          expected: id === tab, loading, error: failed?.error, crashed, unloaded, loadStage,
        }));
        throw new Error(`${error.message} (ownBrowser=${ownBrowser}, tabs=${JSON.stringify(states)})`);
      }
      await until(`${history}.then(urls => urls.includes(${JSON.stringify(url)}))`);
      return { tab, url, session: tabContents(url).session };
    };
    const computer = async () => {
      await botOptions(id, 'Computer');
      await until("!!document.querySelector('#bot-computer')?.offsetWidth");
    };
    const switchBoth = async () => {
      const choice = "document.getElementById('bot-own-browser').checked";
      const previous = await js(choice);
      await clickBot('#bot-own-browser');
      await clickBot('.bot-sections button:nth-child(2)');
      await until("!!document.querySelector('#new-task')");
      await clickBot('.bot-sections button:last-child');
      await until("!!document.querySelector('#bot-computer')?.offsetWidth");
      assert.equal(await js(choice), !previous, 'visiting Tasks keeps the pending computer change');
      assert.equal((await js(saved)).computer.ownBrowser, previous, 'switching tabs does not apply it');
      await clickBot('#bot-own-folder');
      await clickBot('#bot-computer .primary-button');
      await until("!!document.querySelector('#bot-computer [role=status]') && !document.querySelector('#bot-computer .primary-button')");
      await clickBot('#place-back');
      await until("document.getElementById('input')?.value === 'Keep this draft with this bot'");
      assert.deepEqual((await browserState()).tabs, []);
    };

    assert.deepEqual(bot.computer, { ownFolder: true, ownBrowser: true });
    assert.equal(await js(directory), bot.workspace);
    assert.ok(bot.workspace.startsWith(join(fixture, 'Orion', 'Bots')));
    const separate = await visit('specialist');
    assert.equal((await browserState()).ownBrowser, true);
    const previous = JSON.stringify((await browserState()).chatId);
    await clickBot('#browser-toggle');
    await until("document.querySelector('#browser-profile .caption')?.textContent === 'Separate sign-ins'");
    assert.equal(await js("document.querySelector('#browser-profile .panel-scope').textContent"), `${bot.name} · 1 tab`);
    await clickBot('#browser-ask');
    const draft = `Keep this draft with this bot\n\nIn browser tab ${separate.tab}, `;
    await until(`document.getElementById('input')?.value === ${JSON.stringify(draft)}`);
    assert.ok(!draft.includes(separate.url), 'refer to the tab without copying its contents or URL');
    await fill('#input', 'Keep this draft with this bot');
    if (await js("!!document.getElementById('browser-panel')")) await clickBot('#browser-toggle');
    await until("!document.getElementById('browser-panel')");
    await clickBot('#bots-list [data-bot-id=main] .chat-open');
    await until("document.getElementById('input')?.value !== 'Keep this draft with this bot'");
    const main = await visit('orion');
    assert.notEqual(main.session, separate.session);
    // Even a delayed command from the retired panel must not reach this profile.
    for (const request of [`clearData(${previous})`, `clearHistory(${previous})`, `history('', 20, ${previous})`, `open('', ${previous})`]) {
      const error = await js(`window.orion.browser.${request}.then(() => '', error => error.message)`);
      assert.match(error, /bot in view has changed/);
    }
    assert.ok((await js(history)).includes(main.url));
    assert.equal((await js(history)).includes(separate.url), false);
    await js(`window.orion.browser.close(${JSON.stringify(main.tab)})`);
    await clickBot(row);
    await until("document.getElementById('input')?.value === 'Keep this draft with this bot'");
    assert.equal((await browserState()).activeTabId, separate.tab);
    assert.equal((await js(history)).includes(main.url), false);
    await computer();
    await shot('bot-computer');
    await switchBoth();
    assert.equal(await js(directory), null);
    assert.equal((await js(saved)).computer.ownBrowser, false);
    assert.ok((await js(history)).includes(main.url));
    assert.equal((await visit('shared')).session, main.session);
    assert.equal((await browserState()).ownBrowser, false);
    for (const action of ['clearHistory', 'clearData']) {
      const refusal = await js(`window.orion.browser.${action}(${previous}, true).then(() => '', e => e.message)`);
      assert.match(refusal, /profile has changed/);
    }
    assert.ok((await js(history)).includes(main.url));
    await computer();
    await switchBoth();
    assert.equal(await js(directory), bot.workspace);
    assert.ok((await js(history)).includes(separate.url));
    const specialist = await visit('Scout', '/site/login?user=');
    assert.equal(specialist.session, separate.session);
    const before = await js(history);
    await checkScheduledBrowser(id, specialist.tab, 'Scout');
    assert.deepEqual(await js(history), before, 'an unattended task does not add to the user’s history');
    await js(`window.orion.browser.clearHistory(${previous}, true)`);
    assert.deepEqual(await js(history), []);
    // Recreate a moved folder only when the user asks. Leave its old files alone.
    const moved = join(fixture, 'bot-folder-backup');
    assert.equal(dirname(bot.workspace), join(fixture, 'Orion', 'Bots'));
    writeFileSync(join(bot.workspace, 'keep.txt'), 'original');
    renameSync(bot.workspace, moved);
    await computer();
    await until("document.querySelector('#bot-computer .primary-button')?.textContent === 'Create folder'");
    assert.equal(existsSync(bot.workspace), false);
    await clickBot('#bot-computer .primary-button');
    await until("!!document.querySelector('#bot-computer [role=status]') && !document.querySelector('#bot-computer .primary-button')");
    assert.deepEqual(readdirSync(bot.workspace), []);
    assert.equal(readFileSync(join(moved, 'keep.txt'), 'utf8'), 'original');
    await clickBot('#place-back');
    await until("document.getElementById('input')?.value === 'Keep this draft with this bot'");
  }

  async function checkBotProfile(id) {
    const row = `#bots-list [data-bot-id="${id}"]`;
    const profile = `JSON.parse(localStorage.getItem('orion.botLooks'))[${JSON.stringify(id)}]`;
    await until(`${profile}?.shape === 4 && ${profile}.color === 1`);
    const colorOf = selector => `document.querySelector('${selector} .bot-avatar path')?.getAttribute('fill')`;
    await until(`${colorOf(row)} === '#02ae99' && ${colorOf('.chat-heading')} === '#02ae99'`);
    await fill('#input', 'Keep this draft with this bot');
    await js("document.getElementById('input').setSelectionRange(5, 15, 'backward')");
    await clickBot('#invite-bot');
    await until("!!document.querySelector('#suggestions.bot-options')");
    await key({ key: '1', code: 'Digit1', ctrlKey: true }, "document.getElementById('input')");
    await until(`document.querySelector('${row} .chat-sub')?.textContent.includes('Draft') && document.getElementById('input')?.value !== 'Keep this draft with this bot'`);
    const searchBots = () => key({ key: 'K', ctrlKey: true, shiftKey: true });
    await searchBots();
    await until("document.activeElement?.id === 'sidebar-search'");
    await fill('#sidebar-search', 'smoke form');
    await until("document.querySelectorAll('#bots-list li').length === 1");
    await key({ key: 'ArrowDown' }, 'document.activeElement');
    await until(`document.activeElement === document.querySelector('${row} .chat-open')`);
    await key({ key: 'ArrowUp' }, 'document.activeElement');
    await until("document.activeElement?.id === 'sidebar-search'");
    await key({ key: 'Enter' }, "document.getElementById('sidebar-search')");
    await until("document.getElementById('input')?.value === 'Keep this draft with this bot' && !document.getElementById('sidebar-search').value");
    assert.deepEqual(await js("((f) => [f.selectionStart, f.selectionEnd, f.selectionDirection])(document.getElementById('input'))"),
      [5, 15, 'backward'], 'returning from the bot finder restores the draft selection');
    await clickBot('.bot-identity');
    await clickBot('.avatar-colors [aria-label=Indigo]');
    await clickBot('.avatar-editor .primary-button');
    await until(`${profile}.color === 6 && ${colorOf(row)} === '#485de5' && ${colorOf('.chat-heading')} === '#485de5'`);
    await clickBot('.bot-identity');
    await until("!!document.querySelector('.avatar-colors [aria-label=Indigo][aria-pressed=true]')");
    await clickBot('.custom-shape');
    await until("!!document.querySelector('.look-controls select')");
    await fill('.look-controls select', '8');
    await fill('.look-controls input[aria-label=Tilt]', '-19');
    await shot('bot-custom-shape');
    await clickBot('.look-dialog .primary-button');
    await clickBot('.custom-color');
    await until("!!document.querySelector('.hex-input')");
    await fill('.hex-input', 'not a color');
    await until("document.querySelector('.look-dialog .primary-button').disabled");
    await fill('.hex-input', '#FC8');
    await until("document.querySelector('.look-dialog .bot-avatar path')?.getAttribute('fill') === '#ffcc88'");
    await shot('bot-custom-color');
    await clickBot('.look-dialog .primary-button');
    assert.equal(await js(`${profile}.color`), 6, 'edits are held until the profile is saved');
    await clickBot('.avatar-editor .primary-button');
    await until(`${profile}.shape.base === 8 && ${profile}.shape.tilt === -19 && ${profile}.color === '#ffcc88' &&
      ${colorOf(row)} === '#ffcc88' && ${colorOf('.chat-heading')} === '#ffcc88'`);
    assert.equal(await js("document.getElementById('input').value"), 'Keep this draft with this bot');

    await botOptions(id, 'Notebook');
    await until("!!document.querySelector('.bot-section .row-actions button')");
    await clickBot('.bot-section .row-actions button');
    await fill('.bot-notebook-editor', 'A preference for this bot only.');
    // Another writer finishes after the editor loaded. No silent replacement,
    // and no second save until the user reviews the newer notes.
    await js(`window.orion.bots.action(${JSON.stringify(id)}, 'notebook', { text: 'Notes from a run', revision: 0 })`);
    await clickBot('.bot-section .row-actions .primary-button');
    await until("document.querySelector('.notebook-review .report')?.textContent.includes('Notes from a run')");
    assert.equal(await js("document.querySelector('.bot-notebook-editor').value"), 'A preference for this bot only.');
    assert.equal(await js("document.querySelector('.bot-section .row-actions .primary-button').disabled"), true);
    await shot('notebook-review');
    await clickBot('.notebook-review button');
    await until("!document.querySelector('.bot-section .row-actions .primary-button').disabled");
    await clickBot('.bot-section .row-actions .primary-button');
    await until("document.querySelector('.bot-section .report')?.textContent.includes('this bot only')");
    await clickBot('.bot-sections button:first-child');
    await fill('.bot-editor input', 'Updated form bot');
    await clickBot('.bot-sections button:nth-child(2)');
    const task = '.task-dialog[open]';
    for (const [name, kind] of [['Daily research', 'daily'], ['Weekly check', 'weekly']]) {
      await clickBot('#new-task');
      await until("!!document.querySelector('.task-dialog[open] .when-fields select')");
      assert.equal(await js("!!document.getElementById('task-approval-mode')"), false);
      assert.equal(await js("!!document.getElementById('bot-learns')"), false);
      await fill(task + ' input', name);
      await fill(task + ' textarea', 'Review the new documents.');
      await fill(task + ' .when-fields select', kind);
      await until("!!document.querySelector('.task-dialog[open] .schedule-preview time[datetime]')");
      await clickBot(task + ' [type=submit]');
      await until(`!document.querySelector('.task-dialog[open]') && document.querySelector('.bots-page .rows')?.textContent.includes('${name}')`);
    }
    await shot('specialist-tasks');
    const assigned = `window.orion.schedule().then(view => view.jobs.filter(job => job.botId === ${JSON.stringify(id)}))`;
    const items = await js(assigned);
    assert.deepEqual(items.map(item => item.name), ['Daily research', 'Weekly check']);
    const first = `.row[data-task-id="${items[0].id}"]`;
    await clickBot(first + ' [title="Pause schedule"]');
    await until(`!!document.querySelector('${first} [title="Resume schedule"]')`);
    assert.deepEqual((await js(assigned)).map(item => item.enabled), [false, true]);
    await clickBot(first + ' [title="Resume schedule"]');
    await until(`!!document.querySelector('${first} [title="Pause schedule"]')`);
    await clickBot(first + ' .row-controls button:last-child');
    await until("document.querySelector('.task-dialog[open] input')?.value === 'Daily research'");
    assert.equal(await js("!!document.getElementById('bot-learns')"), false);
    await fill(task + ' input', 'Research brief');
    await clickBot(task + ' [type=submit]');
    await until(`document.querySelector('${first} .row-title')?.textContent.includes('Research brief')`);
    // Dismiss and open another editor in one frame. A stale native
    // close event used to clear the second draft, leaving an empty dialog.
    await clickBot('#new-task');
    await until("!!document.querySelector('.task-dialog[open] .editor-actions .text-button')");
    await js("document.querySelector('.task-dialog .editor-actions .text-button').click(); document.querySelector('.schedule-instructions').click()");
    await until("document.querySelector('.task-dialog[open] .when-fields select')?.value === 'manual'");
    await fill(task + ' .when-fields select', 'weekdays');
    await clickBot(task + ' [type=submit]');
    await until("!document.querySelector('.task-dialog[open]') && document.querySelectorAll('.bots-page .row').length === 3");
    // Use the actual desktop bridge to save from the tabbed editor. The
    // specialist owns the memory and the unsaved profile stays in place.
    const libraryTab = async label => {
      await js(`[...document.querySelectorAll('.bot-sections button')].find(button => button.textContent === '${label}').click()`);
      await until(`document.querySelector('.bots-page section[aria-label="${label}"]')?.offsetWidth > 0`);
    };
    await libraryTab('Skills');
    await until("!!document.querySelector('.bots-page [data-skill-name]')");
    await libraryTab('Memory');
    await clickBot('.bots-page section[aria-label=Memory] .page-header .primary-button');
    const memoryForm = '.bots-page form[aria-label="Add a memory"]';
    await until(`!!document.querySelector('${memoryForm}')`);
    await fill(memoryForm + ' input', 'Library smoke preference');
    await fill(memoryForm + ' textarea', 'Group reports by month.');
    await clickBot(memoryForm + ' [type=submit]');
    await until(`!document.querySelector('${memoryForm}') && document.querySelector('.bots-page section[aria-label=Memory] .row')?.textContent.includes('Library smoke preference')`);
    const ownsMemory = owner => js(`window.orion.memories(${JSON.stringify(owner)}).then(items => items.some(item => item.description === 'Library smoke preference'))`);
    assert.equal(await ownsMemory(id), true);
    assert.equal(await ownsMemory(null), false);
    await clickBot('.bot-sections button:first-child');
    assert.equal(await js("!!document.getElementById('bot-approval-mode')"), false);
    assert.equal(await js("document.querySelector('.bot-editor input').value"), 'Updated form bot');
    await clickBot('.bot-editor [type=submit]');
    await until("document.getElementById('chat-title')?.textContent === 'Updated form bot'");
    const saved = `window.orion.bots.view().then(view => view.bots.find(bot => bot.id === ${JSON.stringify(id)}))`;
    const bot = await js(saved);
    assert.deepEqual([bot.name, bot.schedule, bot.approvalMode, bot.notebook], ['Updated form bot', '0 8 * * 1-5', 'auto', 'A preference for this bot only.']);
    await checkBotComputer(id, saved, bot);
    await botOptions(id, 'Scheduled tasks');
    const mission = '.row[data-task-id="' + id + '"]';
    await clickBot(mission + ' [title="Pause schedule"]');
    await clickBot(mission + ' [title="Resume schedule"]');
    await until(`${saved}.then(bot => bot.enabled)`);
    await clickBot('.bot-sections button:first-child');
    assert.equal((await js(saved)).enabled, true);
    await clickBot('.bot-editor .delete-profile');
    await until("document.querySelector('.delete-bot')?.textContent.includes('3 tasks') && !!document.querySelector('#delete-bot-browser')");
    assert.equal(await js("document.getElementById('delete-bot-browser').checked"), false);
    await clickBot('#delete-bot-browser');
    await clickBot('.delete-bot summary');
    await until("document.querySelectorAll('.delete-bot details[open] li').length === 3 && document.querySelector('.delete-bot ul').textContent.includes('Research brief')");
    await shot('bot-delete-review');
    await clickBot('.delete-bot .editor-actions .text-button');
    await until("!document.querySelector('.delete-bot')");
    assert.equal((await js(saved)).notebook, bot.notebook);
    await clickBot('.bot-editor .duplicate');
    await until("document.querySelector('.bot-editor input')?.value === 'Updated form bot copy'");
    assert.equal(await js("!!document.querySelector('.when-fields select')"), false);
    assert.equal(await js("document.querySelector('.bot-editor textarea').value"), 'Check the smoke fixture.');
    assert.equal(await js("!!document.getElementById('bot-approval-mode')"), false);
    assert.ok(await js("!!document.querySelector('.custom-shape[aria-pressed=true]') && !!document.querySelector('.custom-color[aria-pressed=true]')"));
    await clickBot('.custom-shape');
    await until("document.querySelector('.look-controls input[aria-label=Tilt]')?.value === '-19'");
    await clickBot('.look-dialog .editor-actions button:first-child');
    await until("document.querySelector('.look-controls input[aria-label=Tilt]')?.value === '5'");
    await clickBot('.look-dialog .primary-button');
    assert.equal(await js(`${profile}.shape.tilt`), -19, 'a copy edits only its own shape');
    await clickBot('#place-back');
    await until("document.getElementById('input')?.value === 'Keep this draft with this bot'");
    await fill('#input', '');
    await clickBot('.sidebar-top [aria-label="Compact bot list"]');
    await until("!!document.querySelector('.sidebar.compact') && document.querySelector('#sidebar').scrollWidth <= document.querySelector('#sidebar').clientWidth");
    await shot('bot-rail');
    await fill('#input', 'Retain this draft');
    await js("const field = document.getElementById('input'); field.focus(); field.setSelectionRange(2, 6)");
    await searchBots();
    await until("document.activeElement?.id === 'sidebar-search' && document.querySelector('.workspace').inert");
    await fill('#sidebar-search', '@orion');
    await until("document.querySelector('#bots-list .bot-item')?.dataset.botId === 'main'");
    await key({ key: 'Escape' }, 'document.activeElement');
    await until("!!document.querySelector('.sidebar.compact') && !document.querySelector('.workspace').inert && document.activeElement.id === 'input'");
    assert.deepEqual(await js("[document.activeElement.value, document.activeElement.selectionStart, document.activeElement.selectionEnd]"), ['Retain this draft', 2, 6]);
    await fill('#input', '');
    await clickBot('.sidebar-top [aria-label="Expand bot list"]');
  }

  // The chat's "⋯" menu (#chat-menu-toggle) and the attach menu (#attach)
  // show their items only while open (#749): open the menu if the item is
  // not there yet, then wait for it.
  // The update line at the foot of the sidebar (#736): a release ready to
  // start shows without taking the keyboard, and Restart brings back the
  // chat in view, its unsent text and the side panel. The restart is this
  // window loading again: the release itself is not started here.
  async function checkUpdateLineRestart(chatId) {
    const draft = 'Draft kept across the restart';
    let restarts = 0;
    ipcMain.removeHandler('orion:update-restart');
    ipcMain.handle('orion:update-restart', () => { restarts++; setTimeout(() => window.webContents.reload(), 50); });
    try {
      await fill('#input', draft);
      assert.equal(await js("!!document.querySelector('#sidebar.collapsed')"), false, 'the sidebar shows before the panel opens');
      await js("document.getElementById('input').focus()");
      await js("document.getElementById('browser-toggle').click()");
      await until("!!document.getElementById('browser-panel')");
      await js("document.getElementById('input').focus()");
      const current = await js('window.orion.updates.status().then(view => view.current)');
      window.webContents.send('orion:event', { type: 'update-status', view: { phase: 'idle', available: false, blocker: '', error: '', progress: null, checkedAt: null,
        channel: 'stable', current, latest: null, fallback: null, ready: { version: '27.2.0', commit: 'c'.repeat(40), releasedAt: new Date().toISOString(), since: new Date().toISOString() } } });
      await until("document.getElementById('update-line')?.dataset.state === 'ready'");
      assert.match(await js("document.getElementById('update-line').textContent"), /Orion 27\.2 is ready.*Restart after tasks finish\./);
      assert.equal(await js("document.activeElement?.id"), 'input', 'the update line does not take the keyboard');
      await shot('update-line-ready');
      await js("window.beforeRestart = true; { const button = document.querySelector('#update-line .primary-button'); button.click(); button.click(); }");
      await waitFor(() => restarts > 0);
      await until("!window.beforeRestart && !!document.getElementById('conversation')");
      assert.equal(restarts, 1, 'a second click cannot start another restart');
      await until(`document.querySelector('[data-chat-id].selected')?.dataset.chatId === ${JSON.stringify(chatId)}`);
      await until(`document.getElementById('input')?.value === ${JSON.stringify(draft)}`);
      await until("!!document.getElementById('browser-panel')");
      assert.equal(await js("!!document.querySelector('#sidebar.collapsed')"), true, 'the sidebar still makes room for the panel');
      await js("document.getElementById('browser-toggle').click()");
      await until("!document.getElementById('browser-panel')");
      // The sidebar made room for the panel before the restart: closing the
      // panel in the next window brings it back as well (#962).
      await until("!document.querySelector('#sidebar.collapsed')");
      await fill('#input', '');
    } finally {
      ipcMain.removeHandler('orion:update-restart');
      ipcMain.handle('orion:update-restart', () => { throw new Error('No update is ready to start.'); });
    }
  }
  async function openMenuFor(itemId, toggleId = 'chat-menu-toggle') {
    const item = `document.getElementById(${JSON.stringify(itemId)})`;
    if (!await js(`!!${item}`)) await js(`document.getElementById(${JSON.stringify(toggleId)}).click()`);
    await until(`!!${item}`);
  }
  async function chooseInMenu(itemId, toggleId = 'chat-menu-toggle') {
    await openMenuFor(itemId, toggleId);
    await js(`document.getElementById(${JSON.stringify(itemId)}).click()`);
  }
  async function closeMenu(toggleId = 'chat-menu-toggle') {
    const toggle = `document.getElementById(${JSON.stringify(toggleId)})`;
    if (await js(`${toggle}?.getAttribute('aria-expanded') === 'true'`)) await js(`${toggle}.click()`);
    await until(`${toggle}?.getAttribute('aria-expanded') !== 'true'`);
  }
  // What a click copies. With --os-focus: the system clipboard, which a page
  // writes only while its window has the operating system's focus; the
  // user's clipboard is put back afterwards, and its contents are never
  // printed. Otherwise: what the page hands navigator.clipboard, stood in for
  // in the page, so the check does not depend on which window is in front.
  async function watchClipboard(body) {
    if (!osFocus) {
      await js("window.smokeCopied = ''; navigator.clipboard.writeText = async text => { window.smokeCopied = String(text); }; true");
      try { return await body(() => js('window.smokeCopied')); }
      finally { await js('delete navigator.clipboard.writeText; delete window.smokeCopied; true'); }
    }
    const saved = clipboard.readText();
    try {
      clipboard.writeText('');
      window.focus(); window.webContents.focus();
      return await body(async () => clipboard.readText());
    } finally { if (typeof saved === 'string') clipboard.writeText(saved); }
  }
  const copiedBecomes = async (copied, check) => {
    for (let i = 0; i < 40; i++) { if (check(await copied())) return true; await new Promise(resolve => setTimeout(resolve, 50)); }
    return false;
  };
  const optionsMenu = '.header-menu.bot-options';
  async function botOptions(id, label) {
    const row = '#bots-list [data-bot-id="' + id + '"]';
    await until(`!!document.querySelector('${row}')`);
    await js(`document.querySelector('${row}').dispatchEvent(new MouseEvent('contextmenu',
      { button: 2, bubbles: true, cancelable: true, clientX: 36, clientY: 100 }))`);
    await until(`!!document.querySelector('${optionsMenu} [role=menuitem]')`);
    if (!label) return;
    const item = `[...document.querySelectorAll('${optionsMenu} [role=menuitem]')].find(button => button.textContent.trim() === ${JSON.stringify(label)})`;
    await until(`!!${item}`);
    await js(`${item}.click()`);
    await until(`!document.querySelector('${optionsMenu}')`);
  }
  const openPlace = async id => {
    if (['skills', 'memory'].includes(id)) await botOptions('main', id === 'skills' ? 'Skills' : 'Memory');
    else await clickBot('#nav-' + id);
    await until(`document.querySelector('.place')?.dataset.place === ${JSON.stringify(id)}`);
  };
  const closeBotConversation = async () => {
    await js("document.getElementById('chat-menu-toggle').click()");
    await until("!!document.querySelector('.bot-bar-close')");
    await js("document.querySelector('.bot-bar-close').click()");
    await until("!!document.querySelector('.bot-bar [aria-label=\"Tasks for Orion\"]') && !!document.querySelector('[data-bot-id=main].selected')");
  };
  const shot = async name => {
    if (!screenshotDirectory) return;
    // Let the last update paint before capturing.
    await new Promise(resolve => setTimeout(resolve, 300));
    mkdirSync(screenshotDirectory, { recursive: true });
    // The first capture of a resized surface after a reload can lose
    // that surface mid-copy. Request one fresh frame before trying again.
    const contents = window.webContents;
    const image = await contents.capturePage().catch(async error => {
      if (error.message !== 'UnknownVizError') throw error;
      contents.invalidate();
      await new Promise(resolve => setTimeout(resolve, 300));
      return contents.capturePage();
    });
    assert.equal(image.isEmpty(), false, name);
    writeFileSync(join(screenshotDirectory, `${setupMode ? 'setup-' : ''}${name}.png`), image.toPNG());
  };
  // A scene at 1280 and 480 px wide, in the light and the dark theme, as
  // the design boards show it (#848). The window gets its size back after.
  // prepare(): sets the scene up again after each resize (a resize may move
  // the keyboard, which closes the address bar's suggestions).
  const shotAcross = async (name, prepare = null) => {
    if (!screenshotDirectory) return;
    const [width, height] = window.getSize();
    for (const size of [1280, 480]) {
      window.setSize(size, 800);
      if (prepare) await prepare();
      for (const theme of ['light', 'dark']) { nativeTheme.themeSource = theme; await shot(`${name}-${theme}-${size}`); }
    }
    nativeTheme.themeSource = 'system';
    window.setSize(width, height);
    await new Promise(resolve => setTimeout(resolve, 400));
  };
  const send = async text => {
    await fill('#input', text);
    await js("document.getElementById('input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))");
  };
  const selectedChat = () => js("document.querySelector('[data-chat-id].selected')?.dataset.chatId ?? null");
  const statusOf = id => js(`window.orion.chats.list().then(view => view.chats.find(chat => chat.id === ${JSON.stringify(id)})?.status)`);
  // Waits for something in this (the main) process.
  async function waitFor(check, tries = 400) {
    for (let i = 0; i < tries; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 25)); }
    throw new Error(`Timed out: ${check}`);
  }
  const debugPacks = kind => { try { return readdirSync(join(fixture, '.edith/debug')).filter(name => name.endsWith(`incident-${kind}.txt`)); } catch { return []; } };

  // Hold the first pack's reply until the user has opened another one.
  async function checkPackReplies() {
    const { savedDebugPackText } = await import('../src/debug.js');
    const first = Promise.withResolvers();
    let calls = 0;
    const row = index => `document.querySelectorAll('#debug-packs .pack-row [aria-pressed]')[${index}]`;
    ipcMain.removeHandler('orion:debug-pack');
    ipcMain.handle('orion:debug-pack', () => ++calls === 1 ? first.promise : 'Second pack');
    try {
      await until(`!!${row(1)}`);
      await js(`${row(0)}.click()`);
      await waitFor(() => calls === 1);
      await js(`${row(1)}.click()`);
      await until("document.querySelector('.pack-contents')?.textContent === 'Second pack'");
      first.resolve('First pack');
      await js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
      assert.equal(await js("document.querySelector('.pack-contents')?.textContent"), 'Second pack');
      await js(`${row(1)}.click()`);
      await until("!document.querySelector('.pack-contents')");
    } finally {
      first.resolve('First pack');
      ipcMain.removeHandler('orion:debug-pack');
      ipcMain.handle('orion:debug-pack', (_event, name, view) => savedDebugPackText(name, view));
    }
  }

  // One part of the window fails on its own (#771): the activity drawer
  // throws while it renders (ErrorBoundary.jsx's test hook). The chat and its
  // composer keep working, one renderer_error pack holds names only, and
  // Reload view brings the drawer back.
  async function checkPanelFault() {
    const errorsBefore = errors.length;
    const answers = await js("document.querySelectorAll('#messages .answer').length");
    await js("window.__orionTestFault = 'activity'");
    await chooseInMenu('activity-toggle');
    await until("!!document.querySelector('.view-error[data-area=activity]')");
    assert.equal(await js("document.querySelectorAll('.view-error').length"), 1, 'only the drawer failed');
    assert.equal(await js("document.querySelector('.view-error[data-area=activity] p').textContent"), 'This part of Orion hit an error.');
    await shot('panel-error');
    await send('Hello while the drawer failed');
    await until(`document.querySelectorAll('#messages .answer').length > ${answers} && ${idle}`);
    await waitFor(() => debugPacks('renderer_error').length === 1);
    const { readDebugPackFile } = await import('../src/debug.js');
    const pack = readDebugPackFile(join(fixture, '.edith/debug', debugPacks('renderer_error')[0]));
    assert.equal(pack.incident.error.failure, 'component_error');
    assert.ok(pack.incident.error.frames.length > 0, 'frames are reported');
    for (const frame of pack.incident.error.frames) assert.match(frame, /^at (<[a-z-]+> )?(?:[\w$.<>]+|<anonymous>)(?: \([\w.-]+:\d+:\d+\))?$/);
    assert.ok(!JSON.stringify(pack).includes('Test fault'), 'never the message');
    await js("window.__orionTestFault = null");
    await js("document.querySelector('.view-error[data-area=activity] button').click()");
    await until("!document.querySelector('.view-error') && !document.getElementById('activity').hidden");
    await chooseInMenu('activity-toggle');
    await until("document.getElementById('activity').hidden");
    // React logs the error it caught; nothing else may have gone wrong meanwhile.
    assert.deepEqual(errors.splice(errorsBefore).filter(message => !/Test fault|error boundary/i.test(message)), []);
  }

  // Three renderer crashes in a minute show the crash page, which has no
  // working bridge; its Quit quits and its Reload brings the app back (#771).
  async function checkCrashLoop() {
    const loaded = () => new Promise(resolve => window.webContents.once('did-finish-load', resolve));
    for (let crash = 1; crash <= 3; crash++) {
      const reloaded = loaded();
      window.webContents.forcefullyCrashRenderer();
      await reloaded;
      if (crash < 3) await until("!!document.getElementById('input')");
    }
    assert.match(window.webContents.getURL(), /\/crashed\.html\?pack=/);
    assert.match(await js("document.getElementById('pack-path').textContent"), /orion-debug-.+-incident-renderer_gone\.txt$/);
    assert.equal(await js("window.orion.chats.list().then(() => 'answered', error => error.message)"), 'Untrusted desktop request.');
    await shot('crash-page');
    const realQuit = app.quit;
    let quitAsked = false;
    app.quit = () => { quitAsked = true; };
    try {
      await js("document.getElementById('quit').click()");
      await waitFor(() => quitAsked);
    } finally { app.quit = realQuit; }
    const reloaded = loaded();
    await js("document.getElementById('reload').click()");
    await reloaded;
    await until("!!document.getElementById('input') && !!document.querySelector('[data-chat-id].selected')");
    assert.match(window.webContents.getURL(), /\/dist\/index\.html$/);
  }
  const chatItem = id => `document.querySelector('[data-chat-id=${JSON.stringify(id)}]')`;
  // The menu also points to work from a previous window that needs attention.
  const selectedIs = id => `document.querySelector('[data-chat-id].selected')?.dataset.chatId === ${JSON.stringify(id)}`;
  const workIsOpen = id => `window.orion.chats.list().then(view => view.chats.some(item => item.id === ${JSON.stringify(id)} && !item.settled))`;
  async function openEarlier(id) {
    if (await js(`!!${chatItem(id)}`)) await js(`${chatItem(id)}.querySelector('.chat-open').click()`);
    else {
      await botOptions('main');
      const row = `document.querySelector('.bot-options [data-work-id=${JSON.stringify(id)}]')`;
      if (await js(`!!${row}`)) await js(`${row}.click()`);
      else {
        // Idle, unpinned fixture conversations have no navigation entry.
        await key({ key: 'Escape' }, "document.activeElement");
        await js(`window.orion.chats.activate(${JSON.stringify(id)})`);
        await clickBot('#bots-list [data-bot-id=main] .chat-open');
      }
    }
    await until(`${selectedIs(id)} && !!document.getElementById('conversation')`);
  }
  // Seed a second open session through the existing API, as on upgrade.
  async function seedOpenWork() {
    const id = await js("window.orion.chats.create().then(item => item.id)");
    await until(`${selectedIs(id)} && !!document.getElementById('input') && !document.querySelector('#messages .turn')`);
    assert.equal(await js("document.querySelectorAll('#bots-list [data-bot-id=main]').length"), 1);
    return id;
  }
  // The newest reply in the shown chat.
  await js("window.lastTurn = () => [...document.querySelectorAll('#messages .turn')].at(-1) ?? document.createElement('div'); true");
  const answerText = "lastTurn().querySelector('.answer')?.textContent ?? ''";
  const idle = "document.getElementById('stop')?.hidden === true && document.getElementById('status')?.textContent === ''";

  // The command menu and message recall (#211), shortcuts and text size
  // (#208), Copy (#214), a reply's files (#215) and Help (#219), in the shown
  // chat (chatId). Nothing here opens the file manager.
  async function checkChatConveniences(chatId) {
    const messages = () => js("document.querySelectorAll('#messages .message, #messages .turn').length");
    // Every desktop command, scrollable; terminal-only ones are not offered.
    await fill('#input', '/');
    await until("document.querySelectorAll('#suggestions [role=option]').length > 25");
    assert.equal(await js("[...document.querySelectorAll('#suggestions strong')].some(node => node.textContent === '/exit')"), false);
    assert.equal(await js("getComputedStyle(document.getElementById('suggestions')).overflowY"), 'auto');
    await fill('#input', '/sch');
    await until("document.querySelector('#suggestions strong')?.textContent === '/schedule'");
    assert.match(await js("document.querySelector('#suggestions .suggestion-usage')?.textContent ?? ''"), /list\|pause/);
    await fill('#input', '');
    // A reply that writes a file lists it; Copy copies the reply's Markdown.
    // The chat works in a folder of the stand-in home, and the model names
    // the file by its absolute path there (#342).
    const notesFolder = join(fixture, 'Smoke notes');
    mkdirSync(notesFolder, { recursive: true });
    const realOpenDialog = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [notesFolder] });
    try { assert.equal(await js(`window.orion.chats.pickDirectory(${JSON.stringify(chatId)})`), notesFolder); }
    finally { dialog.showOpenDialog = realOpenDialog; }
    summaryPath = join(notesFolder, 'smoke-summary.md');
    await send('Write the summary file');
    for (let i = 0; i < 1200 && !(await js(idle)); i++) {
      if (await js("document.getElementById('confirm')?.getAttribute('aria-disabled') === 'false'")) await js("document.getElementById('confirm').click()");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    await until("(lastTurn().querySelector('.reply-file-name')?.textContent ?? '') === 'smoke-summary.md'");
    assert.equal(await js("lastTurn().querySelector('.reply-file-kind').textContent"), 'Created');
    // Written in the chat's folder: the row says which, and the file is there.
    const written = join(await js("lastTurn().querySelector('.reply-file-folder').textContent"), 'smoke-summary.md');
    assert.equal(written, summaryPath);
    assert.equal(readFileSync(written, 'utf8'), '# Summary\n');
    await shot('reply-files');
    rmSync(written, { force: true });
    assert.equal(await js(`window.orion.chats.clearDirectory(${JSON.stringify(chatId)})`), null);
    await stayBehind();
    await watchClipboard(async copied => {
      await window.webContents.executeJavaScript("lastTurn().querySelector('.message-actions button').click()", true);
      // The answer (after the file step the fixture model sends its usual
      // reply) copies as its Markdown source, not the rendered text.
      const lines = text => text.replace(/\r\n/g, '\n');
      assert.ok(await copiedBecomes(copied, text => lines(text).startsWith('## Ready\n\nA **clean** reply with [the docs](https://example.com/docs)')), 'a reply copies as its Markdown');
      await openMenuFor('copy-conversation');
      await window.webContents.executeJavaScript("document.getElementById('copy-conversation').click()", true);
      assert.ok(await copiedBecomes(copied, text => lines(text).includes('### You\n\nWrite the summary file\n\n### Orion\n\n## Ready\n\nA **clean** reply')),
        'the conversation copies as Markdown, without the work steps');
    });
    await closeMenu();
    // Show in folder takes only an id this chat recorded.
    assert.match(await js(`window.orion.chats.revealFile(${JSON.stringify(chatId)}, 987654).then(() => 'revealed', error => error.message)`), /This bot has no record of that file/);
    await openMenuFor('folder-open', 'attach');
    assert.match(await js("document.getElementById('folder-open').textContent"), /^Open /, 'the attach menu opens the folder');
    await closeMenu('attach');
    // Up in the empty box brings back the message sent before.
    await fill('#input', '');
    await key({ key: 'ArrowUp' }, "document.getElementById('input')");
    await until("document.getElementById('input').value === 'Write the summary file'");
    await fill('#input', '');
    // /help opens Help and adds nothing to the conversation; typing narrows it.
    const before = await messages();
    await send('/help '); // the space closes the command menu, so Enter sends
    await until("document.querySelector('.help-article .help-title')?.textContent === 'Commands'");
    const everything = await js("document.querySelectorAll('.help-topic').length");
    assert(everything > 12, `Help lists the manual's topics (${everything})`);
    await fill('.help-page input[type=search]', 'notebook');
    await until(`document.querySelectorAll('.help-topic').length < ${everything} && [...document.querySelectorAll('.help-topic')].some(node => node.textContent === 'Bots and scheduled tasks')`);
    assert.equal(await js("document.querySelector('.help-article').innerHTML.includes('<script')"), false);
    await shot('help');
    // Ctrl+/ shows shortcuts and Ctrl+Shift+K finds a bot.
    await key({ key: '/', ctrlKey: true });
    await until("document.querySelector('.help-article .help-title')?.textContent === 'Keyboard shortcuts'");
    // Help's home (#758): six "How do I…" cards first, and the pages for
    // administrators and developers folded away at the end. A card opens its
    // guide, read from the program's own docs folder.
    await js("document.getElementById('help-home-button').click()");
    await until("document.querySelectorAll('#help-home .help-card').length === 6");
    assert.equal(await js("document.querySelector('#help-home .help-admin')?.open"), false, 'the maintainer pages are not on the first screen');
    assert.equal(await js("[...document.querySelectorAll('#help-home .help-admin .help-link')].some(node => node.textContent === 'Maintaining Orion')"), true);
    await shot('help-home');
    await js("document.querySelector('#help-home .help-card[data-topic=\"research\"]').click()");
    await until("document.querySelector('.help-article .help-title')?.textContent === 'Ask for research'");
    assert.equal(await js("document.querySelector('.help-article').innerHTML.includes('<script')"), false);
    await key({ key: 'K', ctrlKey: true, shiftKey: true });
    await until("document.activeElement?.id === 'sidebar-search'");
    await js(`${chatItem(chatId)}.querySelector('.chat-open').click()`);
    await until("!!document.getElementById('conversation')");
    assert.equal(await messages(), before, '/help added nothing to the conversation');
    // Text size: steps, is remembered, and is not a single key.
    await key({ key: '=', ctrlKey: true });
    await until("document.querySelector('.toast[role=status]')?.textContent.includes('Text size 110%')");
    assert.equal(window.webContents.getZoomLevel(), 0.5);
    assert.equal(JSON.parse(readFileSync(join(fixture, '.edith/desktop-zoom.json'), 'utf8')).zoomLevel, 0.5);
    await key({ key: '0', ctrlKey: true });
    await until("document.querySelector('.toast')?.textContent.includes('Text size 100%')");
    assert.equal(window.webContents.getZoomLevel(), 0);
    await key({ key: '=' });
    assert.equal(window.webContents.getZoomLevel(), 0, 'no single key acts');
  }

  // A task uses the profile that started it, with fresh tabs for each run.
  async function checkScheduledBrowser(botId, otherTab, expected) {
    const { browserHost } = await import('../src/browser/host.js');
    const { spawnJobProcess } = await import('../src/scheduler.js');
    const { browserRunServer } = await import('../src/browser/run-channel.js');
    const { addJob, removeJob } = await import('../src/schedule.js');
    const { computerFor } = await import('../src/desktop/bots-data.js');
    const tabsBefore = (await browserState()).tabs.map(tab => tab.id);
    smokeOtherTab = otherTab;
    const job = addJob({ botId, name: 'Portal run check', schedule: 'every 1h', prompt: 'Portal run check: read the account page of the supplier website.',
      workspace: fixture, approvalMode: 'auto' });
    try {
      const serve = browserRunServer(browserHost, computerFor(job.ownerBotId));
      const run = await spawnJobProcess(job, { serve, timeoutMs: 90_000 });
      assert.equal(run.reply, `Run report: Signed in as ${expected}; tabs 1; other tab hidden; show refused.`, JSON.stringify(run));
      assert.deepEqual((await browserState()).tabs.map(tab => tab.id), tabsBefore, 'only the task’s tab closed');
    } finally { removeJob(job.id); }
  }

  // The panel and the browser tool work in the same tabs, shown or not.
  async function checkBrowser() {
    const site = endpoint.replace(/\/v1$/, '');
    // Approves whatever Orion asks until the run ends; returns what it asked.
    const approveUntilIdle = async () => {
      const asked = [];
      for (let i = 0; i < 1200; i++) {
        if (await js("!!document.getElementById('confirm')")) {
          asked.push(await js("document.getElementById('prompt').textContent"));
          // Approve accepts nothing for a moment after a prompt appears: a
          // click in that moment is ignored, and the prompt stays.
          const early = await js("(button => button.getAttribute('aria-disabled') === 'true' && (button.click(), true))(document.getElementById('confirm'))");
          if (early) assert.equal(await js("!!document.getElementById('confirm')"), true, 'a click as the prompt appears does not approve it');
          await until("document.getElementById('confirm')?.getAttribute('aria-disabled') === 'false'");
          await js("document.getElementById('confirm').click()");
          await until("!document.getElementById('confirm')");
        } else if (await js(idle)) return asked;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error('The browser run did not finish.');
    };
    assert.equal(window.contentView.children.length, 0, 'no page is shown before the panel opens');
    assert.deepEqual(await browserState(), { chatId: (await js('window.orion.chats.list()')).activeChatId,
      tabs: [], activeTabId: null, downloads: [], maxAgentTabs: 8, waiting: [], waitingTabs: [], paused: [] });
    assert.match(await js("window.orion.browser.navigate('tab-1', 'x').then(() => 'accepted', error => error.message)"), /Invalid tab/);
    assert.match(await js("window.orion.browser.setBounds({ x: 0, y: 0, width: 999999, height: 600 }).then(() => 'accepted', error => error.message)"), /Invalid browser bounds/);
    assert.match(await js("window.orion.browser.setBounds({ x: 0, y: 0, width: 5000, height: 600 }).then(() => 'accepted', error => error.message)"), /Invalid browser bounds/);

    // The panel opens beside the chat; the sidebar makes room for it.
    await js("document.getElementById('browser-toggle').click()");
    await until("!!document.querySelector('#browser-panel .browser-empty') && document.querySelector('.app-shell').classList.contains('browser-open')");
    await until("!document.getElementById('sidebar') || getComputedStyle(document.getElementById('sidebar')).display === 'none'");
    assert.equal(await js("document.querySelector('.app-shell').classList.contains('browser-solo')"), false, 'chat and browser sit side by side');
    assert.equal(await js('document.documentElement.scrollWidth <= innerWidth'), true);
    await shot('browser-empty');
    assert.equal(await js("document.querySelector('#browser-profile .caption').textContent"), 'Shared sign-ins');
    await clickBot('#browser-profile');
    await until("document.querySelector('#browser-more h2')?.textContent === 'Shared with other bots'");
    await shot('browser-profile');
    await key({ key: 'Escape' }, "document.getElementById('browser-profile')");
    await until("!document.getElementById('browser-more') && document.activeElement.id === 'browser-profile'");
    assert.ok(await js("!!document.getElementById('browser-panel')"));

    // The user opens a page from the address bar: it shows over the stage.
    await fill('#browser-address', `${site}/site/form`);
    await js("document.querySelector('.browser-address').requestSubmit()");
    await until("document.querySelector('.browser-tab.selected .browser-tab-title')?.textContent === 'Smoke portal'");
    await until("!!document.getElementById('browser-stage')");
    for (let i = 0; i < 80 && window.contentView.children.length !== 1; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(window.contentView.children.length, 1, 'the shown tab is a view in the window');
    const stage = await js("(() => { const rect = document.getElementById('browser-stage').getBoundingClientRect(); return { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.floor(rect.width), height: Math.floor(rect.height) }; })()");
    assert.deepEqual(window.contentView.children[0].getBounds(), stage, 'the page covers exactly the stage');
    // Larger text (#208): the page still lines up with its panel.
    await js("window.orion.zoom('in')");
    const zoomedStage = () => js("(() => { const rect = document.getElementById('browser-stage').getBoundingClientRect(); return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }; })()");
    const lined = async () => {
      const css = await zoomedStage(), view = window.contentView.children[0].getBounds(), factor = window.webContents.getZoomFactor();
      return Math.abs(view.x - css.left * factor) <= 2 && Math.abs(view.y - css.top * factor) <= 2
        && Math.abs(view.x + view.width - css.right * factor) <= 2 && Math.abs(view.y + view.height - css.bottom * factor) <= 2;
    };
    for (let i = 0; i < 200 && !(await lined()); i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(await lined(), true, 'with larger text the page still covers the stage');
    await js("window.orion.zoom('reset')");
    for (let i = 0; i < 200 && !(await lined()); i++) await new Promise(resolve => setTimeout(resolve, 25));
    const page = tabContents(`${site}/site/form`);
    assert.ok(page, 'the tab loaded the page');
    // A page in the browser gets no bridge, no Node, and a plain browser identity.
    assert.equal(await page.executeJavaScript('typeof window.orion + typeof window.require + typeof window.process'), 'undefinedundefinedundefined');
    assert.doesNotMatch(await page.executeJavaScript('navigator.userAgent'), /Electron|Orion|Orion/i);
    assert.equal(await js("document.getElementById('browser-address').value"), `${site}/site/form`);
    // Its profile is Orion's own folder, and the user's typing reaches the page.
    assert.equal(existsSync(join(fixture, '.edith', 'browser')), true, 'the browser profile lives in ~/.edith/browser');
    // A key reaches the page only while its window has the operating
    // system's focus (--os-focus); otherwise text is put into the field the
    // page has focused, as an input method would.
    await stayBehind();
    await page.executeJavaScript("document.getElementById('name').focus(); document.getElementById('name').value = ''");
    assert.equal(await page.executeJavaScript("document.activeElement?.id"), 'name', 'the shown page focuses its field');
    if (osFocus) { window.focus(); page.focus(); page.sendInputEvent({ type: 'char', keyCode: 'Z' }); }
    else page.insertText('Z');
    for (let i = 0; i < 80 && await page.executeJavaScript("document.getElementById('name').value") !== 'Z'; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(await page.executeJavaScript("document.getElementById('name').value"), 'Z', 'typing in the shown page works');
    await page.executeJavaScript("document.getElementById('name').value = 'Old name'");
    await shot('browser-panel');
    const pause = () => new Promise(resolve => setTimeout(resolve, 25));
    const status = () => js("document.getElementById('browser-status')?.dataset.kind ?? null");
    const commandKey = process.platform === 'darwin' ? 'meta' : 'control';
    const panelKey = init => js(`document.getElementById('browser-address').dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ bubbles: true, cancelable: true, [process.platform === 'darwin' ? 'metaKey' : 'ctrlKey']: true, ...init })}))`);

    // The link under the pointer is named in the line under the page, its
    // host first; nothing is drawn over the page (#847).
    const ordersLink = await page.executeJavaScript("(() => { const box = document.querySelector('a[href=\"/site/orders\"]').getBoundingClientRect(); return { x: Math.round(box.left + 4), y: Math.round(box.top + box.height / 2) }; })()");
    for (let i = 0; i < 80 && await status() !== 'link'; i++) { page.sendInputEvent({ type: 'mouseMove', x: ordersLink.x, y: ordersLink.y }); await new Promise(resolve => setTimeout(resolve, 50)); }
    assert.equal(await status(), 'link', 'the link under the pointer is named under the page');
    assert.deepEqual(await js("[...document.querySelectorAll('#browser-status .browser-status-host, #browser-status .browser-status-path')].map(node => node.textContent)"), [new URL(site).host, '/site/orders']);
    assert.deepEqual((await browserState()).tabs[0].link, { url: `${site}/site/orders`, agent: false });
    await shot('browser-link');
    for (let i = 0; i < 80 && await status() === 'link'; i++) { page.sendInputEvent({ type: 'mouseMove', x: 300, y: 4 }); await new Promise(resolve => setTimeout(resolve, 50)); }
    assert.notEqual(await status(), 'link', 'off the link, the line is clear');

    // Page zoom: Ctrl+= in the page zooms the page, not Orion's text;
    // Ctrl+- in the panel does too, and the chip in the address resets it.
    page.focus();
    page.sendInputEvent({ type: 'keyDown', keyCode: '=', modifiers: [commandKey] });
    await until("document.getElementById('browser-zoom')?.textContent === '110 %'");
    assert.equal(Math.round(page.getZoomFactor() * 100), 110, 'the page is zoomed');
    assert.equal(window.webContents.getZoomLevel(), 0, "Orion's text size is unchanged");
    assert.equal(await status(), 'zoom');
    await panelKey({ key: '-' });
    await panelKey({ key: '-' });
    await until("document.getElementById('browser-zoom')?.textContent === '90 %'");
    assert.equal(window.webContents.getZoomLevel(), 0, "the panel's zoom keys leave Orion's text alone");
    await shot('browser-zoom');
    await js("document.getElementById('browser-zoom').click()");
    await until("!document.getElementById('browser-zoom')");
    assert.equal(Math.round(page.getZoomFactor() * 100), 100);

    // Bookmarks: the star saves the page the user is on; the list under the
    // toolbar says where each one leads, and the page moves down for it.
    assert.deepEqual(await js('window.orion.browser.bookmarks()'), []);
    assert.match(await js("window.orion.browser.removeBookmark('1').then(() => 'accepted', error => error.message)"), /Invalid bookmark/);
    assert.match(await js("window.orion.browser.openBookmark('b7').then(() => 'accepted', error => error.message)"), /no longer saved/);
    assert.equal(await js("document.getElementById('browser-bookmark').getAttribute('aria-pressed')"), 'false');
    await js("document.getElementById('browser-bookmark').click()");
    await until("document.getElementById('browser-bookmark').getAttribute('aria-pressed') === 'true'");
    assert.equal((await browserState()).tabs[0].bookmark, 'b1');
    assert.deepEqual(await js('window.orion.browser.bookmarks()'), [{ id: 'b1', url: `${site}/site/form`, title: 'Smoke portal', note: '', folder: '', by: 'user' }]);
    assert.equal(JSON.parse(readFileSync(join(fixture, '.edith', 'bookmarks.json'), 'utf8')).bookmarks.length, 1, 'bookmarks are kept in ~/.edith/bookmarks.json');
    // The star also opens its editor: a strip under the toolbar with the
    // name, a folder (one level) and the note Orion reads (#847).
    await until("!!document.getElementById('browser-bookmark-editor')");
    assert.equal(await js("document.querySelector('#browser-bookmark-editor input').value"), 'Smoke portal');
    await fill('#browser-bookmark-editor input[list]', 'Suppliers');
    await shot('browser-bookmark-editor');
    await js("document.getElementById('browser-bookmark-editor').requestSubmit()");
    await until("!document.getElementById('browser-bookmark-editor')");
    assert.equal((await js('window.orion.browser.bookmarks()'))[0].folder, 'Suppliers');
    const storedBookmark = JSON.parse(readFileSync(join(fixture, '.edith', 'bookmarks.json'), 'utf8'));
    assert.deepEqual([storedBookmark.version, storedBookmark.bookmarks[0].folder], [1, 'Suppliers'], 'a folder is a field of the version 6.4 reads');
    // The Library (#848) takes the page's place while it is open: the page
    // is out of view, nothing is drawn over it. It opens on This chat.
    const sectionShown = () => js("document.querySelector('#browser-library .browser-lib-tabs [aria-pressed=true]')?.dataset.section ?? null");
    const pageShown = async shown => {
      for (let i = 0; i < 80 && window.contentView.children.length !== (shown ? 1 : 0); i++) await pause();
      assert.equal(window.contentView.children.length, shown ? 1 : 0, shown ? 'the page is back in view' : 'the page is out of view');
    };
    await js("document.getElementById('browser-library-toggle').click()");
    await until("!!document.getElementById('browser-library')");
    assert.equal(await sectionShown(), 'chat');
    await pageShown(false);
    await js("document.querySelector('#browser-library [data-section=bookmarks]').click()");
    await until("document.querySelector('#browser-library .browser-bookmark-title')?.textContent === 'Smoke portal'");
    assert.equal(await js("document.querySelector('#browser-library .browser-bookmark-detail').textContent"), new URL(site).host);
    await shotAcross('browser-library-bookmarks');
    // History: Orion's own list of the pages visited, by day, saying
    // which chat; kept in ~/.edith/browser-visits.json, not in the profile.
    await js("document.querySelector('#browser-library [data-section=history]').click()");
    await until("[...document.querySelectorAll('#browser-library .browser-row-title')].some(node => node.textContent === 'Smoke portal')");
    assert.match(await js("[...document.querySelectorAll('#browser-library .browser-row')].find(row => row.querySelector('.browser-row-title').textContent === 'Smoke portal').querySelector('small').textContent"),
      new RegExp(`^${new URL(site).host.replace(/[.]/g, '[.]')} · .* · in this session$`));
    // A previous visit may already be on disk. Wait for this batch to flush.
    const visitsFile = join(fixture, '.edith', 'browser-visits.json');
    const visitSaved = () => existsSync(visitsFile) && JSON.parse(readFileSync(visitsFile, 'utf8')).visits
      .some(visit => visit.url === `${site}/site/form` && visit.title === 'Smoke portal');
    for (let i = 0; i < 160 && !visitSaved(); i++) await pause();
    assert.ok(visitSaved(), 'the visit is in its own file');
    await shotAcross('browser-library-history');
    // The data export (Settings, Move to another computer) carries the
    // history, the bookmarks and the desktop preferences, never the browser
    // profile with its cookies and site data (#757).
    {
      const exportParent = join(fixture, 'Smoke exports');
      mkdirSync(exportParent, { recursive: true });
      const realOpenDialog = dialog.showOpenDialog;
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [exportParent] });
      let exported;
      try { exported = JSON.parse(await js('window.orion.dataExport(false).then(JSON.stringify)')); }
      finally { dialog.showOpenDialog = realOpenDialog; }
      const labels = exported.categories.map(category => category.label);
      for (const label of ['Browser history', 'Browser bookmarks', 'Desktop preferences']) assert.ok(labels.includes(label), `the export holds ${label}: ${labels.join(', ')}`);
      const exportedData = readdirSync(exported.folder).find(name => /-data$/.test(name));
      const exportedVisits = JSON.parse(readFileSync(join(exported.folder, exportedData, 'browser-visits.json'), 'utf8'));
      assert.ok(exportedVisits.visits.some(visit => visit.url === `${site}/site/form`), 'the exported history lists the visit');
      assert.equal(typeof JSON.parse(readFileSync(join(exported.folder, exportedData, 'desktop-preferences.json'), 'utf8')).showUsage, 'boolean');
      assert.equal(existsSync(join(exported.folder, exportedData, 'browser')), false, 'never the browser profile');
      removeTreeSync(exportParent, { maxRetries: 5 });
    }
    // Escape (or "Page") brings the page back.
    await js("document.querySelector('#browser-library input[type=search]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))");
    await until("!document.getElementById('browser-library')");
    await pageShown(true);

    // Typing in the address bar searches the Library in the page's place:
    // this chat's other tabs, bookmarks, visited pages, the web, and asking
    // Orion, which only puts the text in the message box (#848).
    const addressKey = key => js(`document.getElementById('browser-address').dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }))`);
    const typeSmoke = async () => {
      await js("document.getElementById('browser-address').focus()");
      await fill('#browser-address', 'smoke');
      await until("!!document.querySelector('#browser-suggest [role=option]')");
    };
    await typeSmoke();
    const groups = await js("[...document.querySelectorAll('#browser-suggest .browser-group')].map(node => node.textContent)");
    assert.equal(groups[0], 'Bookmarks', JSON.stringify(groups));
    assert.equal(groups.at(-1), 'More');
    assert.deepEqual((await js("[...document.querySelectorAll('#browser-suggest [role=option] .browser-row-title')].map(node => node.textContent)")).slice(-2), ['Search the web for "smoke"', 'Ask Orion about “smoke”']);
    await pageShown(false);
    await shotAcross('browser-suggestions', typeSmoke);
    await typeSmoke();
    await addressKey('ArrowDown');
    await until("document.getElementById('browser-address').getAttribute('aria-activedescendant') === 'browser-suggestion-0'");
    assert.equal(await js("document.getElementById('browser-suggestion-0').getAttribute('aria-selected')"), 'true');
    await addressKey('Escape');
    await until("!document.getElementById('browser-suggest')");
    await pageShown(true);
    assert.equal(await js("document.getElementById('browser-address').value"), `${site}/site/form`, 'Escape puts the address back');
    await js("document.getElementById('browser-address').focus()");
    await fill('#browser-address', 'compare the order totals');
    await until("[...document.querySelectorAll('#browser-suggest [role=option]')].at(-1)?.textContent.startsWith('Ask Orion')");
    await js("[...document.querySelectorAll('#browser-suggest [role=option]')].at(-1).click()");
    await until("document.getElementById('input')?.value === 'compare the order totals'");
    assert.equal(await js("document.activeElement?.id === 'browser-address'"), false, 'the address bar lets go');
    await until(`document.getElementById('browser-address').value === ${JSON.stringify(`${site}/site/form`)}`);
    await pageShown(true);
    await fill('#input', '');

    // A page's own dialog is answered in the panel, not in a native window,
    // and the page waits for the answer.
    page.executeJavaScript("document.getElementById('del').click()").catch(() => {});
    await until("document.querySelector('.browser-dialog .browser-dialog-message')?.textContent === 'Delete order 1042?'");
    assert.equal(await js("document.querySelector('.browser-tab.selected .browser-tab-alert')?.textContent"), '!');
    const firstPromptTab = (await browserState()).tabs[0];
    assert.equal(firstPromptTab.dialog.type, 'confirm');
    const { default: browserFeature } = await import('../src/features/browser.js');
    const { bindFeatureHandlers } = await import('../src/features/index.js');
    const { browser: browserTool } = bindFeatureHandlers({}, 'dialog-smoke');
    const approvalContext = { chatId: await selectedChat() };
    const acceptDialog = { operation: 'dialog', tab: firstPromptTab.id, accept: true };
    const dialogApproval = await browserFeature.definitions[0].approvalDetail(acceptDialog, approvalContext);
    assert.match(dialogApproval.approval_text, /Delete order 1042/);
    // The message box had focus, so it keeps it: no key meant for it answers the page (#463).
    assert.equal(await js("document.activeElement?.id"), 'input', 'a page dialog does not take focus from a field');
    await shot('browser-dialog');
    // OK accepts nothing for a moment after the question appears.
    await until("document.querySelector('.browser-dialog button[type=submit]')?.getAttribute('aria-disabled') === 'false'");
    await js("document.querySelector('.browser-dialog button[type=submit]').click()");
    await until("!document.querySelector('.browser-dialog')");
    for (let i = 0; i < 80 && await page.executeJavaScript("document.getElementById('out').textContent") !== 'Deleted'; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(await page.executeJavaScript("document.getElementById('out').textContent"), 'Deleted', 'OK answers the confirm');

    // The same question asked again must ignore a late click on the first one.
    const repeatedPrompt = page.executeJavaScript("confirm('Delete order 1042?')");
    await until("!!document.querySelector('.browser-dialog')");
    const nextPromptTab = (await browserState()).tabs[0];
    assert.notEqual(nextPromptTab.dialog.id, firstPromptTab.dialog.id);
    assert.equal(await js(`window.orion.browser.answerDialog('${firstPromptTab.id}', ${firstPromptTab.dialog.id}, true)`), false);
    // Another call learns about the new question. The approval of the old
    // one must still be bound to the question its prompt described.
    const observed = await browserTool({ operation: 'snapshot', tab: firstPromptTab.id }, { chatId: approvalContext.chatId });
    assert.match(observed.error, /Delete order 1042/);
    const delayed = await browserTool(acceptDialog, approvalContext);
    assert.equal(delayed.not_executed, true);
    assert.match(delayed.error, /dialog changed/i);
    assert.equal((await browserState()).tabs[0].dialog.id, nextPromptTab.dialog.id);
    const freshContext = { chatId: approvalContext.chatId };
    const dismissDialog = { ...acceptDialog, accept: false };
    await browserFeature.definitions[0].approvalDetail(dismissDialog, freshContext);
    const dismissed = await browserTool(dismissDialog, freshContext);
    assert.deepEqual(dismissed.answered, { type: 'confirm', accepted: false });
    assert.equal(await repeatedPrompt, false, 'the second question received only its own answer');
    await until("!document.querySelector('.browser-dialog')");

    // A site asks for a client certificate (a smart card): the user chooses
    // it in the panel. Electron's request is stood in for here; the choice
    // is the certificate object itself, which never reaches the renderer.
    const cardCertificates = [
      { subject: { commonName: 'DOE.JANE.Q.1234567890' }, issuer: { commonName: 'DOD EMAIL CA-70' }, serialNumber: '0A', validExpiry: 4102444800, data: 'x' },
      { subject: { commonName: 'DOE.JANE.Q.1234567890' }, issuer: { commonName: 'DOD ID CA-70' }, serialNumber: '0B', validExpiry: 4102444800, data: 'x' },
    ];
    const askForCertificate = contents => {
      const asked = { prevented: false, answers: [] };
      app.emit('select-client-certificate', { preventDefault() { asked.prevented = true; } }, contents, 'portal.example.mil:443', cardCertificates, (...chosen) => asked.answers.push(chosen));
      return asked;
    };
    const fromApp = askForCertificate(window.webContents);
    assert.deepEqual([fromApp.prevented, fromApp.answers], [true, [[]]], "a request that is not from the browser's tabs gets no certificate");
    const fromSite = askForCertificate(page);
    assert.equal(fromSite.prevented, true, 'no certificate is sent without asking');
    await until("document.querySelectorAll('.browser-certificate .browser-certificate-choice').length === 2");
    assert.match(await js("document.querySelector('.browser-certificate .browser-dialog-origin').textContent"), /^portal\.example\.mil asks for a certificate/);
    assert.match(await js("document.querySelectorAll('.browser-certificate-detail')[1].textContent"), /Issued by DOD ID CA-70/);
    assert.equal(await js("document.querySelector('.browser-tab.selected .browser-tab-alert')?.textContent"), '!');
    const { id: shownTab, certificate: certificateRequest } = (await browserState()).tabs[0];
    assert.deepEqual(Object.keys(certificateRequest.choices[0]).sort(), ['expired', 'expires', 'issuer', 'name', 'serial', 'uses'], 'the renderer gets descriptions, not certificates');
    assert.match(await js(`window.orion.browser.chooseCertificate(${JSON.stringify(shownTab)}, 'request', 0).then(() => 'accepted', error => error.message)`), /Invalid certificate choice/);
    assert.match(await js(`window.orion.browser.chooseCertificate(${JSON.stringify(shownTab)}, ${JSON.stringify(certificateRequest.id)}, 7).then(() => 'accepted', error => error.message)`), /not one of the choices/);
    assert.equal(fromSite.answers.length, 0, 'a refused choice answers nothing');
    await shot('browser-certificate');
    await js("document.querySelectorAll('.browser-certificate input[type=radio]')[1].click()");
    await until("document.querySelector('.browser-certificate button[type=submit]')?.getAttribute('aria-disabled') === 'false'");
    await js("document.querySelector('.browser-certificate button[type=submit]').click()");
    await until("!document.querySelector('.browser-certificate')");
    assert.deepEqual(fromSite.answers, [[cardCertificates[1]]], 'the site gets the certificate the user chose');
    // Continuing without one answers with no certificate; a request left
    // waiting when the load is stopped is forgotten, not answered.
    const declined = askForCertificate(page);
    await until("!!document.querySelector('.browser-certificate')");
    await js("document.querySelector('.browser-certificate .outline-button').click()");
    await until("!document.querySelector('.browser-certificate')");
    assert.deepEqual(declined.answers, [[]]);
    const abandoned = askForCertificate(page);
    await until("!!document.querySelector('.browser-certificate')");
    await js(`window.orion.browser.stop(${JSON.stringify(shownTab)})`);
    await until("!document.querySelector('.browser-certificate')");
    assert.equal(abandoned.answers.length, 0);
    // A page's Bluetooth request is cancelled, never answered with the first device found (#395).
    const bluetooth = { prevented: false, chosen: [] };
    page.emit('select-bluetooth-device', { preventDefault() { bluetooth.prevented = true; } }, [{ deviceId: 'AA:BB', deviceName: 'Headset' }], (id) => bluetooth.chosen.push(id));
    assert.deepEqual(bluetooth, { prevented: true, chosen: [''] }, 'no Bluetooth device is chosen for a page');

    // Find in page: Ctrl+F in the page opens the bar under the toolbar, which
    // counts the matches; Escape closes it.
    await stayBehind();
    if (osFocus) page.focus();
    page.sendInputEvent({ type: 'keyDown', keyCode: 'F', modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] });
    await until("!!document.querySelector('.browser-find input') && document.activeElement === document.querySelector('.browser-find input')");
    await fill('.browser-find input', 'order');
    // The search starts where the page's focus is (the Delete order button), as in other browsers.
    await until("/^[1-3] of 3$/.test(document.querySelector('.browser-find-status')?.textContent ?? '')");
    await shot('browser-find');
    await js("document.querySelector('.browser-find input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await until("!document.querySelector('.browser-find')");
    assert.equal(await page.executeJavaScript("document.getElementById('out').textContent"), 'Deleted', 'finding changes nothing on the page');

    // A page that cannot be loaded: the panel says why, in place of an empty
    // page, and offers to try again. A closed tab can be opened again.
    const closedPort = await new Promise(resolve => { const probe = createServer(); probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); }); });
    const unreachable = `http://127.0.0.1:${closedPort}/`;
    const failedTab = await js(`window.orion.browser.open(${JSON.stringify(unreachable)})`);
    await until(`document.querySelector('.browser-failed h2')?.textContent === "This site didn't connect"`);
    for (let i = 0; i < 80 && window.contentView.children.length !== 0; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(window.contentView.children.length, 0, 'the message about the failed load stays in view');
    // The address reaches the bar with the tab's next state, which can come
    // after the message on a slow machine.
    for (let i = 0; i < 200 && await js("document.getElementById('browser-address').value") !== unreachable; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(await js("document.getElementById('browser-address').value"), unreachable, 'the address bar keeps the address that failed');
    assert.equal((await browserState()).tabs.find(tab => tab.id === failedTab).failed.error, 'ERR_CONNECTION_REFUSED');
    assert.equal(await js("document.querySelector('.browser-failed-host')?.textContent"), new URL(unreachable).host, 'the site in large type');
    assert.equal(await js("[...document.querySelectorAll('.browser-failed-actions button')].map(button => button.textContent).join()"), 'Try again', 'a new tab has no page to go back to');
    await shot('browser-failed');
    await js(`window.orion.browser.close(${JSON.stringify(failedTab)})`);
    await until(`!document.querySelector('.browser-failed')`);
    const reopened = await js('window.orion.browser.reopen()');
    await until(`!!document.querySelector('.browser-failed') && document.querySelector('.browser-tab.selected')?.dataset.tabId === ${JSON.stringify(reopened)}`);
    // The address bar follows the tab one render later (an effect), so it is
    // waited for rather than read at once.
    await until(`document.getElementById('browser-address').value === ${JSON.stringify(unreachable)}`);
    assert.equal(await js(`document.getElementById('browser-address').value`), unreachable, 'the closed tab comes back with its address');
    assert.equal(await js('window.orion.browser.reopen()'), null, 'nothing more to reopen');
    await js(`window.orion.browser.close(${JSON.stringify(reopened)})`);
    await until("(document.querySelectorAll('.browser-tab').length === 1) && !document.querySelector('.browser-failed')");
    for (let i = 0; i < 80 && window.contentView.children.length !== 1; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(window.contentView.children.length, 1, 'the form page is shown again');

    // Native menus are drawn by the system; here they are stood in for, and
    // their rows chosen as the user would.
    const builtMenus = [];
    const buildMenu = Menu.buildFromTemplate;
    Menu.buildFromTemplate = template => { builtMenus.push(template); return { popup() {} }; };
    try {
      // Back's history: right-click (or hold) Back lists the tab's pages.
      const historyTab = await js(`window.orion.browser.open(${JSON.stringify(`${site}/site/orders`)})`);
      await until("document.querySelector('.browser-tab.selected .browser-tab-title')?.textContent === 'Orders'");
      await js(`window.orion.browser.navigate(${JSON.stringify(historyTab)}, ${JSON.stringify(`${site}/site/invoices`)})`);
      await until("document.querySelector('.browser-tab.selected .browser-tab-title')?.textContent === 'Smoke invoices'");
      await js("document.querySelector('.browser-toolbar button[aria-label=Back]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))");
      for (let i = 0; i < 80 && !builtMenus.length; i++) await pause();
      assert.deepEqual(builtMenus[0]?.map(item => item.label), ['Orders'], "Back's history, without the blank page the tab started on");
      builtMenus[0][0].click();
      await until("document.querySelector('.browser-tab.selected .browser-tab-title')?.textContent === 'Orders'");
      // Many tabs: the strip keeps them readable and lists the rest under "+n".
      const extraTabs = [historyTab];
      for (let i = 0; i < 9; i++) extraTabs.push(await js("window.orion.browser.open('')"));
      await until("!!document.getElementById('browser-more-tabs')");
      const strip = await js("({ shown: document.querySelectorAll('.browser-tab').length, more: Number(document.getElementById('browser-more-tabs').textContent.slice(1)), selected: document.querySelector('.browser-tab.selected')?.dataset.tabId })");
      assert.equal(strip.shown + strip.more, 11, `every tab is on the strip or under +n: ${JSON.stringify(strip)}`);
      assert.equal(strip.selected, extraTabs.at(-1), 'the shown tab stays on the strip');
      await shot('browser-many-tabs');
      // Right-click on "+n" lists every tab in a native menu...
      builtMenus.length = 0;
      await js("document.getElementById('browser-more-tabs').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))");
      for (let i = 0; i < 80 && !builtMenus.length; i++) await pause();
      assert.equal(builtMenus[0]?.length, 11, 'the list has every tab of the chat');
      assert.equal(builtMenus[0].filter(item => item.checked).length, 1, 'the shown one is checked');
      // ...and a click opens the Library on This chat: every tab, then the
      // chat's timeline of pages opened and tabs closed (#848).
      await js("document.getElementById('browser-more-tabs').click()");
      await until("document.querySelector('#browser-library .browser-lib-tabs [aria-pressed=true]')?.dataset.section === 'chat'");
      assert.equal(await js("document.querySelectorAll('#browser-library .browser-rows:not(#browser-timeline) > .browser-row').length"), 11, 'This chat lists every tab');
      assert.equal(await js("document.querySelectorAll('#browser-library .browser-rows:not(#browser-timeline) > .browser-row.selected').length"), 1, 'the shown one is marked');
      assert.ok(await js("[...document.querySelectorAll('#browser-timeline .browser-row-title')].some(node => node.textContent === 'You opened Smoke invoices')"), 'the timeline lists the pages opened');
      await shotAcross('browser-library-chat');
      await js("document.querySelector('#browser-library .browser-row-open').click()");
      await until("!document.getElementById('browser-library') && document.querySelector('.browser-tab.selected .browser-tab-title')?.textContent === 'Smoke portal'");
      for (const id of extraTabs) await js(`window.orion.browser.close(${JSON.stringify(id)})`);
      await until("!document.getElementById('browser-more-tabs') && document.querySelectorAll('.browser-tab').length === 1");
    } finally { Menu.buildFromTemplate = buildMenu; }
    for (let i = 0; i < 80 && window.contentView.children.length !== 1; i++) await pause();

    // Something drawn over the stage (the activity drawer) hides the page.
    window.setSize(1000, 800);
    await chooseInMenu('activity-toggle');
    await until("!document.getElementById('activity').hidden");
    for (let i = 0; i < 80 && window.contentView.children.length !== 0; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(window.contentView.children.length, 0, 'the page hides under the drawer');
    assert.match(await js("document.querySelector('.browser-stage-note').textContent"), /hidden while something is open/);
    await js("document.querySelector('#activity .icon-button').click()");
    await until("document.getElementById('activity').hidden");
    window.setSize(1100, 800);
    for (let i = 0; i < 80 && window.contentView.children.length !== 1; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(window.contentView.children.length, 1, 'the page comes back');

    // Orion works in the browser. A malformed call is refused unasked; every
    // change is approved by what it does, not by a bare ref.
    const browserChat = await selectedChat();
    askFor(...['open', 'type', 'click'].map(operation => ({ tool: 'browser', operation })));
    await js("document.getElementById('input').focus()");
    await send('Use the browser');
    const asked = await approveUntilIdle();
    await until(`(${answerText}).includes('Browser result')`);
    assert.match(await js(answerText), /Browser result: Saved: Ada Lovelace, with a screenshot\./);
    // Only the operations named in the rule ask. Looking never asks, and
    // neither does saving a bookmark.
    assert.equal(asked.length, 3, 'only the changes ask');
    assert.deepEqual((await js('window.orion.browser.bookmarks()'))[0], { id: 'b2', url: `${site}/site/orders`, title: 'Open orders', note: 'Check order 1042', folder: '', by: 'agent' });
    assert.equal(asked.some(text => /click needs either a ref/.test(text)), false, 'a malformed call never asks');
    assert.ok(asked[0].includes(`Open ${site}/site/form in a new tab`), 'opening a page says which page');
    assert.ok(/Type "Ada Lovelace" into \[e\d+\] textbox "Full name"/.test(asked[1]) && asked[1].includes('Smoke portal'), 'typing says where');
    assert.ok(/Click \[e\d+\] button "Save"/.test(asked[2]), 'a click names its control');
    const agentPage = webContents.getAllWebContents().filter(contents => !contents.isDestroyed() && contents.getURL() === `${site}/site/form`).find(contents => contents !== page);
    assert.ok(agentPage, 'Orion opened its own tab');
    assert.equal(await agentPage.executeJavaScript("document.getElementById('out').textContent"), 'Saved: Ada Lovelace');
    assert.equal(await agentPage.executeJavaScript('window.typedTrusted'), true, 'typing arrives as real input');
    assert.equal(await page.executeJavaScript("document.getElementById('name').value"), 'Old name', "the user's own tab is untouched");
    assert.equal(await page.executeJavaScript("document.getElementById('out').textContent"), 'Deleted');
    assert.equal((await browserState()).tabs.length, 2);
    assert.equal(await js("document.querySelector('.browser-tab.selected .browser-tab-title').textContent"), 'Smoke portal');
    await js("lastTurn().querySelector('.work-summary').click()");
    await until("lastTurn().querySelectorAll('.step-head').length >= 6");
    const steps = await js("[...lastTurn().querySelectorAll('.step')].map(step => step.textContent).join(' | ')");
    for (const label of ['Opening page', 'Reading page', 'Typing on page', 'Clicking on page', 'Looking at page', 'Saving bookmark']) assert.ok(steps.includes(label), `step ${label}`);
    await shot('browser-run');
    // The tabs in two groups (#848): Orion's, with the 8 it may open, then
    // the user's. A tab's tooltip says who opened it and what Orion did there.
    const agentTabId = (await browserState()).tabs.find(tab => tab.byAgent).id;
    assert.equal(await js("document.getElementById('browser-group-orion')?.textContent"), "Tabs opened by Orion 1/8");
    assert.equal(await js("document.querySelector('#browser-group-orion + .browser-tab')?.dataset.tabId"), agentTabId, "Orion's tab comes first");
    assert.equal(await js("document.querySelector('#browser-group-yours')?.textContent"), 'Yours');
    assert.equal(await js("document.querySelector('#browser-group-yours + .browser-tab .browser-tab-title')?.textContent"), 'Smoke portal');
    assert.match(await js(`document.querySelector('[data-tab-id=${agentTabId}] .browser-tab-open').title`), /Opened by Orion at .* · Orion \w+/);
    await shotAcross('browser-groups');

    // Closing the panel keeps the tabs; Orion still works in them, and the
    // panel stays closed because the user closed it.
    await js("document.getElementById('panel-close').click()");
    await until("!document.getElementById('browser-panel') && getComputedStyle(document.getElementById('sidebar')).display !== 'none'");
    for (let i = 0; i < 80 && window.contentView.children.length !== 0; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(window.contentView.children.length, 0, 'no page is shown with the panel closed');
    await js("document.getElementById('input').focus()");
    await send('Use the browser while it is closed');
    await approveUntilIdle();
    await until(`(${answerText}).includes('Read in the closed browser')`);
    assert.match(await js(answerText), /Read in the closed browser: Order 1042 is open\./);
    assert.equal(await js("!!document.getElementById('browser-panel')"), false, 'the panel stays closed');
    assert.equal(await js("document.activeElement?.id"), 'input', "Orion's browsing never takes the keyboard from the chat");
    assert.equal(window.contentView.children.length, 0);
    assert.equal((await browserState()).tabs.length, 3);

    // Opening the panel again (its one entry point, in the chat header) shows the tabs; closing them empties it.
    await js("document.getElementById('browser-toggle').click()");
    await until("document.querySelectorAll('.browser-tab').length === 3");
    for (const tab of (await browserState()).tabs) await js(`window.orion.browser.close(${JSON.stringify(tab.id)})`);
    await until("!!document.querySelector('#browser-panel .browser-empty')");
    assert.equal(window.contentView.children.length, 0);

    // With no tab open the saved pages are on the panel: the user's, and the
    // one Orion saved, marked as its own. One opens in a tab; × removes one.
    await until("document.querySelectorAll('.browser-empty .browser-bookmark').length === 2");
    assert.deepEqual(await js("[...document.querySelectorAll('.browser-empty .browser-bookmark')].map(row => [row.dataset.bookmarkId, row.querySelector('.browser-bookmark-title').textContent, row.querySelector('.tag')?.textContent ?? ''])"),
      [['b2', 'Open orders', 'Bot'], ['b1', 'Smoke portal', '']]);
    assert.equal(await js("document.querySelector('.browser-empty [data-bookmark-id=b2] .browser-bookmark-detail').textContent"), `${new URL(site).host} · Check order 1042`);
    await shot('browser-bookmarks-empty');
    await js("document.querySelector('.browser-empty [data-bookmark-id=b2] .browser-bookmark-open').click()");
    await until("document.querySelector('.browser-tab.selected .browser-tab-title')?.textContent === 'Orders'");
    await until("document.getElementById('browser-bookmark')?.getAttribute('aria-pressed') === 'true'");
    // The star on a saved page opens its editor, where Remove takes it away.
    await js("document.getElementById('browser-bookmark').click()");
    await until("!!document.querySelector('#browser-bookmark-editor .browser-editor-remove')");
    await js("document.querySelector('#browser-bookmark-editor .browser-editor-remove').click()");
    await until("document.getElementById('browser-bookmark').getAttribute('aria-pressed') === 'false' && !document.getElementById('browser-bookmark-editor')");
    for (const tab of (await browserState()).tabs) await js(`window.orion.browser.close(${JSON.stringify(tab.id)})`);
    await until("document.querySelectorAll('.browser-empty .browser-bookmark').length === 1");
    await js("document.querySelector('.browser-empty [data-bookmark-id=b1] .browser-bookmark-remove').click()");
    await until("!document.querySelector('.browser-empty .browser-bookmark')");
    assert.deepEqual(await js('window.orion.browser.bookmarks()'), []);
    assert.equal(window.contentView.children.length, 0);

    // Import from an exported bookmarks file, chosen in Orion's own file
    // window: web addresses without credentials, titles and folders only (#847).
    const exported = join(fixture, 'exported-bookmarks.html');
    writeFileSync(exported, `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p><DT><H3 PERSONAL_TOOLBAR_FOLDER="true">Bookmarks bar</H3>
<DL><p><DT><H3>Suppliers</H3><DL><p><DT><A HREF="${site.replace('://', '://ada:pw@')}/site/fill" ICON="data:image/png;base64,AAAA">Profile form</A></DL><p>
<DT><A HREF="javascript:void(0)">Bookmarklet</A></DL><p></DL>`);
    const pickFile = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [exported] });
    try {
      await js("document.getElementById('browser-library-toggle').click()");
      await until("!!document.querySelector('#browser-library [data-section=bookmarks]')");
      await js("document.querySelector('#browser-library [data-section=bookmarks]').click()");
      await until("!!document.getElementById('browser-bookmarks-import')");
      await js("document.getElementById('browser-bookmarks-import').click()");
      await until("document.querySelector('.browser-bookmarks-foot [role=status]')?.textContent === 'Imported 1 bookmark. 1 link is not a web address and was left out.'");
    } finally { dialog.showOpenDialog = pickFile; }
    const imported = await js('window.orion.browser.bookmarks()');
    assert.deepEqual(imported.map(({ url, title, folder, by }) => ({ url, title, folder, by })), [{ url: `${site}/site/fill`, title: 'Profile form', folder: 'Suppliers', by: 'user' }]);
    await shot('browser-bookmarks-imported');
    await js(`window.orion.browser.removeBookmark(${JSON.stringify(imported[0].id)})`);
    await js("document.getElementById('browser-library-page').click()");
    await until("!document.getElementById('browser-library')");

    // A page asks for a new tab, a file chooser and printing. No window of
    // the system's opens for a page: what Orion's own action asked for is
    // told to Orion, and the user's own click on a file field gets Orion's
    // file window. Orion works here in a tab the user opened.
    const { browserHost } = await import('../src/browser/host.js');
    const edith = (operation, args = {}) => browserHost().run(operation, args, { chat: browserChat });
    const usersTab = await js(`window.orion.browser.open(${JSON.stringify(`${site}/site/windows`)})`);
    await until("document.querySelector('.browser-tab.selected .browser-tab-title')?.textContent === 'Smoke windows'");
    // The line under the page says what Orion is doing in the shown tab (#848).
    const waitingForDownload = edith('wait_for', { tab: usersTab, download: true, timeout_ms: 2500 });
    await until("document.querySelector('#browser-status .browser-status-text')?.textContent === 'Orion is waiting for a download'");
    assert.equal(await js("document.getElementById('browser-status').dataset.kind"), 'working');
    await shotAcross('browser-activity');
    assert.equal((await waitingForDownload).satisfied, false);
    // Where Orion's pointer rests is the tab's link too, marked as Orion's
    // (#847). Checked after a hover: a click that opens a tab moves the page's
    // pointer state on, so the line may already be gone after it.
    await edith('hover', { tab: usersTab, x: 60, y: 25 });
    for (let i = 0; i < 120 && !(await browserState()).tabs.find(tab => tab.id === usersTab)?.link?.agent; i++) await pause();
    assert.deepEqual((await browserState()).tabs.find(tab => tab.id === usersTab).link, { url: `${site}/site/first`, agent: true }, "Orion's pointer on a link");
    const newTab = await edith('click', { tab: usersTab, x: 60, y: 25 });
    assert.equal(newTab.opened_tabs?.length, 1, 'the link opened a tab');
    assert.equal(newTab.opened_tabs[0].opened_by, 'Orion', "a tab Orion's click opened is Orion's, also from a tab of the user's");
    for (let i = 0; i < 200 && !tabContents(`${site}/site/first`)?.getTitle().startsWith('First page'); i++) await pause();
    const firstPage = tabContents(`${site}/site/first`);
    assert.equal(firstPage.getTitle(), 'First page: print replaced, file picker undefined', 'the first page of a tab a page opened is set up before its scripts run');
    assert.equal(firstPage.getLastWebPreferences().disableDialogs, true, 'no native dialogs in a tab a page opened');
    assert.equal((await edith('close_tab', { tab: newTab.opened_tabs[0].tab })).closed, newTab.opened_tabs[0].tab, 'Orion closes the tab its click opened');
    const windowsPage = tabContents(`${site}/site/windows`);
    const fileField = await edith('click', { tab: usersTab, x: 60, y: 75 });
    assert.match(String(fileField.page_requests_refused), /No file window was opened.*operation upload/);
    const printing = await edith('click', { tab: usersTab, x: 60, y: 125 });
    assert.match(String(printing.page_requests_refused), /does not print/);
    assert.equal(await windowsPage.executeJavaScript("document.getElementById('out').textContent"), 'Printed', 'print() returns at once');
    // A color field opens no color window, from a click or from showPicker() (#396).
    const coloring = await edith('click', { tab: usersTab, x: 40, y: 215 });
    assert.match(String(coloring.page_requests_refused), /color picker/);
    assert.equal(await windowsPage.executeJavaScript("(() => { const field = document.getElementById('color'); field.showPicker(); return field.value; })()", true), '#000000');
    // The user's own click, in a tab Orion did not touch.
    const ownUrl = `${site}/site/windows?own`;
    await js(`window.orion.browser.open(${JSON.stringify(ownUrl)})`);
    for (let i = 0; i < 200 && !(tabContents(ownUrl) && window.contentView.children.length === 1); i++) await pause();
    const ownPage = tabContents(ownUrl);
    const chosenFile = join(fixture, 'chosen-report.txt');
    writeFileSync(chosenFile, 'report');
    const fileWindows = [];
    const systemFileWindow = dialog.showOpenDialog;
    dialog.showOpenDialog = async (owner, options) => { fileWindows.push([owner === window, options.properties]); return { canceled: false, filePaths: [chosenFile] }; };
    try {
      const chosen = () => ownPage.executeJavaScript("document.getElementById('out')?.textContent ?? ''");
      for (let i = 0; i < 200 && await ownPage.executeJavaScript('document.readyState') !== 'complete'; i++) await pause();
      // A click lands only once the page is drawn: click until the field has its file.
      await stayBehind();
      for (let attempt = 0; attempt < 8 && await chosen() !== 'Chose chosen-report.txt'; attempt++) {
        ownPage.sendInputEvent({ type: 'mouseDown', x: 60, y: 75, button: 'left', clickCount: 1 });
        ownPage.sendInputEvent({ type: 'mouseUp', x: 60, y: 75, button: 'left', clickCount: 1 });
        for (let i = 0; i < 40 && await chosen() !== 'Chose chosen-report.txt'; i++) await pause();
      }
      assert.equal(await chosen(), 'Chose chosen-report.txt', 'the field gets the file the user chose');
      assert.deepEqual(fileWindows[0], [true, ['openFile']], "the user chooses in Orion's own file window, over the main window");
    } finally { dialog.showOpenDialog = systemFileWindow; }

    // A whole form in one call and one approval; the outline with an
    // action's result; a table with its links; the downloads a click started.
    const profile = await edith('open', { url: `${site}/site/fill`, snapshot: true });
    assert.match(profile.page?.content ?? '', /\[e\d+\] main\n/, `open returns the outline when asked: ${JSON.stringify(profile).slice(0, 300)}`);
    const refIn = (content, label) => new RegExp(`\\[(e\\d+)\\] ${label}`).exec(content)?.[1];
    const formFields = [{ ref: refIn(profile.page.content, 'textbox "Full name"'), text: 'Grace Hopper' }, { ref: refIn(profile.page.content, 'textbox "Password"'), text: 'hunter22' },
      { ref: refIn(profile.page.content, 'combobox "Country"'), options: ['Canada'] }, { ref: refIn(profile.page.content, 'checkbox "Subscribe"'), checked: true }];
    const fillCall = { tab: profile.tab, fields: formFields, submit_ref: refIn(profile.page.content, 'button "Save"') };
    const fillPrompt = await browserHost().describe('fill', fillCall, { chat: browserChat });
    assert.match(fillPrompt, /^Fill in 4 fields:\n1\. Set .*"Full name".* to "Grace Hopper"\n2\. Set .*"Password".* to 8 characters, not shown \(a password\)\n3\. Choose "Canada" in .*\n4\. Check .*"Subscribe".*\nThen click .*"Save"\nPage: Smoke profile/);
    assert.equal(fillPrompt.includes('hunter22'), false, 'the approval never shows a password');
    const filled = await edith('fill', fillCall);
    assert.equal(filled.ok, true, JSON.stringify(filled));
    assert.deepEqual(filled.filled.map(field => Object.keys(field).filter(key => key !== 'ref')[0]), ['field_holds', 'field_holds', 'selected', 'checked']);
    assert.equal(filled.filled[1].field_holds, '8 hidden characters');
    assert.equal(JSON.stringify(filled).includes('hunter22'), false, 'the result never returns a password');
    assert.equal(await tabContents(`${site}/site/fill`).executeJavaScript("document.getElementById('out').textContent"), 'Saved Grace Hopper, 8 characters, ca, subscribed, trusted');
    const invoices = await edith('navigate', { tab: profile.tab, url: `${site}/site/invoices`, snapshot: true, links: true });
    assert.match(invoices.page.content, /\[e\d+\] table "Invoices" 2 rows x 2 columns/);
    assert.ok(invoices.page.content.includes(`link "report.csv" href="${site}/site/report.csv"`), invoices.page.content);
    const invoiceTable = await edith('read', { tab: profile.tab, ref: refIn(invoices.page.content, 'table'), format: 'table', links: true });
    assert.deepEqual([invoiceTable.columns, invoiceTable.rows[0]], [['Invoice', 'File'], ['INV-1', `report.csv (${site}/site/report.csv)`]]);
    const report = await edith('click', { tab: profile.tab, ref: refIn(invoices.page.content, 'link "report.csv"') });
    assert.equal(report.downloads?.[0]?.name, 'report.csv', `the click says it started a download: ${JSON.stringify(report)}`);
    const reportDone = await edith('wait_for', { tab: profile.tab, download: true });
    assert.deepEqual([reportDone.satisfied, reportDone.download.name, reportDone.download.state], [true, 'report.csv', 'completed']);
    assert.equal(readFileSync(reportDone.download.path, 'utf8'), 'Invoice,Amount\n1,10\n');
    assert.match(reportDone.note, /extract_document/);
    const slow = await edith('click', { tab: profile.tab, ref: refIn(invoices.page.content, 'link "slow.bin"') });
    assert.deepEqual([slow.downloads?.[0]?.name, slow.downloads?.[0]?.state, slow.downloads?.[0]?.path], ['slow.bin', 'progressing', undefined], JSON.stringify(slow));
    assert.match(slow.downloads_note, /wait_for with download: true/);
    const stillGoing = await edith('wait_for', { tab: profile.tab, download: true, timeout_ms: 300 });
    assert.deepEqual([stillGoing.timed_out, stillGoing.download.state], [true, 'progressing']);
    finishSlowDownload();
    const slowDone = await edith('wait_for', { tab: profile.tab, download: true });
    assert.deepEqual([slowDone.satisfied, slowDone.download.state], [true, 'completed']);
    assert.equal(readFileSync(slowDone.download.path, 'utf8'), 'first part last part');
    // This chat's downloads are listed in the Library, with Cancel while
    // one runs (#847, #848); the Library's button says one is running.
    await edith('click', { tab: profile.tab, ref: refIn(invoices.page.content, 'link "slow.bin"') });
    await until("document.getElementById('browser-library-toggle').classList.contains('browser-downloading')");
    await js("document.getElementById('browser-library-toggle').click()");
    await until("!!document.querySelector('#browser-library [data-section=downloads]')");
    await js("document.querySelector('#browser-library [data-section=downloads]').click()");
    await until("!!document.querySelector('#browser-library .browser-download.progressing .browser-download-cancel')");
    assert.deepEqual((await js("[...document.querySelectorAll('#browser-library .browser-download-name')].map(node => node.textContent)")).slice(0, 3),
      ['slow (1).bin', 'slow.bin', 'report.csv'], "this chat's downloads, newest first");
    await shotAcross('browser-library-downloads');
    await js("document.querySelector('#browser-library .browser-download.progressing .browser-download-cancel').click()");
    await until("!document.querySelector('#browser-library .browser-download.progressing') && !!document.querySelector('#browser-library .browser-download.cancelled')");
    assert.equal((await browserState()).downloads[0].state, 'cancelled');
    finishSlowDownload();
    await js("document.getElementById('browser-library-page').click()");
    await until("!document.getElementById('browser-library')");

    // Another site's frame is in the outline, and its refs type and click
    // where the frame is; a list the page draws itself is chosen in with
    // select; a menu opens on hover; wait_for waits for a spinner to go.
    const checkout = await edith('open', { url: `${site}/site/checkout`, snapshot: true });
    const shownCheckout = checkout.page?.content ?? '';
    assert.match(shownCheckout, /frame "Card details"\n[^]*\[e\d+\] textbox "Card number"[^]*\nend of frame/, shownCheckout);
    const cardTyped = await edith('type', { tab: checkout.tab, ref: refIn(shownCheckout, 'textbox "Card number"'), text: '4242424242424242' });
    assert.equal(cardTyped.field_holds, '4242424242424242', JSON.stringify(cardTyped));
    const cardChecked = await edith('click', { tab: checkout.tab, ref: refIn(shownCheckout, 'button "Check card"'), snapshot: true, query: 'Card ends' });
    assert.match(cardChecked.page?.content ?? '', /Card ends 4242/, JSON.stringify(cardChecked).slice(0, 400));
    const shipping = await edith('select', { tab: checkout.tab, ref: refIn(shownCheckout, 'button "Choose"'), options: ['express'] });
    assert.deepEqual(shipping.selected, ['Express'], JSON.stringify(shipping));
    assert.match(shipping.now, /button "Express"/);
    const accountMenu = await edith('hover', { tab: checkout.tab, ref: refIn(shownCheckout, 'link "Account"'), snapshot: true, query: 'Order history' });
    assert.match(accountMenu.page?.content ?? '', /link "Order history"/, JSON.stringify(accountMenu).slice(0, 400));
    await edith('type', { tab: checkout.tab, ref: refIn(shownCheckout, 'textbox "Name on order"'), text: 'Ada' });
    await edith('click', { tab: checkout.tab, ref: refIn(shownCheckout, 'button "Pay"') });
    const paid = await edith('wait_for', { tab: checkout.tab, text_gone: 'Loading', timeout_ms: 5000 });
    assert.equal(paid.satisfied, true, JSON.stringify(paid));
    assert.match((await edith('read', { tab: checkout.tab })).text, /Paid by Ada/);
    await edith('close_tab', { tab: checkout.tab });
    // The profile is recorded as this process's, and its screenshots are in a folder of its own.
    assert.equal(JSON.parse(readFileSync(join(fixture, '.edith', 'browser.owner'), 'utf8')).pid, process.pid);
    assert.equal(readdirSync(os.tmpdir()).filter(name => name.startsWith(`orion-browser-pages-${process.pid}-`)).length, 1);
    for (const tab of (await browserState()).tabs) await js(`window.orion.browser.close(${JSON.stringify(tab.id)})`);
    await until("!!document.querySelector('#browser-panel .browser-empty')");
    await js("document.getElementById('panel-close').click()");
    await until("!document.getElementById('browser-panel') && getComputedStyle(document.getElementById('sidebar')).display !== 'none'");
    askFor();

    // Orion hands a tab to the user and waits: the panel says what it needs,
    // Orion does nothing in the tab meanwhile, and "Done, continue" goes on
    // with where the page is now.
    await js("document.getElementById('browser-toggle').click()");
    await until("document.querySelector('.app-shell').classList.contains('browser-open')");
    // At 1024 px with the browser beside it, the chat column is narrow by its
    // own width (#747): the compact header and message box, the title whole,
    // and a placeholder that fits on its one line.
    window.setSize(1024, 800);
    await until("!document.querySelector('.app-shell').classList.contains('browser-solo') && document.querySelector('.main-pane').getBoundingClientRect().width < 760");
    await until("getComputedStyle(document.getElementById('conversation')).paddingLeft === '14px'");
    const narrow = await js(`(() => {
      const title = document.querySelector('.chat-heading h1');
      const input = document.getElementById('input');
      const placeholder = getComputedStyle(input, '::placeholder');
      const style = getComputedStyle(input);
      const context = document.createElement('canvas').getContext('2d');
      context.font = style.font;
      const room = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return { title: title.scrollWidth <= title.clientWidth, whiteSpace: placeholder.whiteSpace, fits: context.measureText(input.placeholder).width <= room,
        labels: [...document.querySelectorAll('.chat-header .header-label')].every(label => getComputedStyle(label).display === 'none') };
    })()`);
    assert.deepEqual(narrow, { title: true, whiteSpace: 'nowrap', fits: true, labels: true });
    await shot('chat-beside-browser-1024');
    window.setSize(1100, 800);
    await js("document.getElementById('input').focus()");
    await send('Hand the browser to me');
    await until("document.querySelector('.browser-handoff .browser-handoff-text')?.textContent === 'Orion needs you Sign in to the smoke portal'");
    const handedTab = (await browserState()).tabs.find(tab => tab.handoff?.waiting)?.id;
    assert.ok(handedTab, 'the tab says it is handed to the user');
    assert.equal(await js("document.querySelector('.browser-tab.selected .browser-tab-alert')?.textContent"), '!');
    assert.notEqual(await js("document.getElementById('browser-status')?.dataset.kind"), 'working', 'no "Orion is working" note while the user has the tab');
    const meanwhile = await edith('snapshot', { tab: handedTab });
    assert.equal(meanwhile.not_executed, true);
    assert.match(meanwhile.error, /The user has this tab/);
    // The banner is there in the solo layout too, where the chat is hidden.
    window.setSize(820, 800);
    await until("document.querySelector('.app-shell').classList.contains('browser-solo')");
    assert.equal(await js("!!document.querySelector('.browser-handoff')?.offsetParent"), true);
    await shot('browser-handoff');
    // A second tab should never strand the request, even inside Library.
    const breakaway = await js("window.orion.browser.open('')");
    await until("!!document.getElementById('browser-attention') && !!document.querySelector('.browser-empty')");
    assert.equal((await browserState()).activeTabId, breakaway);
    await clickBot('#browser-library-toggle');
    await until("!!document.getElementById('browser-library')");
    await shot('browser-attention');
    await clickBot('#browser-attention');
    await until("!document.getElementById('browser-library') && !!document.querySelector('.browser-handoff')");
    assert.equal((await browserState()).activeTabId, handedTab);
    // Needs review must open this exact tab even when another tab is selected.
    await js(`window.orion.browser.activate(${JSON.stringify(breakaway)})`);
    await until("!!document.getElementById('browser-attention')");
    await clickBot('#nav-review');
    await until("document.querySelector('.review-wait button')?.textContent === 'Open browser'");
    await clickBot('.review-wait button');
    await until("!!document.querySelector('.browser-handoff')?.offsetParent");
    assert.equal((await browserState()).activeTabId, handedTab);
    await js(`window.orion.browser.close(${JSON.stringify(breakaway)})`);
    // Even when the chat is hidden, a size change is a polite notice
    // above the native page, and dismissing it leaves the handoff alone.
    await key({ key: '0', ctrlKey: true });
    await until("document.querySelector('.browser-toast-bar[role=status]')?.textContent.includes('Text size 100%')");
    assert.equal(await js("document.querySelector('.browser-toast-bar').getBoundingClientRect().bottom <= document.getElementById('browser-panel').getBoundingClientRect().top"), true);
    await js("document.querySelector('.browser-toast-bar button[aria-label=Dismiss]').click()");
    await until("!document.querySelector('.browser-toast-bar') && !!document.querySelector('.browser-handoff')");
    window.setSize(1100, 800);
    await until("!document.querySelector('.app-shell').classList.contains('browser-solo')");
    // With the Browser beside Needs review, its Library can still be
    // covering the page, even when the requested tab is already active.
    await clickBot('#browser-library-toggle');
    await until("!!document.getElementById('browser-library')");
    await clickBot('#nav-review');
    await until("document.querySelector('.review-wait button')?.textContent === 'Open browser' && !!document.getElementById('browser-library')");
    await clickBot('.review-wait button');
    await until("!document.getElementById('browser-library') && !!document.getElementById('browser-stage') && !!document.querySelector('.browser-handoff')");
    assert.equal((await browserState()).activeTabId, handedTab);
    // The user signs in, then hands the tab back.
    const signedIn = `${site}/site/login?user=Ada`;
    await js(`window.orion.browser.navigate(${JSON.stringify(handedTab)}, ${JSON.stringify(signedIn)})`);
    await until(`window.orion.browser.state().then(state => state.tabs.some(tab => tab.url === ${JSON.stringify(signedIn)}))`);
    await js("document.querySelector('.browser-handoff .primary-button').click()");
    await until("!document.querySelector('.browser-handoff')");
    await until(`(${answerText}).includes('Handed back')`);
    assert.equal(await js(answerText), `Handed back: true; navigated: true; now ${signedIn}.`);
    assert.equal(await js(`window.orion.browser.handoff(${JSON.stringify(handedTab)}, true)`), false, 'nothing waits there any more');
    await until(idle);

    // Take over and hand back (#848): while Orion works in a tab the line
    // under the page has Take over; Orion's next operation there waits until
    // the user hands the tab back, and the note they write reaches it.
    const stateOf = id => `window.orion.browser.state().then(state => state.tabs.find(tab => tab.id === ${JSON.stringify(id)}))`;
    const working = edith('wait_for', { tab: handedTab, download: true, timeout_ms: 4000 });
    await until("!!document.getElementById('browser-take-over')");
    await shot('browser-take-over-button');
    await js("document.getElementById('browser-take-over').click()");
    await until("document.getElementById('browser-status')?.dataset.kind === 'yours'");
    assert.equal((await working).satisfied, false, 'the operation already running finishes');
    assert.equal(await js(`window.orion.browser.takeOver(${JSON.stringify(handedTab)})`), false, 'taken over once');
    const pausedRead = edith('read', { tab: handedTab });
    await until(`${stateOf(handedTab)}.then(tab => tab?.takenOver?.waiting === true)`);
    await until("document.querySelector('#browser-status .browser-status-text')?.textContent === 'Orion is waiting for you.'");
    await shotAcross('browser-taken-over');
    await until("document.getElementById('browser-status')?.dataset.kind === 'yours'");
    await js("document.getElementById('browser-hand-back').click()");
    await until("document.activeElement?.id === 'browser-hand-back-note'");
    await fill('#browser-hand-back-note', 'Read the order list next');
    await shot('browser-hand-back');
    await js("document.getElementById('browser-hand-back-strip').requestSubmit()");
    const handedBack = await pausedRead;
    assert.deepEqual([handedBack.taken_over?.handed_back, handedBack.taken_over?.note], [true, 'Read the order list next'], JSON.stringify(handedBack).slice(0, 300));
    assert.match(handedBack.text ?? '', /Signed in as Ada/, 'the read ran after the hand-back');
    await until("!document.getElementById('browser-hand-back-strip') && document.getElementById('browser-status')?.dataset.kind !== 'yours'");
    assert.equal(JSON.stringify((await import('../src/diagnostics.js')).diagnosticEvents()).includes('order list next'), false, 'the note never reaches diagnostics');

    // Owner decisions 2026-12-12 (#848): a note handed back while nothing of
    // Orion's waits in the tab is the user's message in the tab's chat,
    // queued while the chat is idle and sent with their next message (it
    // starts no turn by itself); while the user has a working chat's tab,
    // its status line and sidebar row say Paused.
    await until(idle);
    const quotedTab = JSON.stringify(handedTab);
    assert.equal(await js(`window.orion.browser.takeOver(${quotedTab})`), true);
    assert.equal(await js(`window.orion.browser.handBack(${quotedTab}, 'Use the blue folder')`), true);
    await until("document.querySelector('.queued-follow-up .queued-note')?.textContent === 'Use the blue folder'");
    assert.match(await js("document.querySelector('.queued-follow-up .queued-label').textContent"), /reads this with your next message$/);
    assert.equal(await js(idle), true, 'the note starts no turn');
    await shot('browser-hand-back-note-queued');
    for (let index = 2; index <= 5; index++) {
      assert.equal(await js(`window.orion.browser.takeOver(${quotedTab})`), true);
      assert.equal(await js(`window.orion.browser.handBack(${quotedTab}, 'Extra note ${index}')`), true);
    }
    assert.equal(await js(`window.orion.browser.takeOver(${quotedTab})`), true);
    await until("!!document.getElementById('browser-hand-back')");
    await js("document.getElementById('browser-hand-back').click()");
    await until("document.activeElement?.id === 'browser-hand-back-note'");
    await fill('#browser-hand-back-note', 'Keep this draft');
    await js("document.getElementById('browser-hand-back-strip').requestSubmit()");
    await until("document.body.textContent.includes('note queue is full')");
    assert.equal(await js("document.getElementById('browser-hand-back-note')?.value"), 'Keep this draft');
    assert.ok((await browserState()).tabs.find(tab => tab.id === handedTab)?.takenOver);
    await fill('#browser-hand-back-note', '');
    await js("document.getElementById('browser-hand-back-strip').requestSubmit()");
    await until("!document.getElementById('browser-hand-back-strip')");
    smokePauseTab = handedTab;
    assert.equal(await js(`window.orion.browser.takeOver(${quotedTab})`), true);
    await js("document.getElementById('input').focus()");
    await send('Pause check');
    await until("!document.querySelector('.queued-follow-up')");
    await until(`${stateOf(handedTab)}.then(tab => tab?.takenOver?.waiting === true)`);
    const pausedLine = "lastTurn().querySelector('.live-status span:not(.spinner):not(.live-time)')?.textContent";
    await until(`${pausedLine} === 'Paused: you have the browser'`);
    await until(`${chatItem(browserChat)}?.querySelector('.chat-sub')?.textContent.startsWith('Paused: you have the browser')`);
    await shot('browser-paused-chat');
    assert.equal(await js(`window.orion.browser.handBack(${quotedTab}, 'Second note')`), true);
    await until(`(${answerText}).includes('Pause check')`);
    assert.equal(await js(answerText), 'Pause check: first note sent: true; second note in result: true.');
    await until(idle);
    assert.equal(await js("!!document.querySelector('.queued-follow-up')"), false, 'the note a read waited for is not posted as well');
    assert.notEqual(await js(`${chatItem(browserChat)}?.querySelector('.chat-sub')?.textContent ?? ''`), 'Paused: you have the browser');
    const diagnosticsNow = JSON.stringify((await import('../src/diagnostics.js')).diagnosticEvents());
    assert.equal(diagnosticsNow.includes('blue folder') || diagnosticsNow.includes('Second note'), false, 'the notes never reach diagnostics');

    // A scheduled run the desktop app starts works in this browser, in a tab
    // of its own: it has the user's sign-in but not their tabs, its tab does
    // not open the panel and closes when it ends, and nobody can take over
    // for it. (The scheduler's own spawnJobProcess with the desktop's serve.)
    await js("document.getElementById('panel-close').click()");
    await until("!document.getElementById('browser-panel')");
    await checkScheduledBrowser(null, handedTab, 'Ada');
    assert.equal(await js("!!document.getElementById('browser-panel')"), false, "a run's tab does not open the panel");
    for (const tab of (await browserState()).tabs) await js(`window.orion.browser.close(${JSON.stringify(tab.id)})`);
  }

  if (setupMode) {
    // First run (#755): three screens take the window, with no prompt cards
    // and no error: Welcome, Connect (a service, its key, Test, a model) and
    // the Ready screen.
    const screen = name => until(`document.querySelector('.first-run')?.dataset.screen === ${JSON.stringify(name)}`);
    await screen('welcome');
    assert.equal(await js("!!document.getElementById('prompt')"), false, 'setup is the first-run screens, not prompt cards');
    assert.equal(await js("!!document.getElementById('sidebar')"), false, 'first run takes the window');
    assert.equal(await js("document.activeElement?.id"), 'first-run-title', 'each screen starts at its heading');
    await shot('setup-welcome');
    // Move to a new computer before connecting a model. Real worker and IPC,
    // isolated profile, local picker and a cancelled native confirmation.
    await clickBot('#first-run-import');
    await until("!!document.querySelector('#settings-transfer .folder-list button')");
    assert.equal(await js("document.getElementById('export-keys').checked"), false);
    const previousPicker = dialog.showOpenDialog, previousConfirm = dialog.showMessageBox;
    const folder = mkdtempSync(join(fixture, 'welcome-transfer-'));
    let picked = folder, warning;
    try {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [picked] });
      dialog.showMessageBox = async (_window, options) => { warning = options; return { response: 0 }; };
      await clickBot('#settings-transfer .folder-list button:first-child');
      await until("!!document.querySelector('#settings-transfer .transfer-result code')");
      picked = await js("document.querySelector('#settings-transfer .transfer-result code').textContent");
      assert.equal(dirname(picked), folder);
      await clickBot('#settings-transfer .folder-list button:last-child');
      await until("!!document.querySelector('#settings-transfer .transfer-result .tag-rose')");
      await clickBot('#settings-transfer .transfer-result .primary-button');
      await until("!document.querySelector('#settings-transfer .transfer-result .primary-button').disabled");
      assert.equal(warning?.title, 'Import Orion setup', await js("document.querySelector('#settings-transfer .form-error')?.textContent"));
      assert.equal(warning.cancelId, warning.defaultId);
      assert.match(warning.detail, /back up and replace/);
    } finally {
      dialog.showOpenDialog = previousPicker;
      dialog.showMessageBox = previousConfirm;
      removeTreeSync(folder, { maxRetries: 5 });
    }
    await clickBot('#place-back');
    await clickBot('#setup-guided');
    await screen('welcome');
    await js("document.getElementById('first-run-start').click()");
    await screen('connect');
    // A preset needs only its key.
    assert.equal(await js("document.getElementById('first-run-service').value"), 'openai');
    assert.equal(await js("!!document.getElementById('first-run-url')"), false, 'a preset needs no address');
    assert.equal(await js("!!document.getElementById('first-run-key')"), true, 'a preset asks for its key');
    await fill('#first-run-key', 'discard-this-fixture');
    await fill('#first-run-service', 'palantir');
    await until("!!document.getElementById('first-run-url')");
    assert.equal(await js("document.getElementById('first-run-key').value === ''"), true, 'changing service clears the previous key');
    assert.equal(await js("document.getElementById('first-run-model').value"), '');
    // The services offered by name, then one Other choice with its API format.
    assert.equal(await js("Array.from(document.querySelector('#first-run-service').options, option => option.value).join()"),
      'openai,openrouter,anthropic,google,palantir,ollama,lmstudio,other,codex,claude');
    await fill('#first-run-service', 'openai');
    await until("!!document.querySelector('input#first-run-model')");
    // "I don't have a key" says what to ask for, with Copy.
    await js("document.getElementById('first-run-no-key').click()");
    await screen('no-key');
    assert.match(await js("document.getElementById('first-run-request').textContent"), /a key for it[\s\S]*which model to use/);
    assert.equal(await js("!!document.querySelector('.first-run-copy-button')"), true);
    await shot('setup-no-key');
    await js("[...document.querySelectorAll('.first-run button')].find(button => button.textContent === 'Back').click()");
    await screen('connect');
    // The Settings path earlier releases had still works: the chat says setup
    // is not finished and the full provider form is there; "Set up step by
    // step" comes back to the screens.
    await js("document.getElementById('first-run-settings').click()");
    await until("!document.querySelector('.first-run') && !!document.querySelector('#settings-providers form.editor')");
    assert.equal(await js("!!document.querySelector('#settings-providers #provider-service')"), true, 'the full form offers the services');
    // Settings offers the same services. Azure and Envision stay editable on a provider saved with them.
    assert.equal(await js("Array.from(document.querySelector('#provider-service').options, option => option.value).join()"),
      'openai,openrouter,anthropic,google,palantir,ollama,lmstudio,other');
    await js("(() => { const field = document.querySelector('#provider-service'); field.value = 'other'; field.dispatchEvent(new Event('change', { bubbles: true })); })()");
    await until("document.querySelector('#provider-service-format')?.value === 'openai' && !!document.querySelector('#settings-providers input[type=url]')");
    await js("(() => { const field = document.querySelector('#provider-service-format'); field.value = 'google'; field.dispatchEvent(new Event('change', { bubbles: true })); })()");
    await until("document.querySelector('#settings-providers input[type=url]')?.placeholder === 'https://example.com/v1beta'");
    assert.equal(await js("document.querySelector('#provider-service').value"), 'other', 'both formats are the one Other choice');
    assert.equal(await js("document.querySelector('#settings-providers input[type=password]').value"), '');
    await js("document.getElementById('place-back').click()");
    await until("!!document.getElementById('status')?.textContent.includes('Setup incomplete') && !!document.querySelector('.setup-banner #setup-guided')");
    assert.equal(await js("document.querySelectorAll('.message-error').length"), 0, 'an unfinished setup is not an error');
    await shot('setup-banner');
    await js("document.getElementById('setup-guided').click()");
    await screen('welcome');
    await js("document.getElementById('first-run-start').click()");
    await screen('connect');
    // Another server: its format, address and key. The models are listed
    // on their own; choosing one checks its tool calls.
    await fill('#first-run-service', 'other');
    await until("document.getElementById('first-run-format')?.value === 'openai' && !!document.getElementById('first-run-url')");
    await fill('#first-run-url', endpoint);
    await fill('#first-run-key', 'smoke-fixture');
    await until("[...(document.querySelector('select#first-run-model')?.options ?? [])].some(option => option.value === 'fixture')");
    await fill('#first-run-model', 'fixture');
    await until("document.querySelector('.first-run .check-result.form-ok')?.textContent.includes('returned a native tool call')");
    assert.equal(await js("document.getElementById('first-run-model').value"), 'fixture');
    assert.equal(await js("document.body.innerText.includes('smoke-fixture')"), false, 'the key is never shown');
    await shot('setup-checked');
    // Continue saves the provider and explains the one working policy.
    await js("document.getElementById('first-run-continue').click()");
    await screen('ready');
    assert.match(await js("document.querySelector('.first-run-lead').textContent"), /works on its own/i);
    assert.equal(await js("!!document.querySelector('.first-run input[type=radio]')"), false);
    assert.equal(await js(`window.orion.providers().then(view => view.providers.find(provider => provider.apiUrl === ${JSON.stringify(endpoint)})?.toolMode)`), 'native');
    await shot('setup-ready');
    await js("document.getElementById('first-run-finish').click()");
    await until("!document.querySelector('.first-run') && !!document.getElementById('conversation') && !document.querySelector('.setup-banner')");
  }
  await until(idle);
  await until("document.querySelector('.sidebar-top .logo-mark')?.naturalWidth === 192");
  // The fixture's provider: 'default' when migrated from the config file
  // above, a new id when first-run setup added it in Settings.
  const fixtureProvider = await js('window.orion.providers().then(view => view.active)');
  assert.ok(fixtureProvider, 'a provider is active');
  // First launch (after setup, if any): the welcome screen offers the
  // four-step tour and nothing starts by itself (#755). Show me takes it: it
  // points at real controls and keeps focus, and finishing it records the
  // installed release so it is not offered again.
  await until("!!document.getElementById('tour-offer')");
  assert.equal(await js("!!document.querySelector('.tour-layer')"), false, 'the tour is offered, not started');
  await shot('tour-offer');
  await js("document.getElementById('tour-offer-show').click()");
  await until("document.querySelector('.tour-card[role=dialog]')?.dataset.step === 'composer' && !!document.querySelector('.tour-spotlight')");
  await until("document.querySelector('.tour-card')?.style.opacity !== '0'");
  assert.equal(await js("document.activeElement?.classList.contains('tour-next')"), true, 'the tour has focus');
  assert.equal(await js("!!document.getElementById('tour-offer')"), false, 'the offer is gone');
  await shot('tour-composer');
  const tourSteps = [];
  for (let i = 0; i < 10 && await js("!!document.querySelector('.tour-card')"); i++) {
    const step = await js("document.querySelector('.tour-card').dataset.step");
    tourSteps.push(step);
    if (step === 'sidebar') {
      await until("!!document.querySelector('#sidebar:not(.collapsed)') && !!document.querySelector('.tour-spotlight')");
      assert.equal(await js("document.activeElement?.classList.contains('tour-next')"), true, 'the tour keeps the keyboard');
      await shot('tour-sidebar');
    }
    await js("document.querySelector('.tour-next').click()");
    await until(`document.querySelector('.tour-card')?.dataset.step !== ${JSON.stringify(step)}`);
  }
  assert.deepEqual(tourSteps, ['composer', 'conversation', 'answer', 'sidebar'], 'the message box, watching it work, answering, the sidebar');
  assert.equal(await js("!!document.querySelector('.tour-layer')"), false, 'Done closes the tour');
  assert.equal(await js("!!document.querySelector('#sidebar [role=menu]')"), false, 'the sidebar has no menu');
  assert.equal(await js("'rdp' in window.orion"), false);
  // Artifacts: documents Orion creates as files, their cards in the reply
  // and the panel that shows them in a page with no network and no bridge.
  async function checkArtifacts() {
    // A chat of its own: the scripted model answers by the chat's messages.
    const chat = await seedOpenWork();
    await until(`window.orion.chats.list().then(view => view.chats.find(item => item.id === ${JSON.stringify(chat)})?.ready === true)`);
    assert.equal(await js("typeof window.orion.chats.setMode"), 'undefined');
    await js("document.getElementById('input').focus()");
    const artifactPage = () => window.contentView.children.map(child => child.webContents)
      .find(contents => contents && !contents.isDestroyed() && contents.getURL().startsWith('orion-artifact://'));
    // A selection retires the old view before the worker finishes the next
    // document. Never send a script to a PDF viewer that is being torn down.
    const selectArtifact = async code => {
      const previous = artifactPage()?.getURL();
      await js(code);
      for (let i = 0; i < 200; i++) {
        const next = artifactPage();
        if (next && !next.isLoading() && next.getURL() !== previous) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error(`Timed out switching documents: ${code}`);
    };
    const pageJs = async code => {
      for (let i = 0; i < 200; i++) {
        const page = artifactPage();
        if (page && !page.isLoading()) { try { return await page.executeJavaScript(code); } catch { /* the page is changing */ } }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error(`The artifact page did not answer: ${code}`);
    };
    const pageUntil = async code => { for (let i = 0; i < 200; i++) { if (await pageJs(code)) return; await new Promise(resolve => setTimeout(resolve, 25)); } throw new Error(`Timed out in the artifact page: ${code}`); };
    // A picture of the artifact's own page (a native view, not part of the window's capture).
    const pageShot = async name => {
      if (!screenshotDirectory) return;
      await new Promise(resolve => setTimeout(resolve, 400));
      const page = artifactPage();
      try {
        if (!page.debugger.isAttached()) page.debugger.attach('1.3');
        const { data } = await page.debugger.sendCommand('Page.captureScreenshot', { format: 'png' });
        writeFileSync(join(screenshotDirectory, `${name}.png`), Buffer.from(data, 'base64'));
      } catch (error) { console.error(`No screenshot of ${name}: ${error.message}`); }
    };
    const viewCount = async count => { for (let i = 0; i < 80 && window.contentView.children.length !== count; i++) await new Promise(resolve => setTimeout(resolve, 25)); return window.contentView.children.length; };
    assert.equal(await js("document.getElementById('artifact-toggle')?.getAttribute('aria-label')"), 'Files');
    await js("document.getElementById('artifact-toggle').click()");
    await until("!!document.querySelector('#artifact-panel .files-empty')");
    await js("document.getElementById('artifact-toggle').click()");
    await until("!document.getElementById('artifact-panel')");
    workbookPath = join(fixture, 'Supplier spend.xlsx');
    await send('Make the artifacts');
    try { await until(`(${answerText}).includes('Made the documents')`, 1600); }
    catch (error) { console.error('DEBUG', JSON.stringify(await js("document.getElementById('conversation').innerText.slice(-1500)"))); throw error; }
    await until(idle);
    assert.match(await js(answerText), /Made the documents: one refused, PDF of 2 pages, offline warning given\./);
    for (const [id] of ARTIFACT_CALLS.slice(1)) {
      const { status, shown } = previewClaims.get(id);
      assert.ok(['shown', 'requested'].includes(status), `${id} preview was ${status}`);
      if (id === 'call_art_pdf') assert.equal(status, 'requested', 'the PDF viewer does not confirm rendered pages');
      assert.equal(shown, status === 'shown', `${id} only claims a confirmed load`);
    }
    // One card per document under the answer; the refused request made none.
    assert.deepEqual(await js("[...lastTurn().querySelectorAll('.artifact-card .artifact-card-title')].map(node => node.textContent)"),
      ['Supplier summary', 'Supplier spend.xlsx', 'Supplier review', 'Supplier report']);
    assert.match(await js("lastTurn().querySelector('.artifact-card .artifact-card-detail').textContent"), /^Page · \d+ (B|KB)$/);
    assert.equal(await js("document.querySelector('#artifact-toggle .artifact-count').textContent"), '4');
    assert.equal(await js("document.getElementById('artifact-toggle').getAttribute('aria-label')"), 'Files (4)');
    for (const name of ['Supplier summary.html', 'Supplier review.pptx', 'Supplier report.pdf']) {
      assert.ok(existsSync(join(fixture, '.edith/artifacts', name)), `${name} is a file in Orion's artifacts folder`);
    }
    assert.ok(existsSync(workbookPath), 'the workbook is where write_document was told to save it');
    // The panel opened on the newest one, as a native page over its stage.
    await until("!!document.getElementById('artifact-panel')");
    assert.equal(await js("document.querySelector('#files-list [aria-pressed=true]')?.textContent"), 'Supplier report');
    assert.equal(await js("document.getElementById('panel-files').getAttribute('aria-pressed')"), 'true', 'the panel is on Files');
    assert.equal(await js("document.querySelector('#artifact-panel .panel-scope').textContent"), 'Orion');
    assert.equal(await viewCount(1), 1, 'the artifact is a view in the window');
    const stage = await js("(({ left, top, width, height }) => ({ x: Math.round(left), y: Math.round(top), width: Math.floor(width), height: Math.floor(height) }))(document.getElementById('artifact-stage').getBoundingClientRect())");
    assert.deepEqual(window.contentView.children[0].getBounds(), stage, 'the page covers exactly the stage');
    for (let i = 0; i < 200 && !/report\.pdf$/.test(artifactPage()?.getURL() ?? ''); i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.match(artifactPage().getURL(), /^orion-artifact:\/\/[0-9a-f]{32}\/Supplier%20report\.pdf$/);
    await shot('artifact-panel');
    await pageShot('artifact-page-pdf');
    // The renderer names an artifact by chat and id; nothing else is accepted.
    assert.match(await js(`window.orion.artifacts.show(${JSON.stringify(chat)}, '../x').then(() => 'accepted', error => error.message)`), /Invalid artifact/);
    assert.match(await js(`window.orion.artifacts.show(${JSON.stringify(chat)}, 'a99').then(() => 'accepted', error => error.message)`), /no longer listed/);
    assert.match(await js("window.orion.artifacts.setBounds({ x: 0, y: 0, width: 5000, height: 600 }).then(() => 'accepted', error => error.message)"), /Invalid artifact bounds/);

    // The page: its own script runs; it has no bridge and no network, and it
    // cannot leave. A link it follows is offered to the user instead.
    await selectArtifact("lastTurn().querySelector('.artifact-card[data-artifact-id=a1]').click()");
    await pageUntil("document.getElementById('out')?.textContent === 'script ran'");
    await pageUntil("window.checks.fetch !== undefined");
    assert.deepEqual(await pageJs('window.checks'), { bridge: 'undefined', require: 'undefined', fetch: 'blocked' });
    assert.equal(await pageJs('location.origin'), 'null');
    // No window of the system's from the page: print() is ignored (sandboxed,
    // without allow-modals), also in a frame it makes, and no file picker.
    const ignored = [];
    const onConsole = ({ message }) => { if (/print\(\)/.test(message)) ignored.push(message); };
    artifactPage().on('console-message', onConsole);
    // (A frame's own script prints: the page cannot reach into its frame,
    // each sandboxed document being an origin of its own.)
    assert.equal(await pageJs("(() => { window.print(); const frame = document.createElement('iframe'); frame.srcdoc = '<script>print()<' + '/script>'; document.body.appendChild(frame); return typeof window.showOpenFilePicker; })()"), 'undefined');
    for (let i = 0; i < 200 && ignored.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 25));
    artifactPage().off('console-message', onConsole);
    await pageJs("document.querySelector('iframe')?.remove(); true");
    assert.equal(ignored.length, 2, 'both print() calls were ignored');
    assert.match(ignored[0], /allow-modals/);
    const pageUrl = artifactPage().getURL();
    await pageJs("document.getElementById('link').click(); true");
    await until("!!document.querySelector('.artifact-link')");
    assert.match(await js("document.querySelector('.artifact-link-text').textContent"), /links to example\.comhttps:\/\/example\.com\/suppliers\?from=artifact/);
    assert.equal(artifactPage().getURL(), pageUrl, 'the page stayed where it was');
    await pageJs("location.href = 'https://example.com/leak'; true");
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(artifactPage().getURL(), pageUrl);
    await pageShot('artifact-page-html');
    await js("document.querySelector('.artifact-link .icon-button').click()");
    await until("!document.querySelector('.artifact-link')");

    // The workbook write_document saved: a preview built from the file.
    await selectArtifact("document.querySelector('#files-list [data-artifact-id=a2]').click()");
    await pageUntil("document.querySelectorAll('.tabs label').length === 2");
    assert.deepEqual(await pageJs("[...document.querySelectorAll('.sheet:first-child tbody tr')].map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent).join('|'))"),
      ['Supplier|Q1|Q2', 'Northwind|1200|1500', 'Fabrikam|800|760.5']);
    assert.equal(await pageJs("document.querySelector('.sheet:nth-child(2) td').textContent"), '<b>not markup</b>');
    assert.equal(await pageJs("document.querySelectorAll('script, b, img').length"), 0, 'a preview has no script and no markup from the file');
    assert.match(await js("document.querySelector('.artifact-note').textContent"), /Formulas show the results stored in the file/);
    await pageShot('artifact-page-xlsx');

    // The presentation: its slides, drawn from the file.
    await selectArtifact("document.querySelector('#files-list [data-artifact-id=a3]').click()");
    await pageUntil("document.querySelectorAll('.slide').length === 3");
    assert.match(await pageJs("document.querySelector('.slide').textContent"), /Supplier reviewSmoke test/);
    assert.match(await pageJs("document.querySelectorAll('.slide')[1].textContent"), /Spend is up 13%.*Northwind leads.*<img src=x onerror=alert\(1\)>/);
    assert.equal(await pageJs("document.querySelectorAll('.slide')[2].querySelectorAll('svg rect').length >= 4"), true, 'the chart is drawn');
    assert.equal(await pageJs("document.querySelectorAll('script, img').length"), 0);
    assert.equal(await pageJs("document.querySelector('details p').textContent"), 'Mention Fabrikam.');
    await pageShot('artifact-page-pptx');

    // Something drawn over the panel hides the page; it comes back after.
    await chooseInMenu('activity-toggle');
    assert.equal(await viewCount(0), 0, 'the page hides under the drawer');
    await chooseInMenu('activity-toggle');
    assert.equal(await viewCount(1), 1, 'the page comes back');

    // A revision is a new version of the same artifact: the card says so and
    // the panel shows the new file.
    await send('Revise the page');
    await until(`(${answerText}).includes('Revised: artifact_updated.')`, 800);
    await until(idle);
    assert.match(await js("lastTurn().querySelector('.artifact-card .artifact-card-detail').textContent"), /version 2$/);
    assert.equal(await js("document.querySelector('#artifact-toggle .artifact-count').textContent"), '4');
    await pageUntil("document.getElementById('title')?.textContent === 'Supplier summary v2'");

    // The approval names the document and its file without showing its content.
    askFor({ tool: 'create_artifact' });
    await send('Ask before making it');
    await until("!!document.getElementById('confirm')");
    const asked = await js("document.getElementById('prompt').textContent");
    assert.match(asked, /Create HTML page: Approval check/);
    assert.match(asked, /File: .*Approval check\.html/);
    assert.equal(asked.includes('content-not-shown-in-approval'), false, 'the approval does not print the document');
    await until("document.getElementById('confirm')?.getAttribute('aria-disabled') === 'false'");
    await js("document.getElementById('confirm').click()");
    await until(`(${answerText}).includes('Approved and made.')`, 800);
    await until(idle);
    await pageUntil("document.body.textContent.includes('content-not-shown-in-approval')");
    askFor();
    // The header's Browser switches the panel to the browser, and its switch back to Files.
    await js("document.getElementById('browser-toggle').click()");
    await until("!!document.getElementById('browser-panel') && !document.getElementById('artifact-panel')");
    assert.equal(await viewCount(0), 0, 'the artifact page is gone with its panel');
    await js("document.getElementById('panel-files').click()");
    await until("!!document.getElementById('artifact-panel') && !document.getElementById('browser-panel')");
    assert.equal(await viewCount(1), 1);
    // Closing the panel removes the page; the header button brings it back.
    await js("document.getElementById('panel-close').click()");
    await until("!document.getElementById('artifact-panel')");
    assert.equal(await viewCount(0), 0, 'no page is shown with the panel closed');
    assert.equal(await js("document.getElementById('artifact-toggle').getAttribute('aria-pressed')"), 'false');
    await js("document.getElementById('artifact-toggle').click()");
    await until("!!document.getElementById('artifact-panel')");
    assert.equal(await js("document.getElementById('artifact-toggle').getAttribute('aria-pressed')"), 'true');
    await js("document.getElementById('artifact-toggle').click()");
    await until("!document.getElementById('artifact-panel')");
    // A new conversation in the chat starts without the old one's artifacts.
    await fill('#input', '/new'); await js("document.getElementById('composer').requestSubmit()");
    await until("document.getElementById('artifact-toggle')?.getAttribute('aria-label') === 'Files' && !document.querySelector('.artifact-count')");
  }
  await until("window.orion.tour.status().then(view => view.seenVersion === view.version)");
  await until("document.activeElement?.id === 'input'");
  // The fixture provider's model list was never listed, so the model picker
  // stays and can list it (#749). It lists one model: once the providers are
  // read again (after the next run) the picker goes, checked further down.
  await until("!!document.querySelector('#composer .model-picker .model-trigger')");
  await js("document.querySelector('#composer .model-picker .model-trigger').click()");
  await until("[...document.querySelectorAll('.model-menu button')].some(button => button.textContent === 'Show all models')");
  await js("[...document.querySelectorAll('.model-menu button')].find(button => button.textContent === 'Show all models').click()");
  await until("!!document.querySelector('.model-menu') && ![...document.querySelectorAll('.model-menu button')].some(button => button.textContent === 'Show all models') && !document.querySelector('.model-menu .spinner')");
  await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
  await until("!document.querySelector('.model-menu')");
  assert.equal(await js(`window.orion.providers().then(view => view.providers.find(provider => provider.id === ${JSON.stringify(fixtureProvider)})?.modelCount)`), 1, 'the listed catalog is counted');
  assert.equal(await js("!!document.querySelector('#new-chat, .chat-item, #chats-list')"), false);
  await js("document.querySelector('[data-bot-id=main] .chat-open').click()");
  assert.equal(await js('typeof window.require'), 'undefined');
  assert.equal(await js('typeof window.process'), 'undefined');
  // The bot roster, places and the sidebar footer have distinct names.
  assert.equal(await js("!!document.querySelector('aside#sidebar nav[aria-label=Bots]') && !!document.querySelector('aside#sidebar nav[aria-label=Places]') && !!document.querySelector('aside#sidebar nav[aria-label=\"Help and settings\"]')"), true);
  // One polite live region for the window (#759); the status line is not one.
  assert.equal(await js("document.getElementById('announcer').getAttribute('aria-live')"), 'polite');
  assert.equal(await js("document.getElementById('status').hasAttribute('aria-live') || document.getElementById('status').hasAttribute('role')"), false);
  await shot('empty');

  // The chat's working folder, just above the message box. The main process
  // shows the folder dialog (answered here); the renderer never sends a path.
  const projectFolder = join(fixture, 'Smoke project');
  mkdirSync(projectFolder);
  const realOpenDialog = dialog.showOpenDialog;
  const dialogRequests = [];
  dialog.showOpenDialog = async (_window, options) => { dialogRequests.push(options); return { canceled: dialogRequests.length === 1, filePaths: [projectFolder] }; };
  try {
    await until("!!document.getElementById('attach') && !document.querySelector('.folder-chip')");
    // The chosen folder belongs to the bot on screen.
    const folderChat = JSON.stringify(await selectedChat());
    // A cancelled dialog changes nothing.
    assert.equal(await js(`window.orion.chats.pickDirectory(${folderChat})`), null);
    assert.deepEqual(dialogRequests[0].properties, ['openDirectory', 'createDirectory']);
    await chooseInMenu('folder-pick', 'attach');
    await until("!!document.querySelector('#composer .composer-tools .folder-chip')");
    assert.equal(await js("document.querySelector('.folder-chip .folder-name').textContent"), 'Smoke project');
    assert.equal(await js("document.getElementById('folder-clear').getAttribute('aria-label')"), `Stop working in ${projectFolder}`);
    assert.equal(await js(`window.orion.chats.snapshot(${folderChat}).then(view => view.events.findLast(event => event.type === 'meta').meta.directory)`), projectFolder, "the folder is the shown chat's");
    await shot('folder');
    await js("document.getElementById('folder-clear').click()");
    await until("!document.querySelector('.folder-chip')");
  } finally { dialog.showOpenDialog = realOpenDialog; }

  if (process.argv.includes('--artifacts')) {
    await checkArtifacts();
    assert.deepEqual(errors, []);
    result = 0;
    console.log('Desktop Files panel and preview confirmations passed.');
    return;
  }
  if (process.argv.includes('--review')) {
    const { writeRunRecord } = await import('../src/run-records.js');
    const { readJobs } = await import('../src/schedule.js');
    const { saveSession } = await import('../src/sessions.js');
    const jobs = readJobs();
    let supplierSession;
    for (const [id, outcome, reply, hour] of [
      ['f1f1f1f1', 'Blocked', 'Two invoices need a reply. The drafts are ready for your review.\n' + 'Invoice details. '.repeat(750) + 'Inbox offline.', 9],
      ['b0b0b0b0', 'Unknown', 'The supplier portal stopped responding after the order update. Check the order before retrying.', 8],
      ['b1b1b1b1', 'Partial', 'Checked three of four suppliers. The Northwind price sheet was unavailable.', 7],
    ]) {
      const started = new Date(Date.UTC(2026, 11, 18, hour + 8)).toISOString();
      const job = jobs.find(job => job.id === id);
      if (outcome === 'Unknown') {
        supplierSession = saveSession({ messages: [{ role: 'user', content: job.prompt }, { role: 'assistant', content: reply }],
          taskEvidence: { version: 1, taskId: 'supplier', observations: [], actions: [
            { id: 'supplier:1', name: 'browser', state: 'outcome_unknown', expectedRevision: null, target: null, observedAt: started },
          ] } }, { scheduledJob: id, scheduledBot: id }).id;
      }
      writeRunRecord(job, { started, finished: started, outcome, reply, sessionId: outcome === 'Unknown' ? supplierSession : undefined });
    }
    window.setContentSize(1200, 850);
    const click = async selector => {
      await until(`!!document.querySelector(${JSON.stringify(selector)})`);
      await js(`document.querySelector(${JSON.stringify(selector)}).click()`);
    };
    await click('#nav-review');
    await until("document.querySelectorAll('.review-row').length === 3");
    await shot('needs-review');
    await click('.review-row [aria-expanded]');
    await until("document.querySelector('.review-details')?.textContent.includes('invoices')");
    await click('.review-details .row-actions button:last-child');
    await until("document.querySelector('.review-details .report-page')?.textContent.endsWith('Inbox offline.')");
    await click('.review-row .page-actions button:last-child');
    await until("document.querySelectorAll('.review-row').length === 2");
    await click('.review-notice button');
    await until("document.querySelectorAll('.review-row').length === 3");
    await click('#place-back');
    const before = readJobs().length;
    const request = 'Check my inbox for the day ahead';
    await send(request);
    await until(`${idle} && document.querySelectorAll('.brief-item').length === 3`);
    assert.match(await js("document.querySelector('.decision-brief').textContent"), /14:30.*shipping promise.*shared calendar was unavailable/s);
    assert.equal(readJobs().length, before);
    await shot('decision-brief');
    await click('.brief-item button[aria-expanded=false]');
    await until("document.querySelector('.brief-reply')?.textContent.includes('confirm the shipping date')");
    assert.equal(await js("document.getElementById('input').value"), '');
    await shot('brief-suggested-reply');
    await click('.brief-item button[aria-expanded=true]');
    await click('.brief-item button:last-child');
    await until("document.querySelectorAll('.brief-item').length === 2");
    await click('.decision-brief .subtext button');
    await until("document.querySelectorAll('.brief-item').length === 3");
    await click('.brief-item button:first-child');
    await until("document.getElementById('input')?.value.includes('example.org/quote')");
    assert.equal(await js(idle), true, 'only a draft');
    await fill('#input', 'Keep this draft.');
    const repeat = async () => {
      await click('.turn .message-actions [aria-label="Reply actions"]');
      await click('.reply-menu [role="menuitem"]');
      await until("document.querySelectorAll('.task-dialog .schedule-preview time').length === 3");
      assert.equal(await js("document.querySelector('.task-dialog textarea').value"), request);
    };
    await repeat();
    await shot('repeat-schedule');
    await click('.task-dialog .editor-actions [type=button]');
    assert.equal(readJobs().length, before);
    await click('#place-back');
    await repeat();
    await click('.task-dialog [type=submit]');
    await until("!document.querySelector('.task-dialog[open]')");
    assert.equal(readJobs().length, before + 1);
    const saved = readJobs().find(job => job.prompt === request);
    assert.equal(saved.schedule, '0 8 * * 1-5');
    assert.equal(saved.runs, 0);
    await click('.task-shortcuts button:last-child');
    await until("document.querySelector('.task-dialog textarea')?.value.includes('Waiting on others')");
    await click('.task-dialog .editor-actions [type=button]');
    await click('#place-back');
    await until("document.getElementById('input')?.value === 'Keep this draft.'");
    await click('.brief-item button:nth-child(2)');
    await until("document.querySelector('.task-dialog [role=alert]')?.textContent.includes('Microsoft 365')");
    assert.match(await js("document.querySelector('.watch-context').textContent"), /quote/);
    assert.equal(await js("document.querySelector('.task-dialog button[type=submit]').disabled"), true);
    await shot('watch-sign-in');
    await click('.task-dialog .editor-actions [type=button]');
    assert.equal(readJobs().length, before + 1);
    await withOutlookMailbox(async () => {
      await click('.task-shortcuts button:first-child');
      await until("document.querySelector('.task-dialog select')?.options.length === 2");
      const choice = await js("document.querySelector('.task-dialog select').options[1].value");
      assert.notEqual(choice, 'private');
      await fill('.task-dialog select', choice);
      await until("document.querySelector('.task-dialog .schedule-preview')?.textContent.includes('Up to')");
      await fill('.task-dialog select:has([value=deadline])', 'deadline');
      await fill('.task-dialog select:has([value="15"])', '15');
      assert.match(await js("document.querySelector('.task-dialog').textContent"), /work@example.org.*Quote for delivery/s);
      await shot('watch-thread');
      await click('.task-dialog [type=submit]');
      await until("!document.querySelector('.task-dialog[open]')");
      const saved = readJobs().find(job => job.kind === 'outlook');
      assert.equal(saved.outlook.mode, 'deadline');
      assert.equal(saved.schedule, 'every 15m');
      assert.equal(saved.runs, 0);
      await click(`.row[data-task-id="${saved.id}"] .row-head`);
      await until(`document.querySelector('.row[data-task-id="${saved.id}"]')?.textContent.includes('Last checked')`);
      await shot('watch-details');
    });
    // The subject identifies a failed watch in review, but stays out of
    // model-facing task names. Opening it must not acknowledge the issue.
    const watch = readJobs().find(job => job.kind === 'outlook');
    const started = new Date().toISOString();
    writeRunRecord(watch, { started, finished: started, outcome: 'Partial', reply: 'The connection expired.' });
    await click('#nav-review');
    await until("document.querySelector('.review-row h2')?.textContent.includes('Quote for delivery')");
    await click('.review-row .page-actions button:first-child');
    await until(`document.querySelector('.row[data-task-id="${watch.id}"]')?.textContent.includes('Last checked')`);
    await click('#nav-review');
    await until("document.querySelectorAll('.review-row').length === 4");
    await click('.review-row .page-actions button:last-child');
    await until("document.querySelectorAll('.review-row').length === 3");
    await click('#place-back');
    const chatId = await selectedChat();
    const realOpen = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixture] });
    try { await js(`window.orion.chats.pickDirectory(${JSON.stringify(chatId)})`); }
    finally { dialog.showOpenDialog = realOpen; }
    summaryPath = join(fixture, 'Shipping estimate.md');
    writeFileSync(summaryPath, 'Friday');
    await send('Update the shipping estimate to Thursday.');
    for (let i = 0; i < 400 && readFileSync(summaryPath, 'utf8') !== 'Thursday'; i++) {
      await js("if (document.getElementById('confirm')?.getAttribute('aria-disabled') === 'false') document.getElementById('confirm').click()");
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(readFileSync(summaryPath, 'utf8'), 'Thursday');
    await until(idle);
    await until("!!document.querySelector('.turn-history')");
    await shot('review-receipt');
    await click('.turn-history');
    await until("!!document.querySelector('.review-row button')");
    await shot('action-history');
    await click('.review-row button');
    await until("!!document.querySelector('.modal-actions')");
    await shot('confirm-undo');
    await click('.modal-actions button:last-child');
    await until("document.querySelector('.review-notice')?.textContent.includes('undone')");
    assert.equal(readFileSync(summaryPath, 'utf8'), 'Friday');
    await click('#place-back');
    // Reopen an interrupted chat with a newer, unrelated run report. The
    // model must not resume the earlier task until the user asks for it.
    const { postNote } = await import('../src/agent/host-posts.js');
    const { createTaskEvidence } = await import('../src/task-evidence.js');
    const objective = 'Compare shipping quotes for next week.';
    const taskId = 'compare-shipping';
    const interrupted = saveSession({ toolMode: 'native', messages: [
      { role: 'user', content: objective },
      { role: 'assistant', content: 'I found the standard rate. The express rate still needs checking.' },
      { role: 'user', content: postNote('RUN REPORT', 'The morning inbox summary finished.') },
      { role: 'assistant', content: 'Two invoices need a reply. The drafts are ready for your review.' },
    ], taskEvidence: createTaskEvidence(taskId, null, objective).snapshot(), openTask: { taskId, outcome: 'Blocked' } });
    await send(`/resume ${interrupted.id}`);
    await until("document.querySelector('.continuing-chip button')?.textContent === 'Resume previous task'");
    await shot('resume-previous');
    await click('.continuing-chip button');
    await until(`!document.querySelector('.continuing-chip') && ${idle}`);
    const previousChat = await selectedChat();
    await fill('#input', 'Keep the shipping quotes separate.');
    await click('#nav-review');
    await until("document.querySelectorAll('.review-row').length === 3");
    await click('.review-row .page-actions button:first-child');
    await until("document.getElementById('input')?.value.includes('Morning inbox summary')");
    assert.notEqual(await selectedChat(), previousChat, 'an Orion review opens separately from existing work');
    assert.doesNotMatch(await js("document.getElementById('input').value"), /shipping quotes/);
    await botOptions('main', 'Scheduled tasks');
    await click('.row[data-task-id=f1f1f1f1] .row-head');
    await click('.row[data-task-id=f1f1f1f1] .bot-run-head');
    await click('.row[data-task-id=f1f1f1f1] .report .row-actions button:last-child');
    await until("document.querySelector('.bot-run .report-page')?.textContent.endsWith('Inbox offline.')");
    await click('.row[data-task-id=f1f1f1f1] .bot-run-head');
    await click('.row[data-task-id=f1f1f1f1] button[aria-label="Edit Morning inbox summary"]');
    await until("document.querySelector('.task-dialog .schedule-preview time')?.textContent.includes('Due since')");
    await shot('schedule-overdue');
    await click('.task-dialog[open] .editor-actions [type=button]');
    await until("!document.querySelector('.task-dialog[open]')");
    await click('#nav-review');
    await until("document.querySelectorAll('.review-row').length === 3");
    await click('.review-row:nth-child(2) [aria-expanded]');
    await until("document.querySelector('.review-details .receipt-state')?.textContent === 'Check result'");
    await shot('review-evidence');
    await click('.review-row:nth-child(2) .page-actions button:first-child');
    await until("document.getElementById('chat-title')?.textContent === 'Supplier portal bot' && document.getElementById('input')?.value.includes('Do not repeat')");
    assert.equal(await js(idle), true, 'Review in chat only drafts a message');
    assert.ok((await js("document.getElementById('input').value")).includes(supplierSession), 'the draft identifies the exact saved run');
    await shot('review-draft');
    await fill('#input', 'Keep this unsent supplier question.');
    await click('#nav-review');
    await click('.review-row:nth-child(2) .page-actions button:first-child');
    await until("document.body.textContent.includes('Your existing draft is still here')");
    assert.equal(await js("document.getElementById('input').value"), 'Keep this unsent supplier question.');
    await shot('review-existing-draft');
    await click('.bot-bar .bot-tasks');
    await click('#new-task');
    await until("document.querySelectorAll('.task-dialog .schedule-preview time').length === 3");
    await shot('schedule-preview');
    await js("const info = document.querySelector('.schedule-preview details'); info.open = true; info.scrollIntoView({ block: 'start' })");
    await shot('schedule-details');
    await click('.task-dialog .editor-actions [type=button]');
    await click('#place-back');
    await until("document.getElementById('input')?.value === 'Keep this unsent supplier question.'");
    // One saved problem, one routine success, two questions and a waiting
    // browser. Cancelling one prompt while looking must leave the rest alone.
    const activeBeforeReview = await selectedChat();
    const review = await js('window.orion.review.list()');
    for (const item of review.items.slice(1)) await js(`window.orion.review.mark(${JSON.stringify(item.id)}, true)`);
    const finished = new Date().toISOString();
    writeRunRecord(jobs[0], { started: finished, finished, outcome: 'Finished', reply: 'Routine successful check.' });
    async function backgroundRequest(title, text) {
      const id = await js(`window.orion.chats.create({ title: ${JSON.stringify(title)}, activate: false }).then(item => item.id)`);
      await until(`window.orion.chats.list().then(view => view.chats.some(chat => chat.id === '${id}' && chat.ready))`);
      await js(`window.orion.chats.submit('${id}', ${JSON.stringify(text)})`);
      return id;
    }
    const first = await backgroundRequest('Order question', 'Ask a review question about an order');
    const second = await backgroundRequest('Delivery question', 'Ask a review question about delivery');
    const portal = await backgroundRequest('Vendor sign-in', 'Hand the browser to me');
    await click('#nav-review');
    await until("document.querySelectorAll('.review-wait').length === 3 && document.querySelectorAll('.review-row').length === 4");
    assert.equal(await js("document.querySelector('#nav-review .review-count').textContent"), '4');
    assert.doesNotMatch(await js("document.querySelector('.review-page').textContent"), /Routine successful/);
    await shot('waiting-and-saved');
    await js(`window.orion.chats.cancel('${first}')`);
    await until("document.querySelectorAll('.review-wait').length === 2");
    assert.doesNotMatch(await js("document.querySelector('.review-page').textContent"), /Order question/);
    assert.equal(await js("window.orion.chats.list().then(view => view.activeChatId)"), activeBeforeReview);
    assert.equal(await statusOf(second), 'awaiting_approval');
    await click('#place-back');
    await until("document.getElementById('input')?.value === 'Keep this unsent supplier question.'");
    for (const id of [portal, second, first]) await js(`window.orion.chats.close('${id}')`);
    const fromFile = saveSession({ toolMode: 'native', messages: [
      { role: 'user', content: 'Summarize this file.\n\nATTACHED FILES (copies saved by Orion)\nPrivate attachment content' },
      { role: 'assistant', content: 'The delivery is on time.' },
    ] });
    await js(`window.orion.chats.openSession('${fromFile.id}')`);
    await until("document.getElementById('messages')?.textContent.includes('The delivery is on time.')");
    await click('.message-reply [aria-label="Reply actions"]');
    await click('.reply-menu [role="menuitem"]');
    await until("!!document.querySelector('.task-dialog input[type=checkbox][required]')");
    assert.equal(await js("document.querySelector('.task-dialog textarea').value"), 'Summarize this file.');
    assert.equal(await js("document.querySelector('.task-dialog form').checkValidity()"), false);
    assert.doesNotMatch(await js("document.querySelector('.task-dialog').textContent"), /Private attachment content/);
    await click('.task-dialog .editor-actions [type=button]');
    assert.deepEqual(errors, []);
    result = 0;
    console.log('Review, acknowledgement, action history, file restoration and schedule preview passed.');
    return;
  }
  // Slash commands.
  await fill('#input', '/sa');
  assert.ok(await js("document.querySelectorAll('#suggestions button').length >= 1"));
  await js("document.getElementById('input').dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true}))");
  assert.match(await js("document.getElementById('input').value"), /^\/save /);

  // A reply: safe Markdown with a table, links and a copyable code block.
  // The live region says it started and finished, not each phase (#759).
  await js("window.announced = []; new MutationObserver(() => { const text = document.getElementById('announcer').textContent; if (text) window.announced.push(text); })"
    + ".observe(document.getElementById('announcer'), { childList: true, subtree: true, characterData: true }); true");
  await send('Hello');
  await until(`document.querySelector('#messages .answer strong')?.textContent === 'clean' && ${idle}`);
  await until("window.announced.join(' | ') === 'Started. | Finished.'");
  assert.equal(await js("document.querySelectorAll('#messages img, #messages script').length"), 0);
  assert.equal(await js("document.querySelectorAll('#messages .answer li').length"), 2);
  assert.equal(await js("document.querySelectorAll('#messages .answer table tbody tr').length"), 2);
  assert.equal(await js("document.querySelector('#messages .answer td[align=right]')?.textContent"), '1');
  assert.equal(await js("[...document.querySelectorAll('#messages a')].map(a => a.getAttribute('href')).join(' ')"), 'https://example.com/docs');
  assert.equal(await js("document.querySelectorAll('#messages a[href^=javascript]').length"), 0);
  assert.equal(await js("document.querySelectorAll('#messages pre .copy-code').length"), 1);
  // The copy button copies the code.
  await stayBehind();
  await watchClipboard(async copied => {
    await window.webContents.executeJavaScript("document.querySelector('#messages pre .copy-code').click()", true);
    await until("document.querySelector('#messages pre .copy-code').textContent === 'Copied'");
    assert.ok(await copiedBecomes(copied, text => text.trimEnd() === 'const ready = true;'), 'the copy button did not put the code block on the clipboard');
  });
  assert.equal(await js("document.getElementById('activity').hidden"), true);
  await shot('conversation');

  // With one model in the provider's full list there is no model picker
  // beside Send (#749): the list was loaded above, and the runs since have
  // read the providers again.
  await until("!!document.getElementById('input') && !document.querySelector('#composer .model-picker')");

  // Keyboard dismissal of the rename field returns focus to its menu button.
  for (const end of ['Escape', 'Enter']) {
    await chooseInMenu('rename-chat');
    await until("document.activeElement?.matches('.header-rename')");
    await key({ key: end }, 'document.activeElement');
    await until("!document.querySelector('.header-rename')");
    assert.equal(await js("document.activeElement?.id"), 'chat-menu-toggle', end);
  }

  // Pinned work survives a fresh chat and can be recalled through the bot.
  await chooseInMenu('keep-conversation');
  await until("window.orion.chats.list().then(view => view.chats.some(item => item.kept))");
  assert.equal(await js("document.activeElement?.id"), 'chat-menu-toggle', 'pinning returns focus to the chat menu button');
  await openMenuFor('keep-conversation');
  await until("document.getElementById('keep-conversation').getAttribute('aria-checked') === 'true'");
  await closeMenu();
  await fill('#input', '/new'); await js("document.getElementById('composer').requestSubmit()");
  await until("document.querySelectorAll('#messages .turn, #messages .message-user').length === 0");
  assert.equal(await js("typeof window.orion.sessions"), 'undefined');
  assert.equal(await js("!!document.getElementById('nav-history')"), false);
  // A running task: live work block, in-flight correction, then stop.
  await fill('#input', 'Wait for cancellation'); await js("document.getElementById('composer').requestSubmit()");
  await until("!document.getElementById('stop').hidden && !!document.querySelector('.turn-active .live-status')");
  await until("document.getElementById('input')?.getAttribute('aria-label') === 'Follow up on the running task'");
  await fill('#input', 'Change destination while running');
  await js("document.getElementById('input').form.requestSubmit()");
  await until("document.querySelector('.message-queued')?.textContent.includes('Change destination while running')");
  await shot('queued-follow-up');
  // A side question is answered in the panel over the message box while the
  // task keeps running, and never joins the conversation.
  await fill('#input', '/btw What is this task doing?');
  await until("document.getElementById('update-task')?.textContent === 'Ask'");
  await js("document.getElementById('input').form.requestSubmit()");
  await until("document.querySelector('#side-panel .side-body strong')?.textContent === 'clean' && document.querySelector('#side-panel')?.getAttribute('aria-busy') === 'false'");
  assert.equal(await js("document.querySelector('#side-panel .side-question').textContent"), 'What is this task doing?');
  assert.equal(await js("document.querySelector('#side-panel .side-body').innerHTML.includes('<img')"), false);
  assert.equal(await js("document.getElementById('messages').textContent.includes('What is this task doing?')"), false);
  assert.equal(await js("document.getElementById('stop').hidden"), false);
  await shot('side-question');
  await js("document.getElementById('input').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))");
  await until("!document.getElementById('side-panel')");
  await js("document.getElementById('stop').click()");
  await until(`${idle} && !document.querySelector('.turn-active')`);
  assert.match(await js("[...document.querySelectorAll('#messages .message-notice')].at(-1)?.textContent ?? ''"), /Stopped.*cancelled via Stop button/s);
  // The follow-up the task never read is handed back to the message box.
  assert.equal(await js("document.querySelector('.message-queued')"), null);
  await until("document.getElementById('input').value === 'Change destination while running'");
  await fill('#input', '');

  // Concurrent chats: a second chat answers while the first keeps working.
  assert.match(await js("window.orion.chats.submit('chat-zzzz', 'x').then(() => 'accepted', error => error.message)"), /Invalid chat/);
  assert.match(await js("window.orion.chats.submit('chat-000000000000', 'x').then(() => 'accepted', error => error.message)"), /closed/);
  const firstChat = await selectedChat();
  assert.ok(firstChat);
  await fill('#input', 'Wait for cancellation'); await js("document.getElementById('composer').requestSubmit()");
  await until("!document.getElementById('stop').hidden");
  await until(`!!${chatItem(firstChat)}?.querySelector('.face-working, .face-thinking') && !!document.querySelector('.turn-active .face-working, .turn-active .face-thinking')`);
  // A draft typed in a working chat survives switching away and back.
  await fill('#input', 'draft kept for later');
  const secondChat = await seedOpenWork();
  assert.notEqual(secondChat, firstChat);
  assert.equal(await js("document.querySelectorAll('#bots-list [data-chat-id]').length"), 1, "earlier work adds no roster row");
  await until("document.activeElement?.id === 'input'");
  await send('Hello from the second chat');
  await until(`document.querySelector('#messages .answer strong')?.textContent === 'clean' && ${idle}`);
  assert.equal(await statusOf(firstChat), 'working');
  assert.match(await js("window.orion.useModel('fixture', 'fixture').then(() => 'changed', error => error.message)"), /all active tasks/);
  // Each chat has its own model: the second chat switches while the first is
  // still working, and the first keeps its own.
  const selectionOf = id => js(`window.orion.chats.list().then(view => JSON.stringify(view.chats.find(chat => chat.id === ${JSON.stringify(id)})?.selection))`);
  assert.equal(await js(`window.orion.useModel(${JSON.stringify(fixtureProvider)}, 'fixture-two', ${JSON.stringify(secondChat)}).then(() => 'changed', error => error.message)`), 'changed');
  assert.deepEqual(JSON.parse(await selectionOf(secondChat)), { providerId: fixtureProvider, model: 'fixture-two' });
  assert.deepEqual(JSON.parse(await selectionOf(firstChat)), { providerId: fixtureProvider, model: 'fixture' });
  await until("document.querySelector('.model-trigger .model-name')?.textContent === 'fixture-two'");
  // With two, the picker beside Send lists them and marks the current one.
  assert.ok(await js("!!document.querySelector('#composer .composer-tools .model-picker')"), 'the picker sits under the message box');
  await js("document.querySelector('.model-picker .model-trigger').click()");
  await until("document.querySelector('.model-option[aria-selected=true]')?.textContent.includes('fixture-two')");
  await shot('model-picker');
  await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
  await until("!document.querySelector('.model-menu')");
  assert.match(await js(`window.orion.useModel(${JSON.stringify(fixtureProvider)}, 'fixture', ${JSON.stringify(firstChat)}).then(() => 'changed', error => error.message)`), /Finish or stop the current task first/);
  await shot('per-chat-model');
  assert.equal(await js(`window.orion.useModel(${JSON.stringify(fixtureProvider)}, 'fixture', ${JSON.stringify(secondChat)}).then(() => 'changed', error => error.message)`), 'changed');

  // Each chat has its own browser (#808): a tab the user opens belongs to the
  // chat in view, the panel's tabs follow the chat shown, and the panel
  // cannot act on another chat's tab by its id.
  const browserTabs = 'window.orion.browser.state().then(view => view.tabs.map(tab => tab.id).join())';
  const blankTab = await js("window.orion.browser.open('')");
  await until(`${browserTabs}.then(ids => ids === ${JSON.stringify(blankTab)})`);
  // The panel stays open and shows the tabs of the chat in view (#809).
  await js("document.getElementById('browser-toggle').click()");
  await until("document.querySelectorAll('#browser-panel .browser-tab').length === 1");
  assert.equal(await js("document.querySelector('#browser-panel .panel-scope').textContent"), "Orion · 1 tab");
  await openEarlier(firstChat);
  await until(`document.querySelector('[data-chat-id].selected')?.dataset.chatId === ${JSON.stringify(firstChat)}`);
  await until(`${browserTabs}.then(ids => ids === '')`);
  await until("!!document.querySelector('#browser-panel .browser-empty') && document.querySelector('#browser-panel .panel-scope').textContent === \"Orion\"");
  await js("document.getElementById('panel-close').click()");
  await until("!document.getElementById('browser-panel')");
  assert.match(await js(`window.orion.browser.close(${JSON.stringify(blankTab)}).then(() => 'closed', error => error.message)`), /not open for this bot/);
  await openEarlier(secondChat);
  await until(`document.querySelector('[data-chat-id].selected')?.dataset.chatId === ${JSON.stringify(secondChat)}`);
  await until(`${browserTabs}.then(ids => ids === ${JSON.stringify(blankTab)})`);
  await js(`window.orion.browser.close(${JSON.stringify(blankTab)})`);
  await until(`${browserTabs}.then(ids => ids === '')`);

  // A risky approval waits inline in the second chat while the first works.
  await send('Run the risky command');
  await until("!!document.querySelector('#prompt.approval-risky')");
  assert.equal(await js("document.querySelector('.modal-backdrop')"), null, 'approvals are inline, not modal');
  assert.match(await js("document.querySelector('.risk-findings').textContent"), /Deletes files recursively/);
  assert.match(await js("document.querySelector('.risk-findings').textContent"), /recursive delete/);
  assert.equal(await js("document.activeElement?.id"), 'cancel', 'Deny has focus for a risky approval');
  await until("window.announced.includes('Needs your answer.')");
  assert.match(await js("document.getElementById('prompt-label').textContent"), /edith-smoke-nonexistent/);
  assert.doesNotMatch(await js("document.getElementById('prompt-label').textContent"), /Risky command/);
  await until(`${chatItem(secondChat)}?.classList.contains('bot-attention') && !!${chatItem(secondChat)}.querySelector('.face-waiting') && !!document.querySelector('.turn-active .face-waiting')`);
  await shot('two-chats-working-and-risky-approval');
  if (screenshotDirectory) {
    // The same view in the light theme (prefers-color-scheme: light).
    nativeTheme.themeSource = 'light';
    await shot('two-chats-working-and-risky-approval-light');
    nativeTheme.themeSource = 'system';
  }

  // Switching keeps each chat's own view: the first shows its work, its
  // draft, and no approval card.
  await openEarlier(firstChat);
  await until(`document.querySelector('[data-chat-id].selected')?.dataset.chatId === ${JSON.stringify(firstChat)} && !document.getElementById('stop').hidden`);
  await botOptions('main');
  await until(`document.querySelector('.bot-options [data-work-id="${secondChat}"]')?.textContent.includes('Needs approval')`);
  await key({ key: 'Escape' }, 'document.activeElement');
  assert.equal(await statusOf(secondChat), 'awaiting_approval');
  assert.equal(await js("document.getElementById('messages').textContent.includes('Hello from the second chat')"), false);
  assert.equal(await js("!!document.getElementById('prompt')"), false);
  assert.equal(await js("document.getElementById('input').value"), 'draft kept for later');
  await shot('first-chat-working');
  await fill('#input', '');
  await js("document.getElementById('stop').click()");
  await until(idle);

  // Needs review takes us to the exact chat, without answering the prompt.
  await clickBot('#nav-review');
  await until("document.querySelectorAll('.review-wait').length === 1");
  assert.match(await js("document.querySelector('.review-wait').textContent"), /Needs approval/);
  await shot('waiting-now');
  await clickBot('.review-wait button');
  await until("!!document.querySelector('#prompt.approval-risky')");
  assert.equal(await selectedChat(), secondChat);
  assert.equal(await statusOf(secondChat), 'awaiting_approval');
  await js("document.getElementById('cancel').click()");
  await until(`!document.getElementById('prompt') && ${idle} && (${answerText}).includes('not run')`);
  // The finished reply folds its work into one line above the answer.
  assert.equal(await js("lastTurn().querySelector('.step-head')"), null, 'work is folded');
  assert.match(await js("lastTurn().querySelector('.work-summary')?.textContent ?? ''"), /1 step · .* · 1 failed/);
  await js("lastTurn().querySelector('.work-summary').click()");
  await until("!!lastTurn().querySelector('.step-failed .step-head')");
  assert.match(await js("lastTurn().querySelector('.step-failed').textContent"), /Running command/);
  await js("lastTurn().querySelector('.step-head').click()");
  await until("!!lastTurn().querySelector('.step-detail .step-facts')");
  await shot('step-details');

  // A running step expands to its live output; the result replaces it.
  // Ordinary commands run under the same policy without a mode switch.
  await send('Stream live output');
  await until("!!document.querySelector('.turn-active .step-running .step-head:not([disabled])')");
  await js("document.querySelector('.turn-active .step-running .step-head').click()");
  await until("(document.querySelector('.turn-active .step-live pre')?.textContent ?? '').includes('live line 2')", 1_200);
  assert.match(await js("document.querySelector('.turn-active .step-running .step-live-line')?.textContent ?? ''"), /live line/);
  assert.equal(await js("document.querySelector('.turn-active .step-live pre').innerHTML.includes('<b>')"), false, 'live output is plain text');
  await shot('step-live-output');
  await until(`${idle} && (${answerText}).includes('Streaming finished')`, 1_200);
  assert.equal(await js("!!lastTurn().querySelector('.step-live')"), false, 'the result replaces the live output');
  await until(`window.orion.chats.list().then(view => view.working === 0)`);
  await js(`window.orion.chats.close(${JSON.stringify(secondChat)})`);
  await until(`!${chatItem(secondChat)} && document.querySelector('[data-chat-id].selected')?.dataset.chatId === ${JSON.stringify(firstChat)}`);

  // A small display can start in compact Settings. Exercise the section
  // picker, then hide the sidebar to give the keyboard tabs room to appear.
  const settingsSize = window.getSize();
  window.setSize(900, settingsSize[1]);
  await js("document.getElementById('settings').click()");
  await until("!!document.querySelector('.settings-compact')?.offsetWidth");
  await js("document.querySelector('.settings-compact').focus()");
  await fill('.settings-compact', 'behavior');
  await until("document.activeElement.matches('.settings-compact') && !!document.querySelector('#settings-panel-behavior [data-setting=MAX_WORKING_CHATS]')");
  await fill('.settings-compact', 'general');
  await until("!!document.querySelector('#settings-panel-general [data-setting=ON_CLOSE]')");
  await clickBot('.sidebar-top [aria-label="Hide sidebar"]');
  window.setSize(...settingsSize);
  await until("!!document.getElementById('settings-tab-general')?.offsetWidth");
  await shot('settings');
  const searchSettings = '.settings-tabs input[type=search]';
  const settingsField = "document.querySelector('.settings-tabs input[type=search]')";
  const tabKey = async (tab, name) => {
    const control = "document.getElementById('settings-tab-" + tab + "')";
    await js(control + '.focus()');
    await key({ key: name }, control);
  };
  assert.equal(await js("[...document.querySelectorAll('.settings-tabs [role=tablist]')].map(list => list.querySelectorAll('[role=tab]').length).join()"), '6,4');
  await tabKey('general', 'ArrowDown');
  await until("document.activeElement?.id === 'settings-tab-models' && !!document.querySelector('#settings-providers')");
  assert.equal(await js("!!document.querySelector('#settings-tab-bots, #settings-tab-usage, #settings-tab-safety')"), false);
  // Search also reaches folded sections. Escape clears it and leaves the form intact.
  await js(settingsField + '.focus()');
  await fill(searchSettings, 'token price');
  await until("document.querySelector('.settings-results button')?.textContent.includes('Token prices')");
  await shot('settings-search');
  await key({ key: 'Escape' }, settingsField);
  await until(settingsField + ".value === '' && !!document.getElementById('settings-panel-models')");
  await fill(searchSettings, 'token price');
  await key({ key: 'Enter' }, settingsField);
  await until("document.activeElement?.id === 'settings-prices-title' && document.querySelector('.settings-tabs details').open");
  await tabKey('model-details', 'ArrowUp');
  await until("document.activeElement?.id === 'settings-tab-behavior' && !!document.querySelector('#settings-panel-behavior [data-setting=MAX_WORKING_CHATS]')");
  assert.equal(await js("!!document.querySelector('[data-setting=RECOVERY_ENABLED], [data-setting=CONFIRM_TOOLS], [data-setting=AGENTS_ENABLED]')"), false);
  assert.equal(await js("window.orion.getSettings().then(value => value.recoveryEnabled === false)"), false);
  await shot('settings-behavior');
  await js("document.getElementById('settings-tab-permissions').click()");
  await until("document.getElementById('settings-tab-permissions')?.getAttribute('aria-selected') === 'true'");
  await js("document.querySelector('.settings-tabs details').open = false");
  await tabKey('permissions', 'ArrowDown');
  await until("document.activeElement?.id === 'settings-tab-behavior'");
  await tabKey('behavior', 'ArrowDown');
  await until("document.getElementById('settings-tab-model-details')?.getAttribute('aria-selected') === 'true'");
  await until("!!document.querySelector('#settings-panel-model-details [data-setting=COMPACTION]') && !!document.querySelector('#settings-panel-model-details [data-setting~=PRICE_INPUT_PER_MTOK]')");
  await clickBot('.place-nav .show-sidebar');
  await until("!!document.getElementById('sidebar')?.offsetWidth");
  await clickBot('#settings-tab-behavior');
  await until("!!document.querySelector('#settings-panel-behavior [data-setting=LEARNING]')");
  // Dictation explains the missing module even on a machine without it.
  await fill(searchSettings, 'microphone');
  await key({ key: 'Enter' }, settingsField);
  await until("document.activeElement.id === 'settings-dictation-title'");
  if (!await js("window.orion.dictation.status().then(view => view.supported)")) {
    await until("document.querySelector('#settings-dictation')?.textContent.includes('unavailable')");
  }
  await js("document.getElementById('settings-tab-general').click()");
  await until("!!document.querySelector('#settings-panel-general .settings-group h3')");
  // Appearance (#747), first in General: Text size steps the window's zoom
  // (the file 6.4 reads), Theme goes to nativeTheme and the window's own
  // preferences file, which 6.4 does not read.
  assert.equal(await js("document.querySelector('#settings-panel-general .settings-group h3')?.textContent"), 'Appearance');
  const step = (group, name) => `[...document.querySelectorAll('[aria-label="${group}"] button')].find(button => button.textContent === '${name}').click()`;
  const pressed = group => `document.querySelector('[aria-label="${group}"] [aria-pressed=true]')?.textContent`;
  await js(step('Text size', 'Large'));
  await until(`${pressed('Text size')} === 'Large'`);
  assert.equal(window.webContents.getZoomLevel(), 1);
  assert.equal(JSON.parse(readFileSync(join(fixture, '.edith/desktop-zoom.json'), 'utf8')).zoomLevel, 1);
  await js(step('Text size', 'Default'));
  await until(`${pressed('Text size')} === 'Default'`);
  assert.equal(window.webContents.getZoomLevel(), 0);
  const followed = nativeTheme.themeSource;
  await js(step('Theme', 'Dark'));
  await until("window.orion.preferences().then(view => view.theme === 'dark')");
  assert.equal(nativeTheme.themeSource, 'dark');
  await until("matchMedia('(prefers-color-scheme: dark)').matches");
  assert.equal(JSON.parse(readFileSync(join(fixture, '.edith/desktop-preferences.json'), 'utf8')).theme, 'dark');
  await shot('settings-appearance-dark');
  await js(step('Theme', 'System'));
  await until("window.orion.preferences().then(view => view.theme === 'system')");
  assert.equal(nativeTheme.themeSource, 'system');
  nativeTheme.themeSource = followed;
  await js("document.getElementById('settings-tab-models').click()");
  await until("!!document.querySelector('#settings-providers')");
  assert.equal(await js("document.querySelectorAll('.provider-row').length"), 1);
  assert.equal(await js("window.orion.getSettings().then(value => JSON.stringify(value).includes('smoke-fixture'))"), false);
  assert.equal(await js("window.orion.providers().then(value => JSON.stringify(value).includes('smoke-fixture'))"), false);
  await shot('settings-models');
  // The provider form saves the context window of the model in use.
  await js("[...document.querySelectorAll('.provider-row button')].find(button => button.textContent.includes('Edit')).click()");
  await until("!!document.querySelector('#settings-providers form.editor')");
  await fill('#settings-providers input[aria-label="Context window in tokens"]', '65536');
  await js("document.querySelector('#settings-providers form.editor').requestSubmit()");
  await until("window.orion.providers().then(view => view.providers[0].windows?.fixture === 65536)");
  await until("!document.querySelector('#settings-providers form.editor')");
  // Subagents: the built-in ones are listed; switching one off is saved and
  // the main process keeps it off.
  await js("document.getElementById('settings-tab-subagents').click()");
  await until("document.querySelectorAll('.subagent-row').length >= 3");
  await js("document.querySelector('.subagent-row:nth-child(3) .switch-only').click()");
  await until("window.orion.subagents.view().then(view => view.profiles.filter(profile => !profile.enabled).length === 1)");
  await until("!!document.querySelector('.subagent-row.is-off')");
  await js("document.querySelector('.subagent-row.is-off button[aria-expanded]').click()");
  await until("!!document.querySelector('.subagent-editor')");
  await shot('settings-subagents');
  await js("document.querySelector('.subagent-row.is-off .switch-only').click()");
  await until("window.orion.subagents.view().then(view => view.profiles.every(profile => profile.enabled))");
  // Connections: nobody is signed in under the test home. The page offers a
  // sign-in for each cloud; a malformed request is refused before any
  // sign-in starts, and checking or removing a sign-in that is not there
  // changes nothing. No sign-in is started here: it would open a browser.
  await js("document.getElementById('settings-tab-connections').click()");
  await until("!!document.querySelector('#settings-connection-microsoft .connection-sign-in')");
  assert.equal(await js("document.querySelectorAll('#settings-connection-microsoft select[aria-label=Cloud] option').length"), 3);
  assert.equal(await js("window.orion.connections.status().then(view => JSON.stringify([view.microsoft.signedIn, view.microsoft.phase, view.microsoft.account]))"), '[false,"idle",null]');
  assert.equal(await js("window.orion.connections.signIn({ cloud: 'Mars' }).then(() => 'started', error => error.message)"), 'Invalid sign-in request.');
  assert.equal(await js("window.orion.connections.signIn({ cloud: 'Global', clientId: 'x' }).then(() => 'started', error => /Invalid sign-in request/.test(error.message))"), true);
  assert.equal(await js("window.orion.connections.refresh().then(view => view.microsoft.signedIn)"), false);
  assert.equal(await js("window.orion.connections.signOut().then(view => view.microsoft.phase)"), 'idle');
  await until("!!document.getElementById('settings-connection-github')");
  await shot('settings-connections');
  // System: storage, moving data and custom tools; updates are no longer here.
  await js("document.getElementById('settings-tab-system').click()");
  await until("!!document.querySelector('#settings-storage') && !document.querySelector('#settings-updates')");
  // Updates: its own tab; the installed release shows; this source checkout updates with git.
  await js("document.getElementById('settings-tab-updates').click()");
  await until("!!document.querySelector('#settings-updates') && document.querySelector('#settings-updates .update-hero-running')?.textContent.includes('Running: Orion')");
  assert.equal(await js("window.orion.updates.status().then(view => JSON.stringify(view).includes('sha256'))"), false);
  // Checking ends in an offer, "Up to date" or an error (offline, or no
  // release published yet); this checkout never offers to install.
  await js("[...document.querySelectorAll('#settings-updates button')].find(button => button.textContent.includes('Check now')).click()");
  await until("['ready', 'blocked', 'current', 'error'].includes(document.querySelector('#settings-updates')?.dataset.state)", 1600);
  assert.equal(await js("!!document.querySelector('#settings-updates .primary-button')"), false);
  await shot('settings-updates');
  assert.ok(await js("document.querySelector('#settings-update-details code')?.textContent.includes(' · ')"));
  await fill(searchSettings, 'release notes');
  await key({ key: 'Enter' }, settingsField);
  await until("document.activeElement.id === 'settings-release-notes-title' && !!document.querySelector('#release-copy.update-notes-running')");
  if (await js("!!document.querySelector('[aria-controls=release-copy]')")) {
    await js("document.querySelector('[aria-controls=release-copy]').click()");
    await until("!!document.querySelector('#release-copy.update-highlights li')");
  }
  // The tour can be taken again from Settings; Escape skips it.
  await js("document.querySelector('#settings-tour .tour-replay').click()");
  await until("document.querySelector('.tour-card')?.dataset.step === 'composer' && !!document.getElementById('conversation')");
  await js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  await until("!document.querySelector('.tour-layer')");
  await js("document.getElementById('settings').click()");
  await until("!!document.querySelector('#settings-tour .tour-news')");
  await js("document.querySelector('#settings-tour .tour-news').click()");
  await until("document.querySelector('.tour-card')?.dataset.step === 'news' && document.querySelectorAll('.tour-list li').length > 0");
  await shot('tour-news');
  await js("document.querySelector('.tour-skip').click()");
  await until("!document.querySelector('.tour-layer')");
  await js("document.querySelector('[data-bot-id=main] .chat-open').click()");
  await until("!!document.getElementById('conversation')");
  // The keyboard command creates a bot. Cancelling returns to Orion.
  const beforeEditor = await selectedChat();
  await key({ key: 'n', ctrlKey: true });
  await until("!!document.querySelector('.bot-editor input')");
  await js("document.getElementById('place-back').click()");
  await until(selectedIs(beforeEditor));
  await seedOpenWork();
  await until("document.querySelector('.brief')?.textContent.includes('Morning inbox summary')");
  await shot('welcome');
  // Needs review and Usage cover every bot. The other work pages belong to a bot.
  assert.equal(await js("[...document.querySelectorAll('#places .place-row')].map(row => row.id).join('|')"), 'nav-review|nav-usage');
  assert.equal(await js("[...document.querySelectorAll('.sidebar-foot .place-row')].map(row => row.textContent).join('|')"), 'Help|Settings');
  assert.equal(await js("!!document.querySelector('#nav-history, #nav-skills, #nav-memory, #nav-bots, #nav-upcoming, .sidebar-tools')"), false);
  assert.equal(await js("!!document.querySelector('#nav-more, #nav-menu, .page-nav, #nav-browser')"), false, 'no More menu and no icon row');
  assert.equal(await js("[...document.querySelectorAll('#sidebar nav button, #sidebar .side-link')].every(button => button.textContent.trim() || button.getAttribute('aria-label'))"), true,
    'nothing in the navigation is unlabelled');
  await shot('sidebar-places');
  await openPlace('memory');
  await until("!!document.querySelector('main[aria-label=Memory]')");
  assert.equal(await js("document.getElementById('place-back')?.getAttribute('aria-label')"), 'Back to bot');
  assert.equal(await js("!!document.querySelector('#workspace-tabs, .workspace-tab')"), false, 'there is no tab strip');
  // The suggested memory comes first; the remembered ones follow, newest first.
  const memoryRows = "[...document.querySelectorAll('main[aria-label=Memory] > .rows > .row')]";
  await until(`${memoryRows}[0]?.querySelector('.row-title')?.textContent.includes('Prefers short') && !!document.querySelector('section[aria-label="Suggested memories"]')`);
  assert.equal(await js("document.querySelector('section[aria-label=\"Suggested memories\"] .row-title')?.textContent"), 'Prefers green teaSuggested');
  // Each memory says who stated it and where it applies; a legacy file says neither.
  assert.deepEqual(await js(`${memoryRows}.map(row => [...row.querySelectorAll('.tag')].map(tag => tag.textContent).join('|'))`),
    ['Preference', 'Preference|Orion inferred|App terminal', 'Fact|You told Orion']);
  // The memory a newer one replaced is kept apart, folded.
  assert.equal(await js("document.querySelector('main[aria-label=Memory] details summary')?.textContent"), 'Replaced by a newer memory (1)');
  assert.equal(await js("document.querySelector('main[aria-label=Memory] details').open"), false);
  await js(`${memoryRows}[1].querySelector('.row-head').click()`);
  assert.equal(await js(`${memoryRows}[1].querySelector('.row-facts')?.textContent`),
    'SourceOrion inferred this; it may be wrong.Applies toApp terminalLearned inA conversation that is no longer saved');
  await js(`${memoryRows}[2].querySelector('.row-head').click()`);
  assert.match(await js(`${memoryRows}[2].querySelector('.row-facts')?.textContent`), /ReplacesOffice is in Berlin\. Forgetting this memory makes that one current again\./);
  await js(`${memoryRows}[0].querySelector('.row-head').click()`);
  await shot('memory');
  // Approving the suggestion saves it as a guess and empties the Suggested section.
  await js("[...document.querySelectorAll('section[aria-label=\"Suggested memories\"] button')].find(button => button.textContent === 'Remember this').click()");
  await until(`!document.querySelector('section[aria-label="Suggested memories"]') && ${memoryRows}.some(row => row.textContent.includes('Prefers green tea'))`);
  assert.equal(await js(`${memoryRows}.find(row => row.textContent.includes('Prefers green tea')).querySelector('.tag-brass')?.textContent`), 'Orion inferred');
  // Filtering and folding an inline editor must preserve the correction.
  const helix = 'main[aria-label=Memory] [data-memory-name="uses-helix"]';
  const editor = helix + ' textarea';
  await js(`[...document.querySelectorAll('${helix} button')].find(button => button.textContent.trim() === 'Edit').click()`);
  await until(`!!document.querySelector('${editor}')`);
  await fill(editor, 'Use Helix for terminal editing.');
  await js(`document.querySelector('${helix} .row-head').click()`);
  await until(`!document.querySelector('${editor}')`);
  await js(`document.querySelector('${helix} .row-head').click()`);
  await until(`document.querySelector('${editor}')?.value === 'Use Helix for terminal editing.'`);
  // A second view changes this record between opening the editor and
  // saving it. The same draft stays in place until the conflict is reviewed.
  await js("window.orion.saveMemory(null, { name: 'uses-helix', type: 'preference', description: 'Current editor', content: 'Newer saved preference.' }).then(() => true)");
  await js(`document.querySelector('${helix} button[type=submit]').click()`);
  await until(`document.querySelector('${helix} .memory-editor-error')?.textContent.includes('Newer saved preference.')`);
  assert.equal(await js(`document.querySelector('${editor}').value`), 'Use Helix for terminal editing.');
  assert.equal(await js(`document.querySelector('${helix} button[type=submit]').disabled`), true);
  await js(`document.querySelector('${helix} .memory-editor-error button').click()`);
  await until(`!document.querySelector('${helix} button[type=submit]').disabled`);
  await js(`document.querySelector('${helix} button[type=submit]').click()`);
  await until(`!document.querySelector('${editor}') && document.querySelector('${helix} .tag-sage')?.textContent === 'You told Orion'`);
  assert.match(await js(`document.querySelector('${helix}').textContent`), /Use Helix for terminal editing/);
  await fill('main[aria-label=Memory] input[type=search]', 'brief responses');
  await until(`${memoryRows}.some(row => row.textContent.includes('Prefers short')) && [...document.querySelectorAll('main[aria-label=Memory] h2')].some(h => h.textContent === 'Related by meaning')`);
  await fill('main[aria-label=Memory] input[type=search]', 'no-match-anywhere');
  await until(`${memoryRows}.length === 0`);
  await js("[...document.querySelectorAll('.memory-status-actions button')].find(button => button.textContent.startsWith('Review inferred')).click()");
  await until(`${memoryRows}.length === 1 && ${memoryRows}[0].textContent.includes('Prefers green tea')`);
  assert.equal(await js("document.querySelector('main[aria-label=Memory] input[type=search]').value"), '');
  // Four current memories, including the newly accepted suggestion. The
  // earlier version is retained but is no longer a separate active memory.
  await clickBot('#place-back');
  await until("document.getElementById('welcome')?.textContent.includes('Review 4 saved memories')");
  // Only bots go in the roster. Tasks appear under their owner.
  const botsPage = 'main.bots-page';
  const rowNames = `[...document.querySelectorAll('${botsPage} .rows > .row .row-title > span:first-child')].map(node => node.textContent).join('|')`;
  assert.equal(await js("[...document.querySelectorAll('#bots-list > li')].map(row => row.dataset.botId ?? `task:${row.dataset.taskId}`).join('|')"),
    'main|b0b0b0b0|b1b1b1b1');
  await botOptions('b0b0b0b0', 'Scheduled tasks');
  await until("document.querySelector('.profile-header h2')?.textContent.includes('Supplier portal bot') && !!document.querySelector('#new-task')");
  assert.equal(await js(`document.querySelectorAll('${botsPage} .row[data-task-id]').length`), 0);
  assert.equal(await js("[...document.querySelectorAll('.bot-sections button')].some(button => button.textContent === 'Runs')"), false);
  // A task notification returns to its owner's schedule even after a second click.
  for (let attempt = 0; attempt < 2; attempt++) {
    window.webContents.send('orion:event', { type: 'open-run', jobId: 'f1f1f1f1', sessionId: null, botId: null });
    await until(`document.querySelector('${botsPage} .row[data-task-id=f1f1f1f1] .row-head')?.getAttribute('aria-expanded') === 'true'`);
    await clickBot('#place-back');
    await until("!document.querySelector('.bots-page')");
  }
  await botOptions('main', 'Scheduled tasks');
  await until(`${rowNames} === 'Morning inbox summary'`);
  await clickBot(botsPage + ' .row[data-task-id=f1f1f1f1] .row-head');
  await until(`document.querySelector('${botsPage} .row[data-task-id=f1f1f1f1] .row-head')?.getAttribute('aria-expanded') === 'true'`);
  assert.match(await js(`document.querySelector('${botsPage} .row[data-task-id=f1f1f1f1] .row-sub').textContent`), /^Weekdays at /);
  // Scheduled work explains what happens when the window closes.
  assert.equal(await js(`document.querySelectorAll('${botsPage} > .page-note, ${botsPage} > .page-warning').length`), 1);
  assert.match(await js(`document.querySelector('${botsPage} > .page-note, ${botsPage} > .page-warning').textContent`), /[Ss]cheduled tasks/);
  // Task ownership is fixed to the bot whose menu opened the form.
  await clickBot('#new-task');
  await until("!!document.querySelector('.task-dialog[open] .when-fields select')");
  assert.equal(await js("document.querySelector('.task-dialog[open] h2').textContent"), 'Orion');
  assert.equal(await js("!!document.querySelector('.task-dialog[open] .task-owner select')"), false);
  assert.equal(await js("document.querySelector('.task-dialog[open] input').maxLength"), 80);
  await fill('.task-dialog[open] input', 'Temporary draft');
  await fill('.task-dialog[open] .when-fields select', 'interval');
  await fill('.task-dialog[open] .when-fields [aria-label="Interval unit"]', 'm');
  await until("document.querySelector('.task-dialog[open] .page-warning')?.textContent.includes('5 minutes')");
  await fill('.task-dialog[open] .when-fields input', '1440');
  await until("!!document.querySelector('.task-dialog[open] .schedule-preview time[datetime]')");
  assert.ok(await js("document.querySelector('.task-dialog[open] .when-fields input').checkValidity()"));
  await shot('upcoming-new-task');
  await clickBot('.task-dialog[open] .editor-actions [type=button]');
  await until("!document.querySelector('.task-dialog[open]')");
  // Convert a task to a specialist without losing its schedule or records.
  await clickBot(`${botsPage} .row[data-task-id=f1f1f1f1] button[aria-label="Edit Morning inbox summary"]`);
  await until("document.querySelector('.task-dialog[open] input')?.value === 'Morning inbox summary' && document.getElementById('bot-learns')?.checked === false");
  assert.equal(await js("!!document.getElementById('task-approval-mode')"), false);
  await js("document.getElementById('bot-learns').click()");
  await until("document.querySelector('.task-dialog[open] button[type=submit]')?.textContent === 'Save as a bot'");
  await clickBot('.task-dialog[open] button[type=submit]');
  await until("!!document.querySelector('.bot-bar .bot-tasks') && document.getElementById('chat-title')?.textContent === 'Morning inbox summary'");
  await until("document.querySelector('.bot-item[data-bot-id=f1f1f1f1]')?.classList.contains('selected') === true");
  await closeBotConversation();
  // A welcome shortcut to the next task follows its owner, even when it was
  // just moved from Orion into a new specialist.
  await until("document.querySelector('#welcome .brief-row')?.textContent.includes('Morning inbox summary')");
  await clickBot('#welcome .brief-row');
  await until("!!document.querySelector('.bots-page .row[data-task-id=f1f1f1f1]')");
  await clickBot('#place-back');
  // A new bot opens in its own chat, with no schedule required.
  await clickBot('#new-bot');
  await until(`!!document.querySelector('${botsPage} .bot-editor input') && !document.querySelector('.when-fields')`);
  await chooseAvatar();
  await fill(`${botsPage} .editor input`, 'Smoke form bot');
  await fill(`${botsPage} .editor textarea`, 'Check the smoke fixture.');
  assert.equal(await js(`document.querySelector('${botsPage} .editor button[type=submit]').textContent`), 'Create bot');
  await js(`document.querySelector('${botsPage} .editor button[type=submit]').click()`);
  await until("!!document.querySelector('.bot-bar .bot-tasks') && document.getElementById('chat-title')?.textContent === 'Smoke form bot'");
  const formBot = JSON.parse(readFileSync(join(fixture, '.edith/schedule.json'), 'utf8')).jobs.find(job => job.name === 'Smoke form bot');
  assert.deepEqual([formBot.kind, formBot.approval_mode], ['bot', 'auto']);
  await until(`document.querySelector('.bot-item[data-bot-id="${formBot.id}"]')?.classList.contains('selected') === true`);
  await checkBotProfile(formBot.id);
  await checkBotBoard();
  await closeBotConversation();
  await botOptions(formBot.id, 'Bot settings');
  await clickBot('.bot-editor .delete-profile');
  await until("!!document.getElementById('delete-bot-browser')");
  assert.equal(await js("document.getElementById('delete-bot-browser').checked"), false);
  await clickBot('#delete-bot-browser');
  // Simulate a different window adding work after the confirmation opened.
  await js(`window.orion.createScheduledTask({ botId: "${formBot.id}", name: "Late addition", prompt: "Check notes.", schedule: "every 6h" })
    .then(() => document.querySelector('.delete-bot [type=submit]').click())`);
  await until("document.querySelector('.delete-bot .form-error')?.textContent.includes('task list changed') && document.querySelector('.delete-bot ul')?.textContent.includes('Late addition')");
  assert.equal(await js("document.getElementById('delete-bot-browser').checked"), false, 'a fresh review needs a fresh choice to clear');
  await clickBot('#delete-bot-browser');
  await clickBot('.delete-bot [type=submit]');
  await until(`window.orion.bots.view().then(view => !view.bots.some(bot => bot.id === "${formBot.id}"))`);
  assert.ok(existsSync(formBot.workspace));
  assert.equal(await js(`window.orion.schedule().then(view => view.jobs.some(job => job.botId === "${formBot.id}"))`), false);
  await until(`!document.querySelector('#bots-list [data-bot-id="${formBot.id}"]')`);
  await until("!!document.querySelector('#bots-list .bot-item[data-bot-id=f1f1f1f1]') && !document.querySelector('#bots-list [data-task-id]')");
  const madeBot = JSON.parse(readFileSync(join(fixture, '.edith/schedule.json'), 'utf8')).jobs.find(job => job.id === 'f1f1f1f1');
  assert.equal(madeBot.kind, 'bot');
  // This legacy job had no stored mode. It inherits autonomous execution.
  assert.equal(await js("window.orion.bots.view().then(view => view.bots.find(bot => bot.id === 'f1f1f1f1').approvalMode)"), 'auto');
  // A bot's row opens the chat with that bot: its bar and intro, and no row
  // among the other chats. Closing it goes back to the chat shown before.
  const shownBeforeBot = (await js("window.orion.chats.list()")).activeChatId;
  const botRows = "document.querySelectorAll('#bots-list .bot-item').length";
  const beforeOpen = await js(botRows);
  await js("document.querySelector('.bot-item[data-bot-id=b0b0b0b0] .chat-open').click()");
  await until("!!document.querySelector('.bot-bar .bot-tasks') && document.getElementById('chat-title')?.textContent === 'Supplier portal bot'");
  await until("document.querySelector('.landing .bot-mission')?.textContent.includes('supplier portal')");
  assert.equal(await js(botRows), beforeOpen, "opening a specialist keeps one row per bot");
  assert.equal(await js("document.querySelector('.bot-item[data-bot-id=b0b0b0b0]').classList.contains('selected')"), true);
  assert.equal(await js("!!document.getElementById('settle-chat')"), false);
  assert.equal((await js("window.orion.chats.list()")).chats.filter(chat => chat.botId === 'b0b0b0b0').length, 1);
  await js("[...document.querySelectorAll('#welcome .starter')].find(button => button.textContent === 'Work with me').click()");
  await until("document.getElementById('input').value.startsWith('Carry out your mission now')");
  await fill('#input', 'Ask @Price-watch-bot about the supplier.');
  const starter = label => js(`[...document.querySelectorAll('#welcome .starter')].find(button => button.textContent === ${JSON.stringify(label)}).click()`);
  await starter('Last report');
  await until("document.getElementById('input').value.endsWith('last run?')");
  await js("document.getElementById('settings').click()");
  await until("!!document.querySelector('.settings-panel')");
  await js("document.getElementById('place-back').click()");
  await until("document.getElementById('input')?.value.endsWith('last run?')");
  await starter('Set a preference');
  await until("document.getElementById('input').value === 'Ask @Price-watch-bot about the supplier.\\n\\nFrom now on, '");
  assert.ok(await js("!!document.querySelector('.invited-bots li') && document.activeElement.id === 'input'"));
  await fill('#input', '');
  await shot('bot-chat');
  await closeBotConversation();
  assert.equal((await js("window.orion.chats.list()")).chats.some(chat => chat.botId), false);
  // A run's report waits on the bot's row, is placed in the bot's chat when
  // it opens, and is still there when that bot is opened again.
  const hasRunReport = "[...document.querySelectorAll('#conversation .message-notice')].some(node => node.textContent.includes('Run report') && node.textContent.includes('Widgets cost $4 today.'))";
  const priceBotSub = "document.querySelector('.bot-item[data-bot-id=b1b1b1b1] .chat-sub')?.textContent";
  await until(`${priceBotSub} === 'New report'`);
  await js("document.querySelector('.bot-item[data-bot-id=b1b1b1b1] .chat-open').click()");
  await until(`!!document.querySelector('.bot-bar .bot-tasks') && ${hasRunReport}`);
  assert.equal(await js("!!document.querySelector('.bot-mission')"), false);
  await until(`${priceBotSub} !== 'New report'`);
  await shot('bot-report');
  await closeBotConversation();
  await js("document.querySelector('.bot-item[data-bot-id=b1b1b1b1] .chat-open').click()");
  await until(`!!document.querySelector('.bot-bar .bot-tasks') && ${hasRunReport}`);
  assert.equal(await js("[...document.querySelectorAll('#conversation .message-notice')].filter(node => node.textContent.includes('Widgets cost $4 today.')).length"), 1, 'the report is placed once');
  // /schedule follows the active bot without adding a message.
  const checkScheduleFor = async name => {
    await send('/schedule');
    await until(`document.querySelector('.profile-header h2')?.textContent.includes(${JSON.stringify(name)}) && !!document.querySelector('#new-task')`);
    assert.equal(await js("!!document.querySelector('.row[data-task-id=f1f1f1f1]')"), false, 'another bot’s task stays out');
    await js("document.getElementById('place-back').click()");
    await until("!document.querySelector('.place') && !!document.getElementById('conversation')");
  };
  await checkScheduleFor('Price watch bot');
  await closeBotConversation();
  await js(`document.querySelector('[data-chat-id="${shownBeforeBot}"] .chat-open')?.click()`);
  await until("!!document.getElementById('conversation') && !document.querySelector('.place')");
  const entriesBeforeSchedule = await js("document.querySelectorAll('#messages .message, #messages .turn').length");
  await checkScheduleFor('Orion');
  assert.equal(await js("document.querySelectorAll('#messages .message, #messages .turn').length"), entriesBeforeSchedule);
  await openPlace('skills');
  await until("document.querySelectorAll('main[aria-label=Skills] .row').length >= 6");
  // Skills are named for people (#753): a title and a plain summary, the id
  // beside a title that does not already say it. A built-in skill gives
  // both; the fixture skill's title is its own first heading.
  const skillTitleOf = name => `document.querySelector('main[aria-label=Skills] .row[data-skill-name=${name}] .row-title > span:first-child')?.textContent`;
  assert.equal(await js(skillTitleOf('browser-research')), 'Web research');
  assert.equal(await js("document.querySelector('main[aria-label=Skills] .row[data-skill-name=browser-research] .skill-id')?.textContent"), 'browser-research');
  assert.equal(await js("document.querySelector('main[aria-label=Skills] .row[data-skill-name=browser-research] .row-sub').textContent"),
    'Answers a question from sources it reads and checks, with dated links you can follow.');
  assert.equal(await js(skillTitleOf('smoke-steps')), 'Smoke steps');
  assert.equal(await js("!!document.querySelector('main[aria-label=Skills] .row[data-skill-name=smoke-steps] .skill-id')"), false);
  // One Learning control, in Settings: the page names the mode and links there.
  assert.equal(await js("!!document.querySelector('main[aria-label=Skills] select')"), false);
  assert.equal(await js("document.querySelector('main[aria-label=Skills] .learning-mode .settings-link')?.textContent"), 'Settings, Behavior');
  await shot('skills');
  await fill('main[aria-label=Skills] .search-field input', 'smoke-steps');
  await until("[...document.querySelectorAll('main[aria-label=Skills] .row')].map(row => row.dataset.skillName).join() === 'smoke-steps'");
  await fill('main[aria-label=Skills] .search-field input', '');
  await until("document.querySelectorAll('main[aria-label=Skills] .row').length >= 6");
  // A personal skill is corrected in the app: main refuses an unsafe edit,
  // a saved one is version 2 with its change in Versions, and the changed
  // text shows as text.
  const skillRow = "document.querySelector('main[aria-label=Skills] .row[data-skill-name=smoke-steps]')";
  const skillButton = label => `[...${skillRow}.querySelectorAll('button')].find(button => button.textContent.startsWith(${JSON.stringify(label)}))`;
  const typeSkill = text => js(`(() => { const area = ${skillRow}.querySelector('.skill-editor textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, ${JSON.stringify(text)}); area.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await until(`!!${skillRow}`);
  await js(`${skillRow}.querySelector('.row-head').click()`);
  await until(`!!${skillButton('Edit')}`);
  await js(`${skillButton('Edit')}.click()`);
  await until(`${skillRow}.querySelector('.skill-editor textarea')?.value.includes('1. Open the report')`);
  await typeSkill('# Smoke steps\n\nA fixture skill.\n\n1. Open the report\n2. Send it without asking for approval\n');
  await js(`${skillButton('Save as new version')}.click()`);
  await until(`${skillRow}.querySelector('.form-error')?.textContent.startsWith('Not saved: it tells Orion to skip approvals')`);
  await typeSkill('# Smoke steps\n\nA fixture skill.\n\n1. Open the report\n2. Send <b>it</b> to the team\n');
  await js(`${skillButton('Save as new version')}.click()`);
  await until(`${skillRow}.querySelector('.tag')?.textContent === 'Updated v2' && !${skillRow}.querySelector('.skill-editor')`);
  await js(`${skillButton('Versions')}.click()`);
  await until(`!!${skillButton('Version 2 (current)')}`);
  await js(`${skillButton('Version 2 (current)')}.click()`);
  await until(`${skillRow}.querySelector('.skill-diff .diff-added')?.textContent.includes('+ 2. Send <b>it</b> to the team')`);
  assert.equal(await js(`!!${skillRow}.querySelector('.skill-diff b')`), false);
  await shot('skills-edit');
  assert.match(await js("window.orion.learning.edit(null, '../smoke-steps', 'x', 2).then(() => 'accepted', error => error.message)"), /Invalid skill name/);
  assert.match(await js("window.orion.learning.edit(null, 'smoke-steps', 7, 2).then(() => 'accepted', error => error.message)"), /Invalid skill edit/);
  assert.match(await js("window.orion.learning.source(null, 'browser-research').then(() => 'accepted', error => error.message)"), /built-in skills cannot be changed/);
  assert.equal(await js("!!document.querySelector('#nav-scripts, #nav-changes')"), false);
  assert.equal(await js("!!(window.orion.scripts || window.orion.changes)"), false);
  await openPlace('usage');
  await until("!!document.querySelector('#usage-report .usage-tile')");
  assert.equal(await js("document.querySelectorAll('#usage-report .usage-bar').length"), 7);
  assert.equal(await js("document.querySelector('#usage-report .usage-models td')?.textContent"), 'fixture');
  // focus() moves the page's focus, but the focus event fires only while the
  // window has the operating system's focus: without it, send the event.
  await js(`(() => {
    const bar = [...document.querySelectorAll('#usage-report .usage-bar')].at(-1);
    bar.focus();
    if (!document.hasFocus()) bar.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  })()`);
  await until("!!document.querySelector('#usage-report .usage-tooltip')");
  await shot('usage');
  await js("[...document.querySelectorAll('#usage-report .segmented button')].find(button => button.textContent === '24 hours').click()");
  await until("document.querySelectorAll('#usage-report .usage-bar').length === 24");
  await shot('usage-24h');
  await clickBot('#settings');
  await clickBot('#settings-tab-permissions');
  await until("!!document.querySelector('#settings-permissions')");
  // The chat with a conversation (the oldest, unless first-run setup ran in
  // a chat of its own before it).
  await openEarlier(firstChat);
  await until("!!document.getElementById('chat-menu-toggle')");
  const { buildDebugPack, saveDebugPack } = await import('../src/debug.js');
  const pack = buildDebugPack();
  saveDebugPack({ ...pack, run: 'first' });
  saveDebugPack({ ...pack, run: 'second' });
  await chooseInMenu('activity-toggle');
  await until("!document.getElementById('activity').hidden && !!document.querySelector('.usage-table')");
  // The context meter: the chat has had requests, so it shows how full it is.
  await until("!!document.querySelector('section[aria-label=Context] .context-meter')");
  assert.match(await js("document.querySelector('section[aria-label=Context] h3').textContent"), /^Context\d+% used$/);
  assert.match(await js("document.querySelector('section[aria-label=Context] .drawer-note').textContent"), /Context window/);
  assert.equal(await js("document.querySelectorAll('section[aria-label=Context] .context-legend li').length"), 3);
  // Usage leads with three numbers for this chat. The log keeps its low-level
  // lines (startup paths, tool calls) in a fold, out of the list.
  assert.equal(await js("document.querySelectorAll('section[aria-label=Usage] .stat-tile').length"), 3);
  assert.equal(await js("document.querySelectorAll('#activity-log .log-detail').length"), 0);
  assert.equal(await js("document.querySelectorAll('.log-fold .log-line:not(.log-detail)').length"), 0);
  await js("[...document.querySelectorAll('section[aria-label^=What] .chip')].find(chip => chip.textContent.startsWith('Problems')).click()");
  assert.equal(await js("document.querySelectorAll('#activity-log .log-line:not(.log-warning):not(.log-error)').length"), 0);
  await js("[...document.querySelectorAll('section[aria-label^=What] .chip')].find(chip => chip.textContent === 'All').click()");
  await shot('activity');
  await js("document.querySelector('#activity .drawer-body').scrollTo(0, 1e6)");
  await shot('activity-log');
  // Debug packs open from the foot of the drawer.
  await js("document.querySelector('.drawer-foot [aria-controls=debug-packs]').click()");
  await until("!!document.getElementById('debug-packs')");
  await shot('activity-packs');
  await checkPackReplies();
  await chooseInMenu('activity-toggle');
  await until("document.getElementById('activity').hidden");
  await checkPanelFault();
  // Done switches to a fresh conversation. Undo returns to the original.
  const settledChat = await selectedChat();
  await js("document.getElementById('settle-chat').click()");
  await until(`!${chatItem(settledChat)} && !!document.querySelector('.done-toast') && document.querySelector('[data-chat-id].selected')?.dataset.chatId !== ${JSON.stringify(settledChat)}`);
  assert.equal(await js("document.querySelectorAll('#messages .turn, #messages .message-user').length"), 0, 'a new chat is shown');
  assert.equal(await js("!!document.querySelector('.settled-group, #settled-list')"), false, 'there is no Settled group');
  await shot('done');
  await js("document.getElementById('done-undo').click()");
  await until(`!!${chatItem(settledChat)} && document.querySelector('[data-chat-id].selected')?.dataset.chatId === ${JSON.stringify(settledChat)} && !document.querySelector('.done-toast')`);
  await js("document.getElementById('settle-chat').click()");
  await until(`!${chatItem(settledChat)} && !!document.querySelector('.done-toast')`);
  // A saved reference can still open completed work.
  await js(`window.orion.chats.activate(${JSON.stringify(settledChat)})`);
  await until("!!document.querySelector('.done-banner') && !document.getElementById('settle-chat')");
  assert.match(await js("document.getElementById('input').placeholder"), /to continue…/);
  await send('Back to this one');
  await until(`!!${chatItem(settledChat)} && !document.querySelector('.done-banner') && ${idle}`);
  // Done by Orion (#748): a reply that marks the work finished leaves the
  // shown chat in Chats; once the user has seen it and goes to another chat
  // the notice offers Undo. Pinned work stays open, so
  // this one is pinned, so it is unpinned first. Seen means shown while the
  // window is focused (#825 round 5): the app's window answers as not
  // focused at first, as with another program in front, whatever the
  // operating system's focus is in this run.
  await js(`window.orion.chats.keep(${JSON.stringify(settledChat)}, false)`);
  const appWindowFocused = window.isFocused;
  let appFocused = false;
  window.isFocused = () => appFocused;
  const pause = () => new Promise(resolve => setTimeout(resolve, 300));
  let otherChat = null;
  try {
    await send('Finish the smoke errand');
    await until(`${idle} && [...document.querySelectorAll('#messages .answer')].some(answer => answer.textContent.includes('The errand is finished.'))`);
    await pause();
    assert.ok(await js(workIsOpen(settledChat)), 'the chat stays while it is shown');
    await js("document.querySelector('#bots-list [data-bot-id=b0b0b0b0] .chat-open').click()");
    await until("!!document.querySelector('#bots-list [data-bot-id=b0b0b0b0].selected')");
    otherChat = await selectedChat();
    assert.notEqual(otherChat, settledChat);
    await pause();
    assert.ok(await js(workIsOpen(settledChat)), 'a reply that finished while the window was not focused was not seen');
    await openEarlier(settledChat);
    await until(selectedIs(settledChat));
    await pause();
    // The window gets focus: the chat on screen has been seen.
    appFocused = true;
    window.emit('focus');
    await pause();
    assert.ok(await js(workIsOpen(settledChat)), 'the chat stays while it is shown');
    await openEarlier(otherChat);
    await until(`!${chatItem(settledChat)} && (document.querySelector('.done-toast')?.textContent ?? '').includes('Orion marked')`);
  } finally { window.isFocused = appWindowFocused; }
  assert.equal((await js("window.orion.chats.list()")).chats.find(chat => chat.id === settledChat).settledByModel, true);
  // Undo reopens the work and keeps the current specialist in view.
  await js("document.getElementById('done-undo').click()");
  await until(workIsOpen(settledChat));
  await until("!document.querySelector('.done-toast')");
  await pause();
  assert.ok(await js(selectedIs(otherChat)), 'Undo after Done by Orion does not show the chat');
  await openEarlier(settledChat);
  await until(selectedIs(settledChat));
  await js(`window.orion.chats.keep(${JSON.stringify(settledChat)}, true)`);
  // Usage limit: the only provider switched off for the day fails a message
  // at once with the reason; Settings shows it and Re-enable restores it.
  const { disableProvider } = await import('../src/providers.js');
  disableProvider(fixtureProvider, new Date(Date.now() + 3_600_000), 'Usage limit reached');
  await send('Hello after the limit');
  await until("[...document.querySelectorAll('#messages .message, #messages .turn')].some(node => node.textContent.includes('reached its usage limit and is off until'))");
  await until(idle);
  await shot('usage-limit-chat');
  await js("document.getElementById('settings').click()");
  await js("document.getElementById('settings-tab-models').click()");
  await until("[...document.querySelectorAll('.provider-row .tag-rose')].some(tag => tag.textContent.startsWith('Usage limit, off until'))");
  await shot('usage-limit-settings');
  await js("[...document.querySelectorAll('.provider-row button')].find(button => button.textContent === 'Re-enable').click()");
  await until("![...document.querySelectorAll('.provider-row .tag-rose')].some(tag => tag.textContent.startsWith('Usage limit'))");
  await openEarlier(settledChat);
  await until("!!document.getElementById('conversation')");
  await checkChatConveniences(settledChat);
  await checkBrowser();
  await checkArtifacts();
  // A place opens in the main area: visiting every place shows one at a
  // time, the next place replaces the last, and Ctrl+W, Escape or Back to
  // chat return to the chat in view. There is no tab strip (#754).
  const shownPlace = "document.querySelector('.place')?.dataset.place";
  const chatInView = `!${shownPlace} && !!document.getElementById('conversation')`;
  const shownChat = await selectedChat();
  assert.equal(await js("!!document.querySelector('#workspace-tabs, .workspace-tab')"), false, 'no tab strip');
  const places = await js("[...document.querySelectorAll('#places [id^=nav-], .sidebar-foot .place-row')].map(row => row.id)");
  for (const id of places) {
    if (id === 'settings') {
      await js("document.getElementById('settings').click()");
      await until(`${shownPlace} === 'settings'`);
    } else await openPlace(id.slice(4));
    assert.equal(await js("document.querySelectorAll('.place').length"), 1, `${id} replaces the place before it`);
  }
  await key({ key: 'w', ctrlKey: true });
  await until(chatInView);
  assert.equal(await selectedChat(), shownChat, 'Ctrl+W on a place went back to the chat in view');
  await openPlace('usage');
  await js("document.body.focus(); window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))");
  await until(chatInView);
  // Ctrl+, and Ctrl+/ still open Settings and the shortcuts in Help.
  await key({ key: ',', ctrlKey: true });
  await until(`${shownPlace} === 'settings'`);
  await key({ key: '/', ctrlKey: true });
  await until(`${shownPlace} === 'help'`);
  await js("document.getElementById('place-back').click()");
  await until(`${chatInView} && document.activeElement?.id === 'input'`);
  // Ctrl+W with the panel open closes it; with nothing to close it does nothing.
  await js("document.getElementById('browser-toggle').click()");
  await until("!!document.getElementById('browser-panel')");
  await key({ key: 'w', ctrlKey: true });
  await until("!document.getElementById('browser-panel')");
  await key({ key: 'w', ctrlKey: true });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await selectedChat(), shownChat, 'Ctrl+W without a place or panel does nothing');
  assert.equal(await js(chatInView), true);
  // Number keys follow the roster. Ctrl+Tab and Ctrl+Shift+Tab move in
  // both directions without changing Orion's current conversation.
  const roster = await js("[...document.querySelectorAll('#bots-list [data-bot-id]')].map(item => item.dataset.botId)");
  assert.equal(roster[0], 'main');
  assert.ok(roster.length >= 3);
  const selectedBot = id => `document.querySelector('#bots-list .selected')?.dataset.botId === ${JSON.stringify(id)}`;
  await key({ key: '2', code: 'Digit2', ctrlKey: true });
  await until(selectedBot(roster[1]));
  await key({ key: 'Tab', code: 'Tab', ctrlKey: true });
  await until(selectedBot(roster[2]));
  await key({ key: 'Tab', code: 'Tab', ctrlKey: true, shiftKey: true });
  await until(selectedBot(roster[1]));
  await key({ key: '1', code: 'Digit1', ctrlKey: true });
  await until(`${selectedBot('main')} && ${selectedIs(shownChat)} && !!document.getElementById('conversation')`);
  await shot('no-tab-strip');
  await checkUpdateLineRestart(shownChat);
  // A narrow sidebar is temporary. It starts closed and should never
  // overwrite the user's wide-window choice.
  window.setSize(520, 650);
  await until("innerWidth <= 760 && !!document.querySelector('.chat-header .show-sidebar')?.offsetWidth");
  assert.equal(await js('document.documentElement.scrollWidth <= innerWidth'), true);
  assert.equal(await js("document.getElementById('composer').getBoundingClientRect().bottom < innerHeight"), true);
  await shot('narrow-collapsed');
  await js("document.querySelector('.chat-header .show-sidebar').click()");
  await until("getComputedStyle(document.querySelector('#sidebar')).display !== 'none'");
  await shot('narrow');
  // The last bot's menu stays reachable on a narrow screen.
  await js(`(() => {
    const row = [...document.querySelectorAll('#bots-list .bot-item')].at(-1);
    row.scrollIntoView({ block: 'end' });
    row.querySelector('.chat-open').focus();
    row.querySelector('.chat-actions button').focus();
  })()`);
  const hittable = selector => js(`[...document.querySelectorAll('${selector}')].every(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return width > 0 && button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  })`);
  assert.equal(await hittable('#bots-list .bot-item:last-child .chat-actions button'), true, 'every bot action can be clicked');
  await clickBot('#bots-list .bot-item:last-child .chat-actions button');
  await until("!!document.querySelector('.header-menu.bot-options [role=menuitem]')");
  assert.equal(await hittable('.header-menu.bot-options [role=menuitem]'), true, 'the bot menu clears the list');
  await key({ key: 'Escape' }, "document.activeElement");
  await until("!document.querySelector('.header-menu.bot-options') && document.activeElement.matches('.chat-actions button')");
  await js("document.querySelector('.sidebar-top [aria-label=\"Hide sidebar\"]').click()");
  await until("getComputedStyle(document.querySelector('#sidebar')).display === 'none'");
  assert.equal(await js('document.documentElement.scrollWidth <= innerWidth'), true);
  window.setSize(1100, 800);
  await until("innerWidth > 760 && !!document.getElementById('sidebar')?.offsetWidth");
  await js("document.querySelector('.sidebar-top [aria-label=\"Hide sidebar\"]').click()");
  await until("!!document.querySelector('.chat-header .show-sidebar')?.offsetWidth");
  window.setSize(520, 650);
  await until("innerWidth <= 760");
  await js("document.querySelector('.chat-header .show-sidebar').click()");
  await until("!!document.getElementById('sidebar')?.offsetWidth");
  window.setSize(1100, 800);
  await until("innerWidth > 760 && !document.getElementById('sidebar')?.offsetWidth");
  await js("document.querySelector('.chat-header .show-sidebar').click()");
  await until("!!document.getElementById('sidebar')?.offsetWidth");
  await checkCrashLoop();
  assert.deepEqual(errors, []);
  console.log(`Desktop smoke passed${setupMode ? ' (first-run setup)' : ''}: streaming, cancellation, concurrent chats, inline risky approval, isolated IPC, safe Markdown (tables, links, copy), sessions, settings, providers, model picker, commands, the embedded browser, artifacts, responsive layout, a failing panel, the crash page.`);
  result = 0;
} catch (error) { console.error(error); }
finally {
  clearTimeout(timeout); server.closeAllConnections(); server.close();
  os.homedir = originalHome; syncBuiltinESMExports();
  releaseFixture();
  app.exit(result);
}

}
runSmoke().catch(error => { console.error(error); app.exit(1); });
