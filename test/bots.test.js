import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome, removeTree } from "./helpers/fixture-home.js";

const { workspace } = fixtureHome("bots", { workspace: true, env: {
  API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native",
} });

const { CONFIG_DIR, SCHEDULE_RUNS_DIR, BOTS_DIR } = await import("../src/constants.js");
const schedule = await import("../src/schedule.js");
const bots = await import("../src/bots.js");
const { default: botsFeature } = await import("../src/features/bots.js");
const { startScheduler, runJobHere } = await import("../src/scheduler.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
const { availableToSubagents } = await import("../src/agent/subagents.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { toolGroupOf } = await import("../src/toolsets.js");
const botsData = await import("../src/desktop/bots-data.js");
const data = await import("../src/desktop/data.js");
const { botStatus, runTone, botScheduleText, botSidebarView, botChatOf, chatsWithoutBots, botChatStarters, latestReport, waitingReportsText } = await import("../src/desktop/renderer/bots-view.js");
const sessions = await import("../src/sessions.js");
const { reviewPrompt, parseReview, createChatReviewer, botChatReviewsIdle, reviewBotChat } = await import("../src/bot-chat-review.js");

beforeEach(() => {
  removeTree(CONFIG_DIR);
  bots.setActiveBotRun(null);
});

const call = (name, args) => finishReply({ role: "assistant", content: null,
  tool_calls: [{ id: `call-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");

function writeRun(id, started, outcome, report) {
  const directory = join(SCHEDULE_RUNS_DIR, id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${started.replace(/[:.]/g, "-")}.md`),
    `# Bot\n\n- Started: ${started}\n- Finished: ${started}\n- Outcome: ${outcome}\n- Session: s-${outcome}\n\n## Report\n\n${report}\n`);
}

test("an on-demand bot has no schedule and stays out of the scheduled-task views", async () => {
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
  await assert.rejects(() => data.jobActionFromDesktop(bot.id, "remove"), /no longer exists/);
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
  assert.deepEqual(bots.writeNotebook(bot.id, "## Steps\n- one\n"), { changed: true, chars: 14, version: 1 });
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

test("bot tools are an on-demand group, a bot run's own notebook write skips approval, and subagents cannot manage bots", () => {
  for (const name of ["bot_create", "bot_list", "bot_get", "bot_update", "bot_run", "bot_notebook", "bot_delete"]) {
    assert.equal(toolGroupOf(name), "bots", name);
    assert.ok(TOOL_DEFINITIONS.some((definition) => definition.function.name === name), name);
  }
  const notebookApproval = TOOL_DEFINITIONS.find((definition) => definition.function.name === "bot_notebook").approval;
  const bot = bots.createBot({ name: "Approval", mission: "a" });
  assert.equal(notebookApproval({ id: bot.id, notebook: "n" }), undefined, "outside the bot's run it follows the approval mode");
  bots.setActiveBotRun(bot.id);
  assert.equal(notebookApproval({ id: bot.id, notebook: "n" }), "never");
  bots.setActiveBotRun(null);
  assert.equal(TOOL_DEFINITIONS.find((definition) => definition.function.name === "bot_list").effect, "read-only");
  assert.equal(TOOL_DEFINITIONS.find((definition) => definition.function.name === "bot_create").effect, "mutating");
  const definitionOf = (name) => TOOL_DEFINITIONS.find((definition) => definition.function.name === name);
  for (const name of ["bot_create", "bot_update", "bot_run", "bot_notebook", "bot_delete"]) assert.equal(availableToSubagents(definitionOf(name)), false, name);
  for (const name of ["bot_list", "bot_get"]) assert.equal(availableToSubagents(definitionOf(name)), true, name);
});

test("tool handlers create, list, update, run and delete bots", () => {
  const { handlers } = botsFeature;
  const created = handlers.bot_create({ name: "Portal", mission: "Check the supplier portal for new orders.", schedule: "0 9 * * 1-5" });
  assert.equal(created.action, "bot_created");
  assert.equal(created.browser_profile, "separate");
  assert.equal(created.task_count, 1);
  assert.match(created.note, /sign in from that bot/);
  const portal = bots.findBot(created.id);
  assert.match(bots.botRunPrompt(portal), /separate browser sign-ins/);
  assert.match(bots.botChatBrief(portal), /separate browser sign-ins/);
  assert.equal(created.schedule, "0 9 * * 1-5");
  assert.equal(handlers.bot_list().count, 1);
  assert.match(handlers.bot_create({ name: "Bad", mission: "x", schedule: "whenever" }).error, /cron|every/i);
  const manual = handlers.bot_update({ id: created.id, schedule: "manual" });
  assert.equal(manual.schedule, "manual");
  assert.equal(manual.task_count, 0);
  assert.equal(handlers.bot_run({ id: created.id }).action, "bot_queued");
  assert.match(handlers.bot_get({ id: "nope" }).error, /Invalid bot id/);
  const job = schedule.addJob({ name: "Plain", schedule: "every 1h", prompt: "x" });
  assert.match(handlers.bot_get({ id: job.id }).error, /No bot/);
  const args = { id: created.id };
  const review = TOOL_DEFINITIONS.find(def => def.function.name === "bot_delete").approvalDetail;
  assert.equal(handlers.bot_delete(args).not_executed, true);
  assert.match(review(args).approval_text, /Portal/);
  assert.equal(handlers.bot_delete(args).action, "bot_deleted");
  assert.equal(handlers.bot_list().count, 0);
  assert.equal(botsFeature.context().text, "");
});

test("bot deletion through a message protects the task list shown at approval", async t => {
  const bot = bots.createBot({ name: "Price watch", mission: "Report the widget price.", schedule: "every 2h" });
  const add = () => schedule.addJob({ name: "Evening", botId: bot.id, prompt: "Read prices.", schedule: "every 1d" });
  const first = add();
  const { createDesktopUI } = await import("../src/desktop/ui.js");
  const ui = createDesktopUI(() => {});
  const prompts = [];
  ui.confirmTool = async request => {
    prompts.push(request.approval_text);
    if (prompts.length === 1) { schedule.removeJob(first.id); add(); }
    return true;
  };
  let deleting = false;
  const agent = createAgent(ui, { processHooks: false, loadCustomTools: async () => [],
    executeLlmCall: async () => (deleting = !deleting) ? call("bot_delete", { id: bot.id }) : final("Reviewed.") });
  t.after(() => agent.quit());
  await agent.start();
  agent.featureAction("bindBotChat", bot.id);
  await agent.submit("Delete this bot.");
  assert.match(prompts[0], /Price watch and its 2 scheduled tasks/);
  assert.ok(bots.findBot(bot.id));
  assert.equal(bots.tasksOf(bot.id).length, 1);
  await agent.submit("Delete the bot and the new task.");
  assert.equal(prompts.length, 2);
  assert.equal(bots.findBot(bot.id), null);
  assert.equal(bots.tasksOf(bot.id).length, 0);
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
  // Said in the bot's chat and not in the notebook yet: the run is shown it.
  bots.recordChatExchange(bot.id, { user: "Report the price in dollars.", reply: "Will do." });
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
  assert.match(firstPrompt, /FROM YOUR CHAT WITH THE USER[\s\S]*USER: Report the price in dollars\./);
  assert.deepEqual(bots.pendingChat(bot.id), [], "the run rewrote the notebook, so the chat is taken in");
  assert.equal(bots.readNotebook(bot.id), "- Price is on the pricing page.\n- Last seen: $4.");
  assert.equal(bots.getActiveBotRun(), null);
  const { listSessions } = await import("../src/sessions.js");
  assert.equal(listSessions().find((entry) => entry.id === result.sessionId).title, "[Bot] Price watch");
  // History leaves out a bot's runs: the run leaves no recovery record behind.
  const { withoutBotSessions } = await import("../src/desktop/bots-data.js");
  assert.deepEqual(withoutBotSessions(listSessions()).filter((entry) => /BOT RUN/.test(entry.title)), []);
  assert.deepEqual(listSessions().filter((entry) => entry.recovery && /BOT RUN/.test(entry.title)), []);
  assert.equal(bots.recentRuns(bot.id)[0].report, "Widgets cost $4.");
  assert.deepEqual(notifications, [{ title: "Orion · Price watch", message: "Widgets cost $4." }]);
});

test("desktop bot data validates input and reports bots with their notebook and runs", async () => {
  await assert.rejects(() => botsData.createBotFromDesktop({ name: "x" }, workspace), /Invalid bot/);
  const view = await botsData.createBotFromDesktop({ name: "Desk", mission: "Tidy downloads.", schedule: null }, workspace);
  const [bot] = view.bots;
  assert.equal(view.created, bot.id);
  assert.equal(bot.schedule, null);
  assert.equal(bot.workspace, workspace);
  // Teaching happens in the bot's own chat, which already knows the bot.
  assert.match(bot.teachPrompt, /^Carry out your mission now with me watching\./);
  assert.equal(view.limits.notebook, bots.MAX_NOTEBOOK_CHARS);
  await botsData.botActionFromDesktop(bot.id, "notebook", "- Downloads is C:\\Users\\me\\Downloads");
  const edited = (await botsData.botActionFromDesktop(bot.id, "edit", { name: "Desk tidy", mission: "Tidy.", schedule: "every 1d" })).bots[0];
  assert.equal(edited.name, "Desk tidy");
  assert.equal(edited.schedule, "every 1d");
  assert.match(edited.notebook, /Downloads/);
  assert.equal((await botsData.botActionFromDesktop(bot.id, "pause")).bots[0].enabled, false);
  await assert.rejects(() => botsData.botActionFromDesktop(bot.id, "explode"), /Unknown bot action/);
  await assert.rejects(() => botsData.botActionFromDesktop("../x", "run"), /no longer exists/);
  assert.equal((await botsData.botActionFromDesktop(bot.id, "remove")).bots.length, 0);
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

// --- A bot's chat ------------------------------------------------------------

test("a bot's chat brief says who the bot is and carries its mission, notebook and run reports", () => {
  const bot = bots.createBot({ name: "Inbox triage", mission: "Sort my inbox.", schedule: "0 8 * * 1-5" });
  bots.writeNotebook(bot.id, "- Newsletters go to Read later.");
  writeRun(bot.id, "2026-01-01T08:00:00.000Z", "Partial", "Could not open the inbox.");
  writeRun(bot.id, "2026-01-02T08:00:00.000Z", "Finished", "Three emails need a reply.\n\n1. Ana about the invoice.");
  const brief = bots.botChatBrief(bots.findBot(bot.id));
  assert.match(brief, new RegExp(`chat with their bot "Inbox triage" \\(bot id ${bot.id}\\)\\. You are that bot`));
  assert.match(brief, /Schedule: 0 8 \* \* 1-5 · next run /);
  assert.match(brief, /MISSION \(set by the user\)\nSort my inbox\./);
  assert.match(brief, /NOTEBOOK[^\n]*\n- Newsletters go to Read later\./);
  // The newest report is whole (the user may ask about any line of it); older ones are one line.
  assert.match(brief, /· Finished\nThree emails need a reply\.\n\n1\. Ana about the invoice\./);
  assert.match(brief, /· Partial · Could not open the inbox\./);
  assert.ok(brief.indexOf("Three emails") < brief.indexOf("Could not open"));
  // Lessons must reach the notebook: unattended runs never see the chat.
  assert.match(brief, new RegExp(`bot_notebook with id "${bot.id}"`));
  const fresh = bots.createBot({ name: "New", mission: "Do it." });
  const empty = bots.botChatBrief(fresh);
  assert.match(empty, /Schedule: none \(runs only when asked\) · never run/);
  assert.match(empty, /\(empty: nothing learned yet\)/);
  assert.match(empty, /\(no unattended runs yet\)/);
});

test("a chat bound to a bot gets the brief, keeps the bots tools loaded and saves the bot with its conversation", () => {
  const bot = bots.createBot({ name: "Price watch", mission: "Report the widget price." });
  const state = botsFeature.createState();
  assert.deepEqual(botsFeature.turnNotes(state), {});
  assert.deepEqual(botsFeature.requiredGroups(state), []);
  assert.equal(botsFeature.session.save(state), null);
  assert.throws(() => botsFeature.actions.bindBotChat(state, "../x"), /Invalid bot id/);
  assert.equal(botsFeature.actions.bindBotChat(state, bot.id), bot.id);
  assert.match(botsFeature.turnNotes(state)["Bot chat"], /their bot "Price watch"/);
  assert.deepEqual(botsFeature.requiredGroups(state), ["bots"]);
  assert.equal(botsFeature.session.save(state), bot.id);
  assert.equal(botsFeature.session.field, "botChat");
  assert.equal(botsFeature.session.validate(bot.id), bot.id);
  // A malformed pointer is dropped; the conversation it came with still loads.
  assert.equal(botsFeature.session.validate("nope"), null);
  assert.equal(sessions.serializeSession({ messages: [{ role: "user", content: "hi" }], botChat: "../x" }).botChat, null);
  // A resumed or new conversation never changes which bot the chat is with.
  botsFeature.session.restore(state, undefined, {});
  assert.equal(state.botId, bot.id);
  // Once the bot is deleted the chat is an ordinary one.
  bots.deleteBot(bot.id);
  assert.deepEqual(botsFeature.turnNotes(state), {});
  assert.deepEqual(botsFeature.requiredGroups(state), []);
  assert.equal(botsFeature.actions.bindBotChat(state, null), null);
});

test("a bound agent tells the model it is the bot and records the bot in its session", async () => {
  const bot = bots.createBot({ name: "Price watch", mission: "Report the widget price." });
  bots.writeNotebook(bot.id, "- Price is on the pricing page.");
  const requests = [];
  // A chat's UI, as the desktop gives each chat (a headless UI marks an unattended run).
  const { createDesktopUI } = await import("../src/desktop/ui.js");
  const agent = createAgent(createDesktopUI(() => {}), { processHooks: false, loadCustomTools: async () => [],
    executeLlmCall: async (messages) => { requests.push(JSON.stringify(messages)); return final("It was $4."); } });
  await agent.start();
  assert.equal(agent.featureAction("bindBotChat", bot.id), bot.id);
  assert.equal(agent.featureAction("no-such-action"), undefined);
  await agent.submit("What did you find?");
  assert.match(requests[0], /BOT CHAT\\nThis conversation is the user's chat with their bot \\"Price watch\\"/);
  assert.match(requests[0], /Price is on the pricing page/);
  const snapshot = agent.sessionSnapshot();
  assert.equal(snapshot.botChat, bot.id);
  assert.ok(snapshot.toolGroups.includes("bots"), "the bots tools are loaded without load_tools");
  // The brief is turn context: it is never stored in the conversation.
  assert.ok(!JSON.stringify(agent.conversation).includes("You are that bot"));
  // What was said is queued for the notebook review; an ordinary chat queues nothing.
  assert.deepEqual(bots.pendingChat(bot.id).map(({ user, reply }) => [user, reply]), [["What did you find?", "It was $4."]]);
  agent.featureAction("bindBotChat", null);
  await agent.submit("And now?");
  assert.ok(!requests.at(-1).includes("BOT CHAT"));
  assert.equal(bots.pendingChat(bot.id).length, 1);
  await agent.quit();
});

// --- Run reports in the bot's chat ------------------------------------------------

test("a bot's chat is owed the report of every run it has not been given", async () => {
  const bot = bots.createBot({ name: "Orders", mission: "List new orders." });
  assert.equal(bots.unreportedRunCount(bot.id), 0);
  assert.deepEqual(bots.unreportedRuns(bot.id), { runs: [], earlier: 0 });
  // A chat that was never given a report is owed the newest run only, not the bot's whole past.
  writeRun(bot.id, "2026-03-01T08:00:00.000Z", "Finished", "One order.");
  writeRun(bot.id, "2026-03-02T08:00:00.000Z", "Partial", "The portal was down.");
  assert.equal(bots.unreportedRunCount(bot.id), 1);
  assert.deepEqual(bots.unreportedRuns(bot.id).runs.map((run) => [run.started, run.outcome, run.report]),
    [["2026-03-02T08:00:00.000Z", "Partial", "The portal was down."]]);
  assert.equal(botsData.botsView().bots.find((item) => item.id === bot.id).unreadReports, 1);
  bots.markRunsReported(bot.id, "2026-03-02T08:00:00.000Z");
  assert.equal(bots.unreportedRunCount(bot.id), 0);
  // Later runs are owed oldest first; marking an earlier run never moves the marker back.
  writeRun(bot.id, "2026-03-03T08:00:00.000Z", "Finished", "Two orders.");
  writeRun(bot.id, "2026-03-04T08:00:00.000Z", "Finished", "No orders.");
  bots.markRunsReported(bot.id, "2026-03-01T08:00:00.000Z");
  assert.deepEqual(bots.unreportedRuns(bot.id).runs.map((run) => run.report), ["Two orders.", "No orders."]);
  assert.equal(botsData.botChatDirectory.reports(bot.id).runs.length, 2);
  assert.equal(await botsData.botChatDirectory.reported(bot.id, "2026-03-03T08:00:00.000Z"), true);
  assert.equal(await botsData.botChatDirectory.reported("ffffffff", "2026-03-03T08:00:00.000Z"), false, "an unknown bot has no marker");
  assert.deepEqual(bots.unreportedRuns(bot.id).runs.map((run) => run.report), ["No orders."]);
  // A long absence: the newest few are given, the rest are counted.
  for (let day = 10; day < 10 + bots.MAX_REPORTS_AT_ONCE + 2; day++) writeRun(bot.id, `2026-03-${day}T08:00:00.000Z`, "Finished", `Day ${day}.`);
  const owed = bots.unreportedRuns(bot.id);
  assert.equal(owed.runs.length, bots.MAX_REPORTS_AT_ONCE);
  assert.equal(owed.earlier, 3);
  assert.equal(owed.runs.at(-1).report, `Day ${10 + bots.MAX_REPORTS_AT_ONCE + 1}.`);
  assert.equal(bots.unreportedRunCount(bot.id), bots.MAX_REPORTS_AT_ONCE + 3);
  assert.throws(() => bots.markRunsReported(bot.id, "yesterday"), /Invalid run/);
  assert.throws(() => bots.unreportedRuns("../x"), /Invalid bot id/);
  // Unknown bots are owed nothing, and the marker goes with the bot.
  assert.deepEqual(botsData.botChatDirectory.reports("ffffffff"), { runs: [], earlier: 0 });
  assert.ok(existsSync(join(BOTS_DIR, `${bot.id}.reported`)));
  bots.deleteBot(bot.id);
  assert.equal(existsSync(join(BOTS_DIR, `${bot.id}.reported`)), false);
});

test("a shortened report stays visibly incomplete in chat and tools without losing the newest warning in the brief", async () => {
  const { briefParts } = await import("../src/desktop/renderer/briefing.js");
  const bot = bots.createBot({ name: "Updates", mission: "Summarize the inbox." });
  const report = "## Decide today\n- Review\n## Meeting prep\nNone\n## Waiting on others\n- Quote\n  Draft: " +
    "x".repeat(2000) + "\n## Could not check\nInbox offline.";
  writeRun(bot.id, "2026-03-02T08:00:00.000Z", "Partial", report);
  const [summary] = bots.unreportedRuns(bot.id).runs;
  assert.equal(summary.truncated, true);
  assert.match(summary.report, /…$/);
  const post = bots.runReportPost(summary);
  assert.match(post.text, /Report shortened.*Recent reports/);
  assert.equal(briefParts(post.text), null, "never offer the unfinished draft");
  assert.ok(briefParts(report).some(part => part.draft));
  assert.match(bots.botChatBrief(bot), /Inbox offline\./);
  const [recent] = botsFeature.handlers.bot_get({ id: bot.id }).recent_runs;
  assert.equal(recent.truncated, true);
  assert.equal(recent.report.length, 600);
  writeRun(bot.id, "2026-03-03T08:00:00.000Z", "Finished", "x".repeat(20000));
  assert.match(bots.botChatBrief(bot), /Report shortened\./);
});

test("a run report is written for the user, with a note that tells the model what it is", () => {
  const post = bots.runReportPost({ started: "2026-03-02T08:00:00.000Z", outcome: "Finished", report: "  Two new orders.  " });
  assert.match(post.text, /^\*\*Unattended run: Finished\*\* · .*2026.*\n\nTwo new orders\.$/);
  assert.match(post.note, /^Your unattended run that started .* ended: Finished\. Orion placed the report/);
  const bare = bots.runReportPost({ outcome: "Crashed", report: "" });
  assert.equal(bare.text, "**Unattended run: Crashed**\n\nThe run left no report.");
  assert.match(bare.note, /^Your unattended run ended: Crashed\./);
  assert.ok(bots.runReportPost({ outcome: "Finished", report: "x".repeat(5_000) }).text.length < 2_100);
});

test("a posted message joins the conversation: saved, resumed under its label and sent to the model", async () => {
  const { postNote, postedLabel } = await import("../src/agent/host-posts.js");
  const { historyEntries } = await import("../src/agent/history-view.js");
  const note = postNote("RUN REPORT", "Your run\nended.");
  assert.equal(postedLabel({ role: "user", content: note }), "RUN REPORT");
  assert.equal(postedLabel({ role: "user", content: "EDITH CLIENT NOTE\nSomething else." }), null);
  assert.equal(postedLabel({ role: "assistant", content: note }), null);
  assert.deepEqual(historyEntries([{ role: "user", content: "hi" }, { role: "assistant", content: "hello" },
    { role: "user", content: note }, { role: "assistant", content: "Two orders." }]),
  [{ role: "HISTORY", text: "hi" }, { role: "ORION", text: "hello" }, { role: "RUN REPORT", text: "Two orders." }]);

  const requests = [];
  const events = [];
  const { createDesktopUI } = await import("../src/desktop/ui.js");
  const agent = createAgent(createDesktopUI((event) => events.push(event)), { processHooks: false, loadCustomTools: async () => [],
    executeLlmCall: async (messages) => { requests.push(messages); return final("Both are from Acme."); } });
  assert.equal(agent.postMessage({ label: "RUN REPORT", note: "n", text: "t" }), false, "not before the agent has started");
  await agent.start();
  assert.throws(() => agent.postMessage({ label: "run report", note: "n", text: "t" }), /Invalid post label/);
  assert.throws(() => agent.postMessage({ label: "RUN REPORT", note: "n", text: " " }), /needs text/);
  assert.equal(agent.postMessage({ label: "RUN REPORT", note: "Your unattended run ended: Finished.", text: "**Unattended run: Finished**\n\nTwo new orders." }), true);
  assert.deepEqual(agent.conversation.map((message) => message.role), ["user", "assistant"]);
  assert.equal(events.filter((event) => event.type === "message").at(-1).entry.role, "RUN REPORT");
  // The user replies to the report: the model sees it as its own earlier message, and roles alternate.
  await agent.submit("Who are they from?");
  // Orion's instructions lead as a system message (#791); the conversation follows.
  const [instructions, ...sent] = requests.at(-1);
  assert.equal(instructions.role, "system");
  assert.deepEqual(sent.map((message) => message.role), ["user", "assistant", "user"]);
  assert.match(sent[0].content, /MESSAGE PLACED BY ORION, SHOWN AS: RUN REPORT\nYour unattended run ended: Finished\./);
  assert.equal(sent[1].content, "**Unattended run: Finished**\n\nTwo new orders.");
  // The note is not something the user typed: it never names the conversation.
  assert.equal(sessions.sessionTitle(agent.conversation), "Who are they from?");
  // The post is in the recovery record, and a resume shows it as a run report again.
  const saved = sessions.loadSession(agent.recoveryId);
  assert.equal(saved.messages[1].content, "**Unattended run: Finished**\n\nTwo new orders.");
  await agent.submit("/save");
  const manual = sessions.listSessions().find((entry) => !entry.recovery);
  events.length = 0;
  await agent.submit(`/resume ${manual.id}`);
  assert.deepEqual(events.filter((event) => event.type === "message").slice(0, 3).map((event) => event.entry.role), ["RUN REPORT", "HISTORY", "ORION"]);
  await agent.quit();
});

test("History leaves a bot's chat and runs to the bot, until the bot is deleted", () => {
  const bot = bots.createBot({ name: "Kept", mission: "Stay." });
  const gone = bots.createBot({ name: "Gone", mission: "Leave." });
  const list = [
    { id: "plain" }, { id: "chat", botChat: bot.id }, { id: "run", scheduled: bot.id },
    { id: "task-run", scheduled: "abc12345" }, { id: "gone-chat", botChat: gone.id }, { id: "gone-run", scheduled: gone.id },
  ];
  assert.deepEqual(botsData.withoutBotSessions(list).map((entry) => entry.id), ["plain", "task-run"]);
  bots.deleteBot(gone.id);
  assert.deepEqual(botsData.withoutBotSessions(list).map((entry) => entry.id), ["plain", "task-run", "gone-chat", "gone-run"]);
  bots.deleteBot(bot.id);
  assert.equal(botsData.withoutBotSessions(list).length, list.length);
});

test("a bot's row says when a report waits for its chat", () => {
  const when = (iso) => `at ${iso}`;
  const bot = { enabled: true, schedule: "every 1h", nextRunAt: "9", lastStatus: "Finished", unreadReports: 1 };
  assert.deepEqual(botSidebarView(bot, when), { tone: "unread", sub: "New report" });
  assert.deepEqual(botSidebarView({ ...bot, unreadReports: 3 }, when), { tone: "unread", sub: "3 new reports" });
  assert.deepEqual(botSidebarView({ ...bot, enabled: false }, when), { tone: "unread", sub: "New report" });
  // A run in progress, and a run that went wrong, say more than "New report".
  assert.deepEqual(botSidebarView({ ...bot, lastStatus: "running" }, when), { tone: "working", sub: "Running" });
  assert.deepEqual(botSidebarView({ ...bot, lastStatus: "Failed" }, when), { tone: "error", sub: "Failed" });
  // What the open chat needs comes first.
  assert.deepEqual(botSidebarView(bot, when, { status: "working" }), { tone: "working", sub: "Working" });
  assert.equal(waitingReportsText({ unreadReports: 0 }), "");
  assert.equal(waitingReportsText({}), "");
  assert.equal(waitingReportsText({ unreadReports: 2 }), "2 new reports");
});

// --- Learning from the chat ----------------------------------------------------

test("chat exchanges are queued per bot: bounded, redacted, cleared up to a point, and gone with the bot", () => {
  const bot = bots.createBot({ name: "Queue", mission: "Do it." });
  assert.deepEqual(bots.pendingChat(bot.id), []);
  bots.recordChatExchange(bot.id, { user: "  ", reply: "nothing asked" });
  assert.deepEqual(bots.pendingChat(bot.id), []);
  const start = Date.parse("2026-03-01T09:00:00.000Z");
  for (let index = 0; index < bots.MAX_PENDING_EXCHANGES + 3; index++) {
    bots.recordChatExchange(bot.id, { user: `message ${index}`, reply: `reply ${index}` }, start + index * 1000);
  }
  const queued = bots.pendingChat(bot.id);
  assert.equal(queued.length, bots.MAX_PENDING_EXCHANGES);
  assert.equal(queued[0].user, "message 3");
  assert.equal(queued.at(-1).reply, `reply ${bots.MAX_PENDING_EXCHANGES + 2}`);
  // Long text is cut and anything that looks like a credential never reaches the file.
  bots.recordChatExchange(bot.id, { user: `use key sk-${"a1B2".repeat(12)} ${"x".repeat(3000)}`, reply: "ok" }, start + 60_000);
  const raw = readFileSync(join(BOTS_DIR, `${bot.id}.chat.json`), "utf8");
  assert.ok(!raw.includes("a1B2a1B2"));
  assert.ok(bots.pendingChat(bot.id).at(-1).user.length <= 1500);
  // Clearing keeps what was queued after the point that was taken in.
  bots.clearPendingChat(bot.id, queued.at(-1).at);
  assert.equal(bots.pendingChat(bot.id).length, 1);
  bots.clearPendingChat(bot.id, "not a date");
  assert.equal(bots.pendingChat(bot.id).length, 1);
  bots.deleteBot(bot.id);
  assert.ok(!existsSync(join(BOTS_DIR, `${bot.id}.chat.json`)));
});

test("a bot's queued chat that cannot be read is set aside as it was, and a new queue starts (#414, #778)", () => {
  const bot = bots.createBot({ name: "Damaged queue", mission: "Do it." });
  const path = join(BOTS_DIR, `${bot.id}.chat.json`);
  const damaged = '{"exchanges": [{"at": "2026-03-01T09:00:00.000Z", "user": "kept"';
  mkdirSync(BOTS_DIR, { recursive: true });
  writeFileSync(path, damaged);
  assert.deepEqual(bots.pendingChat(bot.id), []);
  const kept = readdirSync(BOTS_DIR).filter((name) => name.startsWith(`${bot.id}.chat.json.unreadable-`));
  assert.equal(kept.length, 1);
  assert.equal(readFileSync(join(BOTS_DIR, kept[0]), "utf8"), damaged, "kept byte for byte");
  assert.equal(bots.recordChatExchange(bot.id, { user: "New", reply: "ok" }).length, 1);
  assert.ok(!existsSync(`${path}.lock`));
  bots.deleteBot(bot.id);
  assert.deepEqual(readdirSync(BOTS_DIR).filter((name) => name.startsWith(`${bot.id}.`)), [], "deleting the bot takes its kept copies too");
});

test("an unattended run is shown what the chat said, and that is settled once the run rewrites the notebook", () => {
  const bot = bots.createBot({ name: "Inbox triage", mission: "Sort my inbox." });
  assert.ok(!bots.botRunPrompt(bot).includes("FROM YOUR CHAT WITH THE USER"));
  bots.recordChatExchange(bot.id, { user: "Skip newsletters from Acme.", reply: "Understood." });
  const prompt = bots.botRunPrompt(bot);
  assert.match(prompt, /FROM YOUR CHAT WITH THE USER[\s\S]*USER: Skip newsletters from Acme\.\n  BOT: Understood\.\n\nHOW TO WORK/);
  // A run that did not touch the notebook leaves the chat queued for the next run or review.
  bots.handOffPendingChat(bot.id)();
  assert.equal(bots.pendingChat(bot.id).length, 1);
  const done = bots.handOffPendingChat(bot.id);
  bots.recordChatExchange(bot.id, { user: "Said while the run worked.", reply: "" }, Date.now() + 5_000);
  bots.writeNotebook(bot.id, "- Skip newsletters from Acme.");
  done();
  assert.deepEqual(bots.pendingChat(bot.id).map((entry) => entry.user), ["Said while the run worked."]);
});

test("a run clears only exchanges it saw, even when timestamps coincide or the clock goes back", () => {
  const bot = bots.createBot({ name: "Inbox triage", mission: "Sort my inbox." });
  const now = Date.now();
  bots.recordChatExchange(bot.id, { user: "First" }, now);
  const done = bots.handOffPendingChat(bot.id);
  bots.recordChatExchange(bot.id, { user: "Second" }, now);
  bots.recordChatExchange(bot.id, { user: "Third" }, now - 1000);
  bots.writeNotebook(bot.id, "- First request.");
  done();
  assert.deepEqual(bots.pendingChat(bot.id).map(entry => entry.user), ["Second", "Third"]);
});

test("finishing a run or review after bot deletion leaves its queue deleted", () => {
  const bot = bots.createBot({ name: "Inbox triage", mission: "Sort my inbox." });
  bots.writeNotebook(bot.id, "- A note.");
  const [entry] = bots.recordChatExchange(bot.id, { user: "First" });
  const done = bots.handOffPendingChat(bot.id);
  bots.deleteBot(bot.id);
  done();
  bots.markChatReviewed(bot.id, entry.at);
  assert.deepEqual(readdirSync(BOTS_DIR).filter(name => name.startsWith(bot.id)), []);
});

test("the review prompt and its two answer forms", () => {
  const bot = bots.createBot({ name: "Inbox triage", mission: "Sort my inbox." });
  const exchanges = bots.recordChatExchange(bot.id, { user: "Skip newsletters from Acme.", reply: "Will do." });
  const prompt = reviewPrompt(bot, "- Flag client mail.", exchanges);
  assert.match(prompt, /notebook of "Inbox triage"/);
  assert.match(prompt, /MISSION\nSort my inbox\.\n\nCURRENT NOTEBOOK\n- Flag client mail\.\n\nCHAT \(oldest first\)\n\[[^\]]+\] USER: Skip newsletters from Acme\.\n  BOT: Will do\.$/);
  assert.match(reviewPrompt(bot, "", exchanges), /CURRENT NOTEBOOK\n\(empty\)/);
  assert.deepEqual(parseReview("NO CHANGE"), { change: false });
  assert.deepEqual(parseReview("no change.\nNothing new."), { change: false });
  assert.deepEqual(parseReview("SUMMARY:  Skip Acme\nnewsletters.\nNOTEBOOK:\n- Flag client mail.\n- Skip Acme newsletters.\n"),
    { change: true, summary: "Skip Acme", notebook: "- Flag client mail.\n- Skip Acme newsletters." });
  assert.deepEqual(parseReview("NOTEBOOK:\n```markdown\n- One.\n```"), { change: true, summary: "", notebook: "- One." });
  // Anything else is not acted on.
  assert.equal(parseReview("Sure! I updated the notebook."), null);
  assert.equal(parseReview("SUMMARY: x\nNOTEBOOK:\n"), null);
  assert.equal(parseReview(""), null);
});

// A finished turn of a bot's chat, as the agent reports it to features.
function chatTurn(reply, { userText = "Skip newsletters from Acme.", finalText = "Understood.", toolLog = [], headless = false } = {}) {
  const seen = { prompts: [], notices: [], activity: [] };
  const event = { kind: "turn", outcome: "Finished", headless, info: { userText, finalText, toolLog },
    callModel: async (prompt, signal) => { seen.prompts.push(prompt); signal?.throwIfAborted(); return { text: typeof reply === "function" ? await reply(signal) : reply }; },
    notify: (notice) => seen.notices.push(notice), activity: (text) => seen.activity.push(text) };
  return { event, seen };
}

function boundChat(name = "Inbox triage") {
  const bot = bots.createBot({ name, mission: "Sort my inbox." });
  const state = botsFeature.createState();
  botsFeature.actions.bindBotChat(state, bot.id);
  return { bot, state };
}

test("a quiet bot chat is reviewed into the notebook, with a notice that can be undone", async () => {
  const { bot, state } = boundChat();
  bots.writeNotebook(bot.id, "- Flag client mail.");
  const { event, seen } = chatTurn("SUMMARY: Skip newsletters from Acme.\nNOTEBOOK:\n- Flag client mail.\n- Skip newsletters from Acme.");
  botsFeature.onRequestFinished(event, { state });
  assert.equal(bots.pendingChat(bot.id).length, 1);
  assert.equal(state.reviewer.pending, true, "the review waits for the chat to go quiet");
  assert.equal(seen.prompts.length, 0);
  const result = await state.reviewer.flush();
  assert.equal(result.status, "updated");
  assert.match(seen.prompts[0], /USER: Skip newsletters from Acme\./);
  assert.equal(bots.readNotebook(bot.id), "- Flag client mail.\n- Skip newsletters from Acme.");
  assert.deepEqual(bots.pendingChat(bot.id), []);
  // The notice says which notebook it is about, so its Undo can tell when that one has been replaced.
  assert.ok(Number.isSafeInteger(bots.notebookVersion(bot.id)) && bots.notebookVersion(bot.id) > 0);
  assert.deepEqual(seen.notices, [{ kind: "notebook", status: "applied", action: "updated", name: bot.id, version: bots.notebookVersion(bot.id),
    text: "Inbox triage updated its notebook: Skip newsletters from Acme." }]);
  // Undo last change puts back the notebook it replaced.
  assert.equal(bots.restorePreviousNotebook(bot.id), "- Flag client mail.");
  // Nothing queued: no model call.
  assert.equal((await state.reviewer.flush()).status, "none");
  assert.equal(seen.prompts.length, 1);
  state.reviewer.close();
});

test("a review changes nothing when the chat held no lesson, the reply is unusable, or the notebook moved on", async () => {
  const { bot, state } = boundChat();
  bots.writeNotebook(bot.id, "- Flag client mail.");
  const nothing = chatTurn("NO CHANGE", { userText: "Thanks!" });
  botsFeature.onRequestFinished(nothing.event, { state });
  assert.equal((await state.reviewer.flush()).status, "unchanged");
  assert.deepEqual(bots.pendingChat(bot.id), []);
  assert.deepEqual(nothing.seen.notices, []);

  // An answer in neither form writes nothing and keeps the chat queued.
  const garbled = chatTurn("Done, I have updated it for you.");
  botsFeature.onRequestFinished(garbled.event, { state });
  assert.equal((await state.reviewer.flush()).status, "unreadable");
  assert.equal(bots.pendingChat(bot.id).length, 1);
  assert.equal(bots.readNotebook(bot.id), "- Flag client mail.");

  // A run rewrote the notebook while the model was thinking: its version stands.
  const late = chatTurn(async () => { bots.writeNotebook(bot.id, "- Written by a run."); return "SUMMARY: x\nNOTEBOOK:\n- Stale rewrite."; }, { userText: "And skip receipts." });
  botsFeature.onRequestFinished(late.event, { state });
  assert.equal((await state.reviewer.flush()).status, "conflict");
  assert.equal(bots.readNotebook(bot.id), "- Written by a run.");
  assert.equal(bots.pendingChat(bot.id).length, 2, "the chat stays queued for the next review or run");

  // A notebook that would hold a secret is refused and not proposed again,
  // but the user's words stay queued for the next run.
  const leaky = chatTurn(`SUMMARY: key\nNOTEBOOK:\n- The key is sk-${"a1B2".repeat(12)}`);
  botsFeature.onRequestFinished(leaky.event, { state });
  assert.equal((await state.reviewer.flush()).status, "rejected");
  assert.equal(bots.readNotebook(bot.id), "- Written by a run.");
  assert.equal(bots.pendingChat(bot.id).length, 3);
  assert.ok(bots.pendingChat(bot.id).every((entry) => entry.reviewed));
  assert.match(leaky.seen.activity[0], /refused/);
  assert.equal((await reviewBotChat(bot.id, { callModel: async () => assert.fail("reviewed again") })).status, "none");
  assert.match(bots.botRunPrompt(bots.findBot(bot.id)), /And skip receipts\./);
  state.reviewer.close();
});

test("the review stays out of the way: not during a turn, not when learning is off, not for other chats", async () => {
  const { bot, state } = boundChat();
  // A turn that starts while the review runs stops it; the chat stays queued.
  let started;
  const running = new Promise((resolve) => { started = resolve; });
  const slow = chatTurn((signal) => new Promise((_resolve, reject) => { started(); signal.addEventListener("abort", () => reject(signal.reason)); }));
  botsFeature.onRequestFinished(slow.event, { state });
  const interrupted = state.reviewer.flush();
  await running;
  botsFeature.turnNotes(state);
  assert.equal(await interrupted, null);
  assert.equal(state.reviewer.pending, false);
  assert.equal(bots.pendingChat(bot.id).length, 1);
  assert.deepEqual(slow.seen.activity, [], "a stopped review is not reported as a failure");

  // The bot saved its notebook in the turn itself: nothing more to queue.
  const saved = chatTurn("NO CHANGE", { userText: "Skip receipts.", toolLog: [{ name: "bot_notebook", args: { id: bot.id }, failed: false }] });
  botsFeature.onRequestFinished(saved.event, { state });
  assert.equal(bots.pendingChat(bot.id).length, 1);
  assert.equal(state.reviewer.pending, true, "what was queued before is still reviewed");
  state.reviewer.close();
  assert.equal(state.reviewer.pending, false);

  // Unattended runs and chats with no bot queue nothing.
  botsFeature.onRequestFinished(chatTurn("NO CHANGE", { headless: true }).event, { state });
  botsFeature.onRequestFinished(chatTurn("NO CHANGE").event, { state: botsFeature.createState() });
  assert.equal(bots.pendingChat(bot.id).length, 1);

  // LEARNING=off: no background model call; the chat waits for the next run.
  const off = createChatReviewer({ readConfig: () => ({ mode: "off" }) });
  const quiet = chatTurn("SUMMARY: x\nNOTEBOOK:\n- x");
  off.schedule(bot.id, quiet.event);
  assert.equal(await off.flush(), null);
  assert.equal(quiet.seen.prompts.length, 0);
  assert.equal(bots.pendingChat(bot.id).length, 1);
  off.close();
  await botChatReviewsIdle();
});

test("the review runs by itself once the chat has been quiet", async () => {
  const { bot } = boundChat();
  bots.recordChatExchange(bot.id, { user: "Skip receipts.", reply: "OK." });
  const reviewer = createChatReviewer({ idleMs: 20 });
  const turn = chatTurn("SUMMARY: Skip receipts.\nNOTEBOOK:\n- Skip receipts.");
  reviewer.schedule(bot.id, turn.event);
  // Another turn ending restarts the wait rather than adding a second review.
  reviewer.schedule(bot.id, turn.event);
  for (let tries = 0; tries < 200 && bots.readNotebook(bot.id) === ""; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
  await botChatReviewsIdle();
  assert.equal(bots.readNotebook(bot.id), "- Skip receipts.");
  assert.equal(turn.seen.prompts.length, 1);
  reviewer.close();
});

test("the newest conversation of each bot's chat survives recovery pruning and is the one its chat reopens", () => {
  const bot = bots.createBot({ name: "Keeper", mission: "Keep." });
  const gone = bots.createBot({ name: "Gone", mission: "Leave." });
  const state = { messages: [{ role: "user", content: "hello" }] };
  const raw = (id, savedAt, botChat) => {
    mkdirSync(join(CONFIG_DIR, "sessions"), { recursive: true });
    writeFileSync(sessions.sessionPath(id), JSON.stringify({ ...sessions.serializeSession({ ...state, botChat }), savedAt, recovery: true, owner: null }));
  };
  const day = (number) => new Date(2020, 0, number).toISOString();
  // Older than every ordinary record: without the bot they would be pruned.
  raw("recovery-bot-old", day(1), bot.id);
  raw("recovery-bot-new", day(2), bot.id);
  raw("recovery-gone", day(3), gone.id);
  // History's budget, here ten conversations: thirteen are saved.
  const limits = { conversations: 10, bytes: Number.MAX_SAFE_INTEGER };
  for (let index = 0; index < limits.conversations; index++) raw(`recovery-plain-${index}`, day(10 + index), null);
  assert.equal(botsData.botChatSession(bot.id), "recovery-bot-new");
  assert.equal(botsData.botChatDirectory.session(bot.id), "recovery-bot-new");
  assert.deepEqual(botsData.botChatDirectory.find(bot.id), { id: bot.id, name: "Keeper" });
  assert.equal(botsData.botChatDirectory.find("ffffffff"), null);
  assert.equal(botsData.botChatDirectory.find("../x"), null);
  bots.deleteBot(gone.id);
  sessions.pruneRecoverySessions({ limits });
  assert.ok(existsSync(sessions.sessionPath("recovery-bot-new")), "the bot's last conversation is kept");
  assert.ok(!existsSync(sessions.sessionPath("recovery-bot-old")), "an earlier conversation is pruned like any other");
  assert.ok(!existsSync(sessions.sessionPath("recovery-gone")), "a deleted bot's conversation is pruned like any other");
  // The bot's kept conversation counts, so the oldest ordinary one went too.
  assert.equal(sessions.listSessions().filter((entry) => entry.id.startsWith("recovery-plain-")).length, limits.conversations - 1);
  assert.ok(!existsSync(sessions.sessionPath("recovery-plain-0")));
  assert.equal(botsData.botChatSession("ffffffff"), null);
});

test("a bot run's recovery checkpoint names the bot: History leaves it out while running and after a killed run (#409)", async () => {
  const bot = bots.createBot({ name: "Checkpointed", mission: "Report the widget price." });
  let midRun = null;
  let step = 0;
  const api = async () => {
    step++;
    if (step === 1) return call("bot_notebook", { id: bot.id, notebook: "- Seen once." });
    // The run is working: its checkpoint is on disk, marked with the bot.
    midRun = sessions.listSessions().filter((entry) => entry.recovery && entry.scheduled === bot.id).map((entry) => entry.id);
    midRun.hidden = botsData.withoutBotSessions(sessions.listSessions()).filter((entry) => midRun.includes(entry.id));
    return final("Widgets cost $4.");
  };
  const result = await runJobHere(bot.id, { createAgent: (ui, deps) => createAgent(ui, { ...deps, executeLlmCall: api, loadCustomTools: async () => [] }) });
  assert.equal(result.outcome, "Finished");
  assert.equal(midRun.length, 1, "the running bot's checkpoint carries its id");
  assert.deepEqual(midRun.hidden, [], "and History leaves it out");
  assert.equal(sessions.sessionExists(midRun[0]), false, "a finished run's checkpoint is removed");

  // A run killed before its session was saved leaves its checkpoint, released.
  const conversation = { messages: [{ role: "user", content: "BOT RUN: killed" }, { role: "assistant", content: "Working." }] };
  const killed = `recovery-${sessions.makeSessionId(new Date(Date.now() - 86_400_000))}`;
  sessions.saveRecovery({ ...conversation, scheduled: bot.id }, killed, "killed-run");
  sessions.releaseRecovery(killed, "killed-run");
  assert.equal(sessions.loadSession(killed).scheduled, bot.id);
  assert.deepEqual(botsData.withoutBotSessions(sessions.listSessions()).filter((entry) => entry.id === killed), []);
  // A checkpoint a running process still holds is never pruned with the job's sessions.
  const live = `recovery-${sessions.makeSessionId(new Date(Date.now() - 2 * 86_400_000))}`;
  sessions.saveRecovery({ ...conversation, scheduled: bot.id }, live, "live-run");
  // The job keeps its newest sessions; a left-behind checkpoint counts as one of them.
  sessions.pruneScheduledSessions(bot.id, 1);
  assert.equal(sessions.sessionExists(killed), false, "an older abandoned checkpoint is pruned with the job's sessions");
  assert.ok(sessions.sessionExists(result.sessionId), "the newest run session stays");
  assert.ok(sessions.sessionExists(live));
  assert.throws(() => sessions.saveRecovery({ ...conversation, scheduled: "../x" }, `recovery-${sessions.makeSessionId()}`, "bad"), /Invalid scheduled job id/);
  sessions.releaseRecovery(live, "live-run");
  sessions.deleteSession(live);
  bots.deleteBot(bot.id);
});

test("a bot's chat stays out of the chat sections and shows on the bot's row", () => {
  const when = (iso) => `at ${iso}`;
  const list = [{ id: "chat-1" }, { id: "chat-2", botId: "aaaaaaaa", status: "idle" }, { id: "chat-3", botId: "bbbbbbbb" }];
  const known = [{ id: "aaaaaaaa" }];
  assert.equal(botChatOf(list, "aaaaaaaa").id, "chat-2");
  assert.equal(botChatOf(list, "cccccccc"), null);
  // A chat whose bot was deleted is an ordinary chat again; while bots load, none flicker in.
  assert.deepEqual(chatsWithoutBots(list, known).map((chat) => chat.id), ["chat-1", "chat-3"]);
  assert.deepEqual(chatsWithoutBots(list, null).map((chat) => chat.id), ["chat-1"]);
  const bot = { enabled: true, schedule: "every 1h", nextRunAt: "9", lastStatus: "Finished" };
  assert.deepEqual(botSidebarView(bot, when, { status: "idle" }), { tone: "idle", sub: "Next at 9" });
  assert.deepEqual(botSidebarView(bot, when, { status: "awaiting_approval", promptKind: "confirm" }), { tone: "attention", sub: "Needs approval" });
  assert.deepEqual(botSidebarView(bot, when, { status: "awaiting_approval", promptKind: "input" }), { tone: "attention", sub: "Needs your answer" });
  assert.deepEqual(botSidebarView(bot, when, { status: "working" }), { tone: "working", sub: "Working" });
  assert.deepEqual(botSidebarView(bot, when, { status: "done" }), { tone: "unread", sub: "New reply" });
  assert.deepEqual(botSidebarView(bot, when, { status: "error" }), { tone: "error", sub: "Needs attention" });
  // An unattended run in progress shows before something unread in the chat.
  assert.deepEqual(botSidebarView({ ...bot, lastStatus: "running" }, when, { status: "done" }), { tone: "working", sub: "Running" });
});

test("bot suggestions follow its instructions and offer to teach without scheduling", () => {
  const fresh = botChatStarters({ runs: 0, notebook: "", teachPrompt: "Carry out your mission now with me watching." });
  assert.deepEqual(fresh.map((item) => item.label), ["Work with me", "Set a preference"]);
  assert.equal(fresh[0].text, "Carry out your mission now with me watching.");
  const seasoned = botChatStarters({ runs: 3, notebook: "- a lesson" });
  assert.deepEqual(seasoned.map((item) => item.label), ["Last report", "Work with me", "Set a preference", "What you learned"]);
  assert.equal(latestReport({ recentRuns: [{ outcome: "Crashed", report: "" }, { outcome: "Finished", report: "Found two." }] }).report, "Found two.");
  assert.equal(latestReport({ recentRuns: [] }), null);
  assert.equal(latestReport(null), null);
});
