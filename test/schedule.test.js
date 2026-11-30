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

test('job changes made by several processes at once are all kept, and no lock file is left (#408)', async () => {
  const path = join(fixture, 'shared-schedule.json');
  schedule.writeJobs([job('counted', { runs: 0 })], path);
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
  assert.deepEqual(fs.readdirSync(fixture).filter((name) => name.startsWith('shared-schedule.json.')), []);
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
