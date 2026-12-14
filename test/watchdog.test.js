// The watchdog (src/watchdog.js) and the incident cap (src/incidents.js), #770.
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fixture = fs.mkdtempSync(join(tmpdir(), 'edith-watchdog-'));
const home = join(fixture, 'home');
fs.mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home; process.env.EDITH_LOG = '1';
const { CONFIG_DIR, DEBUG_DIR } = await import('../src/constants.js');
fs.mkdirSync(CONFIG_DIR, { recursive: true });
const { diagnosticEvents } = await import('../src/diagnostics.js');
const { startWatchdog } = await import('../src/watchdog.js');
const { toolStarted, stallSummary } = await import('../src/watchdog-state.js');
const { reportIncident } = await import('../src/incidents.js');
const { buildDebugPack, describeDebugPack, decodeDebugPack, PACK_BEGIN, PACK_END } = await import('../src/debug.js');
after(() => fs.rmSync(fixture, { recursive: true, force: true }));

const block = ms => { const until = Date.now() + ms; while (Date.now() < until) { /* the main thread is busy */ } };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const eventsNamed = (name, since) => diagnosticEvents().filter(event => event.event === name && event.at >= since);
const packs = () => { try { return fs.readdirSync(DEBUG_DIR); } catch { return []; } };
const packOf = name => {
  const text = fs.readFileSync(join(DEBUG_DIR, name), 'utf8');
  return decodeDebugPack(text.slice(text.indexOf(PACK_BEGIN) + PACK_BEGIN.length, text.indexOf(PACK_END)));
};

// A tool's arguments and output never reach a stall or health record: only
// its name. These are what a real call would carry.
const SECRET_ARGUMENT = 'Remove-Item C:\\Users\\someone\\secret-plans.docx';

// A slow or busy machine can also run the timer late on its own, a real
// stall of its own: the tests find the stalls they caused and count at least.
test('a 1.5 s block records a main_stall with the running tool; a 6 s block also saves a debug pack', async () => {
  const watchdog = startWatchdog({ phase: 'desktop', settleMs: 0, tickMs: 50 });
  try {
    const since = new Date().toISOString();
    const finished = toolStarted('run_shell');
    block(1_500);
    await pause(200);
    finished();
    const stalls = eventsNamed('main_stall', since);
    const blocked = stalls.find(event => event.duration_ms >= 1_400);
    assert.ok(blocked, JSON.stringify(stalls));
    assert.ok(blocked.duration_ms < 3_000, `duration ${blocked.duration_ms}`);
    assert.equal(blocked.tool, 'run_shell');
    assert.equal(blocked.in_flight, 1);
    assert.equal(blocked.phase, 'desktop');
    assert.ok(Number.isFinite(blocked.cpu_ms));
    assert.equal(eventsNamed('incident', since).length, 0, 'under 5 s: no incident');

    const packsBefore = packs().length;
    block(6_000);
    await pause(200);
    const after = eventsNamed('main_stall', since);
    assert.ok(after.length >= 2 && after.some(event => event.duration_ms >= 5_900), JSON.stringify(after));
    const incidents = eventsNamed('incident', since);
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0].kind, 'main_stall');
    const saved = packs().filter(name => name.includes('incident-main_stall'));
    assert.equal(packs().length, packsBefore + 1);
    assert.equal(saved.length, 1);
    const pack = packOf(saved[0]);
    assert.equal(pack.incident.phase, 'desktop');
    assert.equal(pack.stalls.watched, true);
    assert.ok(pack.stalls.last_24h >= 2, `${pack.stalls.last_24h} stalls`);
    const line = describeDebugPack(pack).match(/^Stalls: {4}(\d+) in the last 24 h \(longest 6\.\d s\), (\d+) since start \(this process\)$/m);
    assert.ok(line, describeDebugPack(pack));
    assert.equal(Number(line[1]), pack.stalls.last_24h);
    assert.ok(Number(line[2]) >= 2, line[0]);
  } finally { watchdog.stop(); }
  assert.equal(stallSummary().watched, false);
  assert.match(describeDebugPack(buildDebugPack()), /^Stalls: {4}not measured in this process$/m);
});

test('a gap the computer slept through is not a stall', async () => {
  const watchdog = startWatchdog({ phase: 'scheduler', settleMs: 0, tickMs: 50, slept: () => true });
  try {
    const since = new Date().toISOString();
    block(1_200);
    await pause(150);
    assert.equal(eventsNamed('main_stall', since).length, 0);
  } finally { watchdog.stop(); }
});

test('process_health records memory, loop delay, stalls and the caller\'s numbers, and nothing else', async () => {
  const watchdog = startWatchdog({ phase: 'desktop', settleMs: 0, tickMs: 50,
    facts: () => ({ open_chats: 3, shell_hosts: 2, app_memory_mb: 412.7, note: SECRET_ARGUMENT, tool: 'evil' }) });
  try {
    const finished = toolStarted('run_shell');
    const health = await watchdog.recordHealth();
    finished();
    assert.equal(health.event, 'process_health');
    assert.equal(health.phase, 'desktop');
    for (const key of ['rss_mb', 'heap_used_mb', 'delay_p99_ms', 'delay_max_ms', 'loop_busy_percent', 'stalls']) assert.ok(Number.isFinite(health[key]), key);
    assert.equal(health.open_chats, 3);
    assert.equal(health.shell_hosts, 2);
    assert.equal(health.app_memory_mb, 413);
    assert.equal(health.tool, undefined, 'a fact cannot add a name');
    assert.equal(health.note, undefined);
  } finally { watchdog.stop(); }
});

test('the watchdog\'s events carry no tool arguments or content', async () => {
  const watchdog = startWatchdog({ phase: 'run-job', settleMs: 0, tickMs: 50, facts: () => ({ open_chats: 1, text: SECRET_ARGUMENT }) });
  try {
    const since = new Date().toISOString();
    // A custom tool's name is a name: anything else is not recorded.
    const finished = toolStarted(SECRET_ARGUMENT);
    block(1_100);
    await pause(150);
    await watchdog.recordHealth();
    finished();
    // A slow or busy machine can run a timer late again on its own, so the
    // block records at least one stall; every record is checked.
    // Only this watchdog's records: another one in the same log (or a late
    // timer) may add its own, which this test does not count.
    const ours = event => event.phase === 'run-job';
    const stalls = eventsNamed('main_stall', since).filter(ours);
    const healths = eventsNamed('process_health', since).filter(ours);
    const recorded = [...stalls, ...healths];
    assert.ok(stalls.length >= 1, 'the block is a stall');
    assert.ok(healths.length >= 1, 'at least one process_health');
    for (const stall of stalls) assert.equal(stall.tool, undefined, 'not a name, so not recorded');
    assert.ok(stalls.some(stall => stall.in_flight === 1), JSON.stringify(stalls));
    const text = JSON.stringify(recorded);
    assert.ok(!text.includes('secret-plans'), text);
    assert.ok(!text.includes('someone'), text);
    const allowed = new Set(['at', 'elapsed_ms', 'event', 'phase', 'duration_ms', 'cpu_ms', 'in_flight', 'rss_mb', 'heap_used_mb', 'delay_p99_ms',
      'delay_max_ms', 'loop_busy_percent', 'stalls', 'open_chats']);
    for (const event of recorded) for (const key of Object.keys(event)) assert.ok(allowed.has(key), `${event.event}.${key}`);
  } finally { watchdog.stop(); }
});

test('at most 25 incident packs a day, and the count starts again the next day', () => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2027-03-01T12:00:00.000Z') });
  try {
    const kinds = Array.from({ length: 30 }, (_, index) => `cap_test_${index}`);
    const saved = kinds.map(kind => reportIncident(kind, { phase: 'desktop' }));
    // The pack an earlier test saved was on another (the real) day: all 25 are free.
    assert.equal(saved.filter(Boolean).length, 25);
    assert.equal(reportIncident('cap_test_more', { phase: 'desktop' }), null, 'the cap holds for the rest of the day');
    mock.timers.setTime(new Date('2027-03-01T23:59:59.000Z').getTime());
    assert.equal(reportIncident('cap_test_late', { phase: 'desktop' }), null);
    mock.timers.setTime(new Date('2027-03-02T00:00:01.000Z').getTime());
    assert.ok(reportIncident('cap_test_next_day', { phase: 'desktop' }), 'a new day saves again');
  } finally { mock.timers.reset(); }
});
