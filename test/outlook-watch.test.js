// Real request builder, schedule store, direct runner and report history,
// with a disposable mailbox. No credentials, model or network access.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fixtureHome, removeTree } from './helpers/fixture-home.js';
import { watchTiming } from '../src/outlook-watch.js';

fixtureHome('outlook-watch', { workspace: true });
const { CONFIG_DIR, SCHEDULE_PATH } = await import('../src/constants.js');
const { cloudNamed } = await import('../src/graph/clouds.js');
const { sendGraphRequest } = await import('../src/graph/request.js');
const { outlookPicker, checkOutlook } = await import('../src/graph/outlook-watch.js');
const { findJob, readJobs, listScheduledTasksTool, setJobEnabled, queueJobRun, updateJob, updateJobs } = await import('../src/schedule.js');
const { createBot, recentRuns, deleteBot } = await import('../src/bots.js');
const { runDirectJobHere, startScheduler } = await import('../src/scheduler.js');
const { listRunStems } = await import('../src/run-records.js');
const { scheduleView } = await import('../src/desktop/data.js');
const { reviewList } = await import('../src/desktop/run-review.js');
const { addApprovalRule } = await import('../src/approvals.js');
beforeEach(() => removeTree(CONFIG_DIR));

const minute = 60_000;
const subject = "O'Brien contract";
const threadId = 'private-conversation-id';
const email = address => ({ emailAddress: { address } });
const mail = (id, time, extra = {}) => ({
  id, conversationId: threadId, subject, receivedDateTime: new Date(time).toISOString(), isDraft: false,
  parentFolderId: 'inbox', from: email('other@example.org'), webLink: 'https://outlook.office.com/mail/inbox/id/' + id, ...extra,
});

function mailbox() {
  const start = Date.now();
  const account = { username: 'me@example.org', tenant: 'test', cloud: 'Global', signed_in_at: new Date(start).toISOString() };
  const box = { start, now: start, account, reads: [], alerts: [], messages: [mail('old', start - minute)], persistent: true };
  const connection = { session: {
    status: () => ({ signedIn: !!box.account, account: box.account, persistent: box.persistent }),
    accessToken: async ({ expectedAccount }) => {
      assert.deepEqual(expectedAccount, account);
      return { account, token: 'test-token', cloud: cloudNamed(), permissions: ['Mail.Read', 'User.Read'] };
    },
  } };
  const fetch = async (url, options) => {
    const { pathname, searchParams } = new URL(url);
    box.reads.push({ pathname, searchParams, options });
    if (box.fail) return Response.json({ error: { message: 'Mailbox unavailable' } }, { status: box.fail });
    if (pathname.endsWith('/me')) return Response.json({ mail: 'alias@example.org', userPrincipalName: account.username });
    if (pathname.endsWith('/sentitems')) return Response.json({ id: 'sent' });
    const page = searchParams.get('$skiptoken');
    const filtering = searchParams.get('$filter')?.startsWith('conversationId');
    if (page && box.failPage) return Response.json({}, { status: 500 });
    if (filtering && box.paged) return Response.json({ value: box.messages.slice(0, 1),
      '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages?$skiptoken=next' });
    return Response.json({ value: page ? box.messages.slice(1) : box.messages });
  };
  const send = (args, options) => sendGraphRequest(args, { ...options, fetch });
  const deps = { connection, send, now: () => box.now };
  const picker = outlookPicker(deps);
  async function create({ mode = 'reply', botId = null, until = 62 } = {}) {
    const { rows } = await picker.threads(subject);
    return picker.watch(rows[0].choice, botId, mode, 5, start + until * minute);
  }
  // Read the saved watch afresh, just like the process for the next check.
  const check = (id, elapsed, snapshot = findJob(id)) => {
    box.now = start + elapsed * minute;
    return runDirectJobHere(snapshot, { kind: { run: job => checkOutlook(job, deps) },
      notify: notice => box.alerts.push(notice) });
  };
  return Object.assign(box, { picker, create, check, deps });
}

test('the preview counts the final partial interval and bounds the deadline in main too', () => {
  const now = Date.now();
  assert.deepEqual(watchTiming(5, now + 11 * minute, now), { next: now + 5 * minute, checks: 3 });
  assert.deepEqual(watchTiming(60, now + minute, now), { next: now + minute, checks: 1 });
  for (const invalid of [now, now - 1, now + 91 * 86400000, NaN, Infinity]) {
    assert.throws(() => watchTiming(5, invalid, now), /future deadline/);
  }
  assert.throws(() => watchTiming(6, now + minute, now), /interval/);
});

for (const decision of ['deny', 'ask']) {
  test('a new ' + decision + ' rule prevents the next check without reading the mailbox', async () => {
    const box = mailbox();
    const job = await box.create();
    const before = box.reads.length;
    addApprovalRule({ tool: 'graph_request', decision });
    const result = await box.check(job.id, 5);
    assert.equal(result.outcome, 'Partial');
    assert.match(result.reply, /permission/);
    assert.equal(findJob(job.id).enabled, false);
    await assert.rejects(box.picker.threads(), /permission/);
    assert.equal(box.reads.length, before);
  });
}

test('the picker binds one opaque selection to a mailbox and a short time window', async () => {
  const box = mailbox();
  box.messages.push(mail('second', box.start - 1), mail('draft', box.start, { isDraft: true, conversationId: 'another' }));
  const view = await box.picker.threads(subject);
  assert.equal(view.rows.length, 1);
  assert.equal(view.account, 'me@example.org');
  assert.equal(view.rows[0].title, subject);
  assert.doesNotMatch(JSON.stringify(view), /private-conversation-id|test-token|signed_in_at/);
  assert.equal(box.reads[0].searchParams.get('$filter'), "contains(subject,'O''Brien contract')");
  const save = choice => box.picker.watch(choice, null, 'reply', 5, box.now + 30 * minute);
  await assert.rejects(save(threadId), /choose a conversation/);
  box.account = { ...box.account, signed_in_at: 'another-sign-in' };
  await assert.rejects(save(view.rows[0].choice), /sign-in changed/);
  box.now += 11 * minute;
  await assert.rejects(save(view.rows[0].choice), /choose a conversation/);
  box.persistent = false;
  assert.deepEqual(await box.picker.threads(), { needsSignIn: true, rows: [] });
  assert.deepEqual(readJobs(), []);
  assert.equal(box.reads.length, 1);
});

test('ten unchanged checks make no reports, a new incoming reply alerts once across restarts', async () => {
  const box = mailbox();
  const bot = createBot({ name: 'Inbox', mission: 'Review messages' });
  const job = await box.create({ botId: bot.id });
  const stored = JSON.parse(readFileSync(SCHEDULE_PATH, 'utf8'));
  assert.equal(stored.jobs.length, 1);
  assert.equal(stored.jobs[0].tasks?.length ?? 0, 0);
  assert.equal(stored.outlookWatches.length, 1);
  assert.equal(findJob(job.id).ownerBotId, bot.id);
  assert.doesNotMatch(JSON.stringify(listScheduledTasksTool()), /test-token|private-conversation-id|signed_in_at|alias@example/);
  assert.doesNotMatch(JSON.stringify(scheduleView()), /test-token|private-conversation-id|signed_in_at|alias@example/);
  box.messages.push(mail('mine', box.start + 1, { parentFolderId: 'sent' }),
    mail('alias', box.start + 2, { from: email('ALIAS@example.org') }),
    mail('draft', box.start + 3, { isDraft: true }), mail('moved', box.start - 1000));
  for (let i = 1; i <= 10; i++) {
    assert.deepEqual(await box.check(job.id, i * 5), { outcome: 'Finished', quiet: true });
  }
  assert.equal(findJob(job.id).outlook.checked, box.start + 50 * minute);
  assert.equal(listRunStems(job.id).length, 0);
  assert.equal(box.alerts.length, 0);
  const old = findJob(job.id);
  box.paged = true;
  box.messages.push(mail('reply', box.now + 1));
  const result = await box.check(job.id, 55);
  assert.match(result.reply, /incoming reply arrived/);
  assert.match(result.reply, /https:\/\/outlook.office.com\/mail\/inbox\/id\/reply/);
  assert.equal(findJob(job.id).enabled, false);
  assert.equal(findJob(job.id).next_run_at, null);
  assert.equal(scheduleView().jobs[0].watch.closed, 'Reply received');
  assert.equal((await box.check(job.id, 56)).quiet, true);
  assert.equal((await box.check(job.id, 57, old)).quiet, true);
  assert.equal(box.alerts.length, 1);
  assert.equal(recentRuns(bot.id).length, 1);
  assert.equal((await reviewList()).items.length, 0);
  assert.throws(() => setJobEnabled(job.id, true), /ended/);
  for (const { options, searchParams } of box.reads) {
    assert.equal(options.method, 'GET');
    assert.match(options.headers.Prefer, /ImmutableId/);
    assert.doesNotMatch(searchParams.get('$select') ?? '', /body|attachment/i);
  }
  deleteBot(bot.id);
  assert.equal(findJob(job.id), null);
});

test('a pause wins over a check in progress, keeps history and resumes at the deadline', async () => {
  const box = mailbox();
  const job = await box.create({ until: 9 });
  assert.throws(() => queueJobRun(job.id), /automatically/);
  assert.throws(() => updateJob(job.id, { schedule: 'every 30m' }), /new watch/);
  box.paged = true;
  box.failPage = true;
  box.messages.push(mail('reply', box.start + minute));
  const result = await box.check(job.id, 5);
  assert.equal(result.outcome, 'Partial');
  assert.doesNotMatch(result.reply, /No incoming|reply arrived/);
  const { items } = await reviewList();
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].watch, { id: job.id, subject });
  assert.equal(items[0].task, 'Outlook reply watch');
  assert.doesNotMatch(items[0].summary, /https:/);
  assert.equal(listRunStems(job.id).length, 1);
  const paused = findJob(job.id);
  assert.equal(paused.enabled, false);
  assert.equal(paused.outlook.checked, box.start);
  assert.match(paused.outlook.gap, /whole Outlook thread/);
  box.failPage = false;
  assert.equal((await box.check(job.id, 6, job)).quiet, true);
  assert.equal(listRunStems(job.id).length, 1);
  const resumed = setJobEnabled(job.id, true, undefined, box.now);
  assert.equal(Date.parse(resumed.next_run_at), job.outlook.deadline);
  assert.match((await box.check(job.id, 9)).reply, /reply arrived/);
  assert.equal(findJob(job.id).outlook.gap, null);
  assert.equal(listRunStems(job.id).length, 2);
});

test('the deadline alert requires a successful read and ignores replies received after the cutoff', async () => {
  const box = mailbox();
  const job = await box.create({ mode: 'deadline', until: 2 });
  assert.equal(Date.parse(job.next_run_at), job.outlook.deadline);
  box.messages.push(mail('too-late', job.outlook.deadline + 1));
  const result = await box.check(job.id, 7);
  assert.equal(result.outcome, 'Partial');
  assert.match(result.reply, /deadline passed/);
  assert.match(result.reply, /No incoming reply by the deadline/);
  assert.equal(box.alerts.length, 1);
  assert.equal(findJob(job.id).enabled, false);
});

test('a deadline-only watch closes without an alert if a reply arrives', async () => {
  const box = mailbox();
  const job = await box.create({ mode: 'deadline' });
  box.messages.push(mail('reply', box.start + minute));
  assert.equal((await box.check(job.id, 5)).outcome, 'Finished');
  assert.equal(box.alerts.length, 0);
  assert.equal(findJob(job.id).outlook.closed, 'Reply received');
});

test('a reply-only watch expires silently when no incoming mail matched', async () => {
  const box = mailbox();
  const job = await box.create({ until: 5 });
  assert.equal((await box.check(job.id, 5)).outcome, 'Finished');
  assert.equal(box.alerts.length, 0);
  assert.equal(findJob(job.id).outlook.closed, 'Deadline reached');
});

for (const problem of ['account changed', 'expired', 'unreachable', 'missing anchor', 'missing sender']) {
  test(problem + ' cannot produce a false no-reply result', async () => {
    const box = mailbox();
    const job = await box.create({ mode: 'deadline' });
    const before = box.reads.length;
    if (problem === 'account changed') box.account = { ...box.account, username: 'elsewhere@example.org' };
    if (problem === 'expired') box.account = null;
    if (problem === 'unreachable') box.fail = 503;
    if (problem === 'missing anchor') box.messages = [mail('different', box.start + minute)];
    if (problem === 'missing sender') delete box.messages[0].from;
    const result = await box.check(job.id, 62);
    assert.equal(result.outcome, 'Partial');
    assert.doesNotMatch(result.reply, /No incoming|reply arrived/);
    if (['account changed', 'expired'].includes(problem)) {
      assert.equal(box.reads.length, before);
      assert.match(result.reply, /sign-in changed/);
    }
    assert.equal(findJob(job.id).outlook.checked, box.start);
    assert.equal(findJob(job.id).outlook.closed, 'Check failed');
    assert.equal(box.alerts.length, 1);
  });
}

test('a scheduled check stays quiet until a match, including the owner notification and report paths', async () => {
  const box = mailbox();
  const job = await box.create({ until: 3 });
  const due = () => updateJobs(jobs => jobs.map(entry => ({ ...entry, next_run_at: new Date(0).toISOString() })));
  const notices = [], events = [];
  const scheduler = startScheduler({
    ownerNotifies: true, notify: notice => notices.push(notice), onEvent: event => events.push(event),
    runJob: entry => runDirectJobHere(findJob(entry.id), { kind: { run: current => checkOutlook(current, box.deps) } }),
  });
  try {
    due();
    box.now += minute;
    await scheduler.tick();
    assert.equal(events.at(-1)?.result?.quiet, true);
    assert.equal(findJob(job.id).runs, 1);
    assert.equal(Date.parse(findJob(job.id).next_run_at), job.outlook.deadline);
    assert.equal(listRunStems(job.id).length, 0);
    assert.deepEqual(notices, []);
    box.messages.push(mail('new', box.now));
    due();
    box.now += minute;
    await scheduler.tick();
    await scheduler.tick();
    assert.equal(notices.length, 1);
    assert.equal(listRunStems(job.id).length, 1);
    assert.equal(findJob(job.id).enabled, false);
    assert.equal(findJob(job.id).runs, 2);
  } finally { scheduler.stop(); await scheduler.idle(); }
});

test('a watch that could not start at its deadline pauses instead of running every tick', async () => {
  const box = mailbox();
  const job = await box.create();
  updateJobs(jobs => jobs.map(entry => ({ ...entry, next_run_at: new Date(0).toISOString(),
    outlook: { ...entry.outlook, started: box.start - minute, deadline: box.start } })));
  const scheduler = startScheduler({ runJob: async () => { throw new Error('Process unavailable'); } });
  try {
    await scheduler.tick();
    await scheduler.tick();
    assert.equal(findJob(job.id).enabled, false);
    assert.equal(findJob(job.id).runs, 1);
    assert.equal(listRunStems(job.id).length, 1);
  } finally { scheduler.stop(); await scheduler.idle(); }
});

test('a new immutable ID delivered in the snapshot second is not missed', async () => {
  const box = mailbox();
  const job = await box.create();
  box.messages.push(mail('new', Math.floor(box.start / 1000) * 1000));
  await box.check(job.id, 5);
  assert.equal(box.alerts.length, 1);
});

test('expired sign-in, unsafe web links and changed selection never supply actions for another mailbox', async () => {
  const box = mailbox();
  box.messages[0].webLink = 'https://outlook.office.com.attacker.invalid/inbox';
  const { rows } = await box.picker.threads();
  box.messages = [mail('other', box.start - minute)];
  await assert.rejects(box.picker.watch(rows[0].choice, null, 'reply', 5, box.start + minute), /whole Outlook thread/);
  assert.deepEqual(readJobs(), []);
  box.messages[0].webLink = 'https://outlook.office.com.attacker.invalid/inbox';
  const job = await box.create();
  assert.equal(scheduleView().jobs[0].watch.link, '');
  box.fail = 401;
  const result = await box.check(job.id, 5);
  assert.match(result.reply, /sign-in changed or expired/);
  assert.doesNotMatch(result.reply, /attacker/);
  assert.equal(findJob(job.id).enabled, false);
});
