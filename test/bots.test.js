import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-bots-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;

const { CONFIG_DIR, SCHEDULE_RUNS_DIR, BOTS_DIR } = await import("../src/constants.js");
const schedule = await import("../src/schedule.js");
const bots = await import("../src/bots.js");
const { default: botsFeature } = await import("../src/features/bots.js");
const { startScheduler, runJobHere } = await import("../src/scheduler.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { SUBAGENT_EXCLUDED_TOOLS } = await import("../src/agent/subagents.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { toolGroupOf } = await import("../src/toolsets.js");
const botsData = await import("../src/desktop/bots-data.js");
const data = await import("../src/desktop/data.js");
const { botStatus, runTone, botScheduleText, botSidebarView } = await import("../src/desktop/renderer/bots-view.js");

after(() => {
  process.chdir(originalCwd);
  process.env = originalEnv;
  rmSync(fixture, { recursive: true, force: true, maxRetries: 5 });
});

beforeEach(() => {
  rmSync(CONFIG_DIR, { recursive: true, force: true });
  bots.setActiveBotRun(null);
});

const final = (text) => finishReply({ role: "assistant", content: text }, "stop");
const call = (name, args) => finishReply({ role: "assistant", content: null,
  tool_calls: [{ id: `call-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");

function writeRun(id, started, outcome, report) {
  const directory = join(SCHEDULE_RUNS_DIR, id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${started.replace(/[:.]/g, "-")}.md`),
    `# Bot\n\n- Started: ${started}\n- Finished: ${started}\n- Outcome: ${outcome}\n- Session: s-${outcome}\n\n## Report\n\n${report}\n`);
}

test("an on-demand bot has no schedule and stays out of the scheduled-task views", () => {
  const bot = bots.createBot({ name: "Inbox  triage", mission: "Sort my inbox." });
  assert.equal(bot.kind, "bot");
  assert.equal(bot.name, "Inbox triage");
  assert.equal(bot.schedule, null);
  assert.equal(bot.next_run_at, null);
  assert.equal(bot.enabled, true);
  schedule.addJob({ name: "Plain job", schedule: "every 1h", prompt: "Check." });
  assert.deepEqual(schedule.listScheduledTasksTool().jobs.map((job) => job.name), ["Plain job"]);
  assert.deepEqual(data.scheduleView().jobs.map((job) => job.name), ["Plain job"]);
  assert.match(schedule.cancelScheduledTaskTool({ id: bot.id }).error, /is a bot/);
  assert.throws(() => data.jobActionFromDesktop(bot.id, "remove"), /no longer exists/);
  assert.equal(data.overviewView().bots, 1);
  assert.equal(data.overviewView().jobs, 1);
  assert.match(schedule.describeJob(bot), /\(bot\)\n  on demand/);
});

test("ordinary scheduled tasks still require a schedule", () => {
  assert.throws(() => schedule.addJob({ name: "No schedule", prompt: "x" }));
  assert.throws(() => schedule.addJob({ name: "Manual", schedule: "manual", prompt: "x" }));
});

test("bot schedules can be set, cleared, paused and queued", () => {
  const now = Date.parse("2026-11-24T10:00:00Z");
  const bot = bots.createBot({ name: "Prices", mission: "Check prices.", schedule: "every 2h" });
  assert.equal(bot.schedule, "every 2h");
  assert.ok(bot.next_run_at);
  const manual = bots.updateBot(bot.id, { schedule: "manual" }, now);
  assert.equal(manual.schedule, null);
  assert.equal(manual.next_run_at, null);
  const queued = bots.queueBotRun(bot.id, now);
  assert.equal(queued.next_run_at, new Date(now).toISOString());
  // A schedule edit keeps a queued run.
  assert.equal(bots.updateBot(bot.id, { schedule: "every 1d" }, now + 1).next_run_at, new Date(now).toISOString());
  const paused = bots.updateBot(bot.id, { enabled: false }, now + 2);
  assert.equal(paused.enabled, false);
  assert.equal(paused.next_run_at, null);
  const resumed = bots.updateBot(bot.id, { enabled: true }, now + 3);
  assert.equal(Date.parse(resumed.next_run_at), now + 3 + 86_400_000);
  assert.throws(() => bots.updateBot(bot.id, { schedule: "sometimes" }), /cron|every/i);
  assert.throws(() => bots.updateBot(bot.id, { mission: "  " }), /mission/);
  assert.equal(bots.findBot(bot.id).prompt, "Check prices.");
});

test("a finished bot run keeps the bot active and waiting", async () => {
  const bot = bots.createBot({ name: "Once", mission: "Do it." });
  bots.queueBotRun(bot.id, Date.now() - 1_000);
  const ran = [];
  const scheduler = startScheduler({ intervalMs: 60_000, runJob: async (job) => { ran.push(job.id); return { outcome: "Finished", sessionId: "s1" }; } });
  try { await scheduler.tick(); } finally { scheduler.stop(); }
  assert.deepEqual(ran, [bot.id]);
  const after = bots.findBot(bot.id);
  assert.equal(after.enabled, true);
  assert.equal(after.next_run_at, null);
  assert.equal(after.runs, 1);
  assert.equal(after.last_status, "Finished");
});

test("editing a bot without changing its schedule does not postpone its next run", () => {
  const now = Date.parse("2026-11-24T10:00:00Z");
  const bot = bots.createBot({ name: "Daily", mission: "Check.", schedule: "every 1d" });
  const due = bots.findBot(bot.id).next_run_at;
  // The desktop edit form always sends the schedule along with the name.
  const renamed = bots.updateBot(bot.id, { name: "Daily check", schedule: "every 1d" }, now);
  assert.equal(renamed.name, "Daily check");
  assert.equal(renamed.next_run_at, due);
  assert.notEqual(bots.updateBot(bot.id, { schedule: "every 2d" }, now).next_run_at, due);
});

test("Run now on a paused bot runs it once and leaves it paused", async () => {
  const bot = bots.createBot({ name: "Paused", mission: "Do it.", schedule: "0 17 * * 5" });
  bots.updateBot(bot.id, { enabled: false });
  bots.queueBotRun(bot.id, Date.now() - 1_000);
  const ran = [];
  const scheduler = startScheduler({ intervalMs: 60_000, runJob: async (job) => { ran.push(job.id); return { outcome: "Finished", sessionId: "s1" }; } });
  try { await scheduler.tick(); } finally { scheduler.stop(); }
  assert.deepEqual(ran, [bot.id]);
  const after = bots.findBot(bot.id);
  assert.equal(after.enabled, false);
  assert.equal(after.next_run_at, null);
  assert.equal(after.pause_after_run, undefined);
  assert.equal(after.runs, 1);
  // Resuming by hand puts it back on its schedule.
  assert.ok(bots.updateBot(bot.id, { enabled: true }).next_run_at);
});

test("the notebook keeps one earlier version and refuses secrets and oversize text", () => {
  const bot = bots.createBot({ name: "Notes", mission: "Learn." });
  assert.equal(bots.readNotebook(bot.id), "");
  assert.deepEqual(bots.writeNotebook(bot.id, "## Steps\n- one\n"), { changed: true, chars: 14 });
  assert.equal(bots.writeNotebook(bot.id, "## Steps\n- one").changed, false);
  bots.writeNotebook(bot.id, "## Steps\n- one\n- two");
  assert.equal(bots.notebookInfo(bot.id).hasPrevious, true);
  assert.equal(bots.restorePreviousNotebook(bot.id), "## Steps\n- one");
  assert.equal(bots.restorePreviousNotebook(bot.id), "## Steps\n- one\n- two");
  assert.throws(() => bots.writeNotebook(bot.id, "the password is hunter2hunter2"), /secrets/);
  assert.throws(() => bots.writeNotebook(bot.id, "x".repeat(bots.MAX_NOTEBOOK_CHARS + 1)), /limited/);
  assert.equal(bots.readNotebook(bot.id), "## Steps\n- one\n- two");
  assert.throws(() => bots.readNotebook("../etc"), /Invalid bot id/);
});

test("deleting a bot removes its notebook and run records", () => {
  const bot = bots.createBot({ name: "Gone", mission: "Temporary." });
  bots.writeNotebook(bot.id, "notes");
  writeRun(bot.id, "2026-11-24T08:00:00.000Z", "Finished", "ok");
  bots.deleteBot(bot.id);
  assert.equal(bots.findBot(bot.id), null);
  assert.equal(existsSync(join(BOTS_DIR, `${bot.id}.md`)), false);
  assert.equal(existsSync(join(SCHEDULE_RUNS_DIR, bot.id)), false);
});

test("the run prompt carries the mission, notebook and recent runs", () => {
  const bot = bots.createBot({ name: "Inbox", mission: "Triage unread mail." });
  const first = bots.botRunPrompt(bot);
  assert.match(first, /BOT RUN: "Inbox" \(bot id [a-f0-9]{8}\), run 1/);
  assert.match(first, /MISSION[^\n]*\nTriage unread mail\./);
  assert.match(first, /first run/);
  assert.match(first, new RegExp(`call bot_notebook with id "${bot.id}"`));
  bots.writeNotebook(bot.id, "- Newsletters live under Promotions.");
  writeRun(bot.id, "2026-11-23T08:00:00.000Z", "Finished", "Archived 4.\nTwo need replies.");
  writeRun(bot.id, "2026-11-24T08:00:00.000Z", "Partial", "Could not open Outlook.");
  const later = bots.botRunPrompt({ ...bots.findBot(bot.id), runs: 2 });
  assert.match(later, /run 3/);
  assert.match(later, /NOTEBOOK[^\n]*\n- Newsletters live under Promotions\./);
  assert.match(later, /RECENT RUNS[^\n]*\n- .*Partial · Could not open Outlook\.\n- .*Finished · Archived 4\. Two need replies\./);
  assert.doesNotMatch(later, /first run matters/);
});

test("unattended runs cannot manage bots, and a bot may write only its own notebook", async () => {
  const mine = bots.createBot({ name: "Mine", mission: "a" });
  const other = bots.createBot({ name: "Other", mission: "b" });
  const assess = (name, args, headless) => botsFeature.assess[name](args, { headless });
  assert.equal(assess("bot_create", { name: "x", mission: "y" }, false), null);
  assert.match(assess("bot_create", { name: "x", mission: "y" }, true).blocked.error, /not available in unattended runs/);
  assert.match(assess("bot_notebook", { id: mine.id, notebook: "n" }, true).blocked.error, /scheduled task/);
  bots.setActiveBotRun(mine.id);
  assert.equal(assess("bot_notebook", { id: mine.id, notebook: "n" }, true), null);
  assert.match(assess("bot_notebook", { id: other.id, notebook: "n" }, true).blocked.error, /its own notebook/);
  assert.match(assess("bot_run", { id: mine.id }, true).blocked.error, /unattended/);
  // The handlers enforce the same rule.
  const handler = botsFeature.handlers.bot_notebook;
  assert.match(handler({ id: other.id, notebook: "n" }, { headless: () => true }).error, /its own notebook/);
  assert.equal(handler({ id: mine.id, notebook: "learned" }, { headless: () => true }).action, "notebook_saved");
  assert.equal(botsFeature.handlers.bot_get({ id: mine.id }).notebook, "learned");
});

test("bot tools are an on-demand group, notebook writes skip approval, and subagents cannot manage bots", () => {
  for (const name of ["bot_create", "bot_list", "bot_get", "bot_update", "bot_run", "bot_notebook", "bot_delete"]) {
    assert.equal(toolGroupOf(name), "bots", name);
    assert.ok(TOOL_DEFINITIONS.some((definition) => definition.function.name === name), name);
  }
  assert.equal(TOOL_DEFINITIONS.find((definition) => definition.function.name === "bot_notebook").approval, "never");
  assert.equal(TOOL_DEFINITIONS.find((definition) => definition.function.name === "bot_list").effect, "read-only");
  assert.equal(TOOL_DEFINITIONS.find((definition) => definition.function.name === "bot_create").effect, "mutating");
  for (const name of ["bot_create", "bot_update", "bot_run", "bot_notebook", "bot_delete"]) assert.ok(SUBAGENT_EXCLUDED_TOOLS.has(name), name);
});

test("tool handlers create, list, update, run and delete bots", () => {
  const { handlers } = botsFeature;
  const created = handlers.bot_create({ name: "Portal", mission: "Check the supplier portal for new orders.", schedule: "0 9 * * 1-5" });
  assert.equal(created.action, "bot_created");
  assert.equal(created.schedule, "0 9 * * 1-5");
  assert.equal(handlers.bot_list().count, 1);
  assert.match(handlers.bot_create({ name: "Bad", mission: "x", schedule: "whenever" }).error, /cron|every/i);
  assert.equal(handlers.bot_update({ id: created.id, schedule: "manual", allow_computer: true }).schedule, "manual");
  assert.equal(handlers.bot_run({ id: created.id }).action, "bot_queued");
  assert.match(handlers.bot_get({ id: "nope" }).error, /Invalid bot id/);
  const job = schedule.addJob({ name: "Plain", schedule: "every 1h", prompt: "x" });
  assert.match(handlers.bot_get({ id: job.id }).error, /No bot/);
  assert.equal(handlers.bot_delete({ id: created.id }).action, "bot_deleted");
  assert.equal(handlers.bot_list().count, 0);
  assert.equal(botsFeature.context().text, "");
});

test("the BOTS context lists bots for the model", () => {
  const bot = bots.createBot({ name: "Weekly review", mission: "Review the week.", schedule: "0 17 * * 5" });
  bots.updateBot(bot.id, { enabled: false });
  // No run count: the block is part of the cached prefix of every chat.
  assert.match(botsFeature.context().text, new RegExp(`- ${bot.id} Weekly review \\(0 17 \\* \\* 5, paused\\)\\n`));
});

test("a bot run reads its notebook and saves what it learned", async () => {
  const bot = bots.createBot({ name: "Price watch", mission: "Report the widget price." });
  bots.writeNotebook(bot.id, "- Price is on the pricing page.");
  let firstPrompt = "";
  let step = 0;
  const api = async (messages) => {
    firstPrompt ||= String(messages.find((message) => message.role === "user")?.content ?? "");
    step++;
    if (step === 1) return call("bot_notebook", { id: bot.id, notebook: "- Price is on the pricing page.\n- Last seen: $4." });
    return final("Widgets cost $4.");
  };
  const notifications = [];
  const result = await runJobHere(bot.id, {
    createAgent: (ui, deps) => createAgent(ui, { ...deps, executeLlmCall: api, loadCustomTools: async () => [] }),
    notify: async (args) => { notifications.push(args); },
  });
  assert.equal(result.outcome, "Finished");
  assert.match(firstPrompt, /BOT RUN: "Price watch"[\s\S]*Price is on the pricing page/);
  assert.equal(bots.readNotebook(bot.id), "- Price is on the pricing page.\n- Last seen: $4.");
  assert.equal(bots.getActiveBotRun(), null);
  const { listSessions } = await import("../src/sessions.js");
  assert.equal(listSessions().find((entry) => entry.id === result.sessionId).title, "[Bot] Price watch");
  assert.equal(bots.recentRuns(bot.id)[0].report, "Widgets cost $4.");
  assert.deepEqual(notifications, [{ title: "EDITH · Price watch", message: "Widgets cost $4." }]);
});

test("desktop bot data validates input and reports bots with their notebook and runs", () => {
  assert.throws(() => botsData.createBotFromDesktop({ name: "x" }, workspace), /Invalid bot/);
  const view = botsData.createBotFromDesktop({ name: "Desk", mission: "Tidy downloads.", schedule: null, allowComputer: false }, workspace);
  const [bot] = view.bots;
  assert.equal(view.created, bot.id);
  assert.equal(bot.schedule, null);
  assert.equal(bot.workspace, workspace);
  assert.match(bot.teachPrompt, /Teach bot "Desk"/);
  assert.equal(view.limits.notebook, bots.MAX_NOTEBOOK_CHARS);
  botsData.botActionFromDesktop(bot.id, "notebook", "- Downloads is C:\\Users\\me\\Downloads");
  const edited = botsData.botActionFromDesktop(bot.id, "edit", { name: "Desk tidy", mission: "Tidy.", schedule: "every 1d", allowComputer: true }).bots[0];
  assert.equal(edited.name, "Desk tidy");
  assert.equal(edited.schedule, "every 1d");
  assert.equal(edited.allowComputer, true);
  assert.match(edited.notebook, /Downloads/);
  assert.equal(botsData.botActionFromDesktop(bot.id, "pause").bots[0].enabled, false);
  assert.throws(() => botsData.botActionFromDesktop(bot.id, "explode"), /Unknown bot action/);
  assert.throws(() => botsData.botActionFromDesktop("../x", "run"), /no longer exists/);
  assert.equal(botsData.botActionFromDesktop(bot.id, "remove").bots.length, 0);
});

test("bots view helpers", () => {
  assert.equal(runTone("Finished"), "good");
  assert.equal(runTone("Partial"), "warn");
  assert.equal(runTone("Crashed"), "bad");
  assert.equal(botStatus({ enabled: true, lastStatus: "running" }).label, "Running");
  assert.equal(botStatus({ enabled: false }).label, "Paused");
  assert.deepEqual(botStatus({ enabled: true, lastStatus: "Failed", lastError: " boom " }), { label: "Failed", className: "tag tag-rose", error: "boom" });
  assert.equal(botStatus({ enabled: true, schedule: null, nextRunAt: "2026-01-01T00:00:00Z" }).label, "Queued");
  assert.equal(botStatus({ enabled: true, lastStatus: "Finished", schedule: "every 1h", nextRunAt: "x" }), null);
  assert.equal(botScheduleText({ schedule: null }), "On demand");
  assert.equal(botScheduleText({ schedule: "every 2h" }, (spec) => spec.toUpperCase()), "EVERY 2H");
});

test("sidebar bot rows say what the bot is doing or does next", () => {
  const when = (iso) => `at ${iso}`;
  assert.deepEqual(botSidebarView({ enabled: true, lastStatus: "running" }, when), { tone: "working", sub: "Running" });
  assert.deepEqual(botSidebarView({ enabled: false, nextRunAt: "x" }, when), { tone: "paused", sub: "Paused" });
  assert.deepEqual(botSidebarView({ enabled: true, lastStatus: "Failed" }, when), { tone: "error", sub: "Failed" });
  assert.deepEqual(botSidebarView({ enabled: true, lastStatus: "Partial" }, when), { tone: "warn", sub: "Partial" });
  assert.deepEqual(botSidebarView({ enabled: true, schedule: null, nextRunAt: "x" }, when), { tone: "idle", sub: "Queued" });
  assert.deepEqual(botSidebarView({ enabled: true, schedule: "every 1h", nextRunAt: "9", lastStatus: "Finished" }, when), { tone: "idle", sub: "Next at 9" });
  assert.deepEqual(botSidebarView({ enabled: true, schedule: null, lastRunAt: "8" }, when), { tone: "idle", sub: "Last ran at 8" });
  assert.deepEqual(botSidebarView({ enabled: true, schedule: null }, when), { tone: "idle", sub: "On demand" });
  assert.deepEqual(botSidebarView({ enabled: true, schedule: "every 1h" }, when), { tone: "idle", sub: "Not run yet" });
});
