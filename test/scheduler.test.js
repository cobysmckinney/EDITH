// The scheduler (src/scheduler.js): job processes that exit and can be
// stopped, blocked status, and jobs that fail or whose finish write fails.

process.env.TZ = 'America/New_York';
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const fixture = fs.mkdtempSync(join(tmpdir(), 'edith-scheduler-'));
const home = join(fixture, 'home');
fs.mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home; process.env.EDITH_LOG = '1';
const { CONFIG_DIR, SCHEDULE_PATH } = await import('../src/constants.js');
const schedule = await import('../src/schedule.js');
const scheduler = await import('../src/scheduler.js');
const { processAlive } = await import('../src/process-owner.js');
fs.mkdirSync(CONFIG_DIR, { recursive: true });
after(() => fs.rmSync(fixture, { recursive: true, force: true }));
const job = (id, overrides = {}) => ({ id, name: `Job ${id}`, schedule: 'every 1h', prompt: 'read only', enabled: true,
  next_run_at: new Date(Date.now() - 60_000).toISOString(), last_run_at: null, last_status: null, runs: 0, ...overrides });

test('a scheduled job process disconnects after its result and exits promptly', async () => {
  const started = Date.now();
  const result = await scheduler.spawnJobProcess({ id: 'no-such-job', workspace: fixture }, { timeoutMs: 60_000 });
  assert.equal(result.outcome, 'Missing');
  assert.ok(Date.now() - started < 30_000, `job process took ${Date.now() - started} ms`);
});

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

test('a lock whose holder stopped beating is stale even when its PID belongs to a live program', () => {
  const lock = join(fixture, 'beat.lock');
  // A live PID (this test's parent) whose holder stated it beats every 30 s.
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, owner: 'crashed', started: new Date().toISOString(), process_started: Date.now(), beat_ms: 30_000 }));
  assert.equal(scheduler.schedulerStatus(lock).running, true, 'freshly touched: held');
  const old = new Date(Date.now() - 48 * 3_600_000);
  fs.utimesSync(lock, old, old);
  assert.equal(scheduler.schedulerStatus(lock).running, false);
  assert.equal(scheduler.schedulerStatus(lock).blocked, true);
  assert.equal(scheduler.acquireSchedulerLock(lock, 'me', null, 30_000), true, 'the stale lock is reclaimed');
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).beat_ms, 30_000);
  fs.utimesSync(lock, old, old);
  assert.equal(scheduler.beatSchedulerLock(lock, 'someone-else'), false, 'only the holder beats');
  assert.equal(scheduler.beatSchedulerLock(lock, 'me'), true);
  assert.ok(Date.now() - fs.statSync(lock).mtimeMs < 60_000);
  // A lock from an older version states no beat: the PID rule alone applies.
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, owner: 'older', started: new Date().toISOString() }));
  fs.utimesSync(lock, old, old);
  assert.equal(scheduler.schedulerStatus(lock).running, true);
  fs.rmSync(lock);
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

test('a stored schedule that no longer parses pauses its job with the reason', async () => {
  schedule.writeJobs([job('broken', { schedule: 'banana' }), job('fine')]);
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
  const old = new Date(Date.now() - 3_600_000);
  fs.utimesSync(SCHEDULE_PATH, old, old);
  schedule.updateJobs((jobs) => jobs.map((entry) => entry));
  assert.equal(fs.statSync(SCHEDULE_PATH).mtimeMs, old.getTime());
  assert.ok(before > old.getTime());
});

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
