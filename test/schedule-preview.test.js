// The task editor's schedule preview: the next times (src/schedule-preview.js)
// and what the editor says around them (schedule-preview-view.js). Pure: no
// task runs, no model, nothing written.
process.env.TZ = 'America/New_York';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { upcomingRuns, clockChangeAt, NETWORK_WAIT_MINUTES, PREVIEW_RUNS } from '../src/schedule-preview.js';
import { parseSchedule } from '../src/schedule-spec.js';
import { previewTimes, previewFacts, previewStateText, accountText, CLOCK_NOTES, CLOCK_RULES } from '../src/desktop/renderer/schedule-preview-view.js';

const local = (...parts) => new Date(...parts).getTime();
const hours = (runs) => runs.map(({ at }) => { const date = new Date(at); return `${date.getMonth() + 1}/${date.getDate()} ${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`; });
const fact = (facts, id) => facts.find(entry => entry.id === id);

test('the next three times of each kind of schedule, on the local clock', () => {
  const now = local(2027, 0, 4, 9, 0); // a Monday, 9:00
  assert.equal(PREVIEW_RUNS, 3);
  assert.deepEqual(hours(upcomingRuns('0 8 * * 1-5', { now })), ['1/5 8:00', '1/6 8:00', '1/7 8:00']);
  assert.deepEqual(hours(upcomingRuns('every 2h', { now })), ['1/4 11:00', '1/4 13:00', '1/4 15:00']);
  assert.deepEqual(hours(upcomingRuns('at 2027-01-09 07:30', { now })), ['1/9 7:30'], 'a one-time schedule has one time');
  assert.deepEqual(upcomingRuns('at 2026-01-09 07:30', { now }), [], 'a time in the past has none');
  assert.deepEqual(hours(upcomingRuns('0 8 * * 1-5', { now, first: local(2027, 0, 4, 8, 0) })), ['1/4 8:00', '1/5 8:00', '1/6 8:00'],
    'counted from a slot the task already has');
  assert.throws(() => upcomingRuns('whenever', { now }), /cron expression/);
});

test('an overdue slot catches up once and later times count from the current clock', () => {
  const now = local(2027, 0, 4, 9, 2);
  const first = local(2027, 0, 1, 8, 0);
  const item = { schedule: 'every 5m', nextRunAt: new Date(first).toISOString(), enabled: true };
  const { runs } = previewTimes(item.schedule, item, now);
  assert.deepEqual(hours(runs), ['1/1 8:00', '1/4 9:07', '1/4 9:12']);
  assert.match(runs[0].text, /^Due since /);
  assert.match(runs[0].note, /once/);
  assert.equal(runs[1].note, '');
  assert.deepEqual(hours(upcomingRuns('0 8 * * *', { now, first })), ['1/1 8:00', '1/5 8:00', '1/6 8:00']);
  assert.deepEqual(hours(upcomingRuns('at 2027-01-01 08:00', { now, first })), ['1/1 8:00']);
  const paused = { ...item, enabled: false, lastRunAt: new Date(first).toISOString() };
  assert.deepEqual(hours(previewTimes(item.schedule, paused, now).runs), ['1/4 9:03', '1/4 9:08', '1/4 9:13']);
});

test('clock changes: a skipped time, a repeated time, an interval that moves and a time that stays', () => {
  // 2027: clocks go forward on March 14 at 2:00 and back on November 7 at 2:00.
  const skipped = upcomingRuns('30 2 * * *', { now: local(2027, 2, 13, 12, 0) });
  assert.deepEqual(hours(skipped), ['3/14 3:00', '3/15 2:30', '3/16 2:30']);
  assert.deepEqual(skipped.map(run => run.clock), ['skipped', null, null]);
  const repeated = upcomingRuns('30 1 * * *', { now: local(2027, 10, 6, 12, 0) });
  assert.equal(repeated[0].clock, 'repeated', 'runs at the first 1:30 only');
  assert.equal(new Date(repeated[0].at).getTimezoneOffset(), 240);
  const daily = upcomingRuns('0 8 * * *', { now: local(2027, 2, 13, 9, 0) });
  assert.deepEqual(hours(daily), ['3/14 8:00', '3/15 8:00', '3/16 8:00']);
  assert.deepEqual(daily.map(run => run.clock), ['changed', null, null]);
  const interval = upcomingRuns('every 1d', { now: local(2027, 2, 13, 9, 0) });
  assert.deepEqual(hours(interval), ['3/14 10:00', '3/15 10:00', '3/16 10:00'], 'real time: 9:00 becomes 10:00');
  assert.equal(interval[0].clock, 'shifted');
  // Every hour runs in both passes of the repeated hour; neither is a note.
  assert.equal(clockChangeAt(parseSchedule('0 * * * *'), local(2027, 10, 7, 1, 0), local(2027, 10, 7, 0, 0)), null);
  const hourly = previewTimes('0 * * * *', null, local(2027, 10, 7, 0, 30)).runs;
  assert.deepEqual(hours(hourly), ['11/7 1:00', '11/7 1:00', '11/7 2:00']);
  assert.equal(hourly[1].at - hourly[0].at, 3_600_000);
  assert.match(CLOCK_RULES, /fixed time runs only the first time.*\* in the hour field run in both/);
});

test('cron previews space actual starts across catch-up, small polling delays and a skipped hour', () => {
  const now = local(2027, 0, 4, 12, 4, 45);
  const first = local(2027, 0, 4, 12, 0);
  const cron = '*/5 * * * *';
  assert.deepEqual(hours(upcomingRuns(cron, { now, first })), ['1/4 12:00', '1/4 12:10', '1/4 12:15']);
  const late = first + 15_000;
  assert.equal(upcomingRuns(cron, { now: late, first })[1].at, late + 300_000);
  const gap = upcomingRuns('1 2,3 * * *', { now: local(2027, 2, 14, 1, 58) });
  assert.deepEqual(hours(gap), ['3/14 3:00', '3/15 2:01', '3/15 3:01']);
});

test('preview identifies a pending manual run, including one on a paused task or before a future one-off', () => {
  const now = local(2027, 0, 4, 12, 4, 45);
  const first = local(2027, 0, 4, 12, 0);
  const item = { enabled: true, schedule: 'every 1h', nextRunAt: new Date(first).toISOString(), runNow: true };
  const once = previewTimes('at 2027-01-05 15:00', item, now);
  assert.deepEqual(hours(once.runs), ['1/4 12:00', '1/5 15:00']);
  assert.match(once.runs[0].text, /Run now queued/);
  assert.deepEqual(previewTimes(null, item, now).runs, [once.runs[0]], 'switching a mission to On demand keeps Run now visible');
  const paused = previewTimes('every 2h', { ...item, pauseAfterRun: true }, now);
  assert.equal(paused.runs.length, 1);
  assert.match(paused.runs[0].note, /stays paused/);
  assert.match(previewTimes('at 2027-01-01 15:00', item, now).error, /future/);
  assert.match(previewStateText({ item: { enabled: false, completedOneOff: true, schedule: 'at 2027-01-01 15:00' },
    spec: 'every 1h' }), /turns this completed task back on/);
});

test('the editor keeps an existing slot and explains a schedule that cannot run', () => {
  const now = local(2027, 0, 4, 9, 0);
  const item = { schedule: '00 08 * * 1-5', nextRunAt: new Date(local(2027, 0, 4, 8, 0)).toISOString(), enabled: true };
  const kept = previewTimes('0 8 * * 1-5', item, now);
  assert.equal(kept.runs[0].at, local(2027, 0, 4, 8, 0), 'the same schedule in another spelling keeps its slot');
  assert.match(kept.runs[0].iso, /^2027-01-04T13:00:00/);
  assert.match(kept.runs[0].text, /Jan/);
  assert.equal(previewTimes('0 9 * * 1-5', item, now).runs[0].at, local(2027, 0, 5, 9, 0), 'a new schedule counts from now');
  assert.deepEqual(previewTimes('at 2026-01-09 07:30', null, now), { error: 'Choose a date and time in the future.' });
  assert.match(previewTimes('every 1m', null, now).error, /at least 5 minutes/);
  assert.deepEqual(previewTimes(null, null, now), { runs: [] });
  assert.equal(previewTimes('30 2 * * *', null, local(2027, 2, 13, 12, 0)).runs[0].note, CLOCK_NOTES.skipped);
  assert.equal(previewStateText({ item: { schedule: 'every 2h', enabled: false } }).startsWith('This schedule is paused'), true);
  assert.match(previewStateText({ scheduler: { runsDisabled: true } }), /administrator/);
  assert.match(previewStateText({ scheduler: { enabled: false } }), /turned off in Settings/);
  assert.equal(previewStateText({ item, scheduler: { enabled: true } }), '');
});

test('what each run will be like: account, folder, browser, approvals, missed times and clock', () => {
  const owner = { id: 'research', name: 'Research', workspace: 'C:\\Users\\me\\Orion\\Bots\\Research', computer: { ownBrowser: true } };
  const signedIn = { signedIn: true, account: { username: 'me@example.com' } };
  const facts = previewFacts({ owner, approvalMode: 'auto', scheduler: { running: true, here: true, enabled: true }, background: { enabled: true }, microsoft: signedIn });
  assert.deepEqual(facts.map(entry => entry.id), ['account', 'folder', 'browser', 'approvals', 'missed', 'clock']);
  assert.match(fact(facts, 'account').text, /Microsoft 365: me@example\.com/);
  assert.equal(fact(facts, 'folder').text, owner.workspace);
  assert.match(fact(facts, 'browser').text, /Research’s own browser profile/);
  assert.match(fact(facts, 'browser').text, /does not control desktop apps/);
  assert.equal(fact(facts, 'browser').tone, undefined);
  assert.match(fact(facts, 'approvals').text, /Run now/);
  assert.match(fact(facts, 'missed').text, /while Orion is closed/);
  assert.match(fact(facts, 'missed').text, new RegExp(`${NETWORK_WAIT_MINUTES} minutes`));
  assert.match(fact(facts, 'clock').text, /daylight saving/);

  // A task's own folder wins; the background scheduler has no browser.
  const headless = previewFacts({ owner: { id: 'main', name: 'Orion' }, item: { workspace: 'D:\\work' }, approvalMode: 'ask',
    scheduler: { running: true, here: false, role: 'background' }, background: { enabled: false } });
  assert.equal(fact(headless, 'folder').text, 'D:\\work');
  assert.equal(fact(headless, 'browser').tone, 'warning');
  assert.match(fact(headless, 'browser').text, /Orion’s browser.*background scheduler/);
  assert.match(fact(headless, 'approvals').text, /skipped and reported/);
  assert.match(fact(headless, 'missed').text, /only while Orion is open/);
  assert.match(fact(headless, 'account').text, /^Your user account on this computer/);

  // A health check runs without a model.
  const direct = previewFacts({ direct: true, microsoft: signedIn });
  assert.equal(fact(direct, 'folder').text, 'Orion’s workspace');
  assert.match(fact(direct, 'browser').text, /without a model/);
  assert.doesNotMatch(fact(direct, 'account').text, /Microsoft/);
  assert.doesNotMatch(fact(direct, 'missed').text, /network/);
  assert.match(fact(previewFacts({ scheduler: { blocked: true } }), 'missed').tone, /warning/);
  assert.match(accountText({ signedIn: false, account: null }), /No Microsoft 365 account/);
  assert.equal(accountText(null), 'Your user account on this computer, with its permissions.');
});

test('the preview reads and runs nothing but the Accounts view, and keeps Run now in the row', () => {
  const component = readFileSync(new URL('../src/desktop/renderer/SchedulePreview.jsx', import.meta.url), 'utf8');
  const calls = [...component.matchAll(/api\.([\w.]+)\(/g)].map(match => match[1]);
  assert.deepEqual([...new Set(calls)], ['connections.status'], 'no run, save or model call');
  assert.match(readFileSync(new URL('../src/desktop/renderer/main.jsx', import.meta.url), 'utf8'), /import '\.\/schedule-preview\.css';/);
  const parts = readFileSync(new URL('../src/desktop/renderer/ScheduleParts.jsx', import.meta.url), 'utf8');
  assert.match(parts, /onAction\(id, 'run'\)/, 'Run now is still offered');
});
