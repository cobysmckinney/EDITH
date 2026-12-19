// One schedule store and runner for Orion and each bot's independent tasks.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { botRoster, welcomeSchedule } from "../src/desktop/renderer/bots-view.js";
import { readFileSync } from "node:fs";
import { fixtureHome, removeTree } from "./helpers/fixture-home.js";

const { home, workspace } = fixtureHome("bot-tasks", { workspace: true, env: {
  API_URL: "https://fixture.invalid/v1", API_KEY: "fixture", MODEL: "fixture", TOOL_MODE: "native",
} });
const { CONFIG_DIR, SCHEDULE_PATH } = await import("../src/constants.js");
const { scheduledEntries, storedProfiles } = await import("../src/bot-tasks.js");
const schedule = await import("../src/schedule.js");
const bots = await import("../src/bots.js");
const { default: feature } = await import("../src/features/bots.js");
const { runJobHere } = await import("../src/scheduler.js");
const { writeRunRecord, listRunStems } = await import("../src/run-records.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { listSessions } = await import("../src/sessions.js");
const desktop = await import("../src/desktop/data.js");
const profiles = await import("../src/desktop/bots-data.js");

beforeEach(() => removeTree(CONFIG_DIR));
const make = (name, extra) => bots.createBot({ name, mission: "Prefer sources with dates.", ...extra });
const fields = (name, botId) => ({ name, botId, schedule: "every 2h", prompt: "Summarize the daily news.", approvalMode: "ask" });
const task = (bot, name = "Digest") => schedule.addJob(fields(name, bot.id));

test("the host checks every invite against the current names and supplies only those profiles", () => {
  const inbox = make("Inbox"), research = make("Research");
  bots.writeNotebook(research.id, "Cite sources.");
  const text = "Ask @Research and @Orion.";
  const invited = ids => profiles.invitedBots(text, inbox.id, ids);
  const valid = [research.id, "main"];
  const board = invited(valid);
  assert.equal(board.lead.id, inbox.id);
  assert.equal(board.text, text);
  assert.deepEqual(board.members.map(member => member.id), valid);
  assert.equal(board.members[0].mission, research.prompt);
  assert.equal(board.members[0].notebook, "Cite sources.");
  assert.equal(board.members[1].notebook, undefined);
  for (const ids of [["main", research.id], [inbox.id, "main"], [research.id], [], [...valid, inbox.id]]) {
    assert.throws(() => invited(ids), /mention/);
  }
  assert.throws(() => profiles.invitedBots("/learn @Inbox", null, [inbox.id]), /mention/);
  assert.throws(() => profiles.invitedBots("@Inbox", inbox.id, [inbox.id]), /mention/);
  bots.updateBot(research.id, { name: "Sources" });
  make("Research");
  assert.throws(() => invited(valid), /bot list changed/);
});

test("new tasks stay with their own bot even when another process edits its profile", async () => {
  const a = make("Research", { workspace: home });
  const b = make("Review", { schedule: "every 1h" });
  const other = task(b);
  await Promise.all([
    desktop.createJobFromDesktop(fields("Papers", a.id), workspace),
    desktop.createJobFromDesktop(fields("Industry", a.id), workspace),
    bots.updateBotAsync(a.id, { name: "Scout" }),
  ]);
  const [papers, industry] = bots.tasksOf(a.id).sort((x, y) => y.name.localeCompare(x.name));
  assert.equal(papers.name, "Papers");
  assert.equal(industry.name, "Industry");
  assert.equal(papers.workspace, home, "the task uses its bot's folder");
  assert.equal(bots.findBot(a.id).schedule, null);
  assert.equal(bots.findBot(a.id).name, "Scout");
  assert.equal(schedule.jobRunMode(papers), "auto");
  assert.equal(bots.tasksOf(b.id).length, 1);
  const disk = JSON.parse(readFileSync(SCHEDULE_PATH, "utf8"));
  assert.deepEqual(disk.jobs.map(job => job.id), [a.id, b.id], "an older runner sees only the original jobs");
  assert.equal(disk.jobs[0].bot_tasks.length, 2);
  assert.ok(disk.jobs[0].bot_tasks.every(row => !("ownerBotId" in row)));
  assert.deepEqual(schedule.jobIdsForPruning(), new Set([a.id, b.id, other.id, papers.id, industry.id]));
  await desktop.jobActionFromDesktop(papers.id, "edit", { ...fields("Science", b.id), schedule: "every 1d" });
  await desktop.jobActionFromDesktop(papers.id, "pause");
  assert.equal(schedule.findJob(papers.id).ownerBotId, a.id);
  assert.equal(schedule.findJob(papers.id).enabled, false);
  assert.deepEqual(schedule.findJob(industry.id), industry);
  assert.deepEqual(schedule.findJob(other.id), other);
  assert.equal(bots.findBot(b.id).next_run_at, b.next_run_at);
  assert.equal(desktop.scheduleView().jobs.filter(row => row.botId === a.id).length, 2);
  await assert.rejects(desktop.jobActionFromDesktop(papers.id, "make-bot"), /already belongs/);
  await desktop.jobActionFromDesktop(industry.id, "remove");
  assert.deepEqual(bots.tasksOf(a.id).map(entry => entry.id), [papers.id]);
  assert.equal(bots.findBot(a.id).name, "Scout");
});

test("a starter bot and its first independent task are saved together in the bot's own folder", async () => {
  const firstTask = { ...fields("Daily brief"), schedule: "45 7 * * *", workspace: home };
  const entry = { name: "Briefing", mission: "Summarize the day.", approvalMode: "auto", schedule: null,
    computer: { ownFolder: true, ownBrowser: true }, firstTask };
  const save = overrides => profiles.createBotFromDesktop({ ...entry, ...overrides }, workspace);
  await assert.rejects(save({ firstTask: { ...firstTask, schedule: "bad" } }), /cron|every/i);
  await assert.rejects(save({ firstTask: { ...firstTask, botId: "12345678" } }), /starter task/);
  await assert.rejects(save({ schedule: firstTask.schedule }), /starter task/);
  assert.deepEqual(schedule.readJobs(), []);
  const { created } = await save();
  const [bot, brief] = schedule.readJobs();
  assert.equal(bot.id, created);
  assert.equal(bot.schedule, null);
  assert.deepEqual([brief.name, brief.schedule, brief.ownerBotId, schedule.jobRunMode(brief)], ["Daily brief", "45 7 * * *", created, "auto"]);
  assert.equal(brief.workspace, bot.workspace);
  assert.notEqual(brief.workspace, home);
  assert.notEqual(brief.id, created);
  await desktop.jobActionFromDesktop(brief.id, "remove");
  assert.equal(bots.findBot(created).name, entry.name);
  assert.deepEqual(bots.tasksOf(created), []);
});

test("simultaneous profile saves cannot exceed the bot limit", async () => {
  for (let i = 1; i < 40; i++) make("Scout " + i);
  const saves = await Promise.allSettled(["One", "Two"].map(name => bots.createBotAsync({ name, mission: "Review." })));
  assert.equal(saves.filter(save => save.status === "fulfilled").length, 1);
  assert.match(saves.find(save => save.status === "rejected").reason.message, /At most 40 bots/);
  assert.equal(bots.listBots().length, 40);
});

test("ownership cannot be a task id, unknown id, nested bot or direct job", async () => {
  const bot = make("Scout"), existing = task(bot);
  for (const id of ["bad", "ffffffff0", "00000000", existing.id, false]) {
    await assert.rejects(desktop.createJobFromDesktop(fields("Fake", id), home), /bot/);
  }
  assert.throws(() => schedule.addJob({ ...fields("Invalid", bot.id), kind: "bot" }), /bot/);
  const { ownerBotId, ...stored } = existing;
  assert.equal(ownerBotId, bot.id);
  for (const invalid of [{ ...stored, id: bot.id }, existing, { ...stored, kind: "health" }, { ...stored, bot_tasks: [] }]) {
    assert.throws(() => scheduledEntries([{ ...bot, bot_tasks: [invalid] }]), /Invalid/);
  }
  assert.throws(() => storedProfiles([existing]), /no longer owns/);
  const record = { ...bot, future: 3, bot_tasks: [{ ...stored, future: "preserved" }] };
  assert.deepEqual(storedProfiles(scheduledEntries([record])), [record]);
  const [, rebound] = scheduledEntries([{ ...record, workspace: home }]);
  assert.equal(rebound.workspace, home, "an earlier editor need only update the bot's folder");
  assert.equal(schedule.readJobs().length, 2);
});

test("a specialist's schedule tools use the host's binding, never an owner supplied by the model", () => {
  const a = make("Research"), b = make("Writing");
  const theirs = task(b);
  const tools = feature.handlers;
  const context = { state: { botId: a.id }, approvalMode: () => "ask" };
  const result = tools.schedule_task({ ...fields("Papers", b.id), approvalMode: "auto" }, context);
  assert.equal(result.bot_id, a.id);
  assert.equal(schedule.jobRunMode(schedule.findJob(result.id)), "ask");
  assert.deepEqual(tools.list_scheduled_tasks({}, context).jobs.map(job => job.id), [result.id]);
  assert.equal(tools.list_scheduled_tasks().count, 2);
  assert.match(tools.update_scheduled_task({ id: theirs.id, name: "Oops" }, context).error, /No scheduled task/);
  assert.match(tools.cancel_scheduled_task({ id: theirs.id }, context).error, /No scheduled task/);
  assert.equal(theirs.name, schedule.findJob(theirs.id).name);
  const info = tools.bot_get({ id: a.id });
  assert.equal(info.tasks[0].id, result.id);
  assert.equal(info.task_count, 1);
  assert.equal(info.browser_profile, "shared");
  assert.match(feature.context().text, /Research \(manual\) \+ 1 separate task/);
  assert.match(bots.botChatBrief(a), /Mission schedule: manual[\s\S]*Papers/);
  assert.doesNotMatch(bots.botChatBrief(a), /runs only when asked/);
  assert.doesNotMatch(bots.botChatBrief(b), /Papers/);
  assert.equal(tools.schedule_task(fields("No"), { ...context, headless: () => true }).not_executed, true);
  assert.equal(tools.cancel_scheduled_task({ id: result.id }, context).action, "task_cancelled");
  assert.equal(bots.tasksOf(a.id).length, 0);
});

test("a scheduled task uses its bot's instructions and notebook, saves under its own id and reports to the bot", async () => {
  const bot = make("Scout", { approvalMode: "auto" }), other = make("Writer");
  const job = task(bot, "Papers");
  task(bot, "Other task");
  bots.writeNotebook(bot.id, "- Read the paper, including its appendix.");
  bots.writeNotebook(other.id, "- This belongs to a different bot.");
  let prompt;
  const executeLlmCall = async messages => {
    if (prompt) return finishReply({ role: "assistant", content: "Two articles found." }, "stop");
    prompt = messages.find(message => message.role === "user")?.content;
    return finishReply({ role: "assistant", content: null, tool_calls: [{ id: "note", type: "function",
      function: { name: "bot_notebook", arguments: JSON.stringify({ id: bot.id, notebook: "- Read the appendix. Two articles found." }) } }] }, "tool_calls");
  };
  const result = await runJobHere(job.id, {
    createAgent: (ui, options) => createAgent(ui, { ...options, executeLlmCall, loadCustomTools: async () => [] }),
  });
  assert.equal(result.outcome, "Finished");
  assert.match(prompt, /BOT RUN: "Scout"[\s\S]*Prefer sources with dates[\s\S]*SCHEDULED TASK: "Papers"[\s\S]*Summarize the daily news/);
  assert.match(prompt, /including its appendix/);
  assert.doesNotMatch(prompt, /Other task|different bot/);
  assert.match(bots.readNotebook(bot.id), /Two articles found/);
  assert.equal(bots.getActiveBotRun(), null);
  assert.equal(listRunStems(bot.id).length, 0);
  assert.equal(listRunStems(job.id).length, 1);
  const report = bots.unreportedRuns(bot.id).runs[0];
  assert.equal(report.taskId, job.id);
  assert.ok(report.notebookVersion);
  assert.match(bots.runReportPost(report).text, /Papers[\s\S]*Two articles found/);
  assert.equal(bots.recentRuns(bot.id)[0].session, result.sessionId);
  assert.equal(listSessions().find(item => item.id === result.sessionId).scheduled, job.id);
  assert.equal(profiles.withoutBotSessions(listSessions()).length, 0);
  assert.equal(profiles.botsView().bots.find(item => item.id === bot.id).unreadReports, 1);
  assert.equal(desktop.scheduleView().jobs.find(item => item.id === job.id).newResults, 0);
  assert.equal(bots.unreportedRunCount(other.id), 0);
  await bots.markRunsReportedAsync(bot.id, report.started);
  assert.equal(bots.unreportedRunCount(bot.id), 0);
  await bots.deleteBotAsync(bot.id);
  assert.equal(profiles.withoutBotSessions(listSessions())[0].id, result.sessionId);
  assert.equal(listRunStems(job.id).length, 0);
  assert.deepEqual(schedule.readJobs(), [other]);
});

test("the bot merges reports across jobs in time order and each task retains its own history", () => {
  const bot = make("Scout", { schedule: "0 9 * * 1" });
  const one = task(bot, "Papers"), two = task(bot, "Travel"), other = task(make("News"));
  const report = (job, minutes) => {
    const started = new Date(Date.UTC(2026, 2, 12, 9, minutes)).toISOString();
    writeRunRecord(job, { started, finished: started, outcome: "Finished", reply: String(minutes) });
  };
  report(one, 1); report(two, 2); report(one, 3); report(bot, 4); report(other, 5);
  assert.deepEqual(bots.unreportedRuns(bot.id).runs.map(run => run.report), ["1", "2", "3", "4"]);
  const history = bots.recentRuns(bot.id);
  assert.deepEqual(history.map(run => run.taskName), [undefined, "Papers", "Travel", "Papers"]);
  assert.deepEqual(bots.recentRuns(one.id).map(run => run.report), ["3", "1"]);
  bots.markRunsReported(bot.id, history[2].started);
  assert.deepEqual(bots.unreportedRuns(bot.id).runs.map(run => run.report), ["3", "4"]);
  assert.equal(bots.unreportedRunCount(other.ownerBotId), 1);
  const roster = botRoster(profiles.botsView(), desktop.scheduleView().jobs);
  assert.equal(welcomeSchedule(roster, "2026-03-12T09:00:00.000Z").recentRuns.find(run => run.name === "Travel").jobId, bot.id);
});
