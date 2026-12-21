// Scheduled tasks and bots, from the user's side: running while Orion is
// closed (#227), changing a task in place, its run history and turning it
// into a bot (#228), what a run's notification says and where the welcome
// brief leads (#230), and a bot's notebook history (#232).
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { botRoster, welcomeSchedule } from "../src/desktop/renderer/bots-view.js";
import { mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { agentFixture, removeTree } from "./helpers/fixture-home.js";

const { root: fixture, home } = agentFixture("bots-scheduling");

const { CONFIG_DIR, SCHEDULE_RUNS_DIR, BOTS_DIR } = await import("../src/constants.js");
const schedule = await import("../src/schedule.js");
const bots = await import("../src/bots.js");
const scheduler = await import("../src/scheduler.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
const data = await import("../src/desktop/data.js");
const botsData = await import("../src/desktop/bots-data.js");
const { default: botsFeature } = await import("../src/features/bots.js");
const daemon = await import("../src/scheduler-daemon.js");
const autostart = await import("../src/desktop/autostart.js");
const view = await import("../src/desktop/renderer/schedule-view.js");
const botsView = await import("../src/desktop/renderer/bots-view.js");


beforeEach(() => {
  removeTree(CONFIG_DIR);
  bots.setActiveBotRun(null);
});

const call = (name, args) => finishReply({ role: "assistant", content: null,
  tool_calls: [{ id: `call-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");

function runScripted(id, api, notifications = []) {
  return scheduler.runJobHere(id, {
    createAgent: (ui, deps) => createAgent(ui, { ...deps, executeLlmCall: api, loadCustomTools: async () => [] }),
    notify: async (args) => { notifications.push(args); },
  });
}

function writeRun(id, started, outcome = "Finished", report = "Done.") {
  const directory = join(SCHEDULE_RUNS_DIR, id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${started.replace(/[:.]/g, "-")}.md`),
    `# Job\n\n- Started: ${started}\n- Finished: ${started}\n- Outcome: ${outcome}\n- Session: s-${started.slice(11, 13)}\n- Report length: ${report.length}\n\n## Report\n\n${report}\n`);
}

// --- #232: notebook history -------------------------------------------------------

test("after five runs the notebook as it was before run 2 can be viewed and restored, and each run says what it changed", async () => {
  const bot = bots.createBot({ name: "Inbox", mission: "Triage the inbox." });
  const starts = [1, 2, 3, 4, 5].map((day) => `2026-11-0${day}T08:00:00.000Z`);
  starts.forEach((started, index) => {
    writeRun(bot.id, started);
    bots.setActiveBotRun(bot.id, { started });
    const result = bots.writeNotebook(bot.id, `- Lesson ${index + 1}`, { by: "run", run: bots.activeBotRunStarted() });
    assert.equal(result.version, index + 1);
  });
  bots.setActiveBotRun(null);
  const history = bots.notebookHistory(bot.id);
  assert.deepEqual(history.map((entry) => entry.version), [5, 4, 3, 2, 1]);
  const beforeRun2 = history.find((entry) => entry.version === 1);
  assert.equal(beforeRun2.text, "- Lesson 1");
  assert.equal(beforeRun2.by, "run");
  assert.equal(beforeRun2.run, starts[0]);
  assert.equal(history[0].diff, "- - Lesson 4\n+ - Lesson 5");
  assert.equal(beforeRun2.diff, "+ - Lesson 1", "the first version is compared with an empty notebook");
  // Each run carries the version it wrote.
  const runs = bots.recentRuns(bot.id);
  assert.deepEqual(runs.map((run) => run.notebookVersion), [5, 4, 3, 2, 1]);
  assert.match(bots.runReportPost(runs[0]).text, /Notebook changed \(version 5\)/);
  assert.doesNotMatch(bots.runReportPost({ outcome: "Finished", report: "x" }).text, /Notebook changed/);
  // Restore version 1 from the Bots page: a new version of its own.
  const restored = await botsData.botActionFromDesktop(bot.id, "restore-notebook-version", 1);
  assert.equal(restored.bots[0].notebook, "- Lesson 1");
  const latest = bots.notebookHistory(bot.id)[0];
  assert.deepEqual([latest.version, latest.by, latest.from], [6, "restore", 1]);
  // And the history view main sends.
  assert.equal(botsData.notebookHistoryView(bot.id)[0].version, 6);
  await assert.rejects(() => botsData.botActionFromDesktop(bot.id, "restore-notebook-version", "1"), /Invalid notebook version/);
  assert.throws(() => bots.restoreNotebookVersion(bot.id, 99), /no longer kept/);
});

test("a real bot run records the notebook it wrote as that run's", async () => {
  const bot = bots.createBot({ name: "Price watch", mission: "Report the widget price." });
  let step = 0;
  const result = await runScripted(bot.id, async () => (++step === 1
    ? call("bot_notebook", { id: bot.id, notebook: "- Price is on the pricing page." }) : final("Widgets cost $4.")));
  assert.equal(result.outcome, "Finished");
  const [run] = bots.recentRuns(bot.id);
  assert.equal(run.notebookVersion, 1);
  const [entry] = bots.notebookHistory(bot.id);
  assert.equal(entry.by, "run");
  assert.equal(`${entry.run.replace(/[:.]/g, "-")}.md`, readdirSync(join(SCHEDULE_RUNS_DIR, bot.id)).find((name) => name.endsWith(".md")));
  // A chat turn (no active run) is recorded as the chat's.
  botsFeature.handlers.bot_notebook({ id: bot.id, notebook: "- Price is on the pricing page.\n- In dollars." }, {});
  assert.equal(bots.notebookHistory(bot.id)[0].by, "chat");
});

// #910: the run rewrites the whole notebook from the one it was given.
test("a run does not overwrite a correction saved while it was working", async () => {
  const bot = bots.createBot({ name: "Vendors", mission: "Follow up with vendors." });
  bots.writeNotebook(bot.id, "- Vendor list is in the shared sheet.");
  bots.recordChatExchange(bot.id, { user: "Weekly is enough.", reply: "Ok." });
  let step = 0;
  const seen = [];
  const result = await runScripted(bot.id, async (messages) => {
    step++;
    if (step === 1) {
      // The user's correction, saved from the bot's chat while the run works.
      bots.writeNotebook(bot.id, "- Vendor list is in the shared sheet.\n- NEVER email the vendor.", { by: "chat" });
      return call("bot_notebook", { id: bot.id, notebook: "- Vendor list is in the shared sheet.\n- Checked through today." });
    }
    if (step === 2) {
      seen.push(JSON.parse(messages.findLast((message) => message.role === "tool").content));
      return call("bot_notebook", { id: bot.id, notebook: "- Vendor list is in the shared sheet.\n- NEVER email the vendor.\n- Checked through today." });
    }
    return final("Done.");
  });
  assert.equal(result.outcome, "Finished");
  assert.equal(seen[0].action, "notebook_not_saved");
  assert.equal(seen[0].not_executed, true);
  assert.match(seen[0].current_notebook, /NEVER email the vendor/);
  assert.equal(bots.readNotebook(bot.id), "- Vendor list is in the shared sheet.\n- NEVER email the vendor.\n- Checked through today.");
  assert.equal(bots.notebookHistory(bot.id)[0].by, "run");
  assert.deepEqual(bots.pendingChat(bot.id), [], "the merged save takes in what the chat said");
});

test("a refused run save that is not made again keeps the chat queued", async () => {
  const bot = bots.createBot({ name: "Vendors", mission: "Follow up with vendors." });
  bots.recordChatExchange(bot.id, { user: "Weekly is enough.", reply: "Ok." });
  let step = 0;
  await runScripted(bot.id, async () => {
    if (++step > 1) return final("Done.");
    bots.writeNotebook(bot.id, "- NEVER email the vendor.", { by: "chat" });
    return call("bot_notebook", { id: bot.id, notebook: "- Checked through today." });
  });
  assert.equal(bots.readNotebook(bot.id), "- NEVER email the vendor.");
  assert.equal(bots.pendingChat(bot.id).length, 1);
});

// #676: the notebook from before history was kept becomes version 1. It was
// dated from the notebook file after that file had been replaced, so it
// carried the time of the change that replaced it.
test("the notebook from before history was kept is dated when it was written, not when it was replaced", () => {
  mkdirSync(BOTS_DIR, { recursive: true });
  // Whole seconds: a file time's milliseconds can come back a nanosecond short.
  const written = new Date(Math.floor(Date.now() / 1000) * 1000 - 2 * 86_400_000);
  const oldNotebook = (bot) => {
    const path = join(BOTS_DIR, `${bot.id}.md`);
    writeFileSync(path, "- Old lesson\n");
    utimesSync(path, written, written);
  };
  const replaced = bots.createBot({ name: "Replaced", mission: "Keep notes." });
  oldNotebook(replaced);
  bots.writeNotebook(replaced.id, "- New lesson", { by: "user" });
  let [newest, earlier] = bots.notebookHistory(replaced.id);
  assert.deepEqual([earlier.version, earlier.by, earlier.at], [1, "earlier", written.toISOString()]);
  assert.ok(Date.now() - Date.parse(newest.at) < 60_000, "the change itself is dated now");
  // The same when the first recorded change is Undo last change.
  const undone = bots.createBot({ name: "Undone", mission: "Keep notes." });
  oldNotebook(undone);
  writeFileSync(join(BOTS_DIR, `${undone.id}.previous.md`), "- Older lesson\n");
  bots.restorePreviousNotebook(undone.id);
  [newest, earlier] = bots.notebookHistory(undone.id);
  assert.deepEqual([newest.by, earlier.by, earlier.at], ["undo", "earlier", written.toISOString()]);
});

test("history keeps the newest 30 versions, records a notebook from before it existed, and goes with the bot", () => {
  const bot = bots.createBot({ name: "Keeper", mission: "Keep notes." });
  // A notebook written before history was kept.
  mkdirSync(BOTS_DIR, { recursive: true });
  writeFileSync(join(BOTS_DIR, `${bot.id}.md`), "- Old lesson\n");
  bots.writeNotebook(bot.id, "- New lesson", { by: "user" });
  let history = bots.notebookHistory(bot.id);
  assert.deepEqual(history.map((entry) => [entry.version, entry.by]), [[2, "user"], [1, "earlier"]]);
  assert.equal(history[1].diff, null);
  // Undo last change is a version too.
  bots.restorePreviousNotebook(bot.id);
  assert.deepEqual(bots.notebookHistory(bot.id)[0].by, "undo");
  for (let index = 0; index < 35; index++) bots.writeNotebook(bot.id, `- Lesson ${index}`, { by: "review" });
  history = bots.notebookHistory(bot.id);
  assert.equal(history.length, bots.NOTEBOOK_VERSIONS_KEPT);
  assert.equal(history[0].version, 38);
  assert.equal(history.at(-1).diff, null, "the oldest kept version's predecessor is gone");
  bots.deleteBot(bot.id);
  assert.equal(existsSync(join(BOTS_DIR, `${bot.id}.history`)), false);
});

test("the Bots page labels who wrote a version and counts its changes", () => {
  assert.equal(botsView.notebookAuthorText({ by: "restore", from: 3 }), "Restored version 3");
  assert.equal(botsView.notebookAuthorText({ by: "run", run: "R" }, (iso) => `at ${iso}`), "Unattended run of at R");
  assert.equal(botsView.diffCountText("  a\n- b\n+ c\n+ d"), "+2 −1");
  assert.equal(botsView.diffCountText(null), "");
});

// --- #228: changing a task in place, its runs, and making it a bot -----------------

test("a task's name, timing and instructions change in place, keeping its id, runs and next run", async () => {
  const now = Date.parse("2026-11-27T10:00:00.000Z");
  const task = schedule.addJob({ name: "Briefing", schedule: "every 1d", prompt: "Summarize my inbox." });
  schedule.updateJobs((jobs) => jobs.map((job) => ({ ...job, runs: 4, next_run_at: "2026-11-28T08:00:00.000Z" })));
  writeRun(task.id, "2026-11-26T08:00:00.000Z");
  // A rename leaves the next run where it was.
  let updated = schedule.updateJob(task.id, { name: "Morning briefing", schedule: "every 1d" }, undefined, now);
  assert.deepEqual([updated.id, updated.name, updated.runs, updated.next_run_at], [task.id, "Morning briefing", 4, "2026-11-28T08:00:00.000Z"]);
  // A new schedule moves it.
  updated = schedule.updateJob(task.id, { schedule: "30 7 * * *", prompt: "Summarize my inbox and calendar." }, undefined, now);
  assert.equal(updated.schedule, "30 7 * * *");
  assert.notEqual(updated.next_run_at, "2026-11-28T08:00:00.000Z");
  assert.equal(updated.prompt, "Summarize my inbox and calendar.");
  assert.equal(updated.allow_computer, false, "the field 6.4 reads stays as it was saved");
  // The same messages as on creation.
  assert.throws(() => schedule.updateJob(task.id, { schedule: "every 1m" }), /at least 5 minutes/);
  assert.throws(() => schedule.updateJob(task.id, { schedule: "at 2020-01-01 09:00" }), /never runs in the future/);
  assert.throws(() => schedule.updateJob(task.id, { name: "  " }), /name is required/);
  // A queued Run now survives a schedule change.
  schedule.queueJobRun(task.id, undefined, now);
  assert.equal(schedule.updateJob(task.id, { schedule: "every 2h" }, undefined, now + 1000).next_run_at, new Date(now).toISOString());
  // From the desktop, with the payload checked.
  const viewAfter = await data.jobActionFromDesktop(task.id, "edit", { name: "Briefing", schedule: "every 2h", prompt: "Summarize." });
  const job = viewAfter.jobs.find((entry) => entry.id === task.id);
  assert.deepEqual([job.name, job.prompt, job.runs], ["Briefing", "Summarize.", 4]);
  assert.equal(job.recentRuns.length, 1);
  assert.equal(job.recentRuns[0].outcome, "Finished");
  assert.equal(job.recentRuns[0].session, "s-08");
  await assert.rejects(() => data.jobActionFromDesktop(task.id, "edit", { name: "x", schedule: 5 }), /Invalid scheduled task/);
});

// #671: the task and bot editors always send the schedule, spelled as their
// When fields write it ("every 2 hours" comes back as "every 2h"). Main
// compared the text, so a rename counted as a new schedule.
test("an edit that only re-spells the schedule is not a schedule change, for tasks and bots", async () => {
  const now = Date.parse("2026-11-27T10:00:00.000Z");
  const soon = "2026-11-27T10:05:00.000Z";
  const fromEditor = (spec) => view.scheduleFrom(view.whenFromSchedule(spec));
  for (const [stored, sent] of [["every 2 hours", "every 2h"], ["every 30 min", "every 30m"], ["00 08 * * 1-5", "0 8 * * 1-5"], ["0 9 * * MON", "0 9 * * 1"]]) {
    if (!/MON/.test(stored)) assert.equal(fromEditor(stored), sent, "what the editor sends for an untouched schedule");
    const task = schedule.addJob({ name: "Poll", schedule: stored, prompt: "Check." });
    schedule.updateJobs((jobs) => jobs.map((job) => (job.id === task.id ? { ...job, next_run_at: soon } : job)));
    const renamed = schedule.updateJob(task.id, { name: "Poll mail", schedule: sent }, undefined, now);
    assert.deepEqual([renamed.name, renamed.schedule, renamed.next_run_at], ["Poll mail", stored, soon], stored);
    const bot = bots.createBot({ name: "Watcher", mission: "Watch.", schedule: stored });
    schedule.updateJobs((jobs) => jobs.map((job) => (job.id === bot.id ? { ...job, next_run_at: soon } : job)));
    const renamedBot = bots.updateBot(bot.id, { name: "Mail watcher", schedule: sent }, now);
    assert.deepEqual([renamedBot.name, renamedBot.schedule, renamedBot.next_run_at], ["Mail watcher", stored, soon], `bot ${stored}`);
    schedule.updateJobs(() => []);
  }
  // A one-off that has run, written with a T: renaming it must not be refused as "never runs in the future".
  const once = schedule.addJob({ name: "Reminder", schedule: "at 2099-12-24T09:00", prompt: "Remind me." });
  schedule.updateJobs((jobs) => jobs.map((job) => ({ ...job, schedule: "at 2026-11-24T09:00", enabled: false, next_run_at: null,
    last_run_at: new Date(2026, 10, 24, 9).toISOString(), last_status: "Finished" })));
  assert.equal(fromEditor("at 2026-11-24T09:00"), "at 2026-11-24 09:00");
  const renamed = schedule.updateJob(once.id, { name: "Old reminder", schedule: "at 2026-11-24 09:00" }, undefined, now);
  assert.deepEqual([renamed.name, renamed.schedule, renamed.enabled, renamed.next_run_at], ["Old reminder", "at 2026-11-24T09:00", false, null]);
  // An on-demand bot stays on demand, and a real change is still one.
  const manual = bots.createBot({ name: "Manual", mission: "Wait." });
  assert.deepEqual([bots.updateBot(manual.id, { name: "By hand", schedule: null }, now).schedule, bots.findBot(manual.id).next_run_at], [null, null]);
  const moved = schedule.updateJob(once.id, { schedule: "every 3h" }, undefined, now);
  assert.deepEqual([moved.schedule, moved.next_run_at], ["every 3h", new Date(now + 3 * 3_600_000).toISOString()]);
  assert.equal(schedule.sameSchedule("*/15 * * * *", "0,15,30,45 * * * *"), true);
  assert.equal(schedule.sameSchedule("0 8 1 * *", "0 8 1 */1 *"), true, "the same months however they are listed");
  assert.equal(schedule.sameSchedule("0 8 * * 1", "0 8 1-31 * 1"), false, "a listed day of month is not a wildcard: either day field may then match");
  assert.equal(schedule.sameSchedule("every 2h", "every 3h"), false);
  assert.equal(schedule.sameSchedule("banana", "banana"), true);
  assert.equal(schedule.sameSchedule("banana", "every 2h"), false);
  assert.equal(schedule.sameSchedule(null, null), true);
  assert.equal(schedule.sameSchedule(null, "every 2h"), false);
});

test("a health check changes only its name and timing; a bot is changed as a bot", async () => {
  const health = schedule.addJob({ kind: "health", health: { checks: null, notify: "changes" }, name: "Health", schedule: "every 1d", prompt: "Health checks." });
  const after = (await data.jobActionFromDesktop(health.id, "edit", { name: "Daily health", schedule: "every 2d" })).jobs.find((job) => job.id === health.id);
  assert.deepEqual([after.name, after.schedule, after.prompt], ["Daily health", "every 2d", "Health checks."]);
  await assert.rejects(() => data.jobActionFromDesktop(health.id, "make-bot"), /runs checks directly/);
  const bot = bots.createBot({ name: "Bot", mission: "Do it." });
  assert.throws(() => schedule.updateJob(bot.id, { name: "x" }), /is a bot/);
  assert.match(schedule.updateScheduledTaskTool({ id: bot.id, name: "x" }).error, /bot_update/);
});

test("update_scheduled_task changes a task from chat, and unattended runs cannot use it", () => {
  const task = schedule.addJob({ name: "Briefing", schedule: "0 8 * * *", prompt: "Summarize." });
  const result = botsFeature.handlers.update_scheduled_task({ id: task.id, schedule: "30 7 * * *" }, {});
  assert.equal(result.action, "task_updated");
  assert.equal(schedule.findJob(task.id).schedule, "30 7 * * *");
  assert.match(botsFeature.assess.update_scheduled_task({ id: task.id }, { headless: true }).blocked.error, /not available in unattended runs/);
  assert.equal(botsFeature.assess.update_scheduled_task({ id: task.id }, { headless: false }), null);
  assert.match(botsFeature.handlers.update_scheduled_task({ id: task.id, name: "x" }, { headless: () => true }).error, /not available/);
  assert.equal(schedule.findJob(task.id).name, "Briefing");
  assert.ok(botsFeature.definitions.some((definition) => definition.function.name === "update_scheduled_task"));
  assert.match(schedule.updateScheduledTaskTool({ id: "nope" }).error, /No scheduled task/);
});

test("unattended runs cannot create or cancel scheduled tasks either", () => {
  for (const name of ["schedule_task", "cancel_scheduled_task"]) {
    assert.match(botsFeature.assess[name]({ id: "x" }, { headless: true }).blocked.error, /not available in unattended runs/, name);
    assert.equal(botsFeature.assess[name]({ id: "x" }, { headless: false }), null, name);
  }
});

test("Make this a bot moves the task to Bots with its runs, and nothing is left on Schedule", async () => {
  const task = schedule.addJob({ name: "Supplier check", schedule: "every 4h", prompt: "Check the supplier portal." });
  writeRun(task.id, "2026-11-26T08:00:00.000Z", "Needs attention", "The portal asked for a new password.");
  const { saveSession, listSessions } = await import("../src/sessions.js");
  saveSession({ title: "[Scheduled] Supplier check", messages: [{ role: "user", content: "x" }] }, { scheduledJob: task.id });
  assert.equal(botsData.withoutBotSessions(listSessions()).length, 1);
  const result = await data.jobActionFromDesktop(task.id, "make-bot");
  assert.equal(result.bot, task.id);
  assert.equal(result.jobs.some((job) => job.id === task.id), false);
  const bot = botsData.botsView().bots.find((entry) => entry.id === task.id);
  assert.equal(bot.mission, "Check the supplier portal.");
  assert.equal(bot.recentRuns[0].outcome, "Needs attention");
  assert.equal(bot.unreadReports, 1, "the bot's chat is owed the newest report");
  assert.equal(botsData.withoutBotSessions(listSessions()).length, 0, "its saved runs leave History with it");
  await assert.rejects(() => data.jobActionFromDesktop(task.id, "make-bot"), /no longer exists/);
  assert.equal(view.canBecomeBot({ kind: "health" }), false);
  assert.equal(view.canBecomeBot({ lastStatus: "running" }), false);
  assert.equal(view.canBecomeBot({ lastStatus: "Finished" }), true);
});

test("a task's new results are marked until its row is opened", async () => {
  const task = schedule.addJob({ name: "Mail", schedule: "every 1h", prompt: "Check mail." });
  assert.equal(data.scheduleView().jobs[0].newResults, 0);
  writeRun(task.id, "2026-11-26T08:00:00.000Z");
  assert.equal(data.scheduleView().jobs[0].newResults, 1);
  assert.equal((await data.jobActionFromDesktop(task.id, "seen")).jobs[0].newResults, 0);
  writeRun(task.id, "2026-11-26T09:00:00.000Z");
  writeRun(task.id, "2026-11-26T10:00:00.000Z");
  assert.equal(data.scheduleView().jobs[0].newResults, 2);
  assert.equal(view.newResultsText({ newResults: 2 }), "2 new results");
  assert.equal(view.newResultsText({ newResults: 1 }), "New result");
  assert.equal(view.newResultsText({}), "");
  assert.equal(botRoster(botsData.botsView(), data.scheduleView().jobs).mainBot.unreadReports, 2);
});

// --- #230: notifications and the welcome brief ------------------------------------

test("a run that ends Needs attention says why in its notification, not 'inspect private session'", async () => {
  const task = schedule.addJob({ name: "Portal", schedule: "every 4h", prompt: "Check the portal." });
  const notifications = [];
  const report = "## Summary\n\n**Could not sign in** to the supplier portal: the password expired. Everything else is done.";
  const api = async () => final(report);
  // A scripted run whose UI reports Needs attention.
  const result = await scheduler.runJobHere(task.id, {
    createAgent: (ui, deps) => {
      const agent = createAgent(ui, { ...deps, executeLlmCall: api, loadCustomTools: async () => [] });
      const submit = agent.submit.bind(agent);
      agent.submit = async (text) => { await submit(text); ui.endRun("Needs attention"); };
      return agent;
    },
    notify: async (args) => { notifications.push(args); },
  });
  assert.equal(result.outcome, "Needs attention");
  assert.equal(notifications[0].message, "Needs attention: Could not sign in to the supplier portal: the password expired. Everything else is done.");
  assert.doesNotMatch(notifications[0].message, /private session/);
  assert.deepEqual(result.notice, { message: notifications[0].message });
});

test("notification text: the opening of the report, bounded, with helper coverage after it", () => {
  assert.equal(scheduler.runNoticeMessage("Finished", "Widgets cost $4."), "Widgets cost $4.");
  assert.equal(scheduler.runNoticeMessage("Failed", ""), "Failed.");
  assert.equal(scheduler.runNoticeMessage("Partial", "Found 3 of 4 invoices.", { partial: true, gaps: 1 }), "Partial: Found 3 of 4 invoices. · Helpers partial (1 gap)");
  const long = `${"word ".repeat(30)}end. ${"more ".repeat(60)}`;
  const opening = scheduler.reportOpening(long);
  assert.ok(opening.length <= 200, opening);
  assert.ok(opening.endsWith("end."), opening);
  assert.ok(scheduler.reportOpening("x".repeat(500)).length <= 200);
  assert.equal(scheduler.reportOpening("- **Flagged** [two](https://example.com) mails"), "Flagged two mails");
});

// #920: a task's update refuses this; a bot's stored it with no next run.
test("a bot cannot be given a one-off schedule that is already past", () => {
  const now = Date.parse("2026-11-27T10:00:00.000Z");
  const bot = bots.createBot({ name: "Reminder", mission: "Remind me.", schedule: "every 1d" });
  assert.throws(() => bots.updateBot(bot.id, { schedule: "at 2020-01-01 09:00" }, now), /never runs in the future/);
  assert.equal(bots.findBot(bot.id).schedule, "every 1d");
  assert.match(botsFeature.handlers.bot_update({ id: bot.id, schedule: "at 2020-01-01 09:00" }).error, /never runs in the future/);
  // A one-off that has already run can still be renamed with its schedule sent along.
  schedule.updateJobs((jobs) => jobs.map((job) => ({ ...job, schedule: "at 2026-11-24T09:00", enabled: false, next_run_at: null })));
  assert.equal(bots.updateBot(bot.id, { name: "Old reminder", schedule: "at 2026-11-24 09:00" }, now).name, "Old reminder");
});

// #912: in the home folder, the same instructions would change other files.
test("a task whose folder is gone fails without running, and says so", async () => {
  const gone = join(fixture, "moved-project");
  const file = join(fixture, "a-file");
  writeFileSync(file, "not a folder");
  for (const folder of [gone, file]) {
    const task = schedule.addJob({ name: "Tidy", schedule: "every 1d", prompt: "Archive old exports in this folder.", workspace: folder });
    const notifications = [];
    let requests = 0;
    const result = await runScripted(task.id, async () => { requests++; return final("Archived."); }, notifications);
    assert.equal(requests, 0, "no model request is made");
    assert.equal(result.outcome, "Failed");
    assert.equal(result.sessionId, null);
    assert.ok(result.error.startsWith(`The task's folder no longer exists: ${folder}.`), result.error);
    assert.match(notifications[0].message, /^Failed: The task's folder no longer exists/);
    const [run] = bots.recentRuns(task.id);
    assert.equal(run.outcome, "Failed");
    assert.match(run.report, /folder no longer exists/);
  }
  // Its process is started in a folder that exists, so it gets as far as saying this.
  const task = schedule.addJob({ name: "Away", schedule: "every 1d", prompt: "x", workspace: gone });
  const spawned = await scheduler.spawnJobProcess(schedule.findJob(task.id), { timeoutMs: 60_000, env: { HOME: home, USERPROFILE: home } });
  assert.equal(spawned.outcome, "Failed");
  assert.match(spawned.error, /folder no longer exists/);
});

test("with the desktop as owner, the run shows no notification of its own and the scheduler raises it with the job", async () => {
  const task = schedule.addJob({ name: "Owner", schedule: "every 1h", prompt: "x" });
  schedule.queueJobRun(task.id);
  const seen = [];
  const raised = [];
  const runJob = async (job, options) => { seen.push(options.env ?? {}); return { outcome: "Finished", sessionId: "s9", runRecord: "r", notice: { message: "All done." } }; };
  const owner = scheduler.startScheduler({ intervalMs: 60_000, runJob, ownerNotifies: true, role: "desktop", notify: async (args) => { raised.push(args); } });
  try { await owner.tick(); } finally { owner.stop(); }
  assert.equal(seen[0][scheduler.OWNER_NOTIFIES_ENV], "1");
  assert.equal(raised.length, 1);
  assert.equal(raised[0].message, "All done.");
  assert.deepEqual(raised[0].job, { id: task.id, name: "Owner", kind: null });
  assert.equal(raised[0].result.sessionId, "s9");
  // Without ownerNotifies the run shows its own; the scheduler does not repeat it.
  schedule.queueJobRun(task.id);
  const plain = [];
  const other = scheduler.startScheduler({ intervalMs: 60_000, runJob, notify: async (args) => { plain.push(args); } });
  try { await other.tick(); } finally { other.stop(); }
  assert.deepEqual(seen[1], {});
  assert.deepEqual(plain, []);
});

test("the lock says which kind of process runs the scheduler", async () => {
  let status = null;
  const owner = scheduler.startScheduler({ intervalMs: 60_000, runJob: async () => ({ outcome: "Finished" }), role: "background" });
  try { await owner.tick(); status = scheduler.schedulerStatus(); } finally { owner.stop(); }
  assert.equal(status.running, true);
  assert.equal(status.role, "background");
});

test("the welcome brief counts bots in next up and lists the runs since the user last looked", () => {
  const now = Date.parse("2026-11-27T12:00:00.000Z");
  const bot = bots.createBot({ name: "Inbox bot", mission: "Triage.", schedule: "every 1h" });
  schedule.updateJobs((jobs) => jobs.map((job) => ({ ...job, next_run_at: "2026-11-27T13:00:00.000Z" })));
  writeRun(bot.id, "2026-11-27T11:00:00.000Z", "Needs attention", "A client wrote.");
  writeRun(bot.id, "2026-11-27T09:00:00.000Z", "Finished");
  const roster = botRoster(botsData.botsView(), data.scheduleView().jobs);
  const overview = welcomeSchedule(roster, "2026-11-27T10:00:00.000Z", now);
  assert.deepEqual(overview.next, { name: "Inbox bot", at: "2026-11-27T13:00:00.000Z", bot: true, id: bot.id });
  // Only what the welcome screen and the sidebar read is sent (#689).
  assert.deepEqual(Object.keys(data.overviewView()).sort(), ["memories", "personalSkills"]);
  assert.deepEqual(overview.recentRuns, [{ jobId: bot.id, name: "Inbox bot", bot: true, outcome: "Needs attention", started: "2026-11-27T11:00:00.000Z", session: "s-11" }]);
  assert.equal(JSON.stringify(overview).includes("A client wrote"), false, "no report text on the welcome screen");
  // No time given: the last day; an invalid one is ignored.
  assert.equal(welcomeSchedule(roster, null, now).recentRuns.length, 2);
  assert.equal(welcomeSchedule(roster, "yesterday", now).recentRuns.length, 2);
});

// --- #227: running while Orion is closed ------------------------------------------

test("the scheduler notice says which process runs tasks and what happens while Orion is closed, without npm", () => {
  const notices = [
    view.schedulerNotice({ enabled: true, running: true, here: true }, { supported: true, enabled: false }),
    view.schedulerNotice({ enabled: true, running: true, role: "background" }, { supported: true, enabled: true }),
    view.schedulerNotice({ enabled: true }, { supported: true, enabled: true, switchedOffElsewhere: true }),
    view.schedulerNotice({ enabled: false }),
    view.schedulerNotice({ enabled: true, running: true }),
  ].map(({ text, details }) => [text, details].join(" "));
  for (const text of notices) assert.doesNotMatch(text, /npm|turn on|Settings/);
  assert.match(notices[0], /This window runs scheduled tasks[\s\S]*Tasks wait until you open Orion/);
  assert.match(notices[1], /background scheduler runs scheduled tasks[\s\S]*starts when you sign in/);
  assert.match(notices[2], /switched off in the system's startup apps/);
  assert.match(notices[4], /Another Orion window or terminal/);
  for (const tray of [null, "the notification area"]) {
    const unsupported = view.schedulerNotice({ enabled: true }, { tray, supported: false, enabled: false });
    assert.doesNotMatch(unsupported.details, /turn on|Settings/);
    assert.match(unsupported.details, /missed task runs once/);
    assert.equal(view.schedulerNotice({ enabled: true }, { tray, enabled: true, switchedOffElsewhere: true }).tone, "warning");
  }
});

test("the scheduler notice explains the tray and operating system startup controls", () => {
  const place = "the notification area";
  const notice = (background) => view.schedulerNotice({ enabled: true, running: true, here: true }, background).details;
  assert.match(notice({ supported: true, enabled: false, tray: place }),
    /Orion stays in the notification area when you close the window\.[\s\S]*tasks wait for Orion to open/);
  assert.match(notice({ supported: true, enabled: true, tray: place }), /It also starts there when you sign in\./);
  assert.match(notice({ supported: true, enabled: true, switchedOffElsewhere: true, tray: "the menu bar" }), /menu bar[\s\S]*switched off in the system's startup apps/);
  assert.doesNotMatch(notice({ supported: true, enabled: false, tray: place }), /background scheduler/);
});

// A stand-in for reg.exe: a map of values, answering like `reg query`.
function fakeRegistry() {
  const values = new Map();
  const calls = [];
  const reg = async (args) => {
    calls.push(args);
    const [verb, key, , name] = args;
    const id = `${key}|${name}`;
    if (verb === "query") {
      const value = values.get(id);
      return value ? { ok: true, stdout: `\r\n${key}\r\n    ${name}    ${value.type}    ${value.data}\r\n\r\n` } : { ok: false, code: 1, stdout: "" };
    }
    if (verb === "add") { values.set(id, { type: args[5], data: args[7] }); return { ok: true, stdout: "" }; }
    if (verb === "delete") return { ok: values.delete(id), stdout: "" };
    return { ok: false, stdout: "" };
  };
  return { reg, values, calls };
}

const RUN_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`;
const APPROVED_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run`;

test("Windows: automatic registration creates a Run value that starts the install folder's launcher in the tray, and removes it", async () => {
  const registry = fakeRegistry();
  const root = String.raw`C:\Users\Some One\Orion`;
  const start = autostart.createSignInStart({ platform: "win32", node: String.raw`C:\Program Files\nodejs\node.exe`, root, reg: registry.reg, home });
  assert.deepEqual(await start.status(), { supported: true, enabled: false, running: false, tray: "the notification area" });
  assert.equal(await start.repair(), true);
  const enabled = await start.status();
  assert.deepEqual(enabled, { supported: true, enabled: true, running: false, tray: "the notification area", current: true, switchedOffElsewhere: false });
  const value = registry.values.get(`${RUN_KEY}|${autostart.ENTRY_NAME}`);
  assert.equal(value.type, "REG_SZ");
  // The desktop, with no window: Orion starts in the tray (#776).
  assert.equal(value.data, String.raw`"C:\Program Files\nodejs\node.exe" "C:\Users\Some One\Orion\src\main.js" desktop --hidden`);
  assert.doesNotMatch(value.data, /versions/, "it points at the launcher, not a versions/<commit> folder");
  assert.equal(daemon.backgroundWanted(), true);
  // Switched off in Task Manager's Startup apps.
  registry.values.set(`${APPROVED_KEY}|${autostart.ENTRY_NAME}`, { type: "REG_BINARY", data: "030000000000000000000000" });
  assert.equal((await start.status()).switchedOffElsewhere, true);
  assert.equal(await start.repair(), false);
  assert.equal((await start.status()).switchedOffElsewhere, true);
  assert.equal(await autostart.removeUserSignInEntry({ platform: "win32", root, reg: registry.reg }), true);
  assert.equal(registry.values.size, 0);
});

test("Windows startup shares the registry scan with concurrent status and reads fresh values afterwards", async () => {
  const registry = fakeRegistry();
  const options = { platform: "win32", node: "C:\\Apps\\electron.exe", root: "C:\\Apps\\Orion", reg: registry.reg, home };
  const command = autostart.windowsCommandLine(autostart.signInCommand(options));
  const name = autostart.ENTRY_NAME;
  const start = autostart.createSignInStart(options);
  registry.values.set(RUN_KEY + "|" + name, { type: "REG_SZ", data: command });
  registry.values.set(APPROVED_KEY + "|" + name, { type: "REG_BINARY", data: "0300" });
  const [changed, status] = await Promise.all([start.repair(), start.status()]);
  assert.equal(changed, false);
  assert.equal(status.switchedOffElsewhere, true);
  const queries = registry.calls.filter(([verb]) => verb === "query").map(args => args.join("|"));
  assert.deepEqual(queries, [...new Set(queries)]);
  registry.values.delete(APPROVED_KEY + "|" + name);
  assert.equal((await start.status()).switchedOffElsewhere, false);
});

test("an interrupted startup approval query cannot turn a disabled entry back on", async () => {
  const registry = fakeRegistry();
  const options = { platform: "win32", node: "C:\\Apps\\electron.exe", root: "C:\\Apps\\Orion", home };
  const command = autostart.windowsCommandLine(autostart.signInCommand(options));
  const name = autostart.LEGACY_ENTRY_NAME;
  registry.values.set(RUN_KEY + "|" + name, { type: "REG_SZ", data: command });
  registry.values.set(APPROVED_KEY + "|" + name, { type: "REG_BINARY", data: "0300" });
  const original = new Map(registry.values);
  for (const failed of [{ ok: false, code: "ETIMEDOUT", stdout: "" }, { ok: true, stdout: "Unreadable answer" }, { ok: false }]) {
    const reg = args => args[0] === "query" && args[1] === APPROVED_KEY && args[3] === name ? failed : registry.reg(args);
    const start = autostart.createSignInStart({ ...options, reg });
    await assert.rejects(start.repair(), /could not read/i);
    assert.deepEqual(registry.values, original);
    assert.equal(await start.shouldSkipSignIn(["main.js", "desktop", "--hidden"]), true);
    assert.equal(await start.shouldSkipSignIn(["main.js", "desktop"]), false);
  }
  const start = autostart.createSignInStart({ ...options, reg: registry.reg });
  assert.equal(await start.repair(), true);
  assert.equal((await start.status()).switchedOffElsewhere, true);
});

test("Windows: all-users startup retires duplicates, keeps system disables and never writes HKLM", async () => {
  const registry = fakeRegistry();
  const node = "C:\\Program Files\\Apps\\electron.exe", root = "C:\\Program Files\\Apps\\Orion";
  const options = { platform: "win32", node, root, reg: registry.reg, home };
  const command = autostart.windowsCommandLine(autostart.signInCommand(options));
  const startup = autostart.ENTRY_NAME;
  const disabled = { type: "REG_BINARY", data: "030000000000000000000000" };
  const runKey = autostart.MACHINE_RUN_KEY + "|" + startup;
  const userKey = RUN_KEY + "|" + startup;
  const approved = APPROVED_KEY + "|" + startup;
  registry.values.set(runKey, { type: "REG_SZ", data: command });
  registry.values.set(userKey, { type: "REG_SZ", data: command });
  registry.values.set(approved, disabled);
  const start = autostart.createSignInStart(options);
  const signIn = [node, "main.js", "desktop", "--hidden"];
  assert.equal(await start.shouldSkipSignIn(signIn), true, "the machine launch respects a per-user disable");
  assert.equal(await start.shouldSkipSignIn([node, "main.js", "desktop"]), false, "manual launch");
  assert.equal(await start.shouldSkipSignIn([...signIn, "--tray-restart"]), false, "hidden update restart");
  assert.equal(await start.repair(), true);
  assert.equal(await start.shouldSkipSignIn(signIn), true, "still disabled after removing the duplicate");
  assert.equal(registry.values.has(userKey), false, "the same install starts once");
  assert.equal((await start.status()).switchedOffElsewhere, true);
  assert.equal(await start.repair(), false, "idempotent");
  registry.values.delete(approved);
  assert.equal(await start.shouldSkipSignIn(signIn), false);
  registry.values.set(autostart.MACHINE_APPROVED_KEY + "|" + startup, disabled);
  assert.equal((await start.status()).switchedOffElsewhere, true, "disabled for everyone");
  assert.equal(await start.shouldSkipSignIn(signIn), true);
  registry.values.delete(autostart.MACHINE_APPROVED_KEY + "|" + startup);
  const legacy = autostart.LEGACY_ENTRY_NAME;
  registry.values.set(RUN_KEY + "|" + legacy, { type: "REG_SZ", data: command });
  registry.values.set(APPROVED_KEY + "|" + legacy, disabled);
  assert.equal(await start.shouldSkipSignIn(signIn), true, "a previous entry is disabled");
  assert.equal(await start.repair(), true);
  assert.equal(registry.values.has(RUN_KEY + "|" + legacy), false);
  assert.deepEqual(registry.values.get(approved), disabled, "preserved across scope and name changes");
  assert.ok(registry.calls.every(([verb, key]) => verb === "query" || key.startsWith("HKCU")));
});

test("Windows: a per-user install folds earlier entries into the new one without resetting Startup apps", async () => {
  const registry = fakeRegistry();
  const options = { platform: "win32", node: "C:\\node.exe", root: "C:\\Orion", reg: registry.reg, home };
  const command = autostart.windowsCommandLine(autostart.signInCommand(options));
  const name = autostart.ENTRY_NAME;
  const [first, second] = autostart.EARLIER_ENTRIES;
  const launch = [options.node, "main.js", "desktop", "--hidden"];
  const disabled = { type: "REG_BINARY", data: "030000000000000000000000" };
  const active = RUN_KEY + "|" + name;
  const approved = APPROVED_KEY + "|" + name;
  registry.values.set(active, { type: "REG_SZ", data: command });
  registry.values.set(RUN_KEY + "|" + first, { type: "REG_SZ", data: command });
  registry.values.set(RUN_KEY + "|" + second, { type: "REG_SZ", data: command.replace("desktop --hidden", "scheduler --sign-in") });
  registry.values.set(APPROVED_KEY + "|" + second, disabled);
  const start = autostart.createSignInStart(options);
  assert.equal(await start.shouldSkipSignIn(launch), true, "a disabled old entry applies on first sign-in");
  assert.equal(await start.repair(), true);
  assert.deepEqual([...registry.values.keys()].sort(), [active, approved].sort(), "only the current entry remains");
  assert.deepEqual(registry.values.get(approved), disabled);
  assert.equal(await start.shouldSkipSignIn(launch), true);
  assert.equal(await start.repair(), false);
  registry.values.delete(approved);
  const other = RUN_KEY + "|" + first;
  registry.values.set(other, { type: "REG_SZ", data: command.replace("C:\\Orion", "C:\\Other") });
  registry.values.set(APPROVED_KEY + "|" + first, disabled);
  assert.equal(await start.shouldSkipSignIn(launch), false, "the current setting can be changed in Startup apps");
  assert.equal(await start.repair(), false);
  assert.equal(registry.values.has(other), true, "another install stays untouched");
  const line = "    " + name.toUpperCase() + "    REG_BINARY    " + disabled.data;
  assert.deepEqual(autostart.registryValue(line, name), disabled, "registry names are case insensitive");
});

test("Windows: uninstall removes only an exact match for the launcher's path", async () => {
  const registry = fakeRegistry();
  const root = "C:\\Orion", options = { platform: "win32", root, reg: registry.reg };
  const key = RUN_KEY + "|" + autostart.ENTRY_NAME;
  for (const path of ["C:\\Other\\src\\main.js", "C:\\Orion\\src\\main.js.backup"]) {
    registry.values.set(key, { type: "REG_SZ", data: "C:\\node.exe " + path + " desktop --hidden" });
    assert.equal(await autostart.removeUserSignInEntry(options), false);
    assert.equal(registry.values.has(key), true);
  }
  registry.values.set(key, { type: "REG_SZ", data: 'C:\\node.exe "c:\\ORION\\src\\main.js" desktop --hidden' });
  assert.equal(await autostart.removeUserSignInEntry(options), true);
  assert.equal(registry.values.has(key), false);
});

test("Windows: an entry left pointing elsewhere is rewritten and a missing one is registered", async () => {
  const registry = fakeRegistry();
  const start = autostart.createSignInStart({ platform: "win32", node: "C:\\node\\node.exe", root: "C:\\Orion", reg: registry.reg, home });
  registry.values.set(`${RUN_KEY}|${autostart.ENTRY_NAME}`, { type: "REG_SZ", data: "\"C:\\old\\node.exe\" \"C:\\Old\\src\\main.js\" scheduler" });
  assert.equal((await start.status()).current, false);
  assert.equal(await start.repair(), true);
  assert.equal((await start.status()).current, true);
  registry.values.clear();
  assert.equal(await start.repair(), true, "fresh sign-in entry");
  assert.equal(registry.values.size, 1);
});

for (const previous of ["EDITH scheduler", "Wingman scheduler"]) {
  test(`Windows: ${previous} moves to the new name with Task Manager's switch`, async () => {
    const registry = fakeRegistry();
    const node = "C:\\node\\node.exe", root = "C:\\Orion";
    const command = autostart.windowsCommandLine(autostart.signInCommand({ node, root, platform: "win32" }));
    const disabled = { type: "REG_BINARY", data: "030000000000000000000000" };
    registry.values.set(`${RUN_KEY}|${previous}`, { type: "REG_SZ", data: command });
    registry.values.set(`${APPROVED_KEY}|${previous}`, disabled);
    let blocked = true;
    const reg = args => blocked && args[0] === "add" && args[1] === APPROVED_KEY ? { ok: false } : registry.reg(args);
    const start = autostart.createSignInStart({ platform: "win32", node, root, reg, home });
    assert.deepEqual(await start.status(), { supported: true, enabled: true, running: false, tray: "the notification area", current: true, switchedOffElsewhere: true });
    assert.equal(await start.repair(), false);
    assert.equal(registry.values.has(`${RUN_KEY}|Orion scheduler`), false, "never enable if the switch can't be copied");
    assert.equal(registry.values.get(`${RUN_KEY}|${previous}`).data, command);
    blocked = false;
    assert.equal(await start.repair(), true);
    assert.equal(registry.values.has(`${RUN_KEY}|${previous}`), false);
    assert.equal(registry.values.has(`${APPROVED_KEY}|${previous}`), false);
    assert.equal(registry.values.get(`${RUN_KEY}|Orion scheduler`).data, command);
    assert.equal((await start.status()).switchedOffElsewhere, true);
    assert.equal(await start.repair(), false, "nothing left to move");
    registry.values.set(`${RUN_KEY}|${previous}`, { type: "REG_SZ", data: command });
    await autostart.removeUserSignInEntry({ platform: "win32", root, reg });
    assert.equal(registry.values.size, 0);
  });
}

// #681: an update moves Orion to another runtime folder, so the entry's
// command changes. Putting that right at startup is not the user turning it on.
test("Windows: repairing an entry's command leaves it switched off in Task Manager", async () => {
  const registry = fakeRegistry();
  const root = "C:\\Orion";
  const disabled = { type: "REG_BINARY", data: "030000000000000000000000" };
  const first = autostart.createSignInStart({ platform: "win32", node: "C:\\runtimes\\v1\\electron.exe", root, reg: registry.reg, home });
  await first.repair();
  registry.values.set(`${APPROVED_KEY}|${autostart.ENTRY_NAME}`, disabled);
  const second = autostart.createSignInStart({ platform: "win32", node: "C:\\runtimes\\v2\\electron.exe", root, reg: registry.reg, home });
  assert.deepEqual([(await second.status()).current, (await second.status()).switchedOffElsewhere], [false, true]);
  assert.equal(await second.repair(), true);
  assert.match(registry.values.get(`${RUN_KEY}|${autostart.ENTRY_NAME}`).data, /^C:\\runtimes\\v2\\electron\.exe /);
  assert.deepEqual(registry.values.get(`${APPROVED_KEY}|${autostart.ENTRY_NAME}`), disabled);
  assert.deepEqual([(await second.status()).current, (await second.status()).switchedOffElsewhere], [true, true]);
  assert.equal(await second.repair(), false, "nothing left to repair");

  // Under the name from before the rename, pointing elsewhere: moved and repaired, still off.
  registry.values.clear();
  registry.values.set(`${RUN_KEY}|EDITH scheduler`, { type: "REG_SZ", data: "\"C:\\old\\node.exe\" \"C:\\Orion\\src\\main.js\" scheduler" });
  registry.values.set(`${APPROVED_KEY}|EDITH scheduler`, disabled);
  assert.equal(await second.repair(), true);
  assert.deepEqual([...registry.values.keys()].sort(), [`${APPROVED_KEY}|Orion scheduler`, `${RUN_KEY}|Orion scheduler`]);
  assert.deepEqual([(await second.status()).current, (await second.status()).switchedOffElsewhere], [true, true]);

  await autostart.removeUserSignInEntry({ platform: "win32", root, reg: registry.reg });
  assert.equal(registry.values.size, 0);
});

test("Linux: repairing an autostart entry's command keeps it switched off in the desktop's own settings", async () => {
  const options = { platform: "linux", root: "/opt/orion", home, env: {} };
  const path = join(home, ".config", "autostart", "edith-scheduler.desktop");
  const first = autostart.createSignInStart({ ...options, node: "/opt/node-22/bin/node" });
  const second = autostart.createSignInStart({ ...options, node: "/opt/node-24/bin/node" });
  for (const switchedOff of [(text) => text.replace("X-GNOME-Autostart-enabled=true", "X-GNOME-Autostart-enabled=false"), (text) => `${text}Hidden=true\n`]) {
    await first.repair();
    writeFileSync(path, switchedOff(readFileSync(path, "utf8")));
    const off = readFileSync(path, "utf8");
    assert.deepEqual([(await second.status()).current, (await second.status()).switchedOffElsewhere], [false, true]);
    assert.equal(await second.repair(), true);
    assert.equal(readFileSync(path, "utf8"), off.replace("/opt/node-22/bin/node", "/opt/node-24/bin/node"), "only the command changed");
    assert.deepEqual([(await second.status()).current, (await second.status()).switchedOffElsewhere], [true, true]);
    assert.equal(await autostart.removeUserSignInEntry(options), true);
  }
  // A desktop can disable startup with a Hidden-only override.
  writeFileSync(path, "[Desktop Entry]\nHidden=true\n");
  await first.repair();
  assert.equal((await first.status()).switchedOffElsewhere, true);
  await autostart.removeUserSignInEntry(options);
});

test("without the Node.js the launcher started, registration skips the OS", async () => {
  const registry = fakeRegistry();
  const start = autostart.createSignInStart({ platform: "win32", node: undefined, root: "C:\\Orion", reg: registry.reg, home });
  const status = await start.status();
  assert.equal(status.supported, false);
  assert.match(status.reason, /shortcut/);
  assert.equal(await start.repair(), false);
  assert.equal(registry.calls.length, 0);
  const other = autostart.createSignInStart({ platform: "aix", node: "/n", root: "/r", home });
  assert.equal((await other.status()).supported, false);
});

test("Linux and macOS: an autostart entry and a LaunchAgent that run the launcher", async () => {
  const root = "/opt/edith $HOME";
  // GitHub's runners set XDG_CONFIG_HOME to the real ~/.config, so the
  // environment is passed in: without it the entry belongs in <home>/.config.
  const linux = autostart.createSignInStart({ platform: "linux", node: "/usr/bin/node", root, home, env: {} });
  await linux.repair();
  const desktop = readFileSync(join(home, ".config", "autostart", "edith-scheduler.desktop"), "utf8");
  assert.match(desktop, /^Exec="\/usr\/bin\/node" "\/opt\/edith \\\$HOME\/src\/main\.js" "scheduler" "--sign-in"$/m);
  assert.match(desktop, /^Terminal=false$/m);
  assert.equal((await linux.status()).current, true);
  await autostart.removeUserSignInEntry({ platform: "linux", root, home, env: {} });
  assert.equal(existsSync(join(home, ".config", "autostart", "edith-scheduler.desktop")), false);
  const xdg = autostart.createSignInStart({ platform: "linux", node: "/usr/bin/node", root, home, env: { XDG_CONFIG_HOME: join(home, "xdg") } });
  await xdg.repair();
  assert.equal(existsSync(join(home, "xdg", "autostart", "edith-scheduler.desktop")), true);
  await autostart.removeUserSignInEntry({ platform: "linux", root, home, env: { XDG_CONFIG_HOME: join(home, "xdg") } });
  assert.equal(existsSync(join(home, "xdg", "autostart", "edith-scheduler.desktop")), false);

  const mac = autostart.createSignInStart({ platform: "darwin", node: "/usr/local/bin/node", root: "/Users/a&b/Orion", home });
  await mac.repair();
  const plist = readFileSync(join(home, "Library", "LaunchAgents", "computer.ascii.edith.scheduler.plist"), "utf8");
  assert.match(plist, /<string>\/Users\/a&amp;b\/Orion\/src\/main\.js<\/string>/);
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  // The desktop in the menu bar, started from Node.js, which then exits (--detach).
  assert.match(plist, /<string>desktop<\/string>\s*<string>--detach<\/string>\s*<string>--hidden<\/string>/);
  assert.match(plist, /<key>ProcessType<\/key>\s*<string>Interactive<\/string>/);
  assert.equal((await mac.status()).tray, "the menu bar");
  assert.equal((await linux.status()).tray, null);
  assert.equal((await mac.status()).current, true);
  await autostart.removeUserSignInEntry({ platform: "darwin", root: "/Users/a&b/Orion", home });
  assert.equal((await mac.status()).enabled, false);
});

// #776: an older release's entry started the Node scheduler. At startup it
// becomes the tray start, keeping Task Manager's switch.
test("Windows and macOS: an older release's scheduler --sign-in entry is rewritten to start Orion in the tray", async () => {
  const registry = fakeRegistry();
  const node = String.raw`C:\Program Files\Wingman\electron\win32-x64-v44.4.5-8ea7670d94e5\electron.exe`, root = String.raw`C:\Program Files\Wingman\app`;
  const old = autostart.windowsCommandLine([node, String.raw`${root}\src\main.js`, "scheduler", "--detach", "--sign-in"]);
  registry.values.set(`${RUN_KEY}|${autostart.ENTRY_NAME}`, { type: "REG_SZ", data: old });
  const disabled = { type: "REG_BINARY", data: "030000000000000000000000" };
  registry.values.set(`${APPROVED_KEY}|${autostart.ENTRY_NAME}`, disabled);
  const start = autostart.createSignInStart({ platform: "win32", node, root, reg: registry.reg, home });
  assert.equal((await start.status()).current, false);
  assert.equal(await start.repair(), true);
  assert.equal(registry.values.get(`${RUN_KEY}|${autostart.ENTRY_NAME}`).data, `"${node}" "${root}\\src\\main.js" desktop --hidden`);
  assert.deepEqual(registry.values.get(`${APPROVED_KEY}|${autostart.ENTRY_NAME}`), disabled, "switched off in Task Manager stays off");
  // The runtime is the same pinned electron.exe as before.
  assert.equal(autostart.signInCommand({ node, root, platform: "win32" })[0], node);
  assert.equal(await start.repair(), false, "nothing left to rewrite");

  const mac = autostart.createSignInStart({ platform: "darwin", node: "/usr/local/bin/node", root: "/Applications/Orion", home });
  const plistPath = join(home, "Library", "LaunchAgents", "computer.ascii.edith.scheduler.plist");
  mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(plistPath, autostart.launchAgentText(["/usr/local/bin/node", "/Applications/Orion/src/main.js", "scheduler", "--sign-in"], home));
  assert.equal(await mac.repair(), true);
  assert.match(readFileSync(plistPath, "utf8"), /<string>desktop<\/string>\s*<string>--detach<\/string>\s*<string>--hidden<\/string>/);
  assert.equal((await mac.status()).current, true);
  await autostart.removeUserSignInEntry({ platform: "darwin", root: "/Applications/Orion", home });
});

test("closing the window starts no background scheduler where Orion stays in the tray", async () => {
  const spawned = [];
  const spawnProcess = (executable, args, options) => { spawned.push({ executable, args, options }); return { unref() {}, on() {} }; };
  await daemon.enableBackground();
  for (const platform of ["win32", "darwin"]) {
    const start = autostart.createSignInStart({ platform, node: "/usr/bin/node", root: "/opt/edith", home, spawnProcess, reg: fakeRegistry().reg });
    assert.equal(start.startNow(), false, platform);
  }
  assert.equal(spawned.length, 0);
});

test("closing the window starts the background scheduler only after registration when none runs", async () => {
  const spawned = [];
  const spawnProcess = (executable, args, options) => { spawned.push({ executable, args, options }); return { unref() {}, on() {} }; };
  const start = autostart.createSignInStart({ platform: "linux", node: "/usr/bin/node", root: "/opt/edith", home, spawnProcess });
  assert.equal(start.startNow(), false, "off");
  await daemon.enableBackground();
  assert.equal(start.startNow(), true);
  assert.deepEqual(spawned[0].args, ["/opt/edith/src/main.js", "scheduler", "--sign-in"]);
  assert.equal(spawned[0].options.detached, true);
  assert.equal(spawned[0].options.windowsHide, true);
  // One is already running (another live process holds the claim).
  writeFileSync(daemon.DAEMON_LOCK_PATH, JSON.stringify({ pid: process.ppid, started: new Date().toISOString() }));
  assert.equal(start.startNow(), false);
  assert.equal(spawned.length, 1);
});

test("only one background scheduler runs at a time", async () => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(daemon.DAEMON_LOCK_PATH, JSON.stringify({ pid: process.ppid }));
  assert.equal(await daemon.claimDaemon(), false, "a live one holds it");
  writeFileSync(daemon.DAEMON_LOCK_PATH, JSON.stringify({ pid: 2147483646 }));
  assert.equal(await daemon.claimDaemon(), true, "a dead one's claim is taken over");
  assert.equal(daemon.runningDaemon().pid, process.pid);
  await daemon.releaseDaemon();
  assert.equal(existsSync(daemon.DAEMON_LOCK_PATH), false);
  // A claim whose holder stopped beating is a dead one's, even when its PID now belongs to a live program.
  writeFileSync(daemon.DAEMON_LOCK_PATH, JSON.stringify({ pid: process.ppid, beat_ms: daemon.DAEMON_BEAT_MS }));
  assert.equal(daemon.runningDaemon()?.pid, process.ppid, "a fresh claim holds");
  const old = new Date(Date.now() - 48 * 3_600_000);
  utimesSync(daemon.DAEMON_LOCK_PATH, old, old);
  assert.equal(daemon.runningDaemon(), null);
  assert.equal(await daemon.claimDaemon(), true);
  utimesSync(daemon.DAEMON_LOCK_PATH, old, old);
  assert.equal(daemon.beatDaemon(), true);
  assert.ok(Date.now() - statSync(daemon.DAEMON_LOCK_PATH).mtimeMs < 60_000);
  await daemon.releaseDaemon();
});

// #625: the background scheduler claimed its place and never touched the
// claim again, so two minutes later every other process took it for dead.
test("the background scheduler keeps its claim fresh for as long as it holds it", async () => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  const release = await daemon.holdDaemon(daemon.DAEMON_LOCK_PATH, 20);
  assert.equal(typeof release, "function", "the place was free");
  assert.equal(daemon.runningDaemon().pid, process.pid);
  // Its last touch looks ten minutes old: the next beat makes it fresh again.
  const old = new Date(Date.now() - 600_000);
  utimesSync(daemon.DAEMON_LOCK_PATH, old, old);
  const deadline = Date.now() + 10_000;
  while (Date.now() - statSync(daemon.DAEMON_LOCK_PATH).mtimeMs > 60_000 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(Date.now() - statSync(daemon.DAEMON_LOCK_PATH).mtimeMs < 60_000, "the claim was touched again");
  await release();
  assert.equal(existsSync(daemon.DAEMON_LOCK_PATH), false, "giving the place up removes the claim");
  // The beat stopped with it: a claim left there afterwards is not touched.
  writeFileSync(daemon.DAEMON_LOCK_PATH, JSON.stringify({ pid: process.pid, beat_ms: daemon.DAEMON_BEAT_MS }));
  utimesSync(daemon.DAEMON_LOCK_PATH, old, old);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(Date.now() - statSync(daemon.DAEMON_LOCK_PATH).mtimeMs > 60_000);
  rmSync(daemon.DAEMON_LOCK_PATH);
  // Another live one holds the place: nothing is claimed and nothing beats.
  writeFileSync(daemon.DAEMON_LOCK_PATH, JSON.stringify({ pid: process.ppid }));
  assert.equal(await daemon.holdDaemon(daemon.DAEMON_LOCK_PATH, 20), null);
});

const MAIN = fileURLToPath(new URL("../src/main.js", import.meta.url));
// The child keeps this file's data folder: left to itself, a start in an
// empty home makes ~/.orion (#765), which CONFIG_DIR here does not follow.
const childEnv = { ...process.env, HOME: home, USERPROFILE: home, ORION_HOME: CONFIG_DIR };

test("a sign-in start with the switch off exits at once and runs nothing", () => {
  const result = spawnSync(process.execPath, [MAIN, "scheduler", "--sign-in"], { env: childEnv, encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Run when Orion is closed is off; exiting\./);
  assert.equal(existsSync(join(CONFIG_DIR, "scheduler.lock")), false);
});

test("a second background scheduler exits instead of waiting", () => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(daemon.DAEMON_LOCK_PATH, JSON.stringify({ pid: process.ppid }));
  const result = spawnSync(process.execPath, [MAIN, "scheduler"], { env: childEnv, encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Another Orion background scheduler \(pid \d+\) is already running; exiting\./);
});
