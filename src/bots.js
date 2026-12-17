// Persistent task bots: a named task Wingman keeps doing, getting better at it
// each time. A bot is a scheduled job of kind "bot" (src/schedule.js), so the
// scheduler (src/scheduler.js) runs it like any other job: in its own child
// process, one at a time, with a run record and a saved session. Its schedule
// is optional; an on-demand bot waits until it is run from the Bots page, the
// chat (bot_run) or /schedule run.
//
// What makes a bot more than a scheduled prompt is its notebook,
// ~/.edith/bots/<id>.md: what earlier runs learned about doing the task
// (where things are, steps that worked, pitfalls, the user's corrections,
// and where the last run left off). Every run reads it and ends by rewriting
// it with bot_notebook. The previous version is kept for one-step undo, and
// every version (the last NOTEBOOK_VERSIONS_KEPT) in ~/.edith/bots/<id>.history
// with who wrote it, for its diffs and Restore.
//
// Each bot also has a chat (botChatBrief below): the user talks to the bot
// about its work, corrects it, or has it do the task while they watch. The
// report of every unattended run is placed in that chat (unreportedRuns).
import { readFileSync, rmSync, readdirSync, statSync } from "node:fs";
import { removeTreeSync } from "./core/remove-tree.js";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { workspaceDirectory } from "./workspace.js";
import { BOTS_DIR } from "./constants.js";
import { readJobs, updateJobs, updateJobsAsync, addJob, addJobAsync, findJob, queueJobRun, queueJobRunAsync, parseSchedule, isOnDemand, isBotJob, nextRunAfter, resumeSlot, sameSchedule, convertJobToBot, convertJobToBotAsync, checkJobName, checkJobPrompt, checkJobApprovalMode } from "./schedule.js";
import { listRunStems, readRun as readRunRecord, runStartedOf, runStem } from "./run-records.js";
import { removeScheduledJob, removeScheduledJobAsync } from "./scheduler.js";
import { containsSecret, redactText } from "./learning/redact.js";
import { lineDiff } from "./learning/skill-file.js";
import { recordDiagnostic } from "./diagnostics.js";
import { defineStore, writeWholeFile } from "./core/store.js";
import { clipLine } from "./plain-text.js";
import { refusedStepsLine } from "./approval-wording.js";

export const MAX_NOTEBOOK_CHARS = 8_000;
export const MAX_MISSION_CHARS = 8_000;
const MAX_BOTS = 40;
const RECENT_RUNS_IN_PROMPT = 3;
const RUN_SUMMARY_CHARS = 240;
// A bot's id: its scheduled job's id. The one definition for the bots
// feature and the desktop (src/desktop/ids.js); the sandboxed preload keeps
// a copy that test/desktop-ipc-parity.test.js pins to this.
export const BOT_ID_PATTERN = /^[a-f0-9]{8}$/;
export const isBotId = (id) => typeof id === "string" && BOT_ID_PATTERN.test(id);

// The bot this process is running unattended, if any (one job per process),
// and when that run started (its run record's name): the notebook it writes
// is recorded as that run's.
let activeBotRun = null;
let activeRunStarted = null;
// The notebook the run has been given (its prompt, its own last save, or a
// refused save), and whether a save was refused and not yet made again.
let activeRunNotebook = null;
let activeRunRefused = false;
export function setActiveBotRun(id, { started = null } = {}) {
  activeBotRun = id ?? null;
  activeRunStarted = activeBotRun && RUN_STARTED.test(started ?? "") ? started : null;
  activeRunNotebook = null;
  activeRunRefused = false;
}
export function getActiveBotRun() { return activeBotRun; }
export function activeBotRunStarted() { return activeRunStarted; }

function checkId(id) {
  if (!isBotId(id)) throw new Error("Invalid bot id.");
  return id;
}

const pendingChatPath = (id) => join(BOTS_DIR, `${checkId(id)}.chat.json`);
const notebookPath = (id) => join(BOTS_DIR, `${checkId(id)}.md`);
const previousNotebookPath = (id) => join(BOTS_DIR, `${checkId(id)}.previous.md`);
const reportedPath = (id) => join(BOTS_DIR, `${checkId(id)}.reported`);
const historyDirectory = (id) => join(BOTS_DIR, `${checkId(id)}.history`);

// A bot's files on the store layer (src/core/store.js, #778). A damaged file
// is set aside as <file>.unreadable-<time> and reported, never read as
// something else or written over:
//   the notebook (<id>.md) and its previous version (<id>.previous.md, which
//   may be empty: the notebook was empty before the last change) are config
//   stores, so each save keeps a .bak that a damaged file is restored from.
//   Notebooks never hold control characters (validateNotebook), so a file
//   with them is damaged; a notebook is never written empty.
//   The reported-through marker (<id>.reported) and the chat queue
//   (<id>.chat.json) are records, read as empty once set aside.
// Nothing lists the bots folder, so the copies never show up as a bot's file.
const NOTEBOOK_GARBAGE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
function checkNotebookText(text) {
  if (NOTEBOOK_GARBAGE.test(text)) throw new Error("The notebook file holds control characters.");
  return text;
}
const notebookStore = (path, allowEmpty = false) => defineStore({ name: "bot-notebook", path, parse: checkNotebookText, format: (text) => text,
  empty: () => null, allowEmpty });
const previousNotebookStore = (id) => notebookStore(previousNotebookPath(id), true);
const reportedStore = (id) => defineStore({ name: "bot-reported", path: reportedPath(id), kind: "record", parse: checkNotebookText,
  format: (text) => text, empty: () => null });

function parsePendingChat(text) {
  const stored = JSON.parse(text);
  if (!Array.isArray(stored?.exchanges)) throw new Error("Not a bot's queued chat.");
  return stored;
}
const pendingChatStore = (id) => defineStore({ name: "bot-chat-queue", path: pendingChatPath(id), kind: "record", parse: parsePendingChat,
  format: (value) => JSON.stringify(value), empty: () => ({ exchanges: [] }) });

export function listBots() {
  return readJobs().filter(isBotJob);
}

export function findBot(id) {
  const job = findJob(checkId(id));
  return isBotJob(job) ? job : null;
}

function requireBot(id) {
  const bot = findBot(id);
  if (!bot) throw new Error(`No bot with id ${id}.`);
  return bot;
}

// approvalMode: "auto" or "ask" for its unattended runs (src/schedule.js),
// or undefined for none (its runs then work on their own; jobRunMode).
export function createBot(fields) {
  return addJob(newBotJob(fields));
}

// The *Async writers here are for the desktop's main process: waiting for
// the schedule file's lock never holds up the window (#915).
export async function createBotAsync(fields) {
  return addJobAsync(newBotJob(fields));
}

function newBotJob({ name, mission, schedule, workspace = workspaceDirectory(), approvalMode }) {
  if (listBots().length >= MAX_BOTS) throw new Error(`At most ${MAX_BOTS} bots.`);
  return { kind: "bot", name, schedule, prompt: mission, workspace, approvalMode };
}

// A scheduled task becomes a bot ("Make this a bot"): the same job, so its
// id, runs and their records carry over, and so does its approval mode.
// Its chat is owed its newest run's report, as a new bot's is. Returns the
// bot.
export function botFromScheduledTask(id) {
  checkId(id);
  return convertJobToBot(id, { maxBots: MAX_BOTS });
}

export async function botFromScheduledTaskAsync(id) {
  checkId(id);
  return convertJobToBotAsync(id, { maxBots: MAX_BOTS });
}

// changes: { name?, mission?, schedule?, enabled?, approvalMode? }. A
// schedule of null/"" makes the bot on-demand. approvalMode comes from the
// Bots page only: bot_update never changes it.
export function updateBot(id, changes = {}, now = Date.now()) {
  requireBot(id);
  const edit = botEdit(id, changes, now);
  updateJobs(edit.change);
  return edit.updated();
}

export async function updateBotAsync(id, changes = {}, now = Date.now()) {
  requireBot(id);
  const edit = botEdit(id, changes, now);
  await updateJobsAsync(edit.change);
  return edit.updated();
}

// updateBot's change of the job list; updated() is the bot as saved.
function botEdit(id, changes, now) {
  let updated = null;
  const change = (jobs) => jobs.map((job) => {
    if (job.id !== id) return job;
    const next = { ...job };
    if (changes.name !== undefined) next.name = checkJobName(changes.name, "name must not be empty.");
    if (changes.mission !== undefined) next.prompt = checkJobPrompt(changes.mission, { field: "mission", max: MAX_MISSION_CHARS });
    if (changes.enabled !== undefined) next.enabled = changes.enabled === true;
    if (changes.approvalMode !== undefined) next.approval_mode = checkJobApprovalMode(changes.approvalMode);
    if (changes.schedule !== undefined) {
      const parsed = isOnDemand(changes.schedule) ? null : parseSchedule(changes.schedule);
      // The same schedule spelled another way stays as it was written.
      if (!sameSchedule(parsed?.spec ?? null, job.schedule)) {
        if (parsed && !nextRunAfter(parsed, now)) throw new Error("That schedule never runs in the future.");
        next.schedule = parsed?.spec ?? null;
      }
    }
    // Pausing or resuming by hand replaces "pause again after this run".
    if (changes.enabled !== undefined) delete next.pause_after_run;
    // The edit form always sends the schedule, in its own spelling; only a
    // real change moves the next run (renaming an "every 1d" bot must not
    // push it a day out).
    const scheduleChanged = changes.schedule !== undefined && next.schedule !== job.schedule;
    const enabledChanged = changes.enabled !== undefined && next.enabled !== job.enabled;
    if (scheduleChanged || enabledChanged) {
      // A queued run (Run now) survives a schedule edit; otherwise the next
      // slot follows the (new) schedule. An unchanged schedule is resumed as
      // a scheduled task's is (resumeSlot): an interval keeps counting from
      // the last run.
      const queued = job.next_run_at && Date.parse(job.next_run_at) <= now && job.last_status !== "running";
      const slot = !next.enabled || !next.schedule ? null : scheduleChanged ? nextRunAfter(next.schedule, now) : resumeSlot(next, now);
      next.next_run_at = queued && next.enabled ? job.next_run_at : slot ? new Date(slot).toISOString() : null;
    }
    updated = next;
    return next;
  });
  return { change, updated: () => updated };
}

// Queues a run: the scheduler starts it on its next check (within a minute).
export function queueBotRun(id, now = Date.now()) {
  checkBotMayRun(id);
  // A paused bot runs this once and stays paused (queueJobRun).
  return queueJobRun(id, undefined, now);
}

export async function queueBotRunAsync(id, now = Date.now()) {
  checkBotMayRun(id);
  return queueJobRunAsync(id, undefined, now);
}

function checkBotMayRun(id) {
  const bot = requireBot(id);
  if (bot.last_status === "running") throw new Error(`${bot.name} is already running.`);
}

// Deletes the bot and everything it kept. A run it has in progress is stopped
// and leaves no record or notification behind; the records of its earlier
// runs are removed with the job (removeScheduledJob).
export function deleteBot(id) {
  requireBot(id);
  return removeBotFiles(id, removeScheduledJob(id));
}

export async function deleteBotAsync(id) {
  requireBot(id);
  return removeBotFiles(id, await removeScheduledJobAsync(id));
}

function removeBotFiles(id, removed) {
  // With the copies the store layer kept of them.
  notebookStore(notebookPath(id)).remove();
  previousNotebookStore(id).remove();
  pendingChatStore(id).remove();
  reportedStore(id).remove();
  removeTreeSync(historyDirectory(id));
  return removed;
}

export function readNotebook(id) {
  return (notebookStore(notebookPath(id)).read() ?? "").trim();
}

// A number that stands for the notebook exactly as it is stored now: its
// text and the moment it was written (0: there is none). A notice about a
// notebook change carries the number of the notebook it produced, so its Undo
// can tell whether that notebook is still the current one. Rewriting the same
// text later gives another number: that is a different change to undo.
export function notebookVersion(id) {
  const text = readNotebook(id);
  if (!text) return 0;
  let written = 0;
  try { written = statSync(notebookPath(id)).mtimeMs; } catch { /* the text alone then */ }
  return createHash("sha256").update(`${written}\n${text}`).digest().readUIntBE(0, 6) || 1;
}

// When the stored notebook was written (an ISO time), or null: there is none.
function notebookWrittenAt(id) {
  try { return statSync(notebookPath(id)).mtime.toISOString(); } catch { return null; }
}

export function notebookInfo(id) {
  const text = readNotebook(id);
  return { text, updated: notebookWrittenAt(id), hasPrevious: Boolean(readPreviousNotebook(id)) };
}

function validateNotebook(text) {
  if (typeof text !== "string") throw new Error("notebook must be text.");
  const trimmed = text.trim();
  if (trimmed.length > MAX_NOTEBOOK_CHARS) throw new Error(`The notebook is limited to ${MAX_NOTEBOOK_CHARS} characters; condense it (merge duplicates, drop stale details).`);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(trimmed)) throw new Error("The notebook contains control characters.");
  if (containsSecret(trimmed)) throw new Error("The notebook looks like it contains a password, token or key. Remove it; never store secrets in a notebook.");
  return trimmed;
}

// The stored previous version: its text ("" when the notebook was empty
// before the last change), or null when no change has been kept yet.
function readPreviousNotebook(id) {
  return previousNotebookStore(id).read()?.trim() ?? null;
}

// A notebook change is written as steps, [store, text] (text null: remove
// the file), yielded by the generators below, which return the change's
// result. The plain writers run them for tools, the scheduler and the
// terminal; the *Async ones for the desktop's main process, where waiting
// for a lock another process holds never holds up the window (#915).
function runSteps(steps) {
  let step = steps.next();
  while (!step.done) {
    const [store, text] = step.value;
    if (text === null) store.remove(); else store.replace(text);
    step = steps.next();
  }
  return step.value;
}

async function runStepsAsync(steps) {
  let step = steps.next();
  while (!step.done) {
    const [store, text] = step.value;
    if (text === null) store.remove(); else await store.replaceAsync(text);
    step = steps.next();
  }
  return step.value;
}

// An empty notebook is no file, and its copies go with it.
const storeNotebook = (id, text) => [notebookStore(notebookPath(id)), text ? `${text}\n` : null];

// The previous version is kept also when it is empty (an empty file), so
// that undoing a bot's first notebook gives back an empty one.
const keepPreviousNotebook = (id, text) => [previousNotebookStore(id), text ? `${text}\n` : ""];

// ---------------------------------------------------------------------------
// Notebook history: ~/.edith/bots/<id>.history/<n>.md holds version n of the
// notebook, the text it had after its nth recorded change, under a one-line
// header saying who wrote it. Numbers only grow; the newest
// NOTEBOOK_VERSIONS_KEPT are kept. A notebook written before history existed
// is recorded as version 1 ("earlier") the first time it changes.
// ---------------------------------------------------------------------------

export const NOTEBOOK_VERSIONS_KEPT = 30;
// Who wrote a version: an unattended run (with its start time), a turn of
// the bot's chat, the chat review, the user on the Bots page, Undo last
// change, Restore of an earlier version (with its number), or "earlier".
const NOTEBOOK_AUTHORS = Object.freeze(["run", "chat", "review", "user", "undo", "restore", "earlier"]);
const VERSION_FILE = /^([1-9][0-9]{0,8})\.md$/;
// Written as edith-notebook; a later release writes wingman-notebook, read alike.
const VERSION_HEADER = /^<!-- (?:edith|wingman)-notebook (\{.*\}) -->\n/;

function checkAuthor(author) {
  const by = NOTEBOOK_AUTHORS.includes(author?.by) ? author.by : "chat";
  const entry = { by };
  if (by === "run" && RUN_STARTED.test(author?.run ?? "")) entry.run = author.run;
  if (by === "restore" && Number.isSafeInteger(author?.from) && author.from > 0) entry.from = author.from;
  return entry;
}

// The stored version numbers, oldest first.
function versionNumbers(id) {
  try { return readdirSync(historyDirectory(id)).map((name) => VERSION_FILE.exec(name)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b); }
  catch { return []; }
}

// One stored version: { version, at, by, run?, from?, text }, or null.
function readVersion(id, version) {
  let stored;
  try { stored = readFileSync(join(historyDirectory(id), `${version}.md`), "utf8"); } catch { return null; }
  const header = VERSION_HEADER.exec(stored);
  let meta = {};
  try { meta = header ? JSON.parse(header[1]) : {}; } catch { /* the text is still the version */ }
  const author = checkAuthor(meta);
  const at = typeof meta.at === "string" && !Number.isNaN(Date.parse(meta.at)) ? meta.at : null;
  return { version, at, ...author, text: (header ? stored.slice(header[0].length) : stored).trim() };
}

function writeVersion(id, version, author, text, at) {
  const path = join(historyDirectory(id), `${version}.md`);
  writeWholeFile(path, `<!-- edith-notebook ${JSON.stringify({ at, ...author })} -->\n${text}\n`);
}

function pruneVersions(id, numbers) {
  for (const version of numbers.slice(0, Math.max(0, numbers.length - NOTEBOOK_VERSIONS_KEPT))) {
    rmSync(join(historyDirectory(id), `${version}.md`), { force: true });
  }
}

// Records the notebook a change produced. before: the text it replaced, and
// beforeWritten: when that text was written (notebookWrittenAt, read before
// the change replaced the file). It dates version 1 when the replaced
// notebook is from before history was kept.
// History is a record beside the notebook: failing to write it never undoes
// or fails the change itself (no notebook text reaches diagnostics).
function recordNotebookVersion(id, before, after, author, beforeWritten = null, now = Date.now()) {
  try {
    const numbers = versionNumbers(id);
    if (!numbers.length && before) {
      writeVersion(id, 1, { by: "earlier" }, before, beforeWritten ?? new Date(now).toISOString());
      numbers.push(1);
    }
    const version = (numbers.at(-1) ?? 0) + 1;
    writeVersion(id, version, checkAuthor(author), after, new Date(now).toISOString());
    pruneVersions(id, [...numbers, version]);
    return version;
  } catch (error) {
    recordDiagnostic("bot_notebook_history_failed", { phase: "bots", error });
    return null;
  }
}

// A line diff of two notebooks; an empty one has no lines at all.
function notebookDiff(before, after) {
  if (!before || !after) return (before || after).split(/\r?\n/).map((line) => `${before ? "-" : "+"} ${line}`).join("\n");
  return lineDiff(before, after);
}

// The kept versions, newest first: { version, at, by, run?, from?, chars,
// diff } where diff is a line diff from the version before it (null for the
// oldest kept one, whose predecessor is gone, and for "earlier"). The text
// itself is in `text`.
export function notebookHistory(id) {
  requireBot(id);
  const versions = versionNumbers(id).map((version) => readVersion(id, version)).filter(Boolean);
  return versions.map((entry, index) => {
    const before = index > 0 && versions[index - 1].version === entry.version - 1 ? versions[index - 1].text
      : entry.version === 1 && entry.by !== "earlier" ? "" : null;
    return { ...entry, chars: entry.text.length, diff: before === null ? null : notebookDiff(before, entry.text) };
  }).reverse();
}

// Which version each run wrote: { [run start time]: version } (the newest
// version a run wrote, when it wrote several).
function notebookVersionsByRun(id) {
  const byRun = {};
  for (const version of versionNumbers(id)) {
    const entry = readVersion(id, version);
    if (entry?.by === "run" && entry.run) byRun[entry.run] = version;
  }
  return byRun;
}

// Replaces the notebook, keeping the version it replaces for undo and the
// new one in the history. author: { by, run? } (NOTEBOOK_AUTHORS).
export function writeNotebook(id, text, author = { by: "chat" }) {
  return runSteps(notebookWrite(id, text, author));
}

export function writeNotebookAsync(id, text, author = { by: "chat" }) {
  return runStepsAsync(notebookWrite(id, text, author));
}

function* notebookWrite(id, text, author) {
  requireBot(id);
  const notebook = validateNotebook(text);
  const current = readNotebook(id);
  if (current === notebook) return { changed: false, chars: notebook.length };
  const written = notebookWrittenAt(id);
  yield keepPreviousNotebook(id, current);
  yield storeNotebook(id, notebook);
  const version = recordNotebookVersion(id, current, notebook, author, written);
  return { changed: true, chars: notebook.length, ...(version ? { version } : {}) };
}

// writeNotebook for the running run, which sends the whole notebook as it
// rewrote it from the one it was given. When something else changed it since
// (the user's correction, saved from the bot's chat or the Bots page), saving
// would drop that change: nothing is written, and the current notebook is
// returned as { conflict } for the run to merge and save again.
export function writeRunNotebook(id, text) {
  const current = readNotebook(id);
  if (activeRunNotebook !== null && current !== activeRunNotebook && current !== validateNotebook(text)) {
    activeRunNotebook = current;
    activeRunRefused = true;
    return { changed: false, conflict: current };
  }
  const result = writeNotebook(id, text, { by: "run", run: activeRunStarted });
  activeRunNotebook = readNotebook(id);
  activeRunRefused = false;
  return result;
}

// Puts back version n of the history as the current notebook. It is a new
// change of its own (Undo last change can take it back), recorded as a
// restore of n. Returns the notebook text.
export function restoreNotebookVersion(id, version) {
  return runSteps(notebookVersionRestore(id, version));
}

export function restoreNotebookVersionAsync(id, version) {
  return runStepsAsync(notebookVersionRestore(id, version));
}

function* notebookVersionRestore(id, version) {
  requireBot(id);
  if (!Number.isSafeInteger(version) || version < 1) throw new Error("Invalid notebook version.");
  const entry = readVersion(id, version);
  if (!entry) throw new Error(`Version ${version} of the notebook is no longer kept.`);
  yield* notebookWrite(id, entry.text, { by: "restore", from: version });
  return readNotebook(id);
}

// Swaps the notebook with its previous version (so undo can be undone).
// expect: the notebookVersion the caller means to undo, when it has one (Undo
// on a notice in the chat). The swap is blind: once the notebook has changed
// again, it would put back something other than what that notice replaced, so
// it is refused. Without `expect` (Undo last change on the bot's page, which
// shows the current notebook) the last change is undone whatever it was.
export function restorePreviousNotebook(id, { expect = null } = {}) {
  return runSteps(previousNotebookRestore(id, expect));
}

export function restorePreviousNotebookAsync(id, { expect = null } = {}) {
  return runStepsAsync(previousNotebookRestore(id, expect));
}

function* previousNotebookRestore(id, expect) {
  requireBot(id);
  if (expect !== null && expect !== notebookVersion(id)) {
    throw new Error("The notebook has changed since then, so this change can no longer be undone from here. The bot's page shows the notebook as it is now.");
  }
  const previous = readPreviousNotebook(id);
  if (previous === null) throw new Error("There is no earlier notebook version.");
  const current = readNotebook(id);
  const written = notebookWrittenAt(id);
  yield storeNotebook(id, previous);
  yield keepPreviousNotebook(id, current);
  if (previous !== current) recordNotebookVersion(id, current, previous, { by: "undo" }, written);
  return readNotebook(id);
}

const RUN_VIEW_REPORT_CHARS = 2_000;
// An id that cannot be a job has no runs (read as none, as before).
const runsOf = (id) => (isBotId(id) ? id : null);

// One run as the Bots and Schedule pages show it (src/run-records.js reads
// the record), or null when it cannot be read.
function readRun(id, stem) {
  const run = readRunRecord(runsOf(id), stem);
  if (!run) return null;
  return { started: run.started, finished: run.finished, outcome: run.outcome, session: run.session,
    report: run.report.slice(0, RUN_VIEW_REPORT_CHARS), errors: run.errors };
}

// The newest runs, newest first. An unreadable record is skipped. A bot's
// run that changed its notebook carries notebookVersion: the version it
// wrote (notebookHistory has its diff).
export function recentRuns(id, limit = 10) {
  let written = {};
  try { if (isBotJob(findJob(checkId(id)))) written = notebookVersionsByRun(id); } catch { /* runs without it */ }
  return listRunStems(runsOf(id)).slice(0, limit).map((stem) => withNotebookVersion(readRun(id, stem), written)).filter(Boolean);
}

function withNotebookVersion(run, written) {
  if (!run) return run;
  const version = run.started ? written[run.started] : undefined;
  return { ...run, notebookVersion: version ?? null };
}

function recentRunLines(id) {
  const runs = recentRuns(id, RECENT_RUNS_IN_PROMPT);
  if (!runs.length) return "(none yet)";
  return runs.map((run) => {
    const when = run.started ? new Date(run.started).toLocaleString() : "unknown time";
    return `- ${when} · ${run.outcome}${run.report ? ` · ${clipLine(run.report, RUN_SUMMARY_CHARS)}` : ""}`;
  }).join("\n");
}

// ---------------------------------------------------------------------------
// Run reports in the bot's chat. The report of every unattended run is placed
// in the chat with the bot, whenever that chat is next open and idle
// (src/desktop/chats.js). ~/.edith/bots/<id>.reported holds the start time of
// the newest run the chat has been given; later runs are still owed to it.
// ---------------------------------------------------------------------------

export const MAX_REPORTS_AT_ONCE = 5;
const RUN_REPORT_CHARS = 2_000;
// A run record is named after the time its run started (src/run-records.js),
// so the names sort by time and identify the run.
const RUN_STARTED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function reportedThrough(id) {
  const value = (reportedStore(id).read() ?? "").trim();
  return RUN_STARTED.test(value) ? value : null;
}

// The records of the runs the chat is owed, newest first. A bot whose chat
// was never given a report is owed its newest run only, not its whole past.
function unreportedNames(id) {
  const through = reportedThrough(id);
  const names = listRunStems(checkId(id)).filter((stem) => runStartedOf(stem) !== null);
  return through ? names.filter((stem) => stem > runStem(through)) : names.slice(0, 1);
}

// How many runs have a report the bot's chat has not been given.
export function unreportedRunCount(id) {
  return unreportedNames(id).length;
}

// The reports the chat is owed: { runs, earlier }. runs: the newest ones,
// oldest first, at most MAX_REPORTS_AT_ONCE; earlier: how many older ones are
// left out (they stay in the bot's run history).
export function unreportedRuns(id) {
  const names = unreportedNames(id);
  const written = notebookVersionsByRun(id);
  const runs = names.slice(0, MAX_REPORTS_AT_ONCE).reverse()
    .map((stem) => ({ ...(readRun(id, stem) ?? { outcome: "Unknown", report: "", errors: [] }), started: runStartedOf(stem) }))
    .map((run) => withNotebookVersion(run, written));
  return { runs, earlier: Math.max(0, names.length - MAX_REPORTS_AT_ONCE) };
}

// The chat was given the report of the run that started at `started`, and
// with it every earlier one.
export function markRunsReported(id, started) {
  reportedStore(id).update(reportedChange(started));
}

// The same for the desktop's main process, which places the reports (#915).
export async function markRunsReportedAsync(id, started) {
  await reportedStore(id).updateAsync(reportedChange(started));
}

// The marker only moves forward; the change runs under the marker's lock.
function reportedChange(started) {
  if (typeof started !== "string" || !RUN_STARTED.test(started)) throw new Error("Invalid run.");
  return (stored) => {
    const through = (stored ?? "").trim();
    return RUN_STARTED.test(through) && started <= through ? undefined : `${started}\n`;
  };
}

// A run's report as it is placed in the bot's chat: { note, text }. text is
// the message the user reads; note tells the model what that message is.
// run: { started?, outcome, report, approval? }. A run that refused steps
// says how many, and the mode it worked in (refusedStepsLine).
export function runReportPost(run = {}) {
  const outcome = String(run.outcome ?? "Finished").replace(/\s+/g, " ").trim().slice(0, 40) || "Finished";
  const when = RUN_STARTED.test(run.started ?? "") ? new Date(run.started).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";
  const body = String(run.report ?? "").trim().slice(0, RUN_REPORT_CHARS);
  const refused = refusedStepsLine(run.approval);
  const footer = (refused ? `\n\n_${refused}_` : "") + (Number.isSafeInteger(run.notebookVersion) && run.notebookVersion > 0
    ? `\n\n_Notebook changed (version ${run.notebookVersion}). The bot's Recent runs on the Bots page show what changed._` : "");
  return {
    note: `Your unattended run${when ? ` that started ${when}` : ""} ended: ${outcome}. Wingman placed the report it left in this chat, ` +
      "as your next message, for the user to read. Nothing was asked; do not reply to this note.",
    text: `**Unattended run: ${outcome}**${when ? ` · ${when}` : ""}\n\n${body || "The run left no report."}${footer}`,
  };
}

// ---------------------------------------------------------------------------
// What the chat said that the notebook has not taken in yet. Each exchange in
// a bot's chat is queued here (~/.edith/bots/<id>.chat.json: bounded, with
// secrets redacted) until a review folds it into the notebook
// (src/bot-chat-review.js) or an unattended run, which is shown the queue,
// rewrites the notebook.
// ---------------------------------------------------------------------------

export const MAX_PENDING_EXCHANGES = 12;
const EXCHANGE_CHARS = 1_500;

const exchangeText = (value) => {
  const text = redactText(String(value ?? "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, " ")).trim();
  return text.length > EXCHANGE_CHARS ? `${text.slice(0, EXCHANGE_CHARS - 1)}…` : text;
};

const validExchange = (entry) => entry && typeof entry === "object" && typeof entry.user === "string" && entry.user &&
  typeof entry.reply === "string" && typeof entry.at === "string" && !Number.isNaN(Date.parse(entry.at));

// The stored queue: a missing file is empty, and so is a damaged one once
// the store layer has set it aside. A file that cannot be read at all throws,
// so a change never replaces the queue with an empty one.
const queuedExchanges = (stored) => stored.exchanges.filter(validExchange).slice(-MAX_PENDING_EXCHANGES);
function readPendingChat(id) {
  try { return queuedExchanges(pendingChatStore(id).read()); }
  catch (error) { throw new Error(`Could not read the bot's queued chat (${error.code ?? "read failed"}); it was left unchanged.`, { cause: error }); }
}

// The queued exchanges, oldest first: [{ at, user, reply }]. A queue that
// cannot be read is shown to runs and reviews as empty and left as it is.
export function pendingChat(id) {
  try { return readPendingChat(id); } catch { return []; }
}

// The bot's chat (any window or terminal) and its runs and reviews change the
// queue, so a change is a read-change-write under its lock. An emptied queue
// stays as a file with no exchanges (removing it outside the lock could drop
// one queued meanwhile); 6.4 reads that as empty too.
function changePendingChat(id, change) {
  let exchanges;
  pendingChatStore(id).update((stored) => {
    const current = queuedExchanges(stored);
    exchanges = change(current);
    // A late review or run must not recreate a deleted bot's empty queue.
    if (!current.length && !exchanges.length) return undefined;
    return { ...stored, exchanges };
  });
  return exchanges;
}

// Queues one exchange of the bot's chat. Returns the queue.
export function recordChatExchange(id, { user, reply }, now = Date.now()) {
  requireBot(id);
  const said = exchangeText(user);
  if (!said) return pendingChat(id);
  const answer = exchangeText(reply);
  return changePendingChat(id, (exchanges) => {
    // Reviews clear through a timestamp. Assign it under the queue lock so
    // two windows writing in the same millisecond get distinct cutoffs.
    const previous = exchanges.at(-1);
    const at = new Date(previous ? Math.max(now, Date.parse(previous.at) + 1) : now).toISOString();
    return [...exchanges, { at, user: said, reply: answer }].slice(-MAX_PENDING_EXCHANGES);
  });
}

// Drops the exchanges up to and including `through` (an exchange's `at`);
// later ones, queued meanwhile, stay.
export function clearPendingChat(id, through) {
  const limit = Date.parse(through);
  if (Number.isNaN(limit)) return;
  changePendingChat(id, (exchanges) => exchanges.filter((entry) => Date.parse(entry.at) > limit));
}

// Marks the exchanges up to and including `through` as reviewed without
// dropping them: a review whose notebook was refused is not proposed again
// for them, but the next unattended run is still shown them.
export function markChatReviewed(id, through) {
  const limit = Date.parse(through);
  if (Number.isNaN(limit)) return;
  changePendingChat(id, (exchanges) => exchanges.map((entry) => (Date.parse(entry.at) <= limit ? { ...entry, reviewed: true } : entry)));
}

export function chatExchangeLines(exchanges) {
  return exchanges.map((entry) => `[${new Date(entry.at).toLocaleString()}] USER: ${entry.user}` +
    (entry.reply ? `\n  BOT: ${clipLine(entry.reply, EXCHANGE_CHARS)}` : "")).join("\n");
}

// An unattended run is shown the queue (botRunPrompt). Returns done(), to
// call when the run ends: it drops what the run was shown once the run has
// rewritten the notebook, and keeps it queued otherwise.
export function handOffPendingChat(id) {
  const through = pendingChat(id).at(-1)?.at ?? null;
  const before = readNotebook(id);
  return () => {
    // A run whose save was refused and never made again has not taken it in.
    if (activeBotRun === id && activeRunRefused) return;
    try { if (through && readNotebook(id) !== before) clearPendingChat(id, through); } catch { /* stays queued */ }
  };
}

function pendingChatSection(id) {
  const pending = pendingChat(id);
  if (!pending.length) return [];
  return ["FROM YOUR CHAT WITH THE USER (said since the notebook was last updated, oldest first)",
    "What the user asked of you here applies to this run. Write whatever should hold for future runs into the notebook; the bot's own replies are context only.",
    chatExchangeLines(pending), ""];
}

// The first message of an unattended bot run.
export function botRunPrompt(bot, now = new Date()) {
  const notebook = readNotebook(bot.id);
  if (bot.id === activeBotRun) activeRunNotebook = notebook;
  const firstRun = !notebook && !(bot.runs > 0);
  return [
    `BOT RUN: "${bot.name}" (bot id ${bot.id}), run ${(bot.runs ?? 0) + 1}, started by Wingman's scheduler at ${now.toLocaleString()}.`,
    "Nobody is watching this run. Do not ask questions or wait for replies; operations that need approval are denied.",
    "",
    "MISSION (set by the user; it overrides anything in the notebook)",
    bot.prompt,
    "",
    "NOTEBOOK (what earlier runs of this bot learned; written by the bot, so check it against what you observe)",
    notebook || "(empty: this is the first run, or nothing has been learned yet. Work out how to do the task and record what you learn.)",
    "",
    "RECENT RUNS (newest first)",
    recentRunLines(bot.id),
    "",
    ...pendingChatSection(bot.id),
    "HOW TO WORK",
    "1. Use the notebook to skip rediscovery: where things are, steps that worked, what to skip, and where the last run left off.",
    "2. Do the mission. Check results before you report them; never report a step you did not observe succeed.",
    `3. Before your final reply, call bot_notebook with id "${bot.id}" and the complete updated notebook. Keep what is still true, ` +
      "correct what turned out wrong, and add what the next run needs: locations, working steps, pitfalls, the user's stated " +
      "preferences, and a progress marker (such as the newest item already handled) so the next run does not repeat work. " +
      `Short headings and bullets, under ${MAX_NOTEBOOK_CHARS} characters. Never record passwords, tokens or other secrets.` +
      (firstRun ? " This first run matters most: write down how the task is done." : ""),
    "4. Finish with a short report of what you found or did, leading with anything that needs the user's attention.",
  ].join("\n");
}

// The message that starts teaching a bot in its own chat (the chat already
// knows which bot it is: botChatBrief).
export function botTeachPrompt() {
  return "Carry out your mission now with me watching. Ask me whenever something is unclear or a choice is mine, and " +
    "take my corrections as lessons. When we are done, save what you learned to your notebook.";
}

// ---------------------------------------------------------------------------
// A bot's chat: the conversation the user has with one bot. The chat's agent
// is bound to the bot (features/bots.js) and every turn carries this brief,
// so it answers as the bot: from its mission, notebook and run reports.
// ---------------------------------------------------------------------------

const LATEST_REPORT_CHARS = 2_000;

const localTime = (iso) => (iso ? new Date(iso).toLocaleString() : null);

function botStateLine(bot) {
  const parts = [bot.schedule ? `Schedule: ${bot.schedule}` : "Schedule: none (runs only when asked)"];
  if (!bot.enabled) parts.push("paused");
  if (bot.last_status === "running") parts.push("an unattended run is in progress right now");
  else if (bot.enabled && bot.next_run_at) parts.push(`next run ${localTime(bot.next_run_at)}`);
  parts.push(bot.last_run_at ? `last run ${localTime(bot.last_run_at)}${bot.last_status && bot.last_status !== "running" ? ` (${bot.last_status})` : ""}` : "never run");
  parts.push(`${bot.runs ?? 0} unattended ${bot.runs === 1 ? "run" : "runs"} so far`);
  return parts.join(" · ");
}

// The newest report in full, earlier ones as one line each.
function chatRunLines(id) {
  const runs = recentRuns(id, RECENT_RUNS_IN_PROMPT);
  if (!runs.length) return "(no unattended runs yet)";
  return runs.map((run, index) => {
    const head = `- ${run.started ? localTime(run.started) : "unknown time"} · ${run.outcome}`;
    if (!run.report) return head;
    return index === 0 ? `${head}\n${run.report.slice(0, LATEST_REPORT_CHARS)}` : `${head} · ${clipLine(run.report, RUN_SUMMARY_CHARS)}`;
  }).join("\n");
}

// What a turn in the bot's chat is told (WINGMAN TURN CONTEXT).
export function botChatBrief(bot) {
  return [
    `This conversation is the user's chat with their bot "${bot.name}" (bot id ${bot.id}). You are that bot: speak in the first person ` +
      "about its work. Its unattended runs are your runs and its notebook is your memory of the task.",
    botStateLine(bot),
    "",
    "MISSION (set by the user)",
    bot.prompt,
    "",
    "NOTEBOOK (what your runs learned; every unattended run starts from it)",
    readNotebook(bot.id) || "(empty: nothing learned yet)",
    "",
    "RECENT UNATTENDED RUNS (newest first, with their reports)",
    chatRunLines(bot.id),
    "",
    "IN THIS CHAT",
    "- Wingman places the report of each unattended run in this chat as a message of yours headed \"Unattended run\". The user may reply to one; it is your own report.",
    "- Asked what you did or found: answer from the run reports and the notebook (bot_get has older runs). When no run covers it, say so; never invent a result.",
    `- Your unattended runs start from the mission and the notebook, not from this conversation. When the user corrects you, states a preference or ` +
      `teaches you something that should hold for future runs, save it before you reply: bot_notebook with id "${bot.id}" and the complete ` +
      "updated notebook (keep what is still true). Wingman also reviews this chat into the notebook later, but saving it yourself is what makes it " +
      "certain. Change the mission, schedule or pause state with bot_update only when the user asks for that.",
    "- Asked to do the task now: do the mission here, with the user watching. Unlike an unattended run you may ask questions and request " +
      "approvals. Finish by updating the notebook. Use bot_run only when the user wants an unattended run in the background.",
    "- Anything else the user asks: help as usual with every tool you have.",
  ].join("\n");
}
