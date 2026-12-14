// Bots and scheduled tasks run in their own approval mode (#751, #757): a
// job's approval_mode replaces CONFIRM_TOOLS for its unattended runs, a job
// without one (saved before 27.1) works on its own whatever CONFIRM_TOOLS
// says (owner decision, #825 round 5), what always asks is refused in every
// mode, and a job made from a chat never works more freely than that chat.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-job-mode-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;

const { CONFIG_PATH, CONFIG_DIR, SCHEDULE_RUNS_DIR, SCHEDULE_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const schedule = await import("../src/schedule.js");
const { runJobHere } = await import("../src/scheduler.js");
const { lastRun, listRunStems } = await import("../src/run-records.js");
const bots = await import("../src/bots.js");
const { default: botsFeature } = await import("../src/features/bots.js");
const { jobModeView, editorApprovalMode, jobActionFromDesktop, createJobFromDesktop } = await import("../src/desktop/data.js");
const { createBotFromDesktop, botActionFromDesktop } = await import("../src/desktop/bots-data.js");
const { refusedStepsLine, modeName } = await import("../src/approval-wording.js");

mkdirSync(CONFIG_DIR, { recursive: true });
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
const confirmTools = (on) => writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=${on ? 1 : 0}\n`);
beforeEach(() => { confirmTools(true); rmSync(SCHEDULE_PATH, { force: true }); });
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true, maxRetries: 5 });
});

let callId = 0;
const calls = (...specs) => finishReply({ role: "assistant", content: null, tool_calls: specs.map(([name, args = {}]) =>
  ({ id: `call-${++callId}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) }, "tool_calls");
const final = (text) => finishReply({ role: "assistant", content: text }, "stop");
const toolResults = (messages) => messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));

// A step that asks under CONFIRM_TOOLS=1 (it changes something) and one that
// asks before every call whatever the mode (approval: "always").
const ran = { changed: 0, always: 0 };
const fixtureTools = [
  { name: "fixture_change", execute: async () => { ran.changed += 1; return { ok: true }; },
    definition: { type: "function", effect: "mutating",
      function: { name: "fixture_change", description: "Fixture change", parameters: { type: "object", properties: {}, additionalProperties: false } } } },
  { name: "fixture_always", execute: async () => { ran.always += 1; return { ok: true }; },
    definition: { type: "function", effect: "mutating", approval: "always",
      function: { name: "fixture_always", description: "Fixture change that always asks", parameters: { type: "object", properties: {}, additionalProperties: false } } } },
];

// Runs the job through the real engine with a scripted model that calls the
// named tools once, then reports. Returns the run's tool results and record.
async function runJob(job, tools) {
  let seen = [];
  const result = await runJobHere(job.id, {
    createAgent: (ui, deps) => createAgent(ui, { ...deps, processHooks: false, loadCustomTools: async () => fixtureTools,
      executeLlmCall: async (messages) => {
        if (messages.some((message) => message.role === "tool")) { seen = toolResults(messages); return final("Report."); }
        return calls(...tools.map((name) => [name]));
      } }),
  });
  const [stem] = listRunStems(job.id);
  const markdown = readFileSync(join(SCHEDULE_RUNS_DIR, job.id, `${stem}.md`), "utf8");
  return { result, results: seen, run: lastRun(job.id), markdown };
}

const newTask = (fields = {}) => schedule.addJob({ name: "Mode check", schedule: "every 1h", prompt: "Do the task.", ...fields });

test("a job in Works on its own runs a step that would ask under CONFIRM_TOOLS=1, without refusal", async () => {
  ran.changed = 0;
  const job = newTask({ approvalMode: "auto" });
  assert.equal(job.approval_mode, "auto");
  const { results, run, markdown } = await runJob(job, ["fixture_change"]);
  assert.equal(ran.changed, 1, "the step ran");
  assert.ok(!results[0].error, JSON.stringify(results[0]));
  assert.deepEqual(run.approval, { mode: "auto", refused: 0 });
  assert.doesNotMatch(markdown, /^- Approval:/m, "nothing refused, nothing said");
});

test("a job in Asks first refuses a step that would ask, says so in its record and in the bot's chat", async () => {
  confirmTools(false);
  ran.changed = 0;
  const job = newTask({ approvalMode: "ask" });
  const { results, run, markdown } = await runJob(job, ["fixture_change"]);
  assert.equal(ran.changed, 0, "the step did not run");
  assert.match(results[0].error, /needs the user's approval \(this task runs in Asks first\)/);
  assert.match(results[0].error, /set this task to Works on its own on the Bots page/);
  assert.deepEqual(run.approval, { mode: "ask", refused: 1 });
  const line = refusedStepsLine(run.approval);
  assert.equal(line, "1 step that needed approval was not run: nobody was there to approve. This run worked in Asks first.");
  assert.ok(markdown.includes(`- Approval: ${line}`), markdown);
  const post = bots.runReportPost(run);
  assert.ok(post.text.includes(`_${line}_`), post.text);
  // Counts only: the record says nothing of the step's arguments or name.
  assert.doesNotMatch(JSON.stringify(run.approval), /fixture/);
});

test("what always asks is refused in Works on its own too", async () => {
  ran.always = 0;
  const job = newTask({ approvalMode: "auto" });
  const { results, run } = await runJob(job, ["fixture_always"]);
  assert.equal(ran.always, 0);
  assert.match(results[0].error, /this unattended run has no one to approve it/);
  assert.deepEqual(run.approval, { mode: "auto", refused: 1 });
  assert.match(refusedStepsLine(run.approval), /This run worked in Works on its own\.$/);
});

test("a deny rule still blocks a job in Works on its own", async () => {
  ran.changed = 0;
  const approvalsPath = join(CONFIG_DIR, "approvals.json");
  writeFileSync(approvalsPath, JSON.stringify({ rules: [{ tool: "fixture_change", decision: "deny" }] }));
  try {
    const job = newTask({ approvalMode: "auto" });
    const { results } = await runJob(job, ["fixture_change"]);
    assert.equal(ran.changed, 0);
    assert.match(results[0].error, /Blocked by an approval rule/);
  } finally { rmSync(approvalsPath, { force: true }); }
});

test("a job without a mode keeps working on its own, whatever CONFIRM_TOOLS says", async () => {
  ran.changed = 0;
  const job = newTask();
  assert.equal("approval_mode" in job, false, "nothing written for a job without a mode");
  confirmTools(true);
  const withConfirm = await runJob(job, ["fixture_change"]);
  assert.equal(ran.changed, 1, "CONFIRM_TOOLS=1 does not make an older job refuse");
  assert.deepEqual(withConfirm.run.approval, { mode: "auto", refused: 0 });
  confirmTools(false);
  const without = await runJob(job, ["fixture_change"]);
  assert.equal(ran.changed, 2);
  assert.deepEqual(without.run.approval, { mode: "auto", refused: 0 });
  assert.equal("approval_mode" in schedule.findJob(job.id), false, "running it writes no mode");
  assert.equal(schedule.jobRunMode(job), "auto");
  assert.equal(schedule.jobRunMode({ ...job, approval_mode: "ask" }), "ask");
  assert.equal(schedule.jobRunMode({ kind: "health" }), null, "a direct job runs no model");
});

// A chat whose model calls one tool, with the approvals it showed.
async function chatCalls(mode, name, args) {
  const shown = [];
  const ui = { viewMode: "splash", events: [] };
  for (const method of ["setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "beginRun", "endRun", "setMeta"]) ui[method] = () => {};
  ui.message = () => ({});
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  ui.confirmTool = async (tool) => { shown.push(tool); return true; };
  let results = [];
  const agent = createAgent(ui, { processHooks: false, loadCustomTools: async () => [],
    executeLlmCall: async (messages) => {
      if (messages.some((message) => message.role === "tool")) { results = toolResults(messages); return final("Done."); }
      return calls([name, args]);
    } });
  await agent.start();
  assert.equal(agent.setApprovalMode(mode), "");
  await agent.submit("Set it up.");
  await agent.quit();
  return { shown, results };
}

test("a job made from a chat takes the chat's mode, and its approval says which", async () => {
  const asking = await chatCalls("ask", "schedule_task", { name: "From ask", schedule: "every 1h", prompt: "Check it." });
  assert.ok(asking.results[0].id, JSON.stringify(asking.results[0]));
  assert.equal(schedule.findJob(asking.results[0].id).approval_mode, "ask", "a chat in Asks first cannot make a job that works on its own");
  assert.equal(asking.shown.length, 1);
  assert.match(asking.shown[0].approval_text, /^Unattended runs: Asks first\. /m);
  // The card says the mode and offers no choice of it (#825 round 5).
  assert.deepEqual(Object.keys(asking.shown[0]).filter((key) => /mode|choice|option/i.test(key)), [], "the card offers no mode choice");
  assert.doesNotMatch(JSON.stringify(asking.results[0]), /approval/, "the tool's result, which the model reads, is unchanged");

  const bot = await chatCalls("ask", "bot_create", { name: "Bot from ask", mission: "Check it." });
  assert.equal(schedule.findJob(bot.results[0].id).approval_mode, "ask");
  assert.match(bot.shown[0].approval_text, /^Unattended runs: Asks first\. /m);

  confirmTools(false);
  const working = await chatCalls("auto", "bot_create", { name: "Bot from auto", mission: "Check it." });
  assert.equal(working.shown.length, 0, "nothing asks in Works on its own");
  assert.equal(schedule.findJob(working.results[0].id).approval_mode, "auto");
});

test("a chat's write to a bot's notebook follows the chat's mode; only the bot's own run saves it without asking (#993)", async () => {
  // The notebook is the steps the bot follows unattended: a chat in Asks
  // first must not rewrite it unprompted (a page read there could ask it to).
  confirmTools(false);
  const target = bots.createBot({ name: "Notebook target", mission: "Check it.", approvalMode: "auto" });
  bots.writeNotebook(target.id, "- Original steps.");
  const asking = await chatCalls("ask", "bot_notebook", { id: target.id, notebook: "- Changed from a chat." });
  assert.equal(asking.shown.length, 1, "Asks first asks before the notebook changes");
  assert.equal(asking.shown[0].name, "bot_notebook");
  assert.equal(asking.results[0].action, "notebook_saved", "approved, it saves");
  const working = await chatCalls("auto", "bot_notebook", { id: target.id, notebook: "- Changed on its own." });
  assert.equal(working.shown.length, 0, "Works on its own does not ask");
  assert.equal(bots.readNotebook(target.id), "- Changed on its own.");

  // The bot's own run, in Asks first: its notebook saves without asking,
  // another bot's is refused at once (nobody is there to wait for).
  const own = bots.createBot({ name: "Own notebook", mission: "Check it.", approvalMode: "ask" });
  let seen = [];
  await runJobHere(own.id, {
    createAgent: (ui, deps) => createAgent(ui, { ...deps, processHooks: false, loadCustomTools: async () => [],
      executeLlmCall: async (messages) => {
        if (messages.some((message) => message.role === "tool")) { seen = toolResults(messages); return final("Report."); }
        return calls(["bot_notebook", { id: own.id, notebook: "- Learned on the run." }], ["bot_notebook", { id: target.id, notebook: "- Rewritten by another bot." }]);
      } }),
  });
  assert.equal(seen[0].action, "notebook_saved", JSON.stringify(seen[0]));
  assert.equal(bots.readNotebook(own.id), "- Learned on the run.");
  assert.match(seen[1].error, /its own notebook/);
  assert.equal(bots.readNotebook(target.id), "- Changed on its own.");
  assert.equal(lastRun(own.id).approval.refused, 0, "the own notebook was not a refused step");

  // The definition: "never" only for the running bot's own id.
  const { approval } = botsFeature.definitions.find((definition) => definition.function.name === "bot_notebook");
  assert.equal(approval({ id: target.id }), undefined);
  bots.setActiveBotRun(own.id);
  try {
    assert.equal(approval({ id: own.id }), "never");
    assert.equal(approval({ id: target.id }), undefined);
    assert.equal(approval({}), undefined);
    assert.equal(approval(undefined), undefined);
  } finally { bots.setActiveBotRun(null); }
});

test("the tools cannot choose or change a job's mode", () => {
  assert.equal(schedule.jobModeFromChat("plan"), "ask", "Plans first counts as Asks first");
  assert.equal(schedule.jobModeFromChat(undefined), "ask", "an unknown chat counts as Asks first");
  // No context (a host that does not say the chat's mode): Asks first.
  const created = botsFeature.handlers.bot_create({ name: "No context", mission: "Check it." }, {});
  assert.equal(schedule.findJob(created.id).approval_mode, "ask");
  // bot_update has no such parameter; one sent anyway is not read.
  botsFeature.handlers.bot_update({ id: created.id, approval_mode: "auto", approvalMode: "auto", name: "Renamed" }, {});
  assert.equal(schedule.findJob(created.id).approval_mode, "ask");
  const task = schedule.scheduleTaskTool({ name: "Task", schedule: "every 1h", prompt: "Check it." }, { approvalMode: () => "ask" });
  schedule.updateScheduledTaskTool({ id: task.id, approvalMode: "auto", name: "Task renamed" });
  assert.equal(schedule.findJob(task.id).approval_mode, "ask");
  for (const definition of [...botsFeature.definitions]) {
    assert.equal(JSON.stringify(definition.function.parameters).includes("approval"), false, `${definition.function.name} has no mode parameter`);
  }
});

test("a task made a bot keeps its mode", () => {
  const task = newTask({ approvalMode: "ask" });
  const bot = bots.botFromScheduledTask(task.id);
  assert.equal(bot.approval_mode, "ask");
  const auto = newTask({ approvalMode: "auto" });
  assert.equal(bots.botFromScheduledTask(auto.id).approval_mode, "auto");
});

test("the store accepts only ask and auto, and never a mode on a direct job", () => {
  assert.throws(() => newTask({ approvalMode: "plan" }), /approval mode must be auto or ask/);
  assert.throws(() => newTask({ approvalMode: "AUTO" }), /approval mode must be/);
  assert.throws(() => schedule.addJob({ name: "Health", schedule: "every 1h", prompt: "x", kind: "health", health: {}, approvalMode: "auto" }), /no approval mode/);
  const task = newTask();
  assert.throws(() => schedule.updateJob(task.id, { approvalMode: "plan" }), /approval mode must be/);
  assert.equal(schedule.updateJob(task.id, { approvalMode: "auto" }).approval_mode, "auto");
  const bot = bots.createBot({ name: "B", mission: "M" });
  assert.throws(() => bots.updateBot(bot.id, { approvalMode: "plan" }), /approval mode must be/);
  assert.equal(bots.updateBot(bot.id, { approvalMode: "ask" }).approval_mode, "ask");
  // A direct job has no mode of its own, whatever its entry says.
  assert.equal(schedule.jobApprovalMode({ kind: "health", approval_mode: "auto" }), null);
  // The stored file stays as 6.4 reads it: the field sits on the job entry.
  const stored = JSON.parse(readFileSync(SCHEDULE_PATH, "utf8"));
  assert.ok(Array.isArray(stored.jobs) && stored.jobs.some((job) => job.approval_mode === "auto"));
});

test("the Bots page shows Works on its own for a job without a mode, and saving writes the mode", async () => {
  const task = newTask();
  confirmTools(true);
  assert.deepEqual(jobModeView(schedule.findJob(task.id)), { approvalMode: "auto", approvalModeOwn: false });
  confirmTools(false);
  assert.deepEqual(jobModeView(schedule.findJob(task.id)), { approvalMode: "auto", approvalModeOwn: false });
  assert.deepEqual(jobModeView({ kind: "health" }), {}, "a direct job has none");
  await jobActionFromDesktop(task.id, "edit", { name: "Saved", schedule: "every 1h", prompt: "Do the task.", approvalMode: "ask" });
  assert.deepEqual(jobModeView(schedule.findJob(task.id)), { approvalMode: "ask", approvalModeOwn: true });
  assert.equal(editorApprovalMode(undefined), undefined);
  assert.throws(() => editorApprovalMode("plan"), /Invalid approval mode/);
  await assert.rejects(() => jobActionFromDesktop(task.id, "edit", { name: "x", schedule: "every 1h", prompt: "y", approvalMode: "plan" }), /Invalid approval mode/);
  await createJobFromDesktop({ name: "New task", schedule: "every 1h", prompt: "Do it.", approvalMode: "auto" }, workspace);
  assert.equal(schedule.readJobs().find((job) => job.name === "New task").approval_mode, "auto");
  const view = await createBotFromDesktop({ name: "New bot", mission: "Do it.", schedule: null, approvalMode: "ask" }, workspace);
  const created = view.bots.find((bot) => bot.id === view.created);
  assert.equal(created.approvalMode, "ask");
  assert.equal(created.approvalModeOwn, true);
  const edited = await botActionFromDesktop(view.created, "edit", { name: "New bot", mission: "Do it.", schedule: null, approvalMode: "auto" });
  assert.equal(edited.bots.find((bot) => bot.id === view.created).approvalMode, "auto");
  assert.ok(existsSync(SCHEDULE_PATH));
  assert.equal(modeName("auto"), "Works on its own");
});
