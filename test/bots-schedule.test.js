// Bots and scheduled runs: what a run leaves behind (its record, its report
// in the bot's chat, its notification) when it ends in an unusual way, and
// what Run now, Remove and Undo do to a task or bot in an unusual state.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { removeTreeSync } from "../src/core/remove-tree.js";
import fs, { mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, utimesSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { agentFixture } from "./helpers/fixture-home.js";

agentFixture("bots-schedule");

const { CONFIG_DIR, CONFIG_PATH, SCHEDULE_RUNS_DIR, BOTS_DIR } = await import("../src/constants.js");
const schedule = await import("../src/schedule.js");
const runRecordStore = await import("../src/run-records.js");
const bots = await import("../src/bots.js");
const { reviewBotChat } = await import("../src/bot-chat-review.js");
const { startScheduler, runJobHere, spawnJobProcess, stopJobRun } = await import("../src/scheduler.js");
const { createAgent } = await import("../src/agent.js");
const { final } = await import("./helpers/model-replies.js");
const data = await import("../src/desktop/data.js");
const sessions = await import("../src/sessions.js");
const botsData = await import("../src/desktop/bots-data.js");
const { default: botsFeature } = await import("../src/features/bots.js");


beforeEach(() => {
  removeTreeSync(CONFIG_DIR);
  bots.setActiveBotRun(null);
});

// Runs a job here with a scripted model: `api(messages)` answers each request.
function runScripted(id, api, notifications = []) {
  return runJobHere(id, {
    createAgent: (ui, deps) => createAgent(ui, { ...deps, executeLlmCall: api, loadCustomTools: async () => [] }),
    notify: async (args) => { notifications.push(args); },
  });
}

const runRecords = (id) => {
  try { return readdirSync(join(SCHEDULE_RUNS_DIR, id)).filter((name) => name.endsWith(".md")).sort(); }
  catch { return []; }
};

// --- A reply that ends with its own "## Errors" list ---------------------------

const OWN_ERRORS = "Checked 3 mailboxes.\n\n## Errors\n\n- finance@ could not be opened\n- hr@ timed out";

test("a run record says how long its reply is, so a reply ending with its own Errors list is read whole", () => {
  // Records written before the .json existed are read from their Markdown.
  const runReportText = (text) => runRecordStore.parseLegacyRunRecord(text).report;
  const header = (reply) => `# Bot\n\n- Started: x\n- Outcome: Finished\n- Report length: ${reply.length}\n\n## Report\n\n`;
  assert.equal(runReportText(`${header(OWN_ERRORS)}${OWN_ERRORS}\n`), OWN_ERRORS);
  // The host's own section after such a reply is still left out.
  assert.equal(runReportText(`${header(OWN_ERRORS)}${OWN_ERRORS}\n\n## Errors\n\n- Session not saved: disk full\n`), OWN_ERRORS);
  assert.deepEqual(runRecordStore.parseLegacyRunRecord(`${header(OWN_ERRORS)}${OWN_ERRORS}\n\n## Errors\n\n- Session not saved: disk full\n`).errors, ["Session not saved: disk full"]);
  assert.deepEqual(runRecordStore.parseLegacyRunRecord(`${header(OWN_ERRORS)}${OWN_ERRORS}\n`).errors, []);
  assert.equal(runReportText(`${header("Done.")}Done.\n\n## Errors\n\n- failed step\n`), "Done.");
  // A stated length that does not fit the record (an edited file) is not trusted.
  assert.equal(runReportText("# Bot\n\n- Report length: 3\n\n## Report\n\nDone and more.\n"), "Done and more.");
  assert.equal(runReportText("# Bot\n\n- Report length: 900\n\n## Report\n\nDone.\n"), "Done.");
  // A line in the reply that looks like the header line is not the header.
  assert.equal(runReportText("# Bot\n\n## Report\n\n- Report length: 2\n\nmore\n"), "- Report length: 2\n\nmore");
});

test("a bot's reply that ends with its own Errors list reaches the chat, bot_get and the Schedule page whole", async () => {
  const bot = bots.createBot({ name: "Mailboxes", mission: "Check the shared mailboxes." });
  const result = await runScripted(bot.id, async () => final(OWN_ERRORS));
  assert.equal(result.outcome, "Finished");
  assert.match(readFileSync(join(SCHEDULE_RUNS_DIR, bot.id, runRecords(bot.id)[0]), "utf8"), new RegExp(`^- Report length: ${OWN_ERRORS.length}$`, "m"));
  assert.equal(bots.recentRuns(bot.id)[0].report, OWN_ERRORS);
  assert.equal(bots.unreportedRuns(bot.id).runs[0].report, OWN_ERRORS);
  const task = schedule.addJob({ name: "Mail check", schedule: "every 1h", prompt: "Check the shared mailboxes." });
  await runScripted(task.id, async () => final(OWN_ERRORS));
  assert.equal(data.scheduleView().jobs.find((job) => job.id === task.id).lastReport, OWN_ERRORS);
});

// --- Run now on a paused task ---------------------------------------------------

// One scheduler check with a stand-in for the job's process.
async function tickOnce(runJob, options = {}) {
  const events = [];
  const scheduler = startScheduler({ intervalMs: 60_000, runJob, onEvent: (event) => events.push(event), ...options });
  try { await scheduler.tick(); } finally { scheduler.stop(); }
  return events;
}

const finishedRun = async () => ({ outcome: "Finished", sessionId: "s1", runRecord: "recorded by the run" });

test("a job never prunes personal conversations that happen to share its title", async () => {
  const job = schedule.addJob({ name: "Weekly", schedule: "every 1h", prompt: "Check." });
  const ids = Array.from({ length: 6 }, (_, index) => sessions.saveSession({
    title: "[Scheduled] Weekly", messages: [{ role: "user", content: `My own conversation ${index}` }],
  }).id);
  const result = await runScripted(job.id, async () => final("Checked."));
  assert.ok(result.sessionId);
  assert.deepEqual(ids.filter(id => !sessions.sessionExists(id)), []);
});

test("Run now on a paused scheduled task runs it once and leaves it paused", async () => {
  const task = schedule.addJob({ name: "Morning mail", schedule: "0 9 * * *", prompt: "Summarize my mail." });
  schedule.setJobEnabled(task.id, false);
  await data.jobActionFromDesktop(task.id, "run");
  const queued = schedule.findJob(task.id);
  assert.equal(queued.enabled, true, "the scheduler only starts enabled jobs");
  assert.equal(queued.pause_after_run, true);
  // Clicking twice before it starts changes nothing.
  await data.jobActionFromDesktop(task.id, "run");
  assert.equal(schedule.findJob(task.id).pause_after_run, true);
  const ran = [];
  await tickOnce(async (job) => { ran.push(job.id); return finishedRun(); });
  assert.deepEqual(ran, [task.id]);
  const after = schedule.findJob(task.id);
  assert.equal(after.enabled, false);
  assert.equal(after.next_run_at, null);
  assert.equal(after.pause_after_run, undefined);
  assert.equal(after.last_status, "Finished");
  // Nothing is due any more: the task is not back on its schedule.
  await tickOnce(async (job) => { ran.push(job.id); return finishedRun(); });
  assert.deepEqual(ran, [task.id]);
  // Resuming by hand puts it back.
  assert.ok(schedule.setJobEnabled(task.id, true).next_run_at);
});

test("Run now cannot queue another copy of an active run, through the desktop or the shared schedule", async () => {
  const task = schedule.addJob({ name: "Hourly", schedule: "every 1h", prompt: "Check." });
  const bot = bots.createBot({ name: "Watcher", mission: "Watch.", schedule: "every 1h" });
  schedule.updateJobs(jobs => jobs.map(job => ({ ...job, last_status: "running" })));
  const before = schedule.readJobs();
  await assert.rejects(data.jobActionFromDesktop(task.id, "run"), /Hourly is already running/);
  assert.throws(() => schedule.queueJobRun(task.id), /Hourly is already running/);
  await assert.rejects(bots.queueBotRunAsync(bot.id), /Watcher is already running/);
  assert.throws(() => schedule.queueJobRun(bot.id), /Watcher is already running/);
  assert.deepEqual(schedule.readJobs(), before, "the planned slots are unchanged");
});

test("Run now on an active task keeps its schedule, and pausing by hand cancels a queued run's pause mark", async () => {
  const task = schedule.addJob({ name: "Hourly", schedule: "every 1h", prompt: "Check." });
  await data.jobActionFromDesktop(task.id, "run");
  assert.equal(schedule.findJob(task.id).pause_after_run, undefined);
  schedule.setJobEnabled(task.id, false);
  schedule.queueJobRun(task.id);
  assert.equal(schedule.setJobEnabled(task.id, true).pause_after_run, undefined);
  assert.throws(() => schedule.queueJobRun("nope"), /No scheduled task with id nope/);
});

// --- A one-off task after its run (#675) ---------------------------------------

// "at 2026-12-01 20:35" for a time, as the tools and the Schedule page write it.
function atSpec(time) {
  const date = new Date(time);
  const two = (value) => String(value).padStart(2, "0");
  return `at ${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}
const slotOf = (spec) => new Date(schedule.nextRunAfter(spec)).toISOString();

test("Run now keeps a future one-off for both tasks and bots, then spends it once", async (t) => {
  const later = atSpec(Date.now() + 7 * 86_400_000);
  const slot = slotOf(later);
  const task = schedule.addJob({ name: "Reminder", schedule: later, prompt: "Remind me." });
  const bot = bots.createBot({ name: "Watcher", mission: "Watch.", schedule: later });
  schedule.queueJobRun(task.id);
  bots.queueBotRun(bot.id);
  await tickOnce(finishedRun);
  for (const id of [task.id, bot.id]) {
    const job = schedule.findJob(id);
    assert.deepEqual([job.runs, job.enabled, job.next_run_at, job.run_now_at], [1, true, slot, undefined]);
  }
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(slot) });
  await tickOnce(finishedRun);
  t.mock.timers.tick(60_000);
  await tickOnce(finishedRun);
  for (const id of [task.id, bot.id]) {
    const job = schedule.findJob(id);
    assert.deepEqual([job.runs, job.enabled, job.next_run_at], [2, id === bot.id, null]);
  }
});

// A one-off task whose time came and which the scheduler ran: turned off, with no next run.
async function spentOneOff(name) {
  const task = schedule.addJob({ name, schedule: atSpec(Date.now() + 3_600_000), prompt: "Remind me." });
  const due = Date.now() - 3_600_000;
  schedule.updateJobs((jobs) => jobs.map((job) => (job.id === task.id ? { ...job, schedule: atSpec(due), next_run_at: new Date(due).toISOString() } : job)));
  await tickOnce(finishedRun);
  const spent = schedule.findJob(task.id);
  assert.deepEqual([spent.enabled, spent.next_run_at, spent.last_status], [false, null, "Finished"]);
  return spent;
}

test("a delayed cron start keeps the minimum gap until its next automatic run", async t => {
  const noon = new Date(2027, 0, 5, 12).getTime();
  t.mock.timers.enable({ apis: ["Date"], now: noon - 60_000 });
  const task = schedule.addJob({ name: "Catch-up", schedule: "*/5 * * * *", prompt: "Test." });
  const starts = [];
  const run = async () => { starts.push(Date.now()); return finishedRun(); };
  t.mock.timers.setTime(noon + 285_000);
  await tickOnce(run);
  const next = () => Date.parse(schedule.findJob(task.id).next_run_at);
  assert.equal(next(), noon + 600_000);
  t.mock.timers.tick(30_000);
  await tickOnce(run);
  assert.deepEqual(starts, [noon + 285_000]);
  schedule.queueJobRun(task.id);
  await tickOnce(run);
  assert.equal(next(), noon + 615_000, "Run now starts immediately and the next automatic start is spaced from it");
  t.mock.timers.setTime(next());
  await tickOnce(run);
  assert.deepEqual(starts, [noon + 285_000, noon + 315_000, noon + 615_000]);
});

test("the desktop preview matches editing a queued task and resuming an edited interval", async () => {
  const { previewTimes } = await import("../src/desktop/renderer/schedule-preview-view.js");
  const first = new Date(2027, 0, 5, 12).getTime();
  const now = first + 285_000;
  const task = schedule.addJob({ name: "Example", schedule: "every 1h", prompt: "Test." });
  const preview = spec => {
    const job = schedule.findJob(task.id);
    const item = { schedule: job.schedule, ...data.jobTimingView(job) };
    return previewTimes(spec, item, now).runs[0].iso;
  };
  schedule.queueJobRun(task.id, undefined, first);
  const queued = preview("every 2h");
  assert.equal(queued, new Date(first).toISOString());
  assert.equal(schedule.updateJob(task.id, { schedule: "every 2h" }, undefined, now).next_run_at, queued);
  schedule.setJobEnabled(task.id, false);
  schedule.updateJobs(jobs => jobs.map(job => ({ ...job, last_run_at: new Date(first).toISOString() })));
  const resumed = preview("every 3h");
  assert.equal(resumed, new Date(first + 3 * 3_600_000).toISOString());
  schedule.updateJob(task.id, { schedule: "every 3h" }, undefined, now);
  assert.equal(schedule.setJobEnabled(task.id, true, undefined, now).next_run_at, resumed);
});

test("editing an overdue schedule replaces the missed slot unless Run now was requested", async () => {
  const now = Date.now();
  const task = schedule.addJob({ name: "Reminder", schedule: "every 1h", prompt: "Remind me." });
  const bot = bots.createBot({ name: "Watcher", mission: "Watch.", schedule: "every 1h" });
  const overdue = new Date(now - 60_000).toISOString();
  schedule.updateJobs(jobs => jobs.map(job => ({ ...job, next_run_at: overdue, waiting_for_network: overdue })));
  const later = atSpec(now + 86_400_000);
  assert.equal(schedule.updateJob(task.id, { schedule: later }).next_run_at, slotOf(later));
  assert.equal(bots.updateBot(bot.id, { schedule: null }).next_run_at, null);
  const runs = [];
  await tickOnce(async job => { runs.push(job.id); return finishedRun(); });
  assert.deepEqual(runs, []);
});

test("editing a paused future one-off after an early run keeps it paused", async () => {
  const task = schedule.addJob({ name: "Reminder", schedule: atSpec(Date.now() + 86_400_000), prompt: "Remind me." });
  schedule.setJobEnabled(task.id, false);
  schedule.queueJobRun(task.id);
  await tickOnce(finishedRun);
  const changed = schedule.updateJob(task.id, { schedule: "every 1h" });
  assert.deepEqual([changed.enabled, changed.next_run_at], [false, null]);
});

test("editing a manually paused one-off after its deadline never enables the new schedule", async t => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const spec = atSpec(now + 3_600_000);
  const tasks = ["early", "legacy", "late"].map(name => schedule.addJob({ name, schedule: spec, prompt: "Test." }));
  for (const task of tasks) schedule.setJobEnabled(task.id, false);
  for (const task of tasks.slice(0, 2)) schedule.queueJobRun(task.id);
  await tickOnce(finishedRun);
  t.mock.timers.tick(7_200_000);
  schedule.queueJobRun(tasks[2].id);
  await tickOnce(finishedRun);
  schedule.updateJobs(jobs => jobs.map(job => {
    if (job.name === "legacy") delete job.disabled_reason;
    return job;
  }));
  for (const task of tasks) {
    const before = schedule.findJob(task.id);
    assert.equal(before.runs, 1);
    assert.equal(before.enabled, false);
    const edited = schedule.updateJob(task.id, { schedule: "every 2h" });
    assert.deepEqual([edited.enabled, edited.next_run_at], [false, null], task.name);
  }
  t.mock.timers.tick(7_200_000);
  const started = [];
  await tickOnce(async job => { started.push(job.id); return finishedRun(); });
  assert.deepEqual(started, []);
  assert.equal(schedule.setJobEnabled(tasks[0].id, true).disabled_reason, undefined);
});

test("a one-off task that already ran is back on once it is given a new time, from the Schedule page and from chat", async () => {
  const later = atSpec(Date.now() + 7 * 86_400_000);
  const task = await spentOneOff("Reminder");
  assert.equal(task.disabled_reason, "completed");
  await data.jobActionFromDesktop(task.id, "edit", { name: "Reminder", schedule: later, prompt: "Remind me." });
  let moved = schedule.findJob(task.id);
  assert.equal(moved.disabled_reason, undefined);
  assert.deepEqual([moved.enabled, moved.next_run_at], [true, slotOf(later)], "it waits for the new time");
  // Resume, clicked as well, leaves it there; so does pausing and resuming.
  assert.equal(schedule.setJobEnabled(task.id, true).next_run_at, slotOf(later));
  assert.equal(schedule.setJobEnabled(task.id, false).next_run_at, null);
  assert.equal(schedule.setJobEnabled(task.id, true).next_run_at, slotOf(later));
  // It runs at the new time, once.
  schedule.updateJobs((jobs) => jobs.map((job) => (job.id === task.id ? { ...job, next_run_at: new Date(Date.now() - 1000).toISOString() } : job)));
  const ran = [];
  await tickOnce(async (job) => { ran.push(job.id); return finishedRun(); });
  assert.deepEqual(ran, [task.id]);
  assert.deepEqual([schedule.findJob(task.id).enabled, schedule.findJob(task.id).runs], [false, 2]);
  // From chat, where nothing can turn a task on: the result says it is on.
  const other = await spentOneOff("Follow up");
  const result = schedule.updateScheduledTaskTool({ id: other.id, schedule: later });
  assert.deepEqual([result.action, result.enabled, result.next_run_at], ["task_updated", true, slotOf(later)]);
  // Any new schedule does, not only another one-off.
  const third = await spentOneOff("Now weekly");
  assert.equal(schedule.updateJob(third.id, { schedule: "0 9 * * 1" }).enabled, true);
});

test("running a completed one-off again does not turn completion into a manual pause", async () => {
  const { previewTimes } = await import("../src/desktop/renderer/schedule-preview-view.js");
  const later = atSpec(Date.now() + 7 * 86_400_000);
  const finished = await spentOneOff("Finished");
  schedule.queueJobRun(finished.id);
  await tickOnce(finishedRun);
  const spent = schedule.findJob(finished.id);
  assert.deepEqual([spent.enabled, spent.next_run_at, spent.disabled_reason], [false, null, "completed"]);
  assert.equal(schedule.updateJob(finished.id, { schedule: later }).next_run_at, slotOf(later));

  const queued = await spentOneOff("Queued");
  const waiting = schedule.queueJobRun(queued.id);
  const item = { schedule: waiting.schedule, ...data.jobTimingView(waiting) };
  assert.equal(previewTimes(item.schedule, item).runs.length, 1);
  assert.deepEqual(previewTimes(later, item).runs.map(run => run.iso), [waiting.next_run_at, slotOf(later)]);
  assert.equal(schedule.updateJob(queued.id, { schedule: later }).next_run_at, waiting.next_run_at);
  await tickOnce(finishedRun);
  assert.equal(schedule.findJob(queued.id).next_run_at, slotOf(later));
});

test("a paused task given a one-off time stays paused, and Resume then waits for that time", async () => {
  const later = atSpec(Date.now() + 7 * 86_400_000);
  // Never ran: paused by the user, so the edit leaves it paused.
  const fresh = schedule.addJob({ name: "Fresh", schedule: atSpec(Date.now() + 3_600_000), prompt: "Remind me." });
  schedule.setJobEnabled(fresh.id, false);
  assert.deepEqual([schedule.updateJob(fresh.id, { schedule: later }).enabled, schedule.findJob(fresh.id).next_run_at], [false, null]);
  assert.equal(schedule.setJobEnabled(fresh.id, true).next_run_at, slotOf(later));
  // A repeating task that has run and was paused: its last run belongs to the old schedule.
  const hourly = schedule.addJob({ name: "Hourly", schedule: "every 1h", prompt: "Check." });
  schedule.updateJobs((jobs) => jobs.map((job) => (job.id === hourly.id ? { ...job, next_run_at: new Date(Date.now() - 1000).toISOString() } : job)));
  await tickOnce(finishedRun);
  schedule.setJobEnabled(hourly.id, false);
  assert.deepEqual([schedule.updateJob(hourly.id, { schedule: later }).enabled, schedule.findJob(hourly.id).next_run_at], [false, null]);
  assert.equal(schedule.setJobEnabled(hourly.id, true).next_run_at, slotOf(later));
  // The same for a bot.
  const bot = bots.createBot({ name: "Watcher", mission: "Watch.", schedule: "every 1h" });
  schedule.updateJobs((jobs) => jobs.map((job) => (job.id === bot.id ? { ...job, next_run_at: new Date(Date.now() - 1000).toISOString() } : job)));
  await tickOnce(finishedRun);
  bots.updateBot(bot.id, { enabled: false });
  assert.deepEqual([bots.updateBot(bot.id, { schedule: later }).enabled, bots.findBot(bot.id).next_run_at], [false, null]);
  assert.equal(bots.updateBot(bot.id, { enabled: true }).next_run_at, slotOf(later));
  // A one-off whose time has passed has nothing to wait for. Resume
  // explains why and cannot silently turn it on without a slot.
  const spent = await spentOneOff("Done");
  assert.throws(() => schedule.setJobEnabled(spent.id, true), /time has passed/);
  assert.equal(schedule.findJob(spent.id).next_run_at, null);
  assert.equal(schedule.findJob(spent.id).enabled, false);
});

test("Resume explains a missed one-off and leaves it paused until the user chooses what to do", async (t) => {
  const once = atSpec(Date.now() + 3_600_000);
  const task = schedule.addJob({ name: "Missed", schedule: once, prompt: "Remind me." });
  const bot = bots.createBot({ name: "Watcher", mission: "Check.", schedule: once });
  schedule.setJobEnabled(task.id, false);
  bots.updateBot(bot.id, { enabled: false });
  const paused = schedule.readJobs();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 7_200_000 });
  await assert.rejects(data.jobActionFromDesktop(task.id, "resume"), /time has passed.*new time.*Run now/);
  await assert.rejects(botsData.botActionFromDesktop(bot.id, "resume"), /time has passed.*new time.*Run now/);
  assert.deepEqual(schedule.readJobs(), paused);
  await data.jobActionFromDesktop(task.id, "run");
  await tickOnce(finishedRun);
  assert.equal(schedule.findJob(task.id).runs, 1);
  assert.equal(schedule.findJob(task.id).enabled, false);
});

test("repeating Resume keeps an enabled task's queued run and overdue slot", () => {
  const task = schedule.addJob({ name: "Hourly", schedule: "every 1h", prompt: "Check." });
  assert.equal(schedule.setJobEnabled(task.id, true, undefined, Date.now() + 7_200_000).next_run_at, task.next_run_at);
  schedule.setJobEnabled(task.id, false);
  const queued = schedule.queueJobRun(task.id);
  const active = schedule.setJobEnabled(task.id, true);
  assert.equal(active.pause_after_run, undefined);
  assert.equal(active.next_run_at, queued.next_run_at);
  assert.ok(schedule.isRunNow(active));
});

test("/schedule manages the selected bot’s tasks without deleting the bot, its notebook or siblings", async () => {
  const { createHeadlessUI } = await import("../src/headless-ui.js");
  const ui = createHeadlessUI();
  const agent = createAgent(ui, { processHooks: false, loadCustomTools: async () => [], executeLlmCall: async () => final("unused") });
  await agent.start();
  try {
    const task = schedule.addJob({ name: "Weekly report", schedule: "0 17 * * 5", prompt: "Write the report." });
    schedule.setJobEnabled(task.id, false);
    await agent.submit(`/schedule run ${task.id}`);
    assert.equal(schedule.findJob(task.id).pause_after_run, true);
    assert.match(ui.transcript.at(-1).text, /Weekly report is queued.*runs this once and stays paused/);
    const bot = bots.createBot({ name: "Inbox", mission: "Sort my inbox." });
    bots.writeNotebook(bot.id, "- Newsletters go to Later.");
    bots.recordChatExchange(bot.id, { user: "Skip receipts.", reply: "Will do." });
    const create = name => schedule.addJob({ name, botId: bot.id, schedule: "0 8 * * *", prompt: "Check my inbox." });
    const morning = create("Morning mail");
    const later = create("Flagged mail");
    await agent.submit(`/schedule remove ${bot.id}`);
    assert.match(ui.transcript.at(-1).text, /already runs on demand/);
    bots.updateBot(bot.id, { schedule: "0 12 * * *" });
    await agent.submit("/schedule list");
    assert.match(ui.transcript.at(-1).text, /Weekly report/);
    assert.match(ui.transcript.at(-1).text, /Morning mail/);
    ui.openSchedule = () => {};
    await agent.submit("/schedule list");
    assert.match(ui.transcript.at(-1).text, /Weekly report/);
    assert.doesNotMatch(ui.transcript.at(-1).text, /Morning mail/);
    agent.featureAction("bindBotChat", bot.id);
    await agent.submit("/schedule list");
    assert.match(ui.transcript.at(-1).text, /Morning mail/);
    assert.doesNotMatch(ui.transcript.at(-1).text, /Weekly report/);
    for (const action of ["run", "pause", "resume", "remove"]) {
      await agent.submit(`/schedule ${action} ${task.id}`);
      assert.match(ui.transcript.at(-1).text, /No such task here/);
    }
    assert.equal(schedule.findJob(task.id).pause_after_run, true);
    await agent.submit(`/schedule remove ${bot.id}`);
    assert.match(ui.transcript.at(-1).text, /Removed the schedule for Inbox/);
    assert.equal(schedule.findJob(bot.id).schedule, null);
    assert.equal(schedule.findJob(morning.id).ownerBotId, bot.id);
    await agent.submit(`/schedule remove ${morning.id}`);
    assert.equal(schedule.findJob(morning.id), null);
    assert.equal(schedule.findJob(later.id).ownerBotId, bot.id);
    assert.equal(bots.readNotebook(bot.id), "- Newsletters go to Later.");
    assert.equal(bots.pendingChat(bot.id).length, 1);
  } finally { await agent.quit(); }
});

// --- Runs that end without reporting ---------------------------------------------

const readRecord = (id) => readFileSync(join(SCHEDULE_RUNS_DIR, id, runRecords(id).at(-1)), "utf8");

function queuedBot(name = "Supplier portal") {
  const bot = bots.createBot({ name, mission: "List new orders." });
  bots.queueBotRun(bot.id, Date.now() - 1_000);
  return bot;
}

test("a bot run that times out is recorded by the scheduler, reaches the bot's chat and sends a notification", async () => {
  const bot = queuedBot();
  const notifications = [];
  const events = await tickOnce(async () => ({ outcome: "Timed out", error: "Job process exited with code null." }),
    { notify: async (args) => { notifications.push(args); } });
  assert.equal(bots.findBot(bot.id).last_status, "Timed out");
  assert.equal(runRecords(bot.id).length, 1);
  const record = readRecord(bot.id);
  assert.match(record, /^- Outcome: Timed out$/m);
  assert.match(record, /^- Session: not saved$/m);
  assert.match(record, /\n## Errors\n\n- Job process exited with code null\.\n/);
  // The chat with the bot is owed this run like any other, chat open or not.
  // 37 minutes: the default 30-minute REQUEST_DEADLINE_MS, its 5-minute grace and 2 to report.
  const owed = bots.unreportedRuns(bot.id).runs;
  assert.equal(owed.length, 1);
  assert.equal(owed[0].outcome, "Timed out");
  assert.match(owed[0].report, /^Orion stopped this run after 37 minutes, the limit for an unattended run, before it reported\. Check what it changed/);
  assert.equal(owed[0].started, bots.findBot(bot.id).last_run_at, "the record is the one of the run the scheduler started");
  assert.match(bots.runReportPost(owed[0]).text, /^\*\*Unattended run: Timed out\*\* · .*\n\nOrion stopped this run/);
  assert.deepEqual(notifications.map((sent) => sent.title), ["Orion · Supplier portal"]);
  assert.match(notifications[0].message, /^Timed out\. Orion stopped this run after 37 minutes/);
  // The app is told the run has a record, so it does not report it a second way.
  const finished = events.find((event) => event.type === "finished");
  assert.equal(finished.result.outcome, "Timed out");
  assert.ok(existsSync(finished.result.runRecord));
});

test("a run that crashes or cannot start is recorded too, for scheduled tasks as for bots", async () => {
  const task = schedule.addJob({ name: "Price check", schedule: "every 1h", prompt: "Check the price." });
  schedule.queueJobRun(task.id, undefined, Date.now() - 1_000);
  const notifications = [];
  const notify = async (args) => { notifications.push(args); };
  await tickOnce(async () => ({ outcome: "Crashed", error: "Job process exited with code 1." }), { notify });
  assert.match(data.scheduleView().jobs.find((job) => job.id === task.id).lastReport, /^The run's process ended unexpectedly before it reported\./);
  assert.match(notifications[0].message, /^Crashed\. The run's process ended unexpectedly/);
  const bot = queuedBot("Starter");
  await tickOnce(async (job) => { if (job.id === bot.id) throw new Error("spawn node ENOENT"); return finishedRun(); }, { notify });
  assert.equal(bots.recentRuns(bot.id)[0].outcome, "Failed to start");
  assert.equal(bots.recentRuns(bot.id)[0].report, "The run could not be started: spawn node ENOENT");
  assert.equal(notifications.at(-1).title, "Orion · Starter");
  // A failing notification does not undo the record or stop the scheduler.
  const quiet = queuedBot("Quiet");
  await tickOnce(async () => ({ outcome: "Crashed" }), { notify: async () => { throw new Error("no notification service"); } });
  assert.equal(bots.recentRuns(quiet.id)[0].outcome, "Crashed");
  assert.equal(bots.findBot(quiet.id).last_status, "Crashed");
});

test("a run that reported itself is not recorded or announced a second time", async () => {
  const bot = queuedBot();
  const notifications = [];
  const notify = async (args) => { notifications.push(args); };
  await tickOnce(finishedRun, { notify });
  assert.deepEqual(runRecords(bot.id), []);
  // The run wrote its record and sent its notification, then its process died before its result arrived.
  bots.queueBotRun(bot.id, Date.now() - 1_000);
  const events = await tickOnce(async (job) => {
    const started = new Date().toISOString();
    mkdirSync(join(SCHEDULE_RUNS_DIR, job.id), { recursive: true });
    writeFileSync(join(SCHEDULE_RUNS_DIR, job.id, `${started.replace(/[:.]/g, "-")}.md`),
      `# Bot\n\n- Started: ${started}\n- Outcome: Finished\n- Session: s1\n\n## Report\n\nTwo new orders.\n`);
    return { outcome: "Crashed", error: "Job process exited with code 1." };
  }, { notify });
  assert.equal(runRecords(bot.id).length, 1);
  assert.equal(bots.recentRuns(bot.id)[0].report, "Two new orders.");
  assert.deepEqual(notifications, []);
  assert.ok(events.find((event) => event.type === "finished").result.runRecord.endsWith(runRecords(bot.id)[0]));
});

test("a run killed at the time limit is recorded and announced (a real job process)", async () => {
  const bot = queuedBot("Hangs");
  const notifications = [];
  // The process is stopped long before it could load the agent, so no model is involved.
  await tickOnce((job, options) => spawnJobProcess(job, { ...options, timeoutMs: 1 }), { notify: async (args) => { notifications.push(args); } });
  const after = bots.findBot(bot.id);
  assert.equal(after.last_status, "Timed out");
  assert.equal(after.child_pid, undefined);
  assert.equal(bots.unreportedRuns(bot.id).runs[0].outcome, "Timed out");
  assert.equal(notifications.length, 1);
});

test("a run cut off when its scheduler died is recorded and announced by the scheduler that takes over", async () => {
  const bot = bots.createBot({ name: "Night shift", mission: "Check the queue.", schedule: "every 1h" });
  const started = "2026-11-25T03:00:00.000Z";
  schedule.updateJobs((jobs) => jobs.map((job) => (job.id === bot.id ? { ...job, last_status: "running", last_run_at: started } : job)));
  writeFileSync(join(CONFIG_DIR, "scheduler.lock"), JSON.stringify({ pid: 2147483647, owner: "dead-owner", started: "2000-01-01T00:00:00.000Z" }));
  const notifications = [];
  const ran = [];
  const events = await tickOnce(async (job) => { ran.push(job.id); return finishedRun(); }, { notify: async (args) => { notifications.push(args); } });
  assert.deepEqual(ran, [], "the interrupted run is not replayed");
  assert.equal(bots.findBot(bot.id).last_status, "Interrupted");
  const owed = bots.unreportedRuns(bot.id).runs;
  assert.deepEqual(owed.map((run) => [run.started, run.outcome]), [[started, "Interrupted"]]);
  assert.match(owed[0].report, /^Orion's scheduler stopped while this task was running\. It was not retried/);
  assert.deepEqual(notifications.map((sent) => sent.title), ["Orion · Night shift"]);
  assert.match(notifications[0].message, /^Interrupted\. Orion's scheduler stopped/);
  assert.deepEqual(events.map((event) => [event.type, event.job.id, event.result.outcome]), [["finished", bot.id, "Interrupted"]]);
  // Reported once: the next check has nothing left to say.
  await tickOnce(finishedRun, { notify: async (args) => { notifications.push(args); } });
  assert.equal(notifications.length, 1);
  assert.equal(runRecords(bot.id).length, 1);
});

// --- Removing a task or bot while it runs ------------------------------------------

// Stands in for a job's process: a real process that does nothing until it is
// stopped, recorded with the scheduler the way spawnJobProcess records its child.
function idleJobProcess(started) {
  return (job, { onSpawn }) => new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: process.platform !== "win32" });
    child.once("spawn", () => { onSpawn(child.pid); started(child); });
    child.once("close", (code) => resolve({ outcome: "Crashed", error: `Job process exited with code ${code}.` }));
  });
}

// Starts one scheduler check whose job process idles; resolves once that process runs.
async function startIdleRun(notifications, events) {
  let running;
  const spawned = new Promise((resolve) => { running = resolve; });
  const scheduler = startScheduler({ intervalMs: 60_000, runJob: idleJobProcess(running), onEvent: (event) => events.push(event),
    notify: async (args) => { notifications.push(args); } });
  const tick = scheduler.tick();
  const child = await spawned;
  return { scheduler, tick, child };
}

test("deleting a bot while its run is in progress stops the run, which leaves no record and sends no notification", async () => {
  const bot = queuedBot("Wrong turn");
  const notifications = [], events = [];
  const { scheduler, tick, child } = await startIdleRun(notifications, events);
  try {
    assert.equal(bots.findBot(bot.id).last_status, "running");
    assert.equal(bots.findBot(bot.id).child_pid, child.pid);
    const closed = new Promise((resolve) => child.once("close", resolve));
    bots.deleteBot(bot.id);
    await closed;
    await tick;
  } finally { scheduler.stop(); child.kill("SIGKILL"); }
  assert.equal(schedule.findJob(bot.id), null);
  assert.equal(existsSync(join(SCHEDULE_RUNS_DIR, bot.id)), false, "the run did not bring the bot's records back");
  assert.deepEqual(notifications, []);
  const finished = events.find((event) => event.type === "finished");
  assert.equal(finished.removed, true);
  assert.equal(finished.result.outcome, "Removed");
  assert.deepEqual(schedule.readJobs(), [], "nothing put the job back");
});

test("removing a scheduled task while it runs stops it too, from the Schedule page and from cancel_scheduled_task", async () => {
  for (const remove of [(id) => data.jobActionFromDesktop(id, "remove"), (id) => botsFeature.handlers.cancel_scheduled_task({ id })]) {
    const task = schedule.addJob({ name: "Long task", schedule: "every 1h", prompt: "Work." });
    schedule.queueJobRun(task.id, undefined, Date.now() - 1_000);
    const notifications = [], events = [];
    const { scheduler, tick, child } = await startIdleRun(notifications, events);
    try {
      const closed = new Promise((resolve) => child.once("close", resolve));
      await remove(task.id);
      await closed;
      await tick;
    } finally { scheduler.stop(); child.kill("SIGKILL"); }
    assert.equal(schedule.findJob(task.id), null);
    assert.deepEqual(runRecords(task.id), []);
    assert.deepEqual(notifications, []);
    assert.equal(events.find((event) => event.type === "finished").removed, true);
  }
});

// #676: only deleting a bot removed its run records. A removed task left up
// to 50 reports on disk that no page lists any more.
test("removing a scheduled task removes its run records, from the Schedule page and from cancel_scheduled_task", async () => {
  const folder = (id) => join(SCHEDULE_RUNS_DIR, id);
  const taskWithRun = (name) => {
    const task = schedule.addJob({ name, schedule: "every 1h", prompt: "Check." });
    const time = new Date().toISOString();
    runRecordStore.writeRunRecord(task, { started: time, finished: time, outcome: "Finished", reply: "The whole report.", errors: [], sessionId: null });
    assert.equal(runRecords(task.id).length, 1);
    return task;
  };
  const kept = taskWithRun("Kept");
  const fromPage = taskWithRun("From the page");
  await data.jobActionFromDesktop(fromPage.id, "seen");
  await data.jobActionFromDesktop(fromPage.id, "remove");
  assert.equal(existsSync(folder(fromPage.id)), false);
  const fromChat = taskWithRun("From chat");
  assert.equal(botsFeature.handlers.cancel_scheduled_task({ id: fromChat.id }, {}).action, "task_cancelled");
  assert.equal(existsSync(folder(fromChat.id)), false);
  // A bot's go the same way.
  const bot = bots.createBot({ name: "Bot", mission: "Do it." });
  runRecordStore.writeRunRecord(bot, { started: "2026-11-27T08:00:00.000Z", finished: "2026-11-27T08:01:00.000Z", outcome: "Finished", reply: "Done.", errors: [], sessionId: null });
  bots.deleteBot(bot.id);
  assert.equal(existsSync(folder(bot.id)), false);
  assert.equal(runRecords(kept.id).length, 1, "another task's records are not touched");
  // Only a job id names a folder of records: nothing else is ever deleted.
  for (const id of ["", ".", "..", `../${kept.id}`, `${kept.id}/..`, null]) runRecordStore.removeRunRecords(id);
  assert.equal(runRecords(kept.id).length, 1);
  assert.equal(existsSync(CONFIG_DIR), true);
});

test("only a live scheduler's record of a run's process is acted on", async () => {
  const kills = [];
  const kill = async (pid) => { kills.push(pid); return true; };
  const running = { id: "aaaaaaaa", last_status: "running", child_pid: process.pid, child_started: Date.now() };
  // No scheduler holds the lock: the recorded process id is not trusted.
  assert.equal(stopJobRun(running, { kill }), false);
  // A dead scheduler's lock: the same.
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(join(CONFIG_DIR, "scheduler.lock"), JSON.stringify({ pid: 2147483647, owner: "dead-owner", started: new Date().toISOString() }));
  assert.equal(stopJobRun(running, { kill }), false);
  rmSync(join(CONFIG_DIR, "scheduler.lock"));
  const scheduler = startScheduler({ intervalMs: 60_000, runJob: finishedRun });
  try {
    await scheduler.tick();
    assert.equal(stopJobRun({ ...running, last_status: "Finished" }, { kill }), false, "not running");
    assert.equal(stopJobRun({ ...running, child_pid: undefined }, { kill }), false, "no process recorded yet");
    assert.equal(stopJobRun({ ...running, child_pid: 2147483646 }, { kill }), false, "the process is gone");
    assert.deepEqual(kills, []);
    assert.equal(stopJobRun(running, { kill }), true);
    assert.deepEqual(kills, [process.pid]);
  } finally { scheduler.stop(); }
});

test("a run whose job was removed meanwhile leaves no record and sends no notification", async () => {
  const bot = bots.createBot({ name: "Deleted mid-run", mission: "Send the summary." });
  const notifications = [];
  // The process could not be stopped (or was not recorded yet): the run reaches its end with the bot gone.
  const result = await runScripted(bot.id, async () => { bots.deleteBot(bot.id); return final("Summary sent."); }, notifications);
  assert.equal(result.outcome, "Removed");
  assert.equal(result.runRecord, undefined);
  assert.equal(existsSync(join(SCHEDULE_RUNS_DIR, bot.id)), false);
  assert.deepEqual(notifications, []);
  // A job that is missing when its process starts was never run at all.
  assert.equal((await runScripted(bot.id, async () => final("unused"), notifications)).outcome, "Missing");
  assert.deepEqual(notifications, []);
});

// --- Posts placed in a conversation (run reports in a bot's chat) --------------------

async function chatAgent(dependencies = {}) {
  const { createHeadlessUI } = await import("../src/headless-ui.js");
  const ui = createHeadlessUI();
  const agent = createAgent(ui, { processHooks: false, loadCustomTools: async () => [], executeLlmCall: async () => final("Noted."), ...dependencies });
  await agent.start();
  return { agent, ui };
}

const report = (number) => ({ label: "RUN REPORT", note: `Your unattended run ${number} ended: Finished.`, text: `Report ${number}.` });
const shown = (ui) => ui.transcript.filter((entry) => entry.role === "RUN REPORT").map((entry) => entry.text);

test("a post that could not be saved is not placed: postMessage says so and the conversation is unchanged", async () => {
  let failing = true;
  const saves = [];
  const { agent, ui } = await chatAgent({ saveRecovery: (state, ...rest) => {
    if (failing) throw new Error("fixture: the disk is full");
    saves.push(state.messages.length);
    return sessions.saveRecovery(state, ...rest);
  } });
  try {
    assert.equal(agent.postMessage({ ...report(1), id: "failed" }), false);
    assert.equal(agent.lastPostId, null);
    assert.deepEqual(agent.conversation, []);
    assert.deepEqual(shown(ui), [], "a report that is not in the conversation is not shown as if it were");
    assert.ok(ui.transcript.some((entry) => entry.role === "RECOVERY ERROR" && /the disk is full/.test(entry.text)));
    // The caller still owes the report and tries again: once saving works, it is placed.
    failing = false;
    assert.equal(agent.postMessage(report(1)), true);
    assert.deepEqual(agent.conversation.map((message) => message.role), ["user", "assistant"]);
    assert.deepEqual(shown(ui), ["Report 1."]);
    assert.deepEqual(saves, [2]);
    assert.equal(sessions.loadSession(agent.recoveryId).messages[1].content, "Report 1.");
  } finally { await agent.quit(); }
});

for (const recovery of [0, 1]) {
  test(`a report id stays with its conversation across a resume with legacy RECOVERY_ENABLED=${recovery}`, async () => {
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(CONFIG_PATH, `RECOVERY_ENABLED=${recovery}\n`);
    const id = "1234abcd:2026-04-05T08:00:00.000Z";
    const { agent } = await chatAgent();
    try {
      assert.throws(() => agent.postMessage({ ...report(1), id: "x".repeat(129) }), /post id/i);
      assert.equal(agent.postMessage({ ...report(1), id }), true);
      assert.equal(agent.postMessage(report(2)), true, "an unrecorded run does not replace the last id");
      const saved = agent.reopenSessionId;
      assert.equal(sessions.loadSession(saved).lastPostId, id);
      assert.ok(!JSON.stringify(agent.conversation).includes(id));
      await agent.submit("/new");
      assert.equal(agent.lastPostId, null);
      await agent.submit(`/resume ${saved}`);
      assert.equal(agent.lastPostId, id);
      assert.equal(sessions.loadSession(agent.reopenSessionId).lastPostId, id);
      assert.equal(sessions.serializeSession({ ...agent.sessionSnapshot(), lastPostId: {} }).lastPostId, undefined);
    } finally { await agent.quit(); }
  });
}

test("a report is delivered only once persisted even with legacy recovery opt-out", async (t) => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, "RECOVERY_ENABLED=0\n");
  const { agent, ui } = await chatAgent();
  const write = fs.writeFileSync;
  let failing = false;
  const mock = t.mock.method(fs, "writeFileSync", (path, ...args) => {
    if (failing && Number.isInteger(path)) throw new Error("fixture: the disk is full");
    return write(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(agent.postMessage(report(1)), true);
    const first = agent.reopenSessionId;
    assert.equal(first, agent.recoveryId);
    assert.equal(sessions.loadSession(first).messages.at(-1).content, "Report 1.");
    failing = true;
    assert.equal(agent.postMessage(report(2)), false);
    assert.equal(agent.reopenSessionId, first);
    assert.deepEqual(shown(ui), ["Report 1."]);
    failing = false;
    assert.equal(agent.postMessage(report(2)), true);
    const latest = agent.reopenSessionId;
    assert.deepEqual(sessions.loadSession(latest).messages, agent.conversation);
    assert.equal(agent.persistConversation({ unsavedOnly: true }), latest);
    assert.deepEqual(shown(ui), ["Report 1.", "Report 2."]);
    assert.equal(sessions.sessionExists(agent.recoveryId), true);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); await agent.quit(); }
});

test("editing legacy recovery settings preserves the latest report for reopening", async () => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  const recovery = enabled => writeFileSync(CONFIG_PATH, "RECOVERY_ENABLED=" + Number(enabled) + "\n");
  recovery(true);
  const { agent } = await chatAgent();
  try {
    await agent.submit("Watch this task");
    await agent.submit("/save");
    assert.equal(agent.postMessage(report(1)), true);
    recovery(false);
    assert.equal(agent.reopenSessionId, agent.recoveryId);
    assert.equal(sessions.loadSession(agent.reopenSessionId).messages.at(-1).content, "Report 1.");
    assert.equal(agent.postMessage(report(2)), true);
    const latest = agent.reopenSessionId;
    assert.equal(latest, agent.recoveryId);
    recovery(true);
    assert.equal(agent.reopenSessionId, latest);
    assert.equal(sessions.loadSession(agent.reopenSessionId).messages.at(-1).content, "Report 2.");
    await agent.submit("Thanks for the reports");
    assert.equal(agent.reopenSessionId, agent.recoveryId);
    assert.deepEqual(sessions.loadSession(agent.reopenSessionId).messages, agent.conversation);
  } finally { await agent.quit(); }
});

test("the very first report always creates a checkpoint", async () => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, "RECOVERY_ENABLED=0\n");
  const { agent } = await chatAgent();
  try {
    assert.equal(agent.postMessage(report(1)), true);
    const first = agent.reopenSessionId;
    writeFileSync(CONFIG_PATH, "RECOVERY_ENABLED=1\n");
    assert.equal(agent.reopenSessionId, first);
    assert.equal(sessions.sessionExists(agent.recoveryId), true);
  } finally { await agent.quit(); }
});

test("a chat that is only read keeps its newest unanswered reports instead of growing until it cannot be saved", async () => {
  const { MAX_UNANSWERED_POSTS } = await import("../src/agent/host-posts.js");
  const { agent } = await chatAgent();
  try {
    // A report the user replied to belongs to that exchange and is never dropped.
    assert.equal(agent.postMessage(report(0)), true);
    await agent.submit("Thanks, keep going.");
    const conversation = agent.conversation;
    const answered = conversation.length;
    assert.equal(answered, 4);
    const total = MAX_UNANSWERED_POSTS + 15;
    for (let number = 1; number <= total; number++) assert.equal(agent.postMessage(report(number)), true);
    assert.equal(agent.conversation, conversation, "the conversation is still the same array");
    assert.equal(conversation.length, answered + 2 * MAX_UNANSWERED_POSTS);
    assert.equal(conversation[1].content, "Report 0.");
    assert.equal(conversation[2].content, "Thanks, keep going.");
    const kept = conversation.slice(answered).filter((message) => message.role === "assistant").map((message) => message.content);
    assert.equal(kept[0], `Report ${total - MAX_UNANSWERED_POSTS + 1}.`);
    assert.equal(kept.at(-1), `Report ${total}.`);
    // Each kept report still follows the note that says what it is, and roles alternate.
    assert.deepEqual(conversation.map((message) => message.role), Array.from({ length: conversation.length }, (_, index) => (index % 2 ? "assistant" : "user")));
    assert.match(conversation.at(-2).content, new RegExp(`MESSAGE PLACED BY ORION, SHOWN AS: RUN REPORT\\nYour unattended run ${total} ended`));
    // What is saved is what the conversation holds.
    assert.equal(sessions.loadSession(agent.recoveryId).messages.length, conversation.length);
  } finally { await agent.quit(); }
});

// --- Undo on a notebook notice ---------------------------------------------------------

// A bot's chat in which the user said something, reviewed into the notebook
// with `reply` as the reviewing model's answer. Resolves the notice the chat shows.
async function reviewedChat(bot, reply) {
  const state = botsFeature.createState();
  botsFeature.actions.bindBotChat(state, bot.id);
  const notices = [];
  botsFeature.onRequestFinished({ kind: "turn", outcome: "Finished", headless: false,
    info: { userText: "Skip newsletters from Acme.", finalText: "Understood.", toolLog: [] },
    callModel: async () => ({ text: reply }), notify: (notice) => notices.push(notice), activity: () => {} }, { state });
  const result = await state.reviewer.flush();
  state.reviewer.close();
  assert.equal(result.status, "updated");
  return notices[0];
}

// Undo on a notice, as the renderer sends it: the bot's id and the notice's version.
const undoNotice = (notice) => botsData.botActionFromDesktop(notice.name, "restore-notebook", notice.version);

// Complete another writer's change just as this save goes to take the lock.
function beforeNotebookLock(t, id, change) {
  const lock = join(BOTS_DIR, `${id}.md.lock`);
  const write = fs.writeFileSync;
  let pending = true;
  const mock = t.mock.method(fs, "writeFileSync", (path, ...args) => {
    if (pending && path === lock) { pending = false; change(); }
    return write(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
}

test("the first desktop edit after a crash reclaims an abandoned notebook Undo lock without a retry", async () => {
  const { id } = bots.createBot({ name: "After a crash", mission: "Sort mail." });
  bots.writeNotebook(id, "Original");
  const lock = join(BOTS_DIR, `${id}.previous.md.lock`);
  writeFileSync(lock, "{");
  const stale = new Date(Date.now() - 120_000);
  utimesSync(lock, stale, stale);
  assert.equal((await bots.writeNotebookAsync(id, "Next")).changed, true);
  assert.equal(existsSync(lock), false);
  assert.equal(bots.restorePreviousNotebook(id), "Original");
});

test("a run that finishes while the editor is saving wins until its changes have been reviewed", async (t) => {
  const { id } = bots.createBot({ name: "Shared", mission: "Sort mail." });
  const latest = () => botsData.botsView().bots.find(bot => bot.id === id);
  const save = (text, revision) => botsData.botActionFromDesktop(id, "notebook", { text, revision });
  const restore = revision => botsData.botActionFromDesktop(id, "restore-notebook-version", { version: 1, revision });
  assert.equal(latest().notebookRevision, 0);
  await save("Original", 0);
  const seen = latest().notebookRevision;
  beforeNotebookLock(t, id, () => bots.writeNotebook(id, "Run finished", { by: "run" }));
  await assert.rejects(save("My draft", seen), /notebook has changed/);
  await assert.rejects(restore(seen), /notebook has changed/);
  await assert.rejects(botsData.botActionFromDesktop(id, "restore-notebook", seen), /notebook has changed/);
  for (const invalid of [null, "0", -1, 1.5, undefined]) {
    await assert.rejects(save("Bad edit", invalid), /Invalid notebook revision/);
    await assert.rejects(restore(invalid), /Invalid notebook revision/);
  }
  assert.equal(latest().notebook, "Run finished");
  await save("Run finished and my draft", latest().notebookRevision);
  assert.equal(latest().notebook, "Run finished and my draft");
  assert.equal(bots.restorePreviousNotebook(id), "Run finished");
  await restore(latest().notebookRevision);
  assert.equal(latest().notebook, "Original");
});

test("Undo rechecks the notice after waiting for the notebook lock", async (t) => {
  const { id } = bots.createBot({ name: "Shared", mission: "Sort mail." });
  bots.writeNotebook(id, "Original");
  bots.writeNotebook(id, "From review");
  const expect = bots.notebookVersion(id);
  beforeNotebookLock(t, id, () => bots.writeNotebook(id, "From user"));
  await assert.rejects(bots.restorePreviousNotebookAsync(id, { expect }), /has changed since then/);
  assert.equal(bots.readNotebook(id), "From user");
  assert.equal(bots.restorePreviousNotebook(id), "From review");
});

test("a notebook save keeps the text it actually replaced for Undo", async (t) => {
  const { id } = bots.createBot({ name: "Shared", mission: "Sort mail." });
  bots.writeNotebook(id, "Original");
  beforeNotebookLock(t, id, () => bots.writeNotebook(id, "From run"));
  await bots.writeNotebookAsync(id, "From user");
  assert.equal(bots.readNotebook(id), "From user");
  assert.equal(bots.restorePreviousNotebook(id), "From run");
  assert.deepEqual(bots.notebookHistory(id).map((entry) => entry.version), [4, 3, 2, 1]);
});

test("a scheduled run rechecks for new notebook text under the lock", (t) => {
  const bot = bots.createBot({ name: "Shared", mission: "Sort mail." });
  bots.setActiveBotRun(bot.id);
  bots.botRunPrompt(bot);
  beforeNotebookLock(t, bot.id, () => bots.writeNotebook(bot.id, "From user"));
  assert.deepEqual(bots.writeRunNotebook(bot.id, "From run"), { changed: false, conflict: "From user" });
  assert.equal(bots.readNotebook(bot.id), "From user");
  assert.equal(bots.writeRunNotebook(bot.id, "From user and run").changed, true);
});

test("a chat review keeps the queued exchange if another writer wins the notebook lock", async (t) => {
  const { id } = bots.createBot({ name: "Shared", mission: "Sort mail." });
  bots.recordChatExchange(id, { user: "Skip newsletters", reply: "Yes" });
  beforeNotebookLock(t, id, () => bots.writeNotebook(id, "From user"));
  const callModel = async () => ({ text: "SUMMARY: Changed\nNOTEBOOK:\nFrom review" });
  assert.equal((await reviewBotChat(id, { callModel })).status, "conflict");
  assert.equal(bots.readNotebook(id), "From user");
  assert.equal(bots.pendingChat(id).length, 1);
});

test("a notebook save does not recreate a bot removed while waiting for the lock", async (t) => {
  const { id } = bots.createBot({ name: "Shared", mission: "Sort mail." });
  beforeNotebookLock(t, id, () => bots.deleteBot(id));
  await assert.rejects(bots.writeNotebookAsync(id, "Late edit"), /bot/i);
  assert.ok(!readdirSync(BOTS_DIR).some((name) => name.startsWith(id)));
});

test("Undo on a notebook notice is refused once the notebook is no longer the one the notice produced", async () => {
  const bot = bots.createBot({ name: "Inbox triage", mission: "Sort my inbox." });
  bots.writeNotebook(bot.id, "N0: flag client mail.");
  const notice = await reviewedChat(bot, "SUMMARY: Skip Acme newsletters.\nNOTEBOOK:\nN1: flag client mail, skip Acme newsletters.");
  assert.equal(notice.version, bots.notebookVersion(bot.id));
  // A later run rewrites the notebook.
  bots.writeNotebook(bot.id, "N2: flag client mail, skip Acme newsletters, last handled 14:05.");
  assert.notEqual(bots.notebookVersion(bot.id), notice.version);
  await assert.rejects(() => undoNotice(notice), /The notebook has changed since then/);
  assert.equal(bots.readNotebook(bot.id), "N2: flag client mail, skip Acme newsletters, last handled 14:05.", "the old change was not put back in");
  // Undo last change on the bot's page still undoes the last change, whatever it was.
  assert.equal((await botsData.botActionFromDesktop(bot.id, "restore-notebook")).bots[0].notebook, "N1: flag client mail, skip Acme newsletters.");
  // The same text written again, at another time, is a different change: the old notice does not undo it.
  // (The time is set here because two writes a few milliseconds apart can carry the same file time.)
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(BOTS_DIR, `${bot.id}.md`), later, later);
  await assert.rejects(() => undoNotice(notice), /The notebook has changed since then/);
  await assert.rejects(() => botsData.botActionFromDesktop(bot.id, "restore-notebook", "latest"), /Invalid notebook version/);
  await assert.rejects(() => botsData.botActionFromDesktop(bot.id, "restore-notebook", 1.5), /Invalid notebook version/);
});

test("Undo on a notebook notice puts back what it replaced, also when that was an empty notebook", async () => {
  const bot = bots.createBot({ name: "Inbox triage", mission: "Sort my inbox." });
  assert.equal(botsData.botsView().bots[0].notebookHasPrevious, false);
  assert.throws(() => bots.restorePreviousNotebook(bot.id), /no earlier notebook version/);
  // The bot's first lesson: there was no notebook before it.
  const first = await reviewedChat(bot, "SUMMARY: Skip Acme newsletters.\nNOTEBOOK:\n- Skip Acme newsletters.");
  assert.equal(bots.readNotebook(bot.id), "- Skip Acme newsletters.");
  assert.equal(botsData.botsView().bots[0].notebookHasPrevious, true, "the bot page offers undo for the first entry too");
  assert.equal((await undoNotice(first)).bots[0].notebook, "");
  assert.equal(bots.notebookVersion(bot.id), 0);
  // The undo can be undone from the bot's page.
  assert.equal(bots.notebookInfo(bot.id).hasPrevious, true);
  assert.equal(bots.restorePreviousNotebook(bot.id), "- Skip Acme newsletters.");
  // A later lesson, undone while it is still the current notebook.
  const second = await reviewedChat(bot, "SUMMARY: Flag client mail.\nNOTEBOOK:\n- Skip Acme newsletters.\n- Flag client mail.");
  assert.equal((await undoNotice(second)).bots[0].notebook, "- Skip Acme newsletters.");
  await assert.rejects(() => undoNotice(second), /The notebook has changed since then/, "an undone notice cannot be undone a second time");
});
