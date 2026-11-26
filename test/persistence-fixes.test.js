// Regression tests for scheduler, schedule store, sessions, Cua queue and
// diagnostics persistence fixes.
process.env.TZ = 'America/New_York';
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const fixture = fs.mkdtempSync(join(tmpdir(), 'edith-persistence-'));
const home = join(fixture, 'home');
fs.mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home; process.env.EDITH_LOG = '1'; process.env.EDITH_TEST_CUA = '1';
const { CONFIG_DIR, SESSION_DIR, SCHEDULE_PATH, LOG_DIR, MAX_SESSION_FILES } = await import('../src/constants.js');
const schedule = await import('../src/schedule.js');
const scheduler = await import('../src/scheduler.js');
const sessions = await import('../src/sessions.js');
const cua = await import('../src/computer/cua.js');
// These tests check Cua queue/quarantine ordering, not lock detection: pin the
// screen as unlocked so the real (asynchronous) tasklist probe never delays dispatch.
(await import('../src/screen-lock.js')).setScreenLocked(false, 'test');
const { processAlive, PROCESS_STARTED_AT, bootTime } = await import('../src/process-owner.js');
const { safeStackFrames, collectDebugPack } = await import('../src/debug.js');
const { appendEventLine, readRecentEvents, eventLogPath } = await import('../src/event-log.js');
fs.mkdirSync(CONFIG_DIR, { recursive: true });
after(() => fs.rmSync(fixture, { recursive: true, force: true }));

const root = fileURLToPath(new URL('../', import.meta.url));
const local = (...parts) => new Date(...parts).getTime();
const state = (text = 'fixture task') => ({ messages: [{ role: 'user', content: text }], model: 'm', toolMode: 'native' });
const job = (id, overrides = {}) => ({ id, name: `Job ${id}`, schedule: 'every 1h', prompt: 'read only', enabled: true,
  next_run_at: new Date(Date.now() - 60_000).toISOString(), last_run_at: null, last_status: null, runs: 0, ...overrides });

// --- #1: a finished job process exits promptly ------------------------------
test('a scheduled job process disconnects after its result and exits promptly', async () => {
  const started = Date.now();
  const result = await scheduler.spawnJobProcess({ id: 'no-such-job', workspace: fixture }, { timeoutMs: 60_000 });
  assert.equal(result.outcome, 'Missing');
  assert.ok(Date.now() - started < 30_000, `job process took ${Date.now() - started} ms`);
});

// --- #17: timeout kill reaches grandchildren --------------------------------
test('killProcessTree stops a job process and the processes it started', async () => {
  const script = "const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); console.log(c.pid); setInterval(() => {}, 1000);";
  const parent = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'], detached: process.platform !== 'win32' });
  const grandchild = await new Promise(resolve => parent.stdout.once('data', chunk => resolve(Number(String(chunk).trim()))));
  try {
    assert.equal(processAlive(grandchild), true);
    await scheduler.killProcessTree(parent.pid);
    const deadline = Date.now() + 10_000;
    while (processAlive(grandchild) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(processAlive(grandchild), false);
  } finally {
    try { process.kill(grandchild, 'SIGKILL'); } catch {}
    parent.kill('SIGKILL');
  }
});

// --- #3: the schedule store never wipes jobs on a read failure --------------
test('readJobs: missing file is empty; corrupt file throws and updateJobs leaves it untouched', () => {
  fs.rmSync(SCHEDULE_PATH, { force: true });
  assert.deepEqual(schedule.readJobs(), []);
  fs.writeFileSync(SCHEDULE_PATH, '{"jobs": [ {"id": "a"');
  assert.throws(() => schedule.readJobs(), /not valid JSON/);
  assert.throws(() => schedule.updateJobs(jobs => jobs), /not valid JSON/);
  assert.equal(fs.readFileSync(SCHEDULE_PATH, 'utf8'), '{"jobs": [ {"id": "a"');
  assert.match(schedule.listScheduledTasksTool().error, /not valid JSON/);
  fs.rmSync(SCHEDULE_PATH, { force: true });
});

test('writeJobs retries a transient rename failure and removes its temp file when renaming keeps failing', () => {
  let failures = 2;
  const realRename = fs.renameSync;
  const flaky = mock.method(fs, 'renameSync', (...args) => {
    if (failures-- > 0) throw Object.assign(new Error('fixture busy'), { code: 'EBUSY' });
    return realRename(...args);
  });
  syncBuiltinESMExports();
  try { schedule.writeJobs([job('retry')]); } finally { flaky.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(schedule.readJobs()[0].id, 'retry');
  const denied = mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('fixture denied'), { code: 'EPERM' }); });
  syncBuiltinESMExports();
  try { assert.throws(() => schedule.writeJobs([]), /fixture denied/); } finally { denied.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(fs.readdirSync(CONFIG_DIR).filter(name => name.endsWith('.tmp')), []);
  assert.equal(schedule.readJobs()[0].id, 'retry');
  fs.rmSync(SCHEDULE_PATH, { force: true });
});

// --- #15 / #16: cron parsing ------------------------------------------------
test('cron rejects empty list items and empty range ends', () => {
  for (const spec of ['1, * * * *', '5,,10 * * * *', ',5 * * * *', '-5 * * * *', '1- * * * *']) {
    assert.throws(() => schedule.parseSchedule(spec), Error, spec);
  }
  assert.deepEqual([...schedule.parseSchedule('5,10 * * * *').minute.values], [5, 10]);
});

test('a cron slot inside a DST spring-forward gap fires at the first valid minute after it', () => {
  // 2026-03-08 02:00-02:59 does not exist in America/New_York.
  assert.equal(schedule.nextRunAfter('30 2 * * *', local(2026, 2, 8, 0, 0)), local(2026, 2, 8, 3, 0));
  assert.equal(new Date(schedule.nextRunAfter('30 2 * * *', local(2026, 2, 8, 0, 0))).getHours(), 3);
  assert.equal(schedule.nextRunAfter('0 2 * * *', local(2026, 2, 8, 1, 59)), local(2026, 2, 8, 3, 0));
  // After the gap, and on ordinary days, normal behaviour.
  assert.equal(schedule.nextRunAfter('30 2 * * *', local(2026, 2, 8, 3, 5)), local(2026, 2, 9, 2, 30));
  assert.equal(schedule.nextRunAfter('30 2 * * *', local(2026, 2, 7, 0, 0)), local(2026, 2, 7, 2, 30));
  assert.equal(schedule.nextRunAfter('0 3 * * *', local(2026, 2, 8, 0, 0)), local(2026, 2, 8, 3, 0));
  // Fall-back day still fires once at its slot.
  assert.equal(schedule.nextRunAfter('30 2 * * *', local(2026, 10, 1, 0, 0)), local(2026, 10, 1, 2, 30));
});

// --- #4: scheduler status reports blocked state ------------------------------
test('schedulerStatus reports blocked with a reason', () => {
  const lock = join(fixture, 'status.lock');
  assert.deepEqual(scheduler.schedulerStatus(lock), { running: false, blocked: false });
  fs.writeFileSync(lock, '{not json');
  const unreadable = scheduler.schedulerStatus(lock);
  assert.equal(unreadable.blocked, true);
  assert.match(unreadable.reason, /unreadable/);
  fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647, owner: 'gone', started: new Date().toISOString() }));
  const stale = scheduler.schedulerStatus(lock);
  assert.equal(stale.blocked, true);
  assert.match(stale.reason, /exited without releasing/);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, owner: 'me', started: new Date().toISOString() }));
  assert.equal(scheduler.schedulerStatus(lock).running, true);
  assert.equal(scheduler.schedulerStatus(lock).blocked, false);
  fs.rmSync(lock);
});

// --- #8: liveness survives PID reuse across a reboot -------------------------
test('an owner that started before the last boot is dead even when its PID is in use', () => {
  assert.equal(processAlive(process.pid, PROCESS_STARTED_AT), true);
  assert.equal(processAlive(process.pid), true);
  assert.equal(processAlive(process.pid, bootTime() - 10 * 60_000), false);
  assert.ok(PROCESS_STARTED_AT <= Date.now());
});

// --- #10: one failing job does not stop the loop -----------------------------
test('a job that breaks the scheduler is marked failed and later jobs still run', async () => {
  schedule.writeJobs([job('first'), job('second')]);
  const ran = [];
  const loop = scheduler.startScheduler({ intervalMs: 60_000,
    runJob: async (entry) => { ran.push(entry.id); return { outcome: 'Finished' }; },
    onEvent: (event) => { if (event.type === 'started' && event.job.id === 'first') throw new Error('fixture listener failure'); } });
  try { await loop.tick(); } finally { loop.stop(); }
  assert.deepEqual(ran, ['second']);
  const stored = Object.fromEntries(schedule.readJobs().map(entry => [entry.id, entry]));
  assert.equal(stored.first.last_status, 'Failed');
  assert.equal(stored.second.last_status, 'Finished');
  fs.rmSync(SCHEDULE_PATH, { force: true });
});

test('a job whose finish write fails is retried on the next tick instead of staying running', async () => {
  schedule.writeJobs([job('retry-finish')]);
  let failWrites = false;
  const realWrite = fs.writeFileSync;
  const writes = mock.method(fs, 'writeFileSync', (...args) => {
    if (failWrites && String(args[0]).includes('schedule.json')) throw Object.assign(new Error('fixture disk full ENOSPC'), { code: 'ENOSPC' });
    return realWrite(...args);
  });
  syncBuiltinESMExports();
  const loop = scheduler.startScheduler({ intervalMs: 60_000, runJob: async () => { failWrites = true; return { outcome: 'Finished' }; } });
  try {
    await loop.tick();
    failWrites = false;
    assert.equal(schedule.readJobs()[0].last_status, 'running');
    await loop.tick();
  } finally { loop.stop(); writes.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(schedule.readJobs()[0].last_status, 'Finished');
  fs.rmSync(SCHEDULE_PATH, { force: true });
});

// --- #5 / #6 / #9: sessions --------------------------------------------------
test('listSessions does not re-read unchanged session files and saveSession counts by directory listing', () => {
  fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  for (let index = 0; index < 3; index++) sessions.saveSession(state(`task ${index}`));
  assert.equal(sessions.listSessions().length, 3);
  const reads = mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  try {
    assert.equal(sessions.listSessions().length, 3);
    sessions.saveSession(state('fourth'));
    assert.equal(reads.mock.callCount(), 0);
    assert.equal(sessions.listSessions().length, 4);
    assert.equal(reads.mock.callCount(), 0, 'a file this process wrote is listed from what was written');
  } finally { reads.mock.restore(); syncBuiltinESMExports(); }
  // What is listed that way is what reading the file back gives.
  for (const listed of sessions.listSessions()) {
    const { messages, summary, ...loaded } = sessions.loadSession(listed.id);
    assert.deepEqual(listed, { ...loaded, messageCount: messages.length });
  }
  const newest = sessions.listSessions().find(entry => entry.title === 'fourth');
  fs.writeFileSync(newest.file, fs.readFileSync(newest.file, 'utf8').replace('fourth', 'fifth'));
  assert.equal(sessions.listSessions()[0].title, 'fifth');
});

test('recovery checkpoints skip reloading their own file and write compact JSON', () => {
  fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  const id = `recovery-${sessions.makeSessionId()}`;
  sessions.saveRecovery(state(), id, 'owner-a');
  const reads = mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  try { sessions.saveRecovery(state('next'), id, 'owner-a'); } finally { reads.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(reads.mock.callCount(), 0);
  const text = fs.readFileSync(sessions.sessionPath(id), 'utf8');
  assert.doesNotMatch(text, /\n/);
  const saved = sessions.loadSession(id);
  assert.equal(saved.owner.startedAt, PROCESS_STARTED_AT);
  assert.throws(() => sessions.saveRecovery(state(), id, 'owner-b'), /another instance/);
  // Pretty-printed legacy files still load.
  fs.writeFileSync(sessions.sessionPath('legacy-pretty'), JSON.stringify(sessions.serializeSession(state('legacy')), null, 2));
  assert.equal(sessions.loadSession('legacy-pretty').title, 'legacy');
});

test('scheduled-run sessions are exempt from the manual cap and pruned per job', () => {
  fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  sessions.ensureSessionDir();
  for (let index = 0; index < MAX_SESSION_FILES; index++) {
    fs.writeFileSync(sessions.sessionPath(`manual-${index}`), JSON.stringify(sessions.serializeSession(state())));
  }
  assert.throws(() => sessions.saveSession(state()), /Manual session limit/);
  const saved = [];
  for (let index = 0; index < 7; index++) {
    // Ids order by their millisecond timestamp; two saves in the same
    // millisecond have no defined order, so give each run its own.
    const started = Date.now();
    while (Date.now() === started) { /* wait for the next millisecond */ }
    sessions.pruneScheduledSessions('abc12345', 4);
    saved.push(sessions.saveSession({ ...state(`run ${index}`), title: '[Scheduled] Check' }, { scheduledJob: 'abc12345' }).id);
  }
  sessions.saveSession({ ...state('other job'), title: '[Scheduled] Other' }, { scheduledJob: 'abc12345-x' });
  const scheduled = sessions.listSessions().filter(entry => entry.scheduled === 'abc12345');
  assert.equal(scheduled.length, 5);
  assert.deepEqual(scheduled.map(entry => entry.id).sort(), saved.slice(-5).sort());
  assert.equal(sessions.listSessions().filter(entry => entry.scheduled === 'abc12345-x').length, 1);
  assert.throws(() => sessions.saveSession(state(), { scheduledJob: '../x' }), /Invalid scheduled job id/);
  fs.rmSync(SESSION_DIR, { recursive: true, force: true });
});

// --- #2 / #7: Cua quarantine and queued reset --------------------------------
function cuaFake(callTool, extra = {}) {
  return {
    listWindows: async () => ({ windows: [{ windowId: 1n, pid: 42, appName: 'Fixture', title: 'Editor', bounds: { x: 0, y: 0, width: 10, height: 10 }, isOnScreen: true }] }),
    callTool, endSession: async () => ({}), startSession: async () => ({}), shutdown: async () => {}, uniffiDestroy: () => {}, isAvailable: () => true, ...extra,
  };
}

test('an aborted read-only Cua call does not quarantine; an aborted mutation does, and a session reset ends it', async () => {
  let release;
  cua.installCuaTestDriver(cuaFake(async (_name, _args, options) => {
    await new Promise(resolve => { release = resolve; });
    if (options.signal.aborted) throw Object.assign(new Error('aborted'), { code: 'cancelled' });
    return { structuredJson: '{}', text: '', images: [], isError: false };
  }));
  const handle = (await cua.runCuaOperation('list_windows', {})).data.windows[0].handle;
  const read = new AbortController();
  const reading = cua.runCuaOperation('get_window_state', { window: handle }, read.signal);
  await new Promise(resolve => setImmediate(resolve));
  read.abort(); release();
  assert.equal((await reading).outcome_unknown, undefined);
  assert.equal(cua.getCuaState().quarantined, false);

  const write = new AbortController();
  const clicking = cua.runCuaOperation('click', { window: handle, x: 1, y: 1 }, write.signal);
  await new Promise(resolve => setImmediate(resolve));
  write.abort(); release();
  assert.equal((await clicking).outcome_unknown, true);
  assert.equal(cua.getCuaState().quarantined, true);
  assert.equal((await cua.runCuaOperation('click', { window: handle, x: 1, y: 1 })).not_executed, true);

  await cua.resetCuaSession();
  assert.deepEqual(cua.getCuaState(), { driver: 'not_started', quarantined: false, closing: false });
});

test('a session reset is queued: it waits for the in-flight operation and later operations wait for it', async () => {
  let release;
  let calls = 0;
  const order = [];
  cua.installCuaTestDriver(cuaFake(async () => {
    const call = ++calls;
    order.push(`call-${call}-start`);
    if (call === 1) await new Promise(resolve => { release = resolve; });
    order.push(`call-${call}-end`);
    return { structuredJson: '{}', text: '', images: [], isError: false };
  }, {
    endSession: async () => { order.push('end-session'); await new Promise(resolve => setTimeout(resolve, 10)); return {}; },
    startSession: async () => { order.push('start-session'); return {}; },
  }));
  const handle = (await cua.runCuaOperation('list_windows', {})).data.windows[0].handle;
  const inFlight = cua.runCuaOperation('get_window_state', { window: handle });
  await new Promise(resolve => setImmediate(resolve));
  const reset = cua.resetCuaSession();
  const later = cua.runCuaOperation('clipboard_read', {});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(order, ['call-1-start']);
  release();
  await Promise.all([inFlight, reset, later]);
  assert.deepEqual(order, ['call-1-start', 'call-1-end', 'end-session', 'start-session', 'call-2-start', 'call-2-end']);
  await cua.shutdownCua();
});

// --- #14: debug packs never start Cua ----------------------------------------
test('collectDebugPack reports Cua state without initializing the driver', async () => {
  const pack = await collectDebugPack();
  assert.equal(typeof pack.cua.state.driver, 'string');
  assert.equal(pack.cua.failure, undefined);
  assert.equal(pack.cua.available, undefined);
});

// --- #18: stale screenshot folders -------------------------------------------
test('stale edith-cua-* temp folders are removed; fresh and differently named ones are kept', () => {
  const directory = fs.mkdtempSync(join(fixture, 'tmp-'));
  const old = Date.now() / 1000 - 3 * 86_400;
  for (const name of ['edith-cua-abc123', 'edith-cua-fresh1', 'edith-cua-keep-me', 'other-abc123']) fs.mkdirSync(join(directory, name));
  for (const name of ['edith-cua-abc123', 'edith-cua-keep-me', 'other-abc123']) fs.utimesSync(join(directory, name), old, old);
  cua.pruneStaleImageDirectories(directory);
  assert.deepEqual(fs.readdirSync(directory).sort(), ['edith-cua-fresh1', 'edith-cua-keep-me', 'other-abc123']);
});

// --- #11: ESM stack frames with spaces ----------------------------------------
test('file:// stack frames with percent-encoded spaces map to EDITH-relative paths', () => {
  const inside = pathToFileURL(join(root, 'src', 'dir with space', 'tool.js')).href;
  const outside = pathToFileURL(join(fixture, 'private dir', 'app.js')).href;
  assert.match(inside, /%20/);
  const error = new Error('secret');
  error.stack = `Error: secret\n    at run (${inside}:12:5)\n    at ${pathToFileURL(join(root, 'src', 'agent.js')).href}:3:1\n    at other (${outside}:1:2)`;
  assert.deepEqual(safeStackFrames(error), ['at run (src/dir with space/tool.js:12:5)', 'at src/agent.js:3:1', 'at other (<external>:1:2)']);
});

// --- #12 / #13: event log ------------------------------------------------------
test('readRecentEvents reads only the tail of a heavy log file', () => {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const path = join(LOG_DIR, `events-${new Date().toISOString().slice(0, 10)}.jsonl`);
  const line = (index) => JSON.stringify({ event: 'bulk', count: index });
  fs.writeFileSync(path, Array.from({ length: 200_000 }, (_, index) => line(index)).join('\n') + '\n');
  const events = readRecentEvents(400);
  assert.equal(events.length, 400);
  assert.equal(events.at(-1).count, 199_999);
  assert.equal(events[0].count, 199_600);
  fs.rmSync(path);
});

test('the event log prunes old files again during a long-lived process', () => {
  appendEventLine({ event: 'first' });
  const old = join(LOG_DIR, 'events-2000-01-01.jsonl');
  fs.writeFileSync(old, '{"event":"ancient"}\n');
  for (let index = 0; index < 1_001; index++) appendEventLine({ event: 'tick', count: index });
  assert.equal(fs.existsSync(old), false);
});

test('event log lines are written together: before the log is read, and shortly after they are recorded', async () => {
  readRecentEvents(1); // writes whatever earlier tests left waiting
  const writes = mock.method(fs, 'appendFileSync');
  syncBuiltinESMExports();
  try {
    for (let index = 0; index < 5; index++) appendEventLine({ event: 'batched', count: index });
    assert.equal(writes.mock.callCount(), 0, 'not one file append per event');
    const read = readRecentEvents(20).filter(entry => entry.event === 'batched');
    assert.equal(writes.mock.callCount(), 1, 'one append for the five lines');
    assert.deepEqual(read.map(entry => entry.count), [0, 1, 2, 3, 4]);
    appendEventLine({ event: 'timed' });
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(writes.mock.callCount(), 2, 'written without being asked for');
  } finally { writes.mock.restore(); syncBuiltinESMExports(); }
  assert.match(fs.readFileSync(eventLogPath(), 'utf8'), /"event":"timed"/);
});
