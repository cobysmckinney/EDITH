// The schedule store and cron parsing (src/schedule.js).

process.env.TZ = 'America/New_York';
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const fixture = fs.mkdtempSync(join(tmpdir(), 'edith-schedule-'));
const home = join(fixture, 'home');
fs.mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home; process.env.EDITH_LOG = '1';
const { CONFIG_DIR, SCHEDULE_PATH } = await import('../src/constants.js');
const schedule = await import('../src/schedule.js');
fs.mkdirSync(CONFIG_DIR, { recursive: true });
after(() => fs.rmSync(fixture, { recursive: true, force: true }));
const local = (...parts) => new Date(...parts).getTime();
const job = (id, overrides = {}) => ({ id, name: `Job ${id}`, schedule: 'every 1h', prompt: 'read only', enabled: true,
  next_run_at: new Date(Date.now() - 60_000).toISOString(), last_run_at: null, last_status: null, runs: 0, ...overrides });

const setAside = () => fs.readdirSync(CONFIG_DIR).filter(name => name.startsWith('schedule.json.unreadable-'));
const clearSchedule = () => {
  for (const name of [...setAside(), 'schedule.json', 'schedule.json.bak']) fs.rmSync(join(CONFIG_DIR, name), { force: true });
};

test('readJobs: a missing file is empty; a damaged one is set aside and the jobs run from the last good copy', () => {
  clearSchedule();
  assert.deepEqual(schedule.readJobs(), []);
  assert.equal(schedule.scheduleFileNotice(), null);
  schedule.updateJobs(() => [job('kept')]);
  fs.writeFileSync(SCHEDULE_PATH, '{"jobs": [ {"id": "a"');
  assert.deepEqual(schedule.readJobs().map(entry => entry.id), ['kept'], 'read from schedule.json.bak');
  assert.equal(fs.readFileSync(join(CONFIG_DIR, setAside()[0]), 'utf8'), '{"jobs": [ {"id": "a"', 'the damaged file is kept as it was');
  assert.deepEqual(JSON.parse(fs.readFileSync(SCHEDULE_PATH, 'utf8')).jobs.map(entry => entry.id), ['kept'], 'the good copy is back in place');
  assert.equal(schedule.scheduleFileNotice().kept, setAside()[0]);
  assert.match(schedule.scheduleFileNotice().at, /^\d{4}-\d\d-\d\dT/);
  // Without a good copy the damaged file is still kept, and the list starts empty.
  fs.rmSync(`${SCHEDULE_PATH}.bak`);
  fs.writeFileSync(SCHEDULE_PATH, 'garbage');
  assert.deepEqual(schedule.updateJobs(jobs => [...jobs, job('new')]).map(entry => entry.id), ['new']);
  assert.equal(setAside().length, 2);
  assert.equal(schedule.listScheduledTasksTool().error, undefined);
  clearSchedule();
});

test('the schedule file keeps top-level fields this release does not know', () => {
  clearSchedule();
  fs.writeFileSync(SCHEDULE_PATH, JSON.stringify({ jobs: [job('a')], later: { from: 'a newer release' } }));
  schedule.updateJobs(jobs => [...jobs, job('b')]);
  const stored = JSON.parse(fs.readFileSync(SCHEDULE_PATH, 'utf8'));
  assert.deepEqual(stored.later, { from: 'a newer release' });
  assert.deepEqual(stored.jobs.map(entry => entry.id), ['a', 'b']);
  clearSchedule();
});

test('a schedule write retries a transient rename failure and removes its temp file when renaming keeps failing', () => {
  let failures = 2;
  const realRename = fs.renameSync;
  const flaky = mock.method(fs, 'renameSync', (...args) => {
    if (failures-- > 0) throw Object.assign(new Error('fixture busy'), { code: 'EBUSY' });
    return realRename(...args);
  });
  syncBuiltinESMExports();
  try { schedule.updateJobs(() => [job('retry')]); } finally { flaky.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(schedule.readJobs()[0].id, 'retry');
  const denied = mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('fixture denied'), { code: 'EPERM' }); });
  syncBuiltinESMExports();
  try { assert.throws(() => schedule.updateJobs(() => []), /fixture denied/); } finally { denied.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(fs.readdirSync(CONFIG_DIR).filter(name => name.endsWith('.tmp')), []);
  assert.equal(schedule.readJobs()[0].id, 'retry');
  fs.rmSync(SCHEDULE_PATH, { force: true });
});

test('job changes made by several processes at once are all kept, and no lock file is left (#408)', async () => {
  const path = join(fixture, 'shared-schedule.json');
  schedule.updateJobs(() => [job('counted', { runs: 0 })], path);
  const processes = 3, each = 40;
  const script = join(fixture, 'update-together.mjs');
  fs.writeFileSync(script, `const start = Number(process.argv[2]);
    const { updateJobs } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, '..', 'src', 'schedule.js')).href)});
    while (Date.now() < start) {}
    for (let index = 0; index < ${each}; index++) {
      updateJobs((jobs) => jobs.map((entry) => ({ ...entry, runs: entry.runs + 1 })), ${JSON.stringify(path)});
      await new Promise((resolve) => setTimeout(resolve, 1));
    }\n`);
  const start = Date.now() + 1500;
  const exits = await Promise.all(Array.from({ length: processes }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, [script, String(start)], { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] });
    let errors = '';
    child.stderr.on('data', (chunk) => { errors += chunk; });
    child.on('close', (code) => resolve({ code, errors }));
  })));
  for (const { code, errors } of exits) assert.equal(code, 0, errors);
  assert.equal(schedule.readJobs(path)[0].runs, processes * each);
  assert.deepEqual(fs.readdirSync(fixture).filter((name) => name.startsWith('shared-schedule.json.') && name !== 'shared-schedule.json.bak'), [], 'no lock or temporary file is left');
});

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

test('one-off times must exist on the local clock and keep the written year', () => {
  for (const spec of ['at 2026-03-08 02:30', 'at 0099-12-01 09:00', 'at 2026-02-29 08:00']) {
    assert.throws(() => schedule.parseSchedule(spec), /Invalid date/, spec);
  }
  assert.equal(schedule.parseSchedule('at 2026-03-08 03:30').at, local(2026, 2, 8, 3, 30));
  assert.equal(schedule.parseSchedule('once 2026-11-01T01:30').at, Date.UTC(2026, 10, 1, 5, 30));
});

test('cron fields refuse extra range ends, repeated steps and non-decimal numbers', () => {
  for (const spec of ['0 8-10-12 * * *', '*/15/2 * * * *', '0 1e1 * * *', '0 0x10 * * *', '0 8 * * mon-wed-fri', '*/5.0 * * * *']) {
    assert.throws(() => schedule.parseSchedule(spec), Error, spec);
  }
  assert.equal(schedule.parseSchedule('00 08-16/2 * jan-mar mon-fri').kind, 'cron');
});

test('a wildcard-hour cron runs in both passes of the hour repeated when clocks fall back (#413)', () => {
  // 2026-11-01 in America/New_York: 01:00-01:59 EDT (05:00Z-05:59Z), then 01:00-01:59 EST (06:00Z-06:59Z).
  const utc = (hour, minute = 0) => Date.UTC(2026, 10, 1, hour, minute);
  // Hourly: 01:00 EDT, 01:00 EST, 02:00 EST, one hour apart.
  assert.equal(schedule.nextRunAfter('0 * * * *', utc(4, 30)), utc(5));
  assert.equal(schedule.nextRunAfter('0 * * * *', utc(5)), utc(6));
  assert.equal(schedule.nextRunAfter('0 * * * *', utc(6)), utc(7));
  // Every 15 minutes: no 70-minute gap after 01:45 EDT.
  assert.equal(schedule.nextRunAfter('*/15 * * * *', utc(5, 50)), utc(6));
  assert.equal(schedule.nextRunAfter('*/15 * * * *', utc(5, 45)), utc(6));
  assert.equal(schedule.nextRunAfter('*/15 * * * *', utc(6, 30)), utc(6, 45));
  assert.equal(schedule.nextRunAfter('*/15 * * * *', utc(6, 45)), utc(7));
  // Every five minutes, across the change: the next slot, seconds dropped.
  assert.equal(schedule.nextRunAfter('*/5 * * * *', utc(5, 59) + 30_000), utc(6));
  assert.equal(schedule.nextRunAfter('*/5 * * * *', utc(6) + 30_000), utc(6, 5));
  // A fixed time in the repeated hour still runs once, on its first pass.
  assert.equal(schedule.nextRunAfter('30 1 * * *', utc(4)), utc(5, 30));
  assert.equal(schedule.nextRunAfter('30 1 * * *', utc(5, 30)), local(2026, 10, 2, 1, 30));
  assert.equal(schedule.nextRunAfter('30 1 * * *', utc(5, 59) + 30_000), local(2026, 10, 2, 1, 30));
  // Spring forward is unchanged for hourly jobs: 01:00 EST, then 03:00 EDT.
  assert.equal(schedule.nextRunAfter('0 * * * *', local(2026, 2, 8, 1, 0)), local(2026, 2, 8, 3, 0));
  assert.equal(schedule.nextRunAfter('*/15 * * * *', local(2026, 2, 8, 1, 50)), local(2026, 2, 8, 3, 0));
  // An hourly job at a non-zero minute gets no extra run at 03:00 for the missing 02:30.
  assert.equal(schedule.nextRunAfter('30 * * * *', local(2026, 2, 8, 1, 30)), local(2026, 2, 8, 3, 30));
  assert.equal(schedule.nextRunAfter('30 * * * *', local(2026, 2, 8, 3, 30)), local(2026, 2, 8, 4, 30));
});

// #676: "every 1m" was refused, but the same schedule written as a cron was
// taken, so a full unattended run could be scheduled every minute.
test('a cron schedule keeps the 5-minute minimum that intervals have', () => {
  assert.throws(() => schedule.parseSchedule('every 1m'), /at least 5 minutes/);
  for (const spec of ['* * * * *', '*/2 * * * *', '*/4 9-17 * * 1-5', '0,3 8 * * *', '0-10 9 * * *', '58,0 * * * *', '0,58 8,9 * * *', '0,58 0,23 * * *']) {
    assert.throws(() => schedule.parseSchedule(spec), /at least 5 minutes between runs/, spec);
  }
  for (const spec of ['*/5 * * * *', '5,10 * * * *', '0 * * * *', '57 8,9 * * *', '0,58 8 * * *', '0,58 8,10 * * *', '0 8 * * 1-5', '*/15 9-17 * * *', '30 2 1 1 *']) {
    assert.equal(schedule.parseSchedule(spec).kind, 'cron', spec);
  }
  // Refused wherever a schedule is taken, and a stored one is read as broken.
  assert.match(schedule.scheduleTaskTool({ name: 'Too often', schedule: '* * * * *', prompt: 'Check.' }).error, /at least 5 minutes between runs/);
  assert.deepEqual(schedule.readJobs(), []);
  assert.throws(() => schedule.nextRunAfter('* * * * *', Date.now()), /at least 5 minutes between runs/);
});

test('intervals are bounded so every slot is a valid time', () => {
  assert.throws(() => schedule.parseSchedule('every 99999999999d'), /at most 366 days/);
  assert.equal(schedule.parseSchedule('every 366d').minutes, 366 * 1440);
});
