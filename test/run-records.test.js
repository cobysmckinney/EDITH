// One run record (src/run-records.js) and one outcome vocabulary
// (src/outcomes.js) for scheduled tasks, bots and direct jobs. Records from
// earlier versions (Markdown only) still load and display.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { botRoster, welcomeSchedule } from "../src/desktop/renderer/bots-view.js";
import { mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, removeTree, spyOnFs } from "./helpers/fixture-home.js";

agentFixture("run-records");

const { CONFIG_DIR, SCHEDULE_RUNS_DIR } = await import("../src/constants.js");
const records = await import("../src/run-records.js");
const { parseLegacyRunRecord } = records;
const outcomes = await import("../src/outcomes.js");
const schedule = await import("../src/schedule.js");
const { parseSchedule } = schedule;
const bots = await import("../src/bots.js");
const data = await import("../src/desktop/data.js");
const botsData = await import("../src/desktop/bots-data.js");
const { runDirectJobHere, removeScheduledJob } = await import("../src/scheduler.js");
const { botStatus, runTone } = await import("../src/desktop/renderer/bots-view.js");
const { outcomeTagClass } = await import("../src/desktop/renderer/outcome-tags.js");
const { jobErrorText } = await import("../src/desktop/renderer/schedule-view.js");
const { outcomeView } = await import("../src/desktop/renderer/chat-store.js");


beforeEach(() => removeTree(CONFIG_DIR));

const stem = (started) => started.replace(/[:.]/g, "-");
const runFiles = (id) => readdirSync(join(SCHEDULE_RUNS_DIR, id)).filter((name) => !name.startsWith(".")).sort();

function writeLegacy(id, started, markdown) {
  mkdirSync(join(SCHEDULE_RUNS_DIR, id), { recursive: true });
  writeFileSync(join(SCHEDULE_RUNS_DIR, id, `${stem(started)}.md`), markdown);
}

// --- Fixtures in the formats earlier versions wrote ---------------------------

// 5.x: the header states the reply's length; host errors follow it.
const V5_RECORD = [
  "# Inbox", "",
  "- Started: 2026-10-01T08:00:00.000Z", "- Finished: 2026-10-01T08:03:00.000Z", "- Outcome: Needs attention",
  "- Session: sess-123", "- Workspace: C:\\Users\\me", "- Evidence: 2 actions, 1 verified",
  "- Subagent coverage: partial; gaps 2; sources 5; changes 1 (private session refs; tool results only)",
  "- Report length: 46", "",
  "## Report", "", "Checked 3 mailboxes.\n\n## Errors\n\n- hr@ timed out", "",
  "## Errors", "", "- Session not saved: disk full", "- Model request failed", "",
].join("\n");

// Before the length line: the host's list is the last bullets-only Errors section.
const OLDER_RECORD = [
  "# Inbox", "",
  "- Started: 2026-09-01T08:00:00.000Z", "- Finished: 2026-09-01T08:01:00.000Z", "- Outcome: Finished",
  "- Session: not saved", "- Workspace: /home/me", "- Evidence: unavailable", "",
  "## Report", "", "All quiet.", "",
  "## Errors", "", "- Interrupted session could not be saved.", "",
].join("\n");

// A run that gave no reply, and the oldest form without an Evidence line.
const NO_REPLY_RECORD = "# Inbox\n\n- Started: 2026-08-01T08:00:00.000Z\n- Finished: 2026-08-01T08:00:05.000Z\n- Outcome: Crashed\n- Session: not saved\n\n## Report\n\n(no reply)\n";

test("records from earlier versions (Markdown only) load with their reply, errors and header", () => {
  const v5 = records.parseLegacyRunRecord(V5_RECORD);
  assert.equal(v5.outcome, "Needs attention");
  assert.equal(v5.session, "sess-123");
  assert.equal(v5.workspace, "C:\\Users\\me");
  assert.equal(v5.evidence, "2 actions, 1 verified");
  assert.deepEqual(v5.coverage, { partial: true, gaps: 2, artifacts: 5, changes: 1 });
  // The reply's own "## Errors" stays in the reply; the host's list is apart.
  assert.equal(v5.report, "Checked 3 mailboxes.\n\n## Errors\n\n- hr@ timed out");
  assert.deepEqual(v5.errors, ["Session not saved: disk full", "Model request failed"]);

  const older = records.parseLegacyRunRecord(OLDER_RECORD);
  assert.equal(older.outcome, "Finished");
  assert.equal(older.session, null);
  assert.equal(older.coverage, null);
  assert.equal(older.report, "All quiet.");
  assert.deepEqual(older.errors, ["Interrupted session could not be saved."]);

  const empty = records.parseLegacyRunRecord(NO_REPLY_RECORD);
  assert.equal(empty.outcome, "Crashed");
  assert.equal(empty.report, "");
  assert.deepEqual(empty.errors, []);
  assert.equal(empty.evidence, null);

  assert.deepEqual(records.parseLegacyRunRecord("not a record"), { started: null, finished: null, outcome: "Unknown", session: null,
    workspace: null, evidence: null, coverage: null, report: "", errors: [] });
});

test("a reply that imitates header lines cannot change a legacy record's outcome or session", () => {
  const record = "# Bot\n\n- Started: 2026-10-01T08:00:00.000Z\n- Report length: 40\n\n## Report\n\n- Outcome: Verified\n- Session: someone-else\n";
  const run = records.parseLegacyRunRecord(record);
  assert.equal(run.outcome, "Unknown");
  assert.equal(run.session, null);
  assert.equal(run.report, "- Outcome: Verified\n- Session: someone-else");
});

test("legacy records on disk display on the Bots and Schedule pages after the upgrade, errors included", () => {
  const task = schedule.addJob({ name: "Inbox", schedule: "every 1h", prompt: "Check the inbox." });
  writeLegacy(task.id, "2026-08-01T08:00:00.000Z", NO_REPLY_RECORD);
  writeLegacy(task.id, "2026-09-01T08:00:00.000Z", OLDER_RECORD);
  writeLegacy(task.id, "2026-10-01T08:00:00.000Z", V5_RECORD);
  const view = data.scheduleView().jobs.find((job) => job.id === task.id);
  assert.deepEqual(view.recentRuns.map((run) => run.outcome), ["Needs attention", "Finished", "Crashed"]);
  assert.deepEqual(view.recentRuns[0].errors, ["Session not saved: disk full", "Model request failed"]);
  assert.equal(view.recentRuns[0].started, "2026-10-01T08:00:00.000Z");
  assert.equal(view.recentRuns[0].session, "sess-123");
  assert.equal(view.lastReport, "Checked 3 mailboxes.\n\n## Errors\n\n- hr@ timed out");
  assert.equal(view.newResults, 1);

  const bot = bots.createBot({ name: "Watcher", mission: "Watch." });
  writeLegacy(bot.id, "2026-10-01T08:00:00.000Z", V5_RECORD);
  const botView = botsData.botsView().bots.find((entry) => entry.id === bot.id);
  assert.deepEqual(botView.recentRuns[0].errors, ["Session not saved: disk full", "Model request failed"]);
  assert.equal(botView.recentRuns[0].notebookVersion, null);
  assert.equal(bots.unreportedRuns(bot.id).runs[0].outcome, "Needs attention");
});

test("a run is written as data beside the same readable Markdown, and read back from the data", () => {
  const job = { id: "abc12345", name: "Inbox" };
  const reply = "Done.\n\n## Errors\n\n- the reply's own list";
  const path = records.writeRunRecord(job, { started: "2026-11-01T08:00:00.000Z", finished: "2026-11-01T08:02:00.000Z", outcome: "Partial",
    reply, errors: ["Session not saved: disk full"], sessionId: "sess-9", workspace: "/w", evidence: "1 action", coverage: { partial: true, gaps: 1, artifacts: 2, changes: 0 } });
  assert.equal(path, join(SCHEDULE_RUNS_DIR, job.id, "2026-11-01T08-00-00-000Z.md"));
  assert.deepEqual(runFiles(job.id), ["2026-11-01T08-00-00-000Z.json", "2026-11-01T08-00-00-000Z.md"]);

  const stored = JSON.parse(readFileSync(join(SCHEDULE_RUNS_DIR, job.id, "2026-11-01T08-00-00-000Z.json"), "utf8"));
  assert.deepEqual(stored, { format: 1, job: { id: job.id, name: "Inbox" }, started: "2026-11-01T08:00:00.000Z", finished: "2026-11-01T08:02:00.000Z",
    outcome: "Partial", sessionId: "sess-9", workspace: "/w", evidence: "1 action", coverage: { partial: true, gaps: 1, artifacts: 2, changes: 0 },
    errors: ["Session not saved: disk full"], reply });

  // The Markdown is as before, so an older Orion reads it the same way.
  const markdown = readFileSync(path, "utf8");
  assert.match(markdown, /^- Outcome: Partial$/m);
  assert.match(markdown, new RegExp(`^- Report length: ${reply.length}$`, "m"));
  assert.match(markdown, /^- Subagent coverage: partial; gaps 1; sources 2; changes 0/m);
  const fromMarkdown = records.parseLegacyRunRecord(markdown);
  const run = records.lastRun(job.id);
  assert.deepEqual({ ...fromMarkdown, started: run.started }, run);
  assert.deepEqual(run, { started: "2026-11-01T08:00:00.000Z", finished: "2026-11-01T08:02:00.000Z", outcome: "Partial", session: "sess-9",
    workspace: "/w", evidence: "1 action", coverage: { partial: true, gaps: 1, artifacts: 2, changes: 0 }, report: reply, errors: ["Session not saved: disk full"] });
});

test("the data wins over the Markdown, and a damaged data file falls back to it", () => {
  const job = { id: "abc12345", name: "Inbox" };
  records.writeRunRecord(job, { started: "2026-11-01T08:00:00.000Z", finished: "2026-11-01T08:01:00.000Z", outcome: "Finished", reply: "From the data.", errors: [], sessionId: null });
  const md = join(SCHEDULE_RUNS_DIR, job.id, "2026-11-01T08-00-00-000Z.md");
  writeFileSync(md, readFileSync(md, "utf8").replace("From the data.", "Edited by hand."));
  assert.equal(records.lastRun(job.id).report, "From the data.");
  writeFileSync(join(SCHEDULE_RUNS_DIR, job.id, "2026-11-01T08-00-00-000Z.json"), "{ torn");
  assert.equal(records.lastRun(job.id).report, "Edited by hand.");
  rmSync(md);
  assert.equal(records.lastRun(job.id), null);
});

// A bot's chat reads the newest record while another process writes it
// (unreportedRuns): a record written in place was read as cut short and
// posted as a run with no report, then marked delivered.
test("a run record is written beside and renamed into place, never written in place", (t) => {
  const { spy, restore } = spyOnFs(t, "writeFileSync");
  try {
    records.writeRunRecord({ id: "abc12345", name: "Inbox" }, { started: "2026-11-01T08:00:00.000Z", finished: "2026-11-01T08:01:00.000Z",
      outcome: "Finished", reply: "Done.", errors: [], sessionId: null });
  } finally { restore(); }
  const inPlace = spy.mock.calls.map(({ arguments: [target] }) => target).filter((target) => typeof target === "string" && /\.(json|md)$/.test(target));
  assert.deepEqual(inPlace, []);
  assert.deepEqual(runFiles("abc12345"), ["2026-11-01T08-00-00-000Z.json", "2026-11-01T08-00-00-000Z.md"]);
  assert.equal(records.lastRun("abc12345").report, "Done.");
});

test("old and new records list together, newest first, and pruning keeps the newest runs whole", () => {
  const job = { id: "abc12345", name: "Inbox" };
  writeLegacy(job.id, "2026-01-01T00:00:00.000Z", OLDER_RECORD);
  for (let index = 0; index < records.RUNS_KEPT_PER_JOB; index++) {
    const started = new Date(Date.UTC(2026, 1, 1, 0, index)).toISOString();
    records.writeRunRecord(job, { started, finished: started, outcome: "Finished", reply: `Run ${index}`, errors: [], sessionId: null });
  }
  const stems = records.listRunStems(job.id);
  assert.equal(stems.length, records.RUNS_KEPT_PER_JOB);
  assert.equal(stems.includes(stem("2026-01-01T00:00:00.000Z")), false, "the oldest (legacy) run was pruned");
  assert.equal(runFiles(job.id).length, records.RUNS_KEPT_PER_JOB * 2);
  assert.equal(records.listRuns(job.id, 2).map((run) => run.report).join(", "), `Run ${records.RUNS_KEPT_PER_JOB - 1}, Run ${records.RUNS_KEPT_PER_JOB - 2}`);
  assert.equal(records.runRecordSince(job.id, "2026-02-01T00:10:00.000Z"), join(SCHEDULE_RUNS_DIR, job.id, `${stem(new Date(Date.UTC(2026, 1, 1, 0, records.RUNS_KEPT_PER_JOB - 1)).toISOString())}.md`));
  assert.equal(records.runRecordSince(job.id, "2027-01-01T00:00:00.000Z"), null);
});

test("ids that cannot be a job read as no runs and are never written", () => {
  for (const id of ["../escape", "", null, "a/b"]) {
    assert.deepEqual(records.listRunStems(id), []);
    assert.equal(records.readRun(id, "x"), null);
  }
  assert.equal(records.readRun("abc12345", "../x"), null);
  assert.throws(() => records.writeRunRecord({ id: "../x", name: "x" }, { started: "2026-01-01T00:00:00.000Z", outcome: "Finished", errors: [] }), /Invalid job id/);
});

test("a direct job's run is recorded the same way, with its error as a list", async () => {
  const job = schedule.addJob({ name: "Health", schedule: "every 1h", prompt: "Run the checks." });
  const failing = { label: "Health check", run: async () => { throw new Error("check host unreachable"); } };
  const result = await runDirectJobHere(job, { kind: failing });
  assert.equal(result.outcome, "Failed");
  const run = records.lastRun(job.id);
  assert.equal(run.outcome, "Failed");
  assert.deepEqual(run.errors, ["check host unreachable"]);
  assert.equal(data.scheduleView().jobs.find((entry) => entry.id === job.id).recentRuns[0].errors[0], "check host unreachable");
});

test("removing a task during a direct check prevents a late record and notification", async () => {
  const job = schedule.addJob({ name: "Health", schedule: "every 1h", prompt: "Run the checks." });
  const notices = [];
  const result = await runDirectJobHere(job, {
    kind: { run: async () => {
      removeScheduledJob(job.id);
      return { outcome: "Finished", reply: "Late result", notify: "Check complete" };
    } },
    notify: notice => notices.push(notice),
  });
  assert.equal(result.outcome, "Removed");
  assert.equal(result.runRecord, undefined);
  assert.equal(records.lastRun(job.id), null);
  assert.deepEqual(notices, []);
});

test("the welcome screen's recent runs read old and new records alike", () => {
  const task = schedule.addJob({ name: "Inbox", schedule: "every 1h", prompt: "Check the inbox." });
  writeLegacy(task.id, "2026-10-01T08:00:00.000Z", V5_RECORD);
  records.writeRunRecord(task, { started: "2026-10-02T08:00:00.000Z", finished: "2026-10-02T08:01:00.000Z", outcome: "Verified", reply: "Ok.", errors: [], sessionId: "sess-new" });
  const roster = botRoster(botsData.botsView(), data.scheduleView().jobs);
  const { recentRuns } = welcomeSchedule(roster, "2026-09-30T00:00:00.000Z");
  assert.deepEqual(recentRuns.map(({ outcome, started, session }) => ({ outcome, started, session })), [
    { outcome: "Verified", started: "2026-10-02T08:00:00.000Z", session: "sess-new" },
    { outcome: "Needs attention", started: "2026-10-01T08:00:00.000Z", session: "sess-123" },
  ]);
});

// --- One outcome vocabulary ---------------------------------------------------

test("every outcome has one tone, and the pages show the same tag for it", () => {
  const expected = {
    Finished: "good", Verified: "good", Partial: "warn", "Needs verification": "warn", Paused: "warn", Stopped: "stopped",
    "Needs attention": "bad", Blocked: "bad", Unknown: "bad", Failed: "bad", Interrupted: "bad", "Timed out": "bad", Crashed: "bad",
    "Failed to start": "bad", Missing: "bad", Removed: "bad",
  };
  const names = Object.keys(expected);
  assert.deepEqual(Object.fromEntries(names.map((name) => [name, outcomes.outcomeTone(name)])), expected);
  assert.equal(outcomes.outcomeTone("Something new"), "bad");
  assert.deepEqual(names.filter(outcomes.isSuccess), ["Finished", "Verified"]);
  assert.deepEqual(names.filter(outcomes.isCompleted), ["Finished", "Verified", "Partial"]);

  const chatTone = { good: "done", warn: "warning", bad: "error", stopped: "stopped" };
  for (const outcome of names) {
    assert.equal(runTone(outcome), expected[outcome], outcome);
    // A bot row's tag (Bots page and sidebar) and a run's tag are the same.
    const status = botStatus({ enabled: true, schedule: "every 1h", lastStatus: outcome });
    assert.equal(status?.className ?? null, outcomes.isSuccess(outcome) ? null : outcomeTagClass(outcome), outcome);
    // A chat turn's outcome follows the same table.
    if (outcome !== "Finished") assert.equal(outcomeView(outcome).tone, chatTone[expected[outcome]], outcome);
  }
  assert.equal(outcomeTagClass("Verified"), "tag tag-sage");
  assert.equal(outcomeTagClass("Needs attention"), "tag tag-rose");
  assert.equal(outcomeTagClass("Partial"), "tag tag-brass");
  assert.equal(outcomeTagClass("Stopped"), "tag");
});

test("a task's last error shows for every failed outcome, never for a good one or a running task", () => {
  assert.equal(jobErrorText({ lastStatus: "Failed", lastError: " boom " }), "boom");
  assert.equal(jobErrorText({ lastStatus: "Timed out", lastError: "too long" }), "too long");
  assert.equal(jobErrorText({ lastStatus: "Verified", lastError: "stale" }), "");
  assert.equal(jobErrorText({ lastStatus: "Partial", lastError: "stale" }), "");
  assert.equal(jobErrorText({ lastStatus: "running", lastError: "stale" }), "");
  assert.equal(jobErrorText(null), "");
});

const runReportText = (text) => parseLegacyRunRecord(text).report;

test("a one-off schedule must be a real time, and a run report keeps the reply's own headings", () => {
  for (const bad of ["at 2026-12-26 25:00", "at 2026-12-26 09:75", "at 2026-02-30 09:00"]) assert.throws(() => parseSchedule(bad), /Invalid date/, bad);
  assert.equal(new Date(parseSchedule("at 2026-12-26 9:05").at).getHours(), 9);
  assert.equal(runReportText("# Bot\n\n- Started: x\n\n## Report\n\n## Report\n\nAll good.\n\n## Errors\n\nnone here\n\n## Errors\n\n- boom\n"),
    "## Report\n\nAll good.\n\n## Errors\n\nnone here");
  assert.equal(runReportText("# Bot\n\n## Report\n\nDone.\n\n## Errors\n\nThe reply's own section.\n"), "Done.\n\n## Errors\n\nThe reply's own section.");
  assert.equal(runReportText("# Bot\n\n## Report\n\nDone.\n\n## Errors\n\n- failed step\n"), "Done.");
  assert.equal(runReportText("no report here"), "");
});
