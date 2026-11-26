// Bots and scheduled runs: what a run leaves behind (its record, its report
// in the bot's chat, its notification) when it ends in an unusual way, and
// what Run now, Remove and Undo do to a task or bot in an unusual state.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-bots-schedule-"));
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
const { startScheduler, runJobHere } = await import("../src/scheduler.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const data = await import("../src/desktop/data.js");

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
  const header = (reply) => `# Bot\n\n- Started: x\n- Outcome: Finished\n${schedule.reportLengthLine(reply)}\n\n## Report\n\n`;
  assert.equal(schedule.runReportText(`${header(OWN_ERRORS)}${OWN_ERRORS}\n`), OWN_ERRORS);
  // The host's own section after such a reply is still left out.
  assert.equal(schedule.runReportText(`${header(OWN_ERRORS)}${OWN_ERRORS}\n\n## Errors\n\n- Session not saved: disk full\n`), OWN_ERRORS);
  assert.equal(schedule.runReportText(`${header("Done.")}Done.\n\n## Errors\n\n- failed step\n`), "Done.");
  // A stated length that does not fit the record (an edited file) is not trusted.
  assert.equal(schedule.runReportText("# Bot\n\n- Report length: 3\n\n## Report\n\nDone and more.\n"), "Done and more.");
  assert.equal(schedule.runReportText("# Bot\n\n- Report length: 900\n\n## Report\n\nDone.\n"), "Done.");
  // A line in the reply that looks like the header line is not the header.
  assert.equal(schedule.runReportText("# Bot\n\n## Report\n\n- Report length: 2\n\nmore\n"), "- Report length: 2\n\nmore");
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

test("Run now on a paused scheduled task runs it once and leaves it paused", async () => {
  const task = schedule.addJob({ name: "Morning mail", schedule: "0 9 * * *", prompt: "Summarize my mail.", allowComputer: true });
  schedule.setJobEnabled(task.id, false);
  data.jobActionFromDesktop(task.id, "run");
  const queued = schedule.findJob(task.id);
  assert.equal(queued.enabled, true, "the scheduler only starts enabled jobs");
  assert.equal(queued.pause_after_run, true);
  // Clicking twice before it starts changes nothing.
  data.jobActionFromDesktop(task.id, "run");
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

test("Run now on an active task keeps its schedule, and pausing by hand cancels a queued run's pause mark", () => {
  const task = schedule.addJob({ name: "Hourly", schedule: "every 1h", prompt: "Check." });
  data.jobActionFromDesktop(task.id, "run");
  assert.equal(schedule.findJob(task.id).pause_after_run, undefined);
  schedule.setJobEnabled(task.id, false);
  schedule.queueJobRun(task.id);
  assert.equal(schedule.setJobEnabled(task.id, true).pause_after_run, undefined);
  assert.throws(() => schedule.queueJobRun("nope"), /No scheduled task with id nope/);
});

test("/schedule run on a paused task runs it once, and /schedule remove takes a bot's notebook with it", async () => {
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
    await agent.submit(`/schedule remove ${bot.id}`);
    assert.match(ui.transcript.at(-1).text, /Removed Inbox\./);
    assert.equal(schedule.findJob(bot.id), null);
    assert.deepEqual(existsSync(BOTS_DIR) ? readdirSync(BOTS_DIR) : [], []);
  } finally { await agent.quit(); }
});
