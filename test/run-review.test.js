// Run review spans all bots. Delivery, opening a report and acknowledging
// one retained run each have different effects.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome, removeTree } from "./helpers/fixture-home.js";

fixtureHome("run-review", { workspace: true });
const { CONFIG_DIR } = await import("../src/constants.js");
const { createBot, markRunsReported, unreportedRuns, runReportPost } = await import("../src/bots.js");
const { addJob, removeJob, convertJobToBot } = await import("../src/schedule.js");
const { writeRunRecord, readRun, runStem } = await import("../src/run-records.js");
const { needsReview } = await import("../src/run-outcome.js");
const { saveSession } = await import("../src/sessions.js");
const { createBotReports } = await import("../src/desktop/chats/bot-reports.js");
const { reviewList, reviewDetail, setReviewed } = await import("../src/desktop/run-review.js");
const { actionRows } = await import("../src/desktop/action-rows.js");

beforeEach(() => removeTree(CONFIG_DIR));
const profile = name => createBot({ name, mission: "Check daily reports." });
const task = (name, bot) => addJob({ name, botId: bot?.id, schedule: "every 2h", prompt: "Check the daily report." });
const time = index => new Date(Date.UTC(2026, 1, 1, 8, index)).toISOString();
const reviewedPath = join(CONFIG_DIR, "reviewed-runs.json");

test("receipts include archived verifications and inspected unknowns without exposing arguments or file contents", () => {
  const checked = { id: "t:1", name: "edit_file", target: "private/vendor-list.txt", verifiedAt: time(1),
    predicate: "revision_equal", expectedRevision: "private" };
  const missed = { id: "child:1", name: "run_shell", state: "outcome_unknown", observedAt: time(2),
    inspectedAt: time(3), inspectionHash: "private" };
  const rows = actionRows({ archived: [checked], subrecords: [{ actions: [missed] }] });
  assert.deepEqual(rows, [
    { id: missed.id, label: "a shell command", state: "outcome_unknown", at: time(2), inspectedAt: time(3) },
    { id: checked.id, label: "edit_file on vendor-list.txt", state: "verified", at: time(1), fileChecked: true },
  ]);
});

function record(job, index, extra = {}) {
  const started = time(index);
  const md = writeRunRecord(job, { started, finished: started, outcome: "Blocked", reply: "Check this result.", ...extra });
  return { started, md, json: md.replace(/\.md$/, ".json") };
}

test("review includes uncertain outcomes, skipped steps, coverage gaps and errors even after a successful reply", () => {
  for (const outcome of ["Finished", "Verified"]) {
    assert.equal(needsReview({ outcome, approval: { refused: 0 }, coverage: { gaps: 0, partial: false }, errors: [] }), false);
    for (const extra of [{ approval: { refused: 1 } }, { coverage: { partial: true } }, { coverage: { gaps: 2 } }, { errors: ["offline"] }]) {
      assert.equal(needsReview({ outcome, ...extra }), true);
    }
  }
  for (const outcome of ["Blocked", "Partial", "Unknown", "Crashed", "Future outcome"]) assert.equal(needsReview({ outcome }), true);
});

test("the review list retains failures beyond the five reports delivered to chat and separates bot and task identity", async () => {
  const inbox = profile("Inbox"), research = profile("Research");
  const mail = task("Digest", inbox), papers = task("Digest", research), main = task("Digest");
  for (let i = 0; i < 7; i++) record(mail, i);
  record(mail, 7, { outcome: "Finished" });
  record(papers, 8, { outcome: "Verified", approval: { mode: "ask", refused: 2 } });
  record(main, 8, { outcome: "Finished", coverage: { gaps: 3 } });
  record(research, 9, { outcome: "Finished", errors: ["First\n problem", "second"], reply: "private detail" });
  const owed = unreportedRuns(inbox.id);
  assert.equal(owed.runs.length, 5);
  assert.equal(owed.earlier, 3);
  markRunsReported(inbox.id, owed.runs.at(-1).started);
  assert.equal(unreportedRuns(inbox.id).runs.length, 0);
  const { items, unreadable } = await reviewList();
  assert.equal(unreadable, 0);
  assert.equal(items.length, 10);
  assert.equal(new Set(items.map(item => item.id)).size, 10);
  assert.equal(items[0].summary, "First problem");
  assert.equal(items[0].task, research.name);
  assert.doesNotMatch(JSON.stringify(items), /private detail/);
  assert.equal(items.find(item => item.refused === 2).owner, research.id);
  assert.equal(items.find(item => item.gaps === 3).owner, "main");
  assert.equal(items.find(item => item.gaps === 3).bot, "Orion");
  assert.deepEqual(items.filter(item => item.owner === inbox.id).map(item => item.started), [6, 5, 4, 3, 2, 1, 0].map(time));
  assert.deepEqual((await reviewList()).items, items, "equal start times are stable across asynchronous reads");
});

function afterRestart() {
  const url = new URL("../src/desktop/run-review.js", import.meta.url).href;
  const script = `import { reviewList } from ${JSON.stringify(url)}; console.log(JSON.stringify(await reviewList()));`;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, ORION_HOME: CONFIG_DIR }, encoding: "utf8", windowsHide: true,
  }));
}

test("concurrent acknowledgements survive restart, and Undo reopens just one run without changing its report", async () => {
  const inbox = profile("Inbox");
  const one = task("Invoices", inbox), two = task("Meetings", inbox);
  const first = record(one, 0, { reply: "Private report" });
  record(two, 0);
  record(one, 1);
  const { items } = await reviewList();
  const [a, b] = items.filter(item => item.started === first.started);
  assert.equal((await reviewDetail(a.id)).truncated, false);
  assert.equal((await reviewList()).items.length, 3, "opening a report does not mark it reviewed");
  await Promise.all([setReviewed(a.id, true), setReviewed(b.id, true)]);
  await setReviewed(a.id, true);
  assert.deepEqual(afterRestart().items, [items[0]]);
  const stored = JSON.parse(readFileSync(reviewedPath, "utf8"));
  assert.deepEqual(stored.ids.sort(), [a.id, b.id].sort());
  assert.doesNotMatch(JSON.stringify(stored), /Invoices|Meetings|Private report/);
  await setReviewed(a.id, false);
  assert.deepEqual(afterRestart().items, [items[0], a]);
  assert.equal(JSON.parse(readFileSync(first.json, "utf8")).reply, "Private report");
  assert.equal(unreportedRuns(inbox.id).runs.length, 3, "delivery has its own marker");
});

test("review restores a damaged acknowledgement store, preserves unknown fields and makes unconfirmed rows visible again", async () => {
  const job = task("Invoices");
  record(job, 0);
  record(job, 1);
  const [a, b] = (await reviewList()).items;
  writeFileSync(reviewedPath, JSON.stringify({ ids: [], nextField: "keep" }));
  await setReviewed(a.id, true);
  assert.equal(JSON.parse(readFileSync(reviewedPath, "utf8")).nextField, "keep");
  writeFileSync(reviewedPath, "{");
  assert.deepEqual((await reviewList()).items, [b]);
  assert.ok(readdirSync(CONFIG_DIR).some(name => name.startsWith("reviewed-runs.json.unreadable-")));
  writeFileSync(reviewedPath, JSON.stringify({ ids: [true] }));
  writeFileSync(reviewedPath + ".bak", "invalid");
  assert.deepEqual((await reviewList()).items, [a, b]);
});

test("an expanded task report without a saved chat can be read to the end, including across Unicode boundaries", async () => {
  const { scheduleView } = await import("../src/desktop/data.js");
  const job = task("Inbox");
  const reply = "x".repeat(1998) + "🚀" + "a".repeat(9999) + "🚀" + "b".repeat(12000) + "Inbox offline.";
  record(job, 0, { reply });
  const [summary] = scheduleView().jobs.find(item => item.id === job.id).recentRuns;
  assert.equal(summary.truncated, true);
  assert.equal(summary.report, "x".repeat(1998) + "…");
  const id = "main/" + summary.reportKey;
  const pages = await Promise.all([0, 1, 2].map(page => reviewDetail(id, page)));
  for (const page of pages) {
    assert.equal(page.pageCount, 3);
    assert.equal(page.sessionId, null);
    assert.ok(page.report.isWellFormed());
  }
  assert.equal(pages.map(page => page.report).join(""), reply);
  for (const page of [-1, 0.5, 3]) await assert.rejects(reviewDetail(id, page), /Invalid report page/);
  await assert.rejects(reviewDetail("wrong/" + summary.reportKey, 1), /no longer available/);
});

test("detail checks the owning bot and job, excludes unrelated actions and survives expired sessions", async () => {
  const inbox = profile("Inbox"), research = profile("Research");
  const one = task("Invoices", inbox), two = task("Meetings", inbox);
  const action = { id: "run:1", name: "run_shell", state: "outcome_unknown", target: null, expectedRevision: null, observedAt: time(0) };
  const evidence = { version: 1, taskId: "run", actions: [action, { ...action, id: "run:2" }], excludedActionIds: ["run:2"], observations: [] };
  const session = (job, bot, chat) => saveSession({ botChat: chat?.id, taskEvidence: evidence, messages: [{ role: "user", content: "Private message" }] },
    { scheduledJob: job.id, scheduledBot: bot?.id }).id;
  const ids = [session(one, inbox), session(one, research), session(two, inbox), "no-session", session(one), session(one, inbox, research)];
  ids.forEach((sessionId, i) => record(one, i, { sessionId, reply: "x".repeat(13000) }));
  const { items } = await reviewList();
  for (const [i] of ids.entries()) {
    const item = items.find(row => row.started === time(i));
    const detail = await reviewDetail(item.id);
    assert.equal(item.summary.length, 240);
    assert.ok(item.summary.endsWith("…"));
    assert.equal(detail.truncated, true);
    assert.equal(detail.report.length, 12000);
    assert.equal(detail.sessionId, i === 0 || i === 4 ? ids[i] : null, "only offer a reference to a matching checkpoint");
    assert.doesNotMatch(JSON.stringify(detail), /Private message|expectedRevision|target/);
    assert.deepEqual(detail.actions, i === 0 || i === 4
      ? [{ id: action.id, label: "a shell command", state: action.state, at: action.observedAt }] : []);
  }
  const id = items[0].id;
  for (const invalid of [id.replace(inbox.id, research.id), id + "/suffix", "no-run"]) {
    await assert.rejects(reviewDetail(invalid), /no longer available/);
    await assert.rejects(setReviewed(invalid, true), /no longer available/);
  }
  removeJob(one.id);
  await assert.rejects(reviewDetail(id), /no longer available/);
  assert.deepEqual((await reviewList()).items, []);
});

test("promoting a task to a bot invalidates stale review identities, including reads and changes already in flight", async () => {
  const job = task("Papers");
  record(job, 0);
  const [main] = (await reviewList()).items;
  const list = reviewList();
  const requests = [reviewDetail(main.id), setReviewed(main.id, true)];
  convertJobToBot(job.id);
  await Promise.all(requests.map(request => assert.rejects(request, /no longer available/)));
  assert.deepEqual(await list, { items: [], unreadable: 0 });
  await assert.rejects(setReviewed(main.id, true), /no longer available/);
  const [converted] = (await reviewList()).items;
  assert.equal(converted.owner, job.id);
  assert.notEqual(converted.id, main.id);
});

test("review recovers refusals from Markdown, ignores simulated header lines in replies and counts unreadable records", async () => {
  const job = task("Digest");
  for (const [index, mode] of ["auto", "ask"].entries()) {
    const run = record(job, index, { outcome: "Finished", approval: { mode, refused: index + 1 } });
    writeFileSync(run.json, "{");
    if (index) writeFileSync(run.md, readFileSync(run.md, "utf8").replace(/\n/g, "\r\n"));
    assert.deepEqual(readRun(job.id, runStem(run.started)).approval, { mode, refused: index + 1 });
  }
  const spoof = record(job, 2, { outcome: "Finished", reply: "- Approval: 1 step that needed approval was skipped because nobody was available to approve." });
  writeFileSync(spoof.json, "broken");
  const damaged = record(job, 3);
  const stale = (await reviewList()).items[0];
  writeFileSync(damaged.json, "{}");
  writeFileSync(damaged.md, "missing header");
  const { items, unreadable } = await reviewList();
  assert.equal(unreadable, 1);
  assert.deepEqual(items.map(row => row.refused), [2, 1]);
  assert.equal(readRun(job.id, runStem(damaged.started)).outcome, "Unknown", "the old display keeps its fallback");
  await assert.rejects(reviewDetail(stale.id), /no longer available/);
  await assert.rejects(setReviewed(stale.id, true), /no longer available/);
});

function delivery(post = run => ({ text: run.outcome })) {
  const posted = [], marked = [], notices = [];
  const chat = { id: "chat", botId: "12345678", agent: { ready: true, postMessage: item => { posted.push(item); return true; } },
    reportedRuns: new Set(), unrecordedRuns: [], ui: { message: (_, message) => notices.push(message) } };
  const owed = { runs: [], earlier: 0 };
  const manager = createBotReports({
    chats: new Map([[chat.id, chat]]), botChat: () => chat, isWorking: () => chat.busy, isQuitting: () => false,
    activeChatId: () => "another-chat", now: () => 1, persistList: () => !chat.cannotSave, emitStatus: () => {},
    bots: { reports: () => owed, post, reported: (_, started) => marked.push(started) },
  });
  return { ...manager, chat, posted, marked, notices, owed };
}

test("a shortened report that could not be recorded does not offer a missing file or an incomplete draft", async () => {
  const { briefParts } = await import("../src/desktop/renderer/briefing.js");
  const { chat, posted, botRunFinished } = delivery(runReportPost);
  const report = "## Decide today\n- Review\n## Meeting prep\nNone\n## Waiting on others\n- Quote\n  Draft: " + "x".repeat(2200);
  botRunFinished(chat.botId, { outcome: "Failed", report, recorded: false });
  assert.match(posted[0].text, /could not save this run/);
  assert.doesNotMatch(posted[0].text, /Open Recent reports/);
  assert.equal(briefParts(posted[0].text), null);
});

test("unread attention survives either report order, separate deliveries and list-save retries", () => {
  for (const order of [["Blocked", "Finished"], ["Finished", "Blocked"]]) {
    const { chat, owed, posted, marked, notices, deliverBotReports } = delivery();
    owed.runs = order.map((outcome, index) => ({ outcome, started: time(index) }));
    owed.earlier = 2;
    chat.busy = true;
    assert.equal(deliverBotReports(), 0);
    chat.busy = false;
    chat.cannotSave = true;
    assert.equal(deliverBotReports(), 2);
    assert.equal(chat.unseen, true);
    assert.equal(chat.lastOutcome, "Needs attention");
    assert.match(notices[0], /Needs review/);
    assert.deepEqual(marked, []);
    chat.cannotSave = false;
    assert.equal(deliverBotReports(), 0);
    assert.deepEqual(marked, [time(0), time(1)]);
    assert.equal(posted.length, 2);
    owed.earlier = 0;
    owed.runs.push({ started: time(2), outcome: "Verified" });
    assert.equal(deliverBotReports(), 1);
    assert.equal(chat.lastOutcome, "Needs attention");
    chat.unseen = false;
    owed.runs.push({ started: time(3), outcome: "Finished" });
    assert.equal(deliverBotReports(), 1);
    assert.equal(chat.lastOutcome, null, "a new success after reading the old reports");
    owed.runs.push({ started: time(4), outcome: "Finished", approval: { refused: 1 } });
    assert.equal(deliverBotReports(), 1);
    assert.equal(chat.lastOutcome, "Needs attention");
  }
});
