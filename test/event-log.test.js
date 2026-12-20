// The diagnostics event log (src/event-log.js).

process.env.TZ = 'America/New_York';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fixtureHome } from './helpers/fixture-home.js';
const { root: fixture } = fixtureHome('event-log', { env: { EDITH_LOG: '1' } });
const { CONFIG_DIR, LOG_DIR } = await import('../src/constants.js');
const { appendEventLine, readRecentEvents, eventLogPath } = await import('../src/event-log.js');
fs.mkdirSync(CONFIG_DIR, { recursive: true });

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

test('a torn log tail does not displace complete events or hide the previous run', async () => {
  const { reportUncleanExit } = await import('../src/desktop/unclean-exit.js');
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const entries = (run, length) => Array.from({ length }, (_, i) => JSON.stringify({ run, event: `step_${i}` })).join('\n');
  const path = eventLogPath();
  fs.writeFileSync(path, entries('deadbeef', 12) + '\n' + entries('00000001', 401) + '\nnull\n{}\n' + '{broken\n'.repeat(400));
  try {
    assert.deepEqual(readRecentEvents(2).map(event => event.event), ['step_399', 'step_400']);
    let names;
    reportUncleanExit({ run: 'deadbeef', started: new Date().toISOString() }, {
      record() {}, report(_kind, fields) { names = fields.previousRun.lastEvents; return null; }, packs: () => [],
    });
    assert.deepEqual(names, Array.from({ length: 10 }, (_, i) => `step_${i + 2}`));
  } finally { fs.unlinkSync(path); }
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

// #770: a failed write (antivirus or the indexer holding the file) is
// counted and retried later, never the end of the log for the process.
test('a failed write is retried after a backoff, and debug packs count the failures', async () => {
  const { flushEventLog, eventLogHealth, eventLogWriting } = await import('../src/event-log.js');
  const { buildDebugPack, describeDebugPack } = await import('../src/debug.js');
  readRecentEvents(1); // writes whatever earlier tests left waiting
  const failuresBefore = eventLogHealth().write_failures;
  let refuse = true;
  const original = fs.appendFileSync;
  const writes = mock.method(fs, 'appendFileSync', (...args) => {
    if (refuse) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return original(...args);
  });
  syncBuiltinESMExports();
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    appendEventLine({ event: 'kept', count: 1 });
    const firstPack = buildDebugPack();
    assert.equal(firstPack.event_log.write_failures, failuresBefore + 1, 'the first pack reports a failed flush it triggered');
    assert.equal(firstPack.event_log.failing, true);
    assert.equal(writes.mock.callCount(), 5, 'busy: tried again at once a few times (retryWhileBusy)');
    assert.equal(eventLogHealth().write_failures, failuresBefore + 1);
    assert.equal(eventLogHealth().failing, true);
    assert.equal(eventLogWriting(), false, 'packs carry the in-memory events meanwhile');
    appendEventLine({ event: 'kept', count: 2 });
    flushEventLog();
    assert.equal(writes.mock.callCount(), 5, 'not again before the retry is due');
    const pack = buildDebugPack();
    assert.equal(pack.event_log.write_failures, failuresBefore + 1);
    assert.match(describeDebugPack(pack), new RegExp(`^Event log: ${failuresBefore + 1} write failures? since start; failing now, retried later$`, 'm'));
    refuse = false;
    mock.timers.tick(30_000);
    flushEventLog();
    assert.equal(eventLogHealth().failing, false);
    assert.equal(eventLogWriting(), true);
  } finally { mock.timers.reset(); writes.mock.restore(); syncBuiltinESMExports(); }
  const kept = readRecentEvents(20).filter(entry => entry.event === 'kept');
  assert.deepEqual(kept.map(entry => entry.count), [1, 2], 'the lines that waited are written in order');
});

test('the size limit keeps today’s log and counts missed events until the next day', async t => {
  const { eventLogHealth, eventLogWriting, flushEventLog } = await import('../src/event-log.js');
  flushEventLog();
  const previous = eventLogHealth().dropped_lines;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(86_400_000);
  const large = eventLogPath();
  fs.writeFileSync(large, '{"event":"first"}\n');
  fs.truncateSync(large, 50_000_000);
  try {
    appendEventLine({ event: 'too_much' });
    flushEventLog();
    assert.equal(fs.statSync(large).size, 50_000_000);
    assert.equal(eventLogHealth().dropped_lines, previous + 1);
    assert.equal(eventLogWriting(), false);
    t.mock.timers.tick(86_400_000);
    appendEventLine({ event: 'next_day' });
    assert.equal(readRecentEvents(1)[0].event, 'next_day');
    assert.equal(eventLogWriting(), true);
    assert.equal(fs.existsSync(large), false, 'an old full log expires when the new log needs room');
  } finally {
    fs.rmSync(large, { force: true });
    fs.rmSync(eventLogPath(), { force: true });
  }
});

test('a line recorded just before a short-lived process exits is written, even with no logs folder yet (#1017)', async () => {
  const { spawnSync } = await import('node:child_process');
  const place = fs.mkdtempSync(join(fixture, 'exit-'));
  const env = { ...process.env, HOME: place, USERPROFILE: place, ORION_LOG: '1', EDITH_LOG: '1' };
  delete env.ORION_HOME; delete env.EDITH_HOME;
  const script = `const { CONFIG_DIR, LOG_DIR } = await import(${JSON.stringify(new URL('../src/constants.js', import.meta.url).href)});
const fs = await import('node:fs');
fs.mkdirSync(CONFIG_DIR, { recursive: true });
const { appendEventLine } = await import(${JSON.stringify(new URL('../src/event-log.js', import.meta.url).href)});
appendEventLine({ event: 'just_before_exit' });
console.log(LOG_DIR);
process.exit(0);`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.status, 0, run.stderr);
  const logDir = run.stdout.trim();
  const text = fs.readdirSync(logDir).map((name) => fs.readFileSync(join(logDir, name), 'utf8')).join('');
  assert.match(text, /"just_before_exit"/);
});

test('a data folder removed before exit is not created again by the last flush', async () => {
  const { spawnSync } = await import('node:child_process');
  const place = fs.mkdtempSync(join(fixture, 'gone-'));
  const env = { ...process.env, HOME: place, USERPROFILE: place, ORION_LOG: '1', EDITH_LOG: '1' };
  delete env.ORION_HOME; delete env.EDITH_HOME;
  const script = `const { CONFIG_DIR } = await import(${JSON.stringify(new URL('../src/constants.js', import.meta.url).href)});
const fs = await import('node:fs');
fs.mkdirSync(CONFIG_DIR, { recursive: true });
const { appendEventLine } = await import(${JSON.stringify(new URL('../src/event-log.js', import.meta.url).href)});
appendEventLine({ event: 'orphan' });
const { removeTreeSync } = await import(${JSON.stringify(new URL('../src/core/remove-tree.js', import.meta.url).href)});
removeTreeSync(CONFIG_DIR);
console.log(CONFIG_DIR);
process.exit(0);`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fs.existsSync(run.stdout.trim()), false);
});
