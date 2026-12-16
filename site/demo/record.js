// Records the website demo from the real desktop app:
//   node src/desktop/launch.js site/demo/record.js      (npm run site:record)
// Like test/desktop-smoke.js it starts the actual desktop entrypoint against
// an isolated home folder, a local scripted model and a local search
// backend; tools run for real inside that folder. It saves what the UI
// receives, the protocol events of each scenario and the data each page
// loads, to site/demo/recorded.json, which the demo replays in the browser.
// Paths are rewritten to C:\Users\alex and the file is refused if anything
// from this computer's user profile is left in it.
import { app, BrowserWindow } from 'electron';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { removeTreeSync } from '../../src/core/remove-tree.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { SCENARIOS } from './scenarios.js';

const OUTPUT = fileURLToPath(new URL('./recorded.json', import.meta.url));
const MODEL = 'qwen3-235b-a22b';
const SHOWN_HOME = 'C:\\Users\\alex';
const realHome = os.homedir();
const realUser = os.userInfo().username;

const fixture = mkdtempSync(join(os.tmpdir(), 'wingman-site-'));
const home = join(fixture, 'alex');
mkdirSync(home);
os.homedir = () => home;
// The workspace is the working folder: the fixture home, not this checkout.
process.chdir(home);
syncBuiltinESMExports();
// A data folder chosen for this computer would replace the fixture's.
delete process.env.WINGMAN_HOME;
app.setPath('userData', join(fixture, 'electron'));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// --- Files the scenarios work on --------------------------------------------
const invoices = join(home, 'Documents', 'Invoices');
mkdirSync(invoices, { recursive: true });
const INVOICES = { 'scan_0412.pdf': 'Northwind Traders|2026-10-03|1840.00', 'scan_0413.pdf': 'Fabrikam|2026-10-07|3200.00',
  'IMG_2291.pdf': 'Contoso Ltd|2026-10-12|960.00', 'invoice (3).pdf': 'Northwind Traders|2026-10-17|2210.00',
  'download.pdf': 'Litware|2026-10-22|4270.00' };
for (const [name, fields] of Object.entries(INVOICES)) writeFileSync(join(invoices, name), `%PDF-1.4\n% ${fields}\n`);
mkdirSync(join(home, 'Downloads'), { recursive: true });
writeFileSync(join(home, 'Downloads', 'crm-quotes.csv'), 'vendor,seat_price_usd,min_seats,term_months,notes\n' +
  'Northwind CRM,42,10,12,EU hosting is a paid add-on\nFabrikam Cloud,38,25,36,US data centers only\nContoso Relate,45,5,1,Monthly billing; Frankfurt region\n');
// The build folders the cleanup scenario deletes, made again before each
// of its branches so the approval counts them every time.
const makeBuilds = () => { for (const name of ['2024-01-nightly', '2024-06-release', '2024-11-hotfix']) mkdirSync(join(home, 'builds', name, 'bin'), { recursive: true }); };
makeBuilds();

// --- Scripted model and search ------------------------------------------------
const textOf = content => (typeof content === 'string' ? content : JSON.stringify(content ?? ''));
const expand = value => (typeof value === 'string' ? value.replaceAll('{HOME}', home) : Array.isArray(value) ? value.map(expand)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)])) : value);

function respond(response, round, index) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const chunks = [];
  if (round.reasoning) for (const word of round.reasoning.split(/(?<= )/)) chunks.push({ reasoning_content: word });
  if (round.tool) {
    chunks.push({ tool_calls: [{ index: 0, id: `call_${index}`, type: 'function', function: { name: round.tool.name, arguments: JSON.stringify(expand(round.tool.args)) } }] });
  } else {
    for (const piece of round.content.match(/[\s\S]{1,18}/g)) chunks.push({ content: piece });
  }
  const [prompt, completion] = round.usage ?? [5200 + index * 1100, 120 + index * 15];
  let i = 0;
  const timer = setInterval(() => {
    if (response.destroyed) { clearInterval(timer); return; }
    if (i < chunks.length) { response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: chunks[i++] }] })}\n\n`); return; }
    clearInterval(timer);
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: round.tool ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: prompt, completion_tokens: completion } })}\n\n`);
    response.end('data: [DONE]\n\n');
  }, 22);
}

function fakeModel(request, response, body) {
  if (request.url.endsWith('/models')) {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ data: [{ id: MODEL }, { id: 'llama-4-maverick' }, { id: 'gpt-oss-120b' }] }));
    return;
  }
  const messages = (() => { try { return JSON.parse(body).messages ?? []; } catch { return []; } })();
  // The scenario is picked by the user's request; its round by how many
  // assistant replies the turn has had so far.
  const users = messages.map((message, index) => ({ message, index })).filter(({ message }) => message.role === 'user');
  const asked = users.findLast(({ message }) => SCENARIOS.some(item => textOf(message.content).includes(item.request)));
  const scenario = asked && SCENARIOS.find(item => textOf(asked.message.content).includes(item.request));
  if (!scenario) {
    // Background calls (titles, learning reflection) get a short plain answer.
    respond(response, { content: 'Nothing to add.' }, 0);
    return;
  }
  const step = messages.slice(asked.index + 1).filter(message => message.role === 'assistant').length;
  const round = scenario.rounds[Math.min(step, scenario.rounds.length - 1)];
  // A round can answer differently when the user denied the last action.
  const denied = messages.slice(asked.index + 1).some(message => message.role === 'tool' && /denied/i.test(textOf(message.content)));
  respond(response, denied && round.denied ? { ...round, ...round.denied } : round, step);
}

function fakeSearch(request, response) {
  const query = new URL(request.url, 'http://x').searchParams.get('q') ?? '';
  const vendor = query.split(' ').slice(0, 2).join(' ');
  const slug = vendor.toLowerCase().replace(/[^a-z]+/g, '');
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ results: [
    { title: `${vendor}: Data residency and hosting regions`, url: `https://www.${slug}.example/trust/data-residency`, content: `Where ${vendor} stores customer data, by region.` },
    { title: `${vendor} Data Processing Addendum`, url: `https://www.${slug}.example/legal/dpa`, content: 'Sub-processors, transfer mechanisms and hosting locations.' },
    { title: `${vendor} pricing`, url: `https://www.${slug}.example/pricing`, content: 'Plans, seat prices and contract terms.' },
  ] }));
}

const server = createServer((request, response) => {
  let body = '';
  request.on('data', chunk => { body += chunk; });
  request.on('end', () => (request.url.startsWith('/search') ? fakeSearch(request, response) : fakeModel(request, response, body)));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

// --- Configuration, memories, schedule and bots --------------------------------
// Imported once home is the fixture: the resolver reads it when loaded.
// The data folder as a first start of 27.1 makes it (#765): ~/.wingman with
// its marker, and ~/.edith a link to it.
const { settleDataDir } = await import('../../src/data-dir.js');
const { createFresh, dataFolders } = await import('../../src/data-folder-move.js');
createFresh(dataFolders(home));
// Refresh the exported directory and label before the desktop imports
// constants. The resolver loaded before the fresh marker existed.
const dataFolder = settleDataDir();
mkdirSync(join(dataFolder, 'memory'), { recursive: true });
writeFileSync(join(dataFolder, 'config'), `API_URL=${base}/v1\nAPI_KEY=demo\nMODEL=${MODEL}\nTOOL_MODE=native\nRECOVERY_ENABLED=0\nLEARNING=off\n` +
  `SEARCH_PROVIDER=searxng\nSEARCH_URL=${base}/\nPRICE_INPUT_PER_MTOK=0.2\nPRICE_OUTPUT_PER_MTOK=0.6\n`);
const memory = (name, description, type, text, updated) => writeFileSync(join(dataFolder, 'memory', `${name}.md`),
  `---\nname: ${name}\ndescription: ${description}\ntype: ${type}\nupdated: ${updated}\n---\n\n${text}\n`);
memory('prefers-short-replies', 'Prefers short, direct replies', 'preference', 'Keep answers under ten lines unless asked for detail.', '2026-11-02T10:00:00.000Z');
memory('finance-approver', 'Invoices over $5,000 go to Priya in finance', 'reference', 'Send invoices above $5,000 to Priya (finance) for approval before paying.', '2026-11-10T09:30:00.000Z');
memory('weekly-report-format', 'Weekly report: three bullets, wins first', 'preference', 'Weekly status reports are three bullets: wins, risks, next week. Wins first.', '2026-11-14T16:00:00.000Z');
memory('travel-preferences', 'Aisle seats, no red-eyes, hotels near the venue', 'preference', 'Book aisle seats, avoid overnight flights, and pick hotels within walking distance of the venue.', '2026-11-18T08:15:00.000Z');
// Times relative to now; the demo shifts every timestamp to the viewer's now.
const hoursFromNow = hours => new Date(Date.now() + hours * 3_600_000).toISOString();
const job = (id, name, schedule, prompt, extra = {}) => ({ id, name, schedule, prompt, workspace: home, allow_computer: false, enabled: true,
  created_at: hoursFromNow(-24 * 21), next_run_at: hoursFromNow(14), last_run_at: hoursFromNow(-10), last_status: 'Finished', runs: 16, ...extra });
writeFileSync(join(dataFolder, 'schedule.json'), JSON.stringify({ jobs: [
  job('a1a1a1a1', 'Morning inbox briefing', '0 8 * * 1-5', 'Summarize unread email and flag anything from finance.'),
  job('a2a2a2a2', 'Weekly status report', '0 16 * * 5', 'Draft my weekly status report from this week\'s chats.', { runs: 3 }),
  job('a3a3a3a3', 'Watch competitor pricing', 'every 1d', 'Check the three competitor pricing pages and tell me what changed.', { runs: 21, next_run_at: hoursFromNow(5), last_run_at: hoursFromNow(-19) }),
  job('b1b1b1b1', 'Supplier portal bot', null, 'Check the supplier portal for new orders and log them.', { kind: 'bot', next_run_at: null, runs: 9, last_run_at: hoursFromNow(-3) }),
  job('b2b2b2b2', 'Timesheet bot', null, 'Fill in this week\'s timesheet from my calendar.', { kind: 'bot', next_run_at: null, runs: 4, last_run_at: hoursFromNow(-75) }),
] }));
mkdirSync(join(dataFolder, 'bots'), { recursive: true });
writeFileSync(join(dataFolder, 'bots', 'b1b1b1b1.md'), '## Where things are\n- Orders tab, sorted newest first\n- "Export" is under the ⋯ menu, top right\n\n## What worked\n- Filter by status "New" before exporting\n');
writeFileSync(join(dataFolder, 'bots', 'b2b2b2b2.md'), '## Where things are\n- Timesheet is under Me → Time, one row per project\n\n## What worked\n- Copy meeting titles from the calendar as the description\n');
for (const key of ['API_URL', 'API_KEY', 'MODEL', 'CONFIRM_TOOLS', 'MODEL_RUNTIME']) delete process.env[key];

// --- Making the recording safe to publish ----------------------------------------
function homeForms() {
  const forms = new Set([home]);
  try { forms.add(realpathSync.native(home)); } catch { /* same */ }
  return [...forms].flatMap(form => [form, form.replaceAll('\\', '/')]).sort((a, b) => b.length - a.length);
}

function sanitize(value, forms) {
  if (typeof value === 'string') {
    let text = value;
    for (const form of forms) text = text.split(form).join(form.includes('/') ? SHOWN_HOME.replaceAll('\\', '/') : SHOWN_HOME);
    return text.replaceAll(base, 'http://localhost:8080').replaceAll('127.0.0.1', 'localhost');
  }
  if (Array.isArray(value)) return value.map(item => sanitize(item, forms));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitize(item, forms)]));
  return value;
}

function assertPrivate(text) {
  const leaks = [realHome, realHome.replaceAll('\\', '/'), realUser, os.tmpdir(), fixture, 'site-fixture']
    .filter(value => value && value.length > 2 && text.toLowerCase().includes(value.toLowerCase()));
  const shortName = /[A-Z]:\\Users\\(?!alex\\|alex"|Public)[^\\"]+/i.exec(text.replaceAll('\\\\', '\\'));
  if (leaks.length || shortName) throw new Error(`The recording still contains local details (${[...leaks, shortName?.[0]].filter(Boolean).length} found); not saved.`);
}

// --- Recording ---------------------------------------------------------------------
// Runs after this module loads: Electron emits ready only then.
async function record() {
const timeout = setTimeout(() => { console.error('Recording timed out'); app.exit(1); }, 240_000);
let status = 1;
try {
  await import('../../src/desktop/main.js');
  await app.whenReady();
  for (let i = 0; !BrowserWindow.getAllWindows().length && i < 200; i++) await pause(25);
  const window = BrowserWindow.getAllWindows()[0];
  if (window.webContents.isLoading()) await new Promise(resolve => window.webContents.once('did-finish-load', resolve));
  const js = code => window.webContents.executeJavaScript(code);
  async function until(code, tries = 1200) {
    for (let i = 0; i < tries; i++) { if (await js(code)) return; await pause(25); }
    throw new Error(`Timed out: ${code}`);
  }
  await until("window.wingman.chats.list().then(view => view.chats.some(chat => chat.ready))");
  await js(`window.__events = [];
    window.wingman.chats.onEvent(event => window.__events.push({ at: performance.now(), event }));
    true`);

  // What each page loads. Taken before the scenarios run, so the demo starts
  // from the fixture; usage is taken after, so it has numbers.
  const pageData = keys => js(`(async () => {
    const api = window.wingman, out = {};
    const chatId = (await api.chats.list()).chats[0].id;
    const calls = {
      overview: () => api.overview(), providers: () => api.providers(), providerModels: () => api.providerModels('default'),
      routing: () => api.chats.routing(chatId), context: () => api.chats.context(chatId), chatUsage: () => api.chats.usage(chatId),
      bots: () => api.bots.view(), memories: () => api.memories(), schedule: () => api.schedule(), skills: () => api.skills(),
      learning: () => api.learning.view(), tour: () => api.tour.status(), updates: () => api.updates.status(),
      settings: () => api.getSettings(), permissions: () => api.permissions(), subagents: () => api.subagents.view(),
      'usage-24h': () => api.usageReport('24h'), 'usage-7d': () => api.usageReport('7d'),
      'usage-30d': () => api.usageReport('30d'), 'usage-90d': () => api.usageReport('90d'),
    };
    for (const key of ${JSON.stringify(keys)} ?? Object.keys(calls)) {
      try { out[key] = await calls[key](); } catch (error) { out[key] = { error: error.message }; }
    }
    return out;
  })()`);
  const data = await pageData(null);
  // The demo has no saved conversations of its own.
  data.sessions = [];
  // Whether (and where) Claude Code is installed on the recording computer
  // is not the demo's (#811): its Settings, AI model shows the found-install
  // wording without it.
  if (data.providers) delete data.providers.claudeCode;
  // What a scenario added to memory or the schedule, so the demo's pages
  // show it after the scenario plays.
  const added = (before, after, key) => after.filter(item => !before.some(old => old[key] === item[key]));

  const scenarios = [];
  for (const scenario of SCENARIOS) {
    for (const branch of scenario.branches ?? [null]) {
      const label = branch ? `${scenario.id}:${branch}` : scenario.id;
      console.log(`Recording ${label}...`);
      makeBuilds();
      const before = await pageData(['memories', 'schedule']);
      const chatId = await js("window.wingman.chats.create({ activate: true }).then(chat => chat.id)");
      await until(`window.wingman.chats.list().then(view => view.chats.find(chat => chat.id === ${JSON.stringify(chatId)})?.ready)`);
      const startup = (await js(`window.wingman.chats.snapshot(${JSON.stringify(chatId)}).then(snapshot => snapshot.events)`))
        .map(({ chatId: _chat, seq: _seq, ...event }) => event);
      await js("window.__events.length = 0; window.__started = performance.now(); true");
      await js(`window.wingman.chats.submit(${JSON.stringify(chatId)}, ${JSON.stringify(scenario.request)})`);
      for (let answered = false; ;) {
        const done = await js(`window.__events.some(item => item.event.chatId === ${JSON.stringify(chatId)} && item.event.type === 'finished')`);
        if (done) break;
        const prompt = await js(`window.__events.find(item => item.event.chatId === ${JSON.stringify(chatId)} && item.event.type === 'prompt')?.event.id ?? null`);
        if (prompt !== null && !answered) {
          await pause(400);
          await js(`window.wingman.chats.answer(${JSON.stringify(chatId)}, ${prompt}, ${branch === 'approve' ? "'approve'" : 'null'})`);
          answered = true;
        }
        await pause(50);
      }
      await pause(300);
      const recorded = await js(`window.__events.filter(item => item.event.chatId === ${JSON.stringify(chatId)})
        .map(item => ({ at: Math.round(item.at - window.__started), event: item.event }))`);
      const view = await js("window.wingman.chats.list()");
      const summary = view.chats.find(chat => chat.id === chatId);
      const after = await pageData(['memories', 'schedule']);
      scenarios.push({ id: scenario.id, branch, request: scenario.request, title: summary?.title ?? null, startup,
        effects: { memories: added(before.memories, after.memories, 'name'), jobs: added(before.schedule.jobs, after.schedule.jobs, 'id') },
        events: recorded.map(({ at, event }) => { const { chatId: _chat, seq: _seq, ...rest } = event; return { at, event: rest }; }) });
    }
  }
  Object.assign(data, await pageData(['usage-24h', 'usage-7d', 'usage-30d', 'usage-90d', 'chatUsage']));

  const recording = sanitize({ format: 1, model: MODEL, recordedAt: new Date().toISOString(), data, scenarios }, homeForms());
  const text = `${JSON.stringify(recording)}\n`;
  if (process.env.WINGMAN_TEST_RECORD_REJECTED) writeFileSync(process.env.WINGMAN_TEST_RECORD_REJECTED, text);
  assertPrivate(text);
  writeFileSync(OUTPUT, text);
  console.log(`Saved ${scenarios.length} scenarios and ${Object.keys(data).length} data views to ${OUTPUT} (${(text.length / 1024).toFixed(0)} KB).`);
  status = 0;
} catch (error) {
  console.error(error);
} finally {
  clearTimeout(timeout);
  server.close();
  // Not a recursive rmSync: the fixture holds the ~/.edith junction (#967).
  try { removeTreeSync(fixture, { maxRetries: 5, retryDelay: 200 }); } catch { /* Windows may still hold a file; it is a temp folder */ }
  app.exit(status);
}
}

record();
