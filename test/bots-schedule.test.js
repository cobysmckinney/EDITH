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

const { CONFIG_DIR, SCHEDULE_RUNS_DIR } = await import("../src/constants.js");
const schedule = await import("../src/schedule.js");
const bots = await import("../src/bots.js");
const { runJobHere } = await import("../src/scheduler.js");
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
