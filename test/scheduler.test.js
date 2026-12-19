// The scheduler (src/scheduler.js): job processes that exit and can be
// stopped, blocked status, and jobs that fail or whose finish write fails.

process.env.TZ = 'America/New_York';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fixtureHome } from './helpers/fixture-home.js';
const { root: fixture } = fixtureHome('scheduler', { env: { ORION_LOG: '1' } });
const { CONFIG_DIR, SCHEDULE_PATH } = await import('../src/constants.js');
const schedule = await import('../src/schedule.js');
const scheduler = await import('../src/scheduler.js');
fs.mkdirSync(CONFIG_DIR, { recursive: true });
const job = (id, overrides = {}) => ({ id, name: `Job ${id}`, schedule: 'every 1h', prompt: 'read only', enabled: true,
  next_run_at: new Date(Date.now() - 60_000).toISOString(), last_run_at: null, last_status: null, runs: 0, ...overrides });

test('a scheduled job process disconnects after its result and exits promptly', async () => {
  const started = Date.now();
  const result = await scheduler.spawnJobProcess({ id: 'no-such-job', workspace: fixture }, { timeoutMs: 60_000 });
  assert.equal(result.outcome, 'Missing');
  assert.ok(Date.now() - started < 30_000, `job process took ${Date.now() - started} ms`);
});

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A lock's last touch, moved into the past: its holder's beats have stopped.
function backdate(path, hours = 48) {
  const old = new Date(Date.now() - hours * 3_600_000);
  fs.utimesSync(path, old, old);
  return old;
}
const removeLockFiles = (name) => { for (const file of fs.readdirSync(fixture).filter((entry) => entry.startsWith(name))) fs.rmSync(join(fixture, file)); };

test('a lock whose holder stopped beating is stale even when its PID belongs to a live program', async () => {
  const lock = join(fixture, 'beat.lock');
  // A live PID (this test's parent) whose holder stated how often it beats.
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, owner: 'crashed', started: new Date().toISOString(), process_started: Date.now(), beat_ms: 20 }));
  assert.equal(scheduler.schedulerStatus(lock).running, true, 'freshly touched: held');
  const old = backdate(lock);
  assert.equal(scheduler.schedulerStatus(lock).running, false);
  assert.equal(scheduler.schedulerStatus(lock).blocked, true);
  // Its process exists, so it gets one more beat to show itself (#629).
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'me', null, 30_000), false, 'not on first sight');
  await sleep(40);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'me', null, 30_000), true, 'the stale lock is reclaimed');
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).beat_ms, 30_000);
  fs.utimesSync(lock, old, old);
  assert.equal(scheduler.beatSchedulerLock(lock, 'someone-else'), false, 'only the holder beats');
  assert.equal(scheduler.beatSchedulerLock(lock, 'me'), true);
  assert.ok(Date.now() - fs.statSync(lock).mtimeMs < 60_000);
  // A lock from an older version states no beat: the PID rule alone applies.
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, owner: 'older', started: new Date().toISOString() }));
  fs.utimesSync(lock, old, old);
  assert.equal(scheduler.schedulerStatus(lock).running, true);
  removeLockFiles('beat.lock');
});

// Tries for the lock on a few checks, a beat apart, as a scheduler's ticks do.
async function takeOver(lock, owner, checks = 4) {
  for (let check = 0; check < checks; check++) {
    if (await scheduler.acquireSchedulerLock(lock, owner, null, 20)) return true;
    await sleep(40);
  }
  return false;
}

// #629: the marker a reclaim leaves was named after the owner's token, which
// a scheduler keeps for as long as it runs. Once such an owner had been
// reclaimed, taken the lock back and died, its marker refused every reclaim.
test('a scheduler that was reclaimed and took the lock back can be reclaimed again', async () => {
  const lock = join(fixture, 'twice.lock');
  const holder = () => JSON.parse(fs.readFileSync(lock, 'utf8')).owner;
  // A is a 6.4 scheduler in another (live) process: it knows no lease, so
  // its lock is judged by its beats.
  const holdingOfA = () => fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, owner: 'A', started: new Date().toISOString(), process_started: Date.now(), beat_ms: 20 }));
  holdingOfA();
  // A stands still (the computer slept) and B takes the lock over.
  backdate(lock);
  assert.equal(await takeOver(lock, 'B'), true);
  assert.equal(holder(), 'B');
  // B's beats stop; A, still running with the same token, takes it back.
  fs.rmSync(lock);
  holdingOfA();
  // A stops for good while holding it.
  backdate(lock);
  assert.equal(await takeOver(lock, 'C'), true, 'reclaimed from the same owner a second time');
  assert.equal(holder(), 'C');
  assert.equal(scheduler.schedulerStatus(lock).self, true);
  removeLockFiles('twice.lock');
});

test('a reclaim marker nobody acted on stops refusing the reclaim after a day', async () => {
  const lock = join(fixture, 'marker.lock');
  const dead = JSON.stringify({ pid: 2147483647, owner: 'gone', started: new Date().toISOString() });
  fs.writeFileSync(lock, dead);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'first'), true, 'reclaimed, which leaves the marker of that holding');
  // The same holding again, as left by a contender that died between writing its marker and deleting the lock.
  fs.writeFileSync(lock, dead);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'second'), false, 'the marker says another contender is reclaiming it');
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'second'), false);
  for (const file of fs.readdirSync(fixture).filter((entry) => entry.startsWith('marker.lock.reclaimed-'))) backdate(join(fixture, file));
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'second'), true, 'a marker older than a day is cleared before the reclaim');
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).owner, 'second');
  removeLockFiles('marker.lock');
});

test('a holder that only stood still keeps its lock: stopped beats count on the second sighting', async () => {
  const lock = join(fixture, 'asleep.lock');
  const owner = () => JSON.parse(fs.readFileSync(lock, 'utf8')).owner;
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, owner: 'asleep', started: new Date().toISOString(), process_started: Date.now(), beat_ms: 20 }));
  backdate(lock);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'me', null, 20), false, 'first sighting of stopped beats');
  // It runs again and beats before the next check: alive, and the count starts over.
  fs.utimesSync(lock, new Date(), new Date());
  await sleep(40);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'me', null, 20), false);
  assert.equal(owner(), 'asleep');
  // Its beats stop for good: seen twice, a beat apart, the lock is reclaimed.
  backdate(lock, 24);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'me', null, 20), false);
  await sleep(40);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'me', null, 20), true);
  assert.equal(owner(), 'me');
  // A holder whose process is gone is not waited for.
  fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647, owner: 'gone', started: new Date().toISOString(), beat_ms: 20 }));
  backdate(lock);
  assert.equal(await scheduler.acquireSchedulerLock(lock, 'next', null, 20), true);
  removeLockFiles('asleep.lock');
});

test('a timed-out job whose kill fails is still reported, so the scheduler goes on', async () => {
  let pid = null;
  const stopped = [];
  try {
    const result = await scheduler.spawnJobProcess({ id: 'no-such-job', workspace: fixture },
      { timeoutMs: 1, killGraceMs: 20, onSpawn: (value) => { pid = value; }, stop: async (child) => { stopped.push(child.pid); return false; } });
    assert.equal(result.outcome, 'Timed out');
    assert.match(result.error, /did not exit/);
    assert.deepEqual(stopped, [pid]);
  } finally { try { process.kill(pid, 'SIGKILL'); } catch {} }
});

test('an unconfirmed stop holds only that job until its child actually exits', async () => {
  const child = Object.assign(new EventEmitter(), {
    pid: process.pid, stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
    connected: true, disconnect() { child.connected = false; },
  });
  const spawn = mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  schedule.updateJobs(() => [job('stillalive')]);
  const runs = [], killed = [];
  const loop = scheduler.startScheduler({ intervalMs: 60_000, runJob: async (entry, options) => {
    runs.push(entry.id);
    if (runs.length > 1) return { outcome: 'Finished' };
    return scheduler.spawnJobProcess(entry, { ...options, timeoutMs: 1, killGraceMs: 5, stop: async () => {
      child.emit('error', new Error('the process could not be stopped'));
      return false;
    } });
  } });
  const kill = async pid => { killed.push(pid); return true; };
  try {
    await loop.tick();
    const stuck = schedule.findJob('stillalive');
    assert.equal(stuck.last_status, 'Timed out');
    assert.equal(stuck.child_pid, child.pid);
    assert.equal(child.connected, false, 'the child also loses its IPC owner');
    assert.equal(scheduler.stopJobRun(stuck, { kill }), true);
    schedule.queueJobRun(stuck.id);
    schedule.updateJobs(entries => [...entries, job('unrelated')]);
    await loop.tick();
    assert.deepEqual(runs, ['stillalive', 'unrelated']);
    child.exitCode = 1;
    child.emit('exit', 1);
    child.emit('close', 1);
    assert.equal(schedule.findJob(stuck.id).child_pid, undefined);
    assert.equal(scheduler.stopJobRun(stuck, { kill }), false, 'a stale record cannot target a reused pid');
    assert.deepEqual(killed, [child.pid]);
    await loop.tick();
    assert.deepEqual(runs, ['stillalive', 'unrelated', 'stillalive']);
  } finally {
    loop.stop();
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});

test('the scheduler reports active work immediately, including failed starts, and ignores idle checks', async () => {
  schedule.updateJobs(() => [job('wake')]);
  const events = [];
  const loop = scheduler.startScheduler({ intervalMs: 60_000,
    onRunStateChange(active) {
      events.push([active, loop.runInFlight]);
      if (active) throw new Error('a failing observer must not stop the task');
    },
    runJob: async entry => {
      events.push(entry.id);
      throw new Error('fixture failed to start');
    },
  });
  try {
    await loop.tick();
    assert.deepEqual(events, [[true, true], 'wake', [false, false]]);
    assert.equal(schedule.findJob('wake').last_status, 'Failed to start');
    await loop.tick();
    assert.equal(events.length, 3, 'checking an idle schedule needs no wake lock');
  } finally { loop.stop(); await loop.idle(); }
});

test('with schedule.json damaged, a due task still runs from the last good copy and the notice is there (#778)', async () => {
  for (const name of fs.readdirSync(CONFIG_DIR)) if (name.startsWith('schedule.json')) fs.rmSync(join(CONFIG_DIR, name), { force: true });
  schedule.updateJobs(() => [job('due-after-damage')]);
  fs.writeFileSync(SCHEDULE_PATH, '{"jobs": [ {"id": "due-after');
  const ran = [];
  const loop = scheduler.startScheduler({ intervalMs: 60_000, runJob: async (entry) => { ran.push(entry.id); return { outcome: 'Finished' }; } });
  try { await loop.tick(); } finally { loop.stop(); }
  assert.deepEqual(ran, ['due-after-damage']);
  const notice = schedule.scheduleFileNotice();
  assert.match(notice.kept, /^schedule\.json\.unreadable-/);
  assert.equal(fs.readFileSync(join(CONFIG_DIR, notice.kept), 'utf8'), '{"jobs": [ {"id": "due-after', 'the damaged file is kept as it was');
  assert.equal(schedule.findJob('due-after-damage').last_status, 'Finished');
  for (const name of fs.readdirSync(CONFIG_DIR)) if (name.startsWith('schedule.json.')) fs.rmSync(join(CONFIG_DIR, name), { force: true });
});

test('a stored schedule that no longer parses pauses its job with the reason', async () => {
  schedule.updateJobs(() => [job('broken', { schedule: 'banana' }), job('fine')]);
  const ran = [];
  const loop = scheduler.startScheduler({ intervalMs: 60_000, runJob: async (entry) => { ran.push(entry.id); return { outcome: 'Finished' }; } });
  try { await loop.tick(); } finally { loop.stop(); }
  assert.deepEqual(ran, ['fine']);
  const broken = schedule.findJob('broken');
  assert.equal(broken.enabled, false);
  assert.equal(broken.next_run_at, null);
  assert.equal(broken.last_status, 'Failed');
  assert.match(broken.last_error, /schedule can no longer be read/);
  // Nothing is due any more, and a change that keeps every job writes nothing.
  const before = fs.statSync(SCHEDULE_PATH).mtimeMs;
  // Whole seconds: utimes takes seconds as a float, so a millisecond part
  // can come back from the file system a nanosecond short (1…460.999).
  const old = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000);
  fs.utimesSync(SCHEDULE_PATH, old, old);
  schedule.updateJobs((jobs) => jobs.map((entry) => entry));
  assert.equal(fs.statSync(SCHEDULE_PATH).mtimeMs, old.getTime());
  assert.ok(before > old.getTime());
});

test('a job that breaks the scheduler is marked failed and later jobs still run', async () => {
  schedule.updateJobs(() => [job('first'), job('second')]);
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
  schedule.updateJobs(() => [job('retry-finish')]);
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

// Quit from the tray (#775): the run in progress is ended and recorded as
// interrupted, and the lock is released before Orion goes.
test('stop({ endRun }) ends the run in progress, records it as interrupted and releases the lock', async () => {
  schedule.updateJobs(() => [job('quit-run')]);
  const killed = [];
  let endRun;
  const ended = new Promise((resolve) => { endRun = resolve; });
  let spawned;
  const spawnedOnce = new Promise((resolve) => { spawned = resolve; });
  const loop = scheduler.startScheduler({ intervalMs: 60_000,
    runJob: async (_entry, { onSpawn }) => { onSpawn(4242); spawned(); await ended; return { outcome: 'Crashed', error: 'killed' }; },
    killRun: async (pid) => { killed.push(pid); endRun(); return true; } });
  const ticking = loop.tick();
  await spawnedOnce;
  assert.equal(loop.running, true);
  assert.equal(scheduler.schedulerStatus().self, true, 'the lock is held while the run goes on');
  loop.stop({ endRun: true });
  assert.equal(await loop.idle({ timeoutMs: 5_000 }), true);
  await ticking;
  assert.deepEqual(killed, [4242]);
  assert.equal(scheduler.schedulerStatus().running, false, 'the lock is released');
  const stored = schedule.findJob('quit-run');
  assert.equal(stored.last_status, 'Interrupted');
  assert.equal(stored.child_pid, undefined);
  assert.equal(await loop.idle(), true, 'idle at once when nothing runs');
  // The lock's lease (#779) is free too: another scheduler takes the lock at once.
  const next = scheduler.startScheduler({ intervalMs: 60_000, runJob: async () => ({ outcome: 'Finished' }) });
  try {
    await next.tick();
    assert.equal(scheduler.schedulerStatus().self, true, 'the next scheduler holds the lock');
  } finally { next.stop(); assert.equal(await next.idle({ timeoutMs: 5_000 }), true); }
  assert.equal(scheduler.schedulerStatus().running, false);
  fs.rmSync(SCHEDULE_PATH, { force: true });
});

// A stop while a tick is still taking the lock (its lease, #779): idle()
// waits for that tick to give the lock back.
test('idle() after stop() waits for a tick that is still taking the lock', async () => {
  schedule.updateJobs(() => [job('taking-lock')]);
  const ran = [];
  const loop = scheduler.startScheduler({ intervalMs: 60_000, runJob: async (entry) => { ran.push(entry.id); return { outcome: 'Finished' }; } });
  const ticking = loop.tick();
  loop.stop({ endRun: true });
  assert.equal(await loop.idle({ timeoutMs: 10_000 }), true);
  assert.equal(scheduler.schedulerStatus().running, false, 'the lock is released by the time idle() resolves');
  await ticking;
  assert.deepEqual(ran, [], 'nothing starts after stop()');
  fs.rmSync(SCHEDULE_PATH, { force: true });
});

test('a plain stop() leaves the run in progress alone and releases the lock when it ends', async () => {
  schedule.updateJobs(() => [job('keep-run')]);
  let endRun, spawned;
  const ended = new Promise((resolve) => { endRun = resolve; });
  const spawnedOnce = new Promise((resolve) => { spawned = resolve; });
  const killed = [];
  const loop = scheduler.startScheduler({ intervalMs: 60_000,
    runJob: async (_entry, { onSpawn }) => { onSpawn(4243); spawned(); await ended; return { outcome: 'Finished' }; },
    killRun: async (pid) => { killed.push(pid); return true; } });
  const ticking = loop.tick();
  await spawnedOnce;
  assert.equal(loop.runInFlight, true);
  loop.stop();
  assert.equal(await loop.idle({ timeoutMs: 20 }), false, 'still running');
  assert.equal(loop.runInFlight, true);
  endRun();
  await ticking;
  assert.equal(loop.runInFlight, false);
  assert.deepEqual(killed, []);
  assert.equal(schedule.findJob('keep-run').last_status, 'Finished');
  assert.equal(scheduler.schedulerStatus().running, false);
  fs.rmSync(SCHEDULE_PATH, { force: true });
});
