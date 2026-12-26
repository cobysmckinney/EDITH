// Each bot has a profile, a conversation and a notebook. A profile's
// original mission remains runnable on demand or on its old schedule.
// Additional tasks keep their own instructions, timing and run records.
// The scheduler runs them in the same queue as every other job.
//
// Its notebook is shared across its tasks,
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
import { removeTree, removeTreeSync } from "./core/remove-tree.js";
import { knowledgeRoot } from "./bot-knowledge.js";
import { pruneFileChanges } from "./file-undo-store.js";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { workspaceDirectory } from "./workspace.js";
import { scheduleSlot } from "./schedule-spec.js";
import { withComputer } from "./bot-computer.js";
import { processAlive } from "./process-owner.js";
import { BOTS_DIR } from "./constants.js";
import { readJobs, updateJobs, updateJobsAsync, addJob, addJobAsync, findJob, queueJobRun, queueJobRunAsync, parseSchedule, isOnDemand, isBotJob, isRunNow, nextRunAfter, resumeSlot, sameSchedule, convertJobToBot, convertJobToBotAsync, checkJobName, checkJobPrompt, checkJobApprovalMode } from "./schedule.js";
import { listRunStems, readRun as readRunRecord, runStartedOf, runStem } from "./run-records.js";
import { removeScheduledJob, removeScheduledJobAsync } from "./scheduler.js";
import { containsSecret, redactText } from "./learning/redact.js";
import { lineDiff } from "./learning/skill-file.js";
import { recordDiagnostic } from "./diagnostics.js";
import { defineStore, writeWholeFile } from "./core/store.js";
import { withStoreLock, withStoreLockAsync } from "./store-file.js";
import { clipLine } from "./plain-text.js";
import { reportExcerpt, REPORT_NOTICE, UNSAVED_REPORT_NOTICE, REPORT_PAGE_CHARS } from "./run-report-text.js";
import { isBotId } from "./bot-tasks.js";
export { isBotId, BOT_ID_PATTERN } from "./bot-tasks.js";
import { refusedStepsLine } from "./approval-wording.js";

export const MAX_NOTEBOOK_CHARS = 8_000;
export const MAX_MISSION_CHARS = 8_000;
const RECENT_RUNS_IN_PROMPT = 3;
const RUN_SUMMARY_CHARS = 240;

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

export function listBots(jobs = readJobs()) {
  return jobs.filter(isBotJob);
}

export function tasksOf(id, jobs = readJobs()) {
  return isBotId(id) ? jobs.filter(job => job.ownerBotId === id) : [];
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

function newBotJob({ name, mission, schedule, workspace = workspaceDirectory(), approvalMode, computer, firstTask }) {
  return { kind: "bot", name, schedule, prompt: mission, workspace, approvalMode, computer, firstTask };
}

// A scheduled task becomes a bot ("Make this a bot"): the same job, so its
// id, runs and their records carry over, and so does its approval mode.
// Its chat is owed its newest run's report, as a new bot's is. Returns the
// bot.
export function botFromScheduledTask(id) {
  checkId(id);
  return convertJobToBot(id);
}

export async function botFromScheduledTaskAsync(id) {
  checkId(id);
  return convertJobToBotAsync(id);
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
      const queued = isRunNow(job);
      const slot = !next.enabled || !next.schedule ? null : scheduleChanged ? scheduleSlot(next.schedule, now, next.last_run_at) : resumeSlot(next, now);
      next.next_run_at = queued && next.enabled ? job.next_run_at : slot ? new Date(slot).toISOString() : null;
    }
    updated = next;
    return next;
  });
  return { change, updated: () => updated };
}

// Computer settings belong to the host, never to bot_update. Change the
// working folder of every owned task under the same lock as its profile.
export async function changeBotComputer(id, settings, checkIdle) {
  checkId(id);
  let profile;
  await updateJobsAsync(jobs => {
    const bot = jobs.find(item => item.id === id && isBotJob(item));
    if (!bot) throw new Error("This bot is no longer available.");
    if ([bot, ...tasksOf(id, jobs)].some(job => job.last_status === "running" || processAlive(job.child_pid, job.child_started))) {
      throw new Error("Wait for this bot's scheduled work to finish first.");
    }
    checkIdle?.();
    profile = withComputer(bot, settings);
    return jobs.map(job => job === bot ? profile : job.ownerBotId === id ? { ...job, workspace: profile.workspace } : job);
  });
  return profile;
}

// Queues a run: the scheduler starts it on its next check (within a minute).
export function queueBotRun(id, now = Date.now()) {
  requireBot(id);
  // A paused bot runs this once and stays paused (queueJobRun).
  return queueJobRun(id, undefined, now);
}

export async function queueBotRunAsync(id, now = Date.now()) {
  requireBot(id);
  return queueJobRunAsync(id, undefined, now);
}

// Bind a confirmation to the bot and tasks the user saw. The same check
// runs under the schedule lock, including for an approval in a message.
// Run progress alone never invalidates the review.
export function botRemovalCheck(bot, review, profile) {
  let expected;
  return (jobs = readJobs(), removed) => {
    const bots = listBots(jobs);
    const current = bots.find(other => other.id === bot.id);
    if (!current || (removed && current !== removed)) throw new Error("That bot no longer exists.");
    if (current.name !== bot.name) throw new Error("The bot was renamed. Review it before deleting.");
    const ids = tasksOf(bot.id, jobs).map(task => task.id);
    if (current.schedule) ids.push(bot.id);
    expected ??= new Set(review?.taskIds ?? ids);
    if ((review && ids.length !== review.tasks) || ids.length !== expected.size || ids.some(id => !expected.has(id))) {
      throw new Error("The task list changed. Review this bot’s tasks before deleting it.");
    }
    if (profile && current.computer?.key !== profile) throw new Error("This bot’s browser changed. Review it before deleting.");
    if (profile && bots.some(other => other !== current && other.computer?.key === profile)) throw new Error("Another bot uses this browser profile.");
    return ids.length;
  };
}

// Delete the bot's library, notebooks and run records. Saved conversations
// stay in the session store with their original owner. Stop active runs
// before removing files (removeScheduledJob).
export function deleteBot(id, check) {
  const bot = requireBot(id);
  const root = knowledgeRoot(id);
  const removed = removeScheduledJob(id, check ?? botRemovalCheck(bot));
  pruneFileChanges({ botId: id });
  for (const store of botStores(id)) withStoreLock(store.path(), store.remove);
  removeTreeSync(historyDirectory(id));
  withStoreLock(root, () => removeTreeSync(root));
  return removed;
}

export async function deleteBotAsync(id, check) {
  const bot = requireBot(id);
  const root = knowledgeRoot(id);
  const removed = await removeScheduledJobAsync(id, check ?? botRemovalCheck(bot));
  pruneFileChanges({ botId: id });
  for (const store of botStores(id)) await withStoreLockAsync(store.path(), store.remove);
  // Wait for any pending save. The job is gone, so later saves are
  // refused and we can remove large libraries without holding the lock.
  await withStoreLockAsync(root, () => {});
  await removeTree(historyDirectory(id));
  await removeTree(root);
  return removed;
}

// Once the job is gone, let writers already holding their locks finish
// before removing what they saved. Later writers check the job under lock.
function botStores(id) {
  return [notebookStore(notebookPath(id)), previousNotebookStore(id), pendingChatStore(id), reportedStore(id)];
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
  return notebookStamp(id, readNotebook(id));
}

function notebookStat(id) {
  try { return statSync(notebookPath(id)); } catch { return null; }
}

function notebookStamp(id, text, info = notebookStat(id)) {
  if (!text) return 0;
  return createHash("sha256").update(`${info?.mtimeMs ?? 0}\n${text}`).digest().readUIntBE(0, 6) || 1;
}

export function notebookInfo(id) {
  const text = readNotebook(id), file = notebookStat(id);
  return { text, revision: notebookStamp(id, text, file), updated: file?.mtime.toISOString() ?? null, hasPrevious: readPreviousNotebook(id) !== null };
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
// Written as edith-notebook; a later release writes orion-notebook, read alike.
const VERSION_HEADER = /^<!-- (?:orion|wingman|edith)-notebook (\{.*\}) -->\n/;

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

// Read, choose the replacement, and keep the text it replaces under the
// notebook's lock. A run, a review and the Bots page can all write at once.
// The desktop waits for that lock asynchronously. The previous copy has
// its own lock for older writers, which never hold the notebook lock too.
function changeNotebook(id, choose, { desktop = false, expect = null } = {}) {
  const store = notebookStore(notebookPath(id));
  let result;
  let recordChange;
  function change(stored) {
    requireBot(id);
    const current = (stored ?? "").trim();
    // Check the version that was on screen after taking the lock. A run
    // can finish between the user opening the editor and hitting Save.
    if (expect !== null && expect !== notebookStamp(id, current)) {
      throw new Error("The notebook has changed since then. Review the latest notes before trying again.");
    }
    const { text, author, expected = null } = choose(current);
    const notebook = validateNotebook(text);
    if (expected !== null && current !== expected && (author?.by === "review" || current !== notebook)) {
      result = { changed: false, conflict: current };
      return;
    }
    result = { changed: current !== notebook, chars: notebook.length, text: notebook };
    if (!result.changed) return;
    const written = notebookStat(id)?.mtime.toISOString() ?? null;
    // Even an empty notebook is a real Undo target.
    previousNotebookStore(id).replace(current ? `${current}\n` : "", desktop ? { waitMs: 0 } : {});
    recordChange = () => {
      const version = recordNotebookVersion(id, current, notebook, author, written);
      if (version) result.version = version;
      if (author?.by === "review") result.noticeVersion = notebookStamp(id, notebook);
    };
    if (notebook) return `${notebook}\n`;
    // An empty notebook is no file, and its copies go with it.
    store.remove();
    recordChange();
  }
  const options = { afterWrite: () => recordChange() };
  if (desktop) return store.updateAsync(change, options).then(() => result);
  store.update(change, options);
  return result;
}

function writeResult({ text, ...result }) {
  return result;
}

// Replaces the notebook, keeping the version it replaces for undo and the
// new one in the history. author: { by, run? } (NOTEBOOK_AUTHORS).
export function writeNotebook(id, text, author = { by: "chat" }, expected = null) {
  return writeResult(changeNotebook(id, () => ({ text, author, expected })));
}

export async function writeNotebookAsync(id, text, author = { by: "chat" }, expect = null) {
  return writeResult(await changeNotebook(id, () => ({ text, author }), { desktop: true, expect }));
}

// A run submits the whole notebook. If another writer changed what the
// run was given, return that change to merge instead of replacing it.
export function writeRunNotebook(id, text) {
  const result = writeNotebook(id, text, { by: "run", run: activeRunStarted }, activeRunNotebook);
  activeRunRefused = result.conflict !== undefined;
  activeRunNotebook = result.conflict ?? text.trim();
  return result;
}

// Puts back version n of the history as a new change of its own.
function versionToRestore(id, version) {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error("Invalid notebook version.");
  const entry = readVersion(id, version);
  if (!entry) throw new Error(`Version ${version} of the notebook is no longer kept.`);
  return { text: entry.text, author: { by: "restore", from: version } };
}

export function restoreNotebookVersion(id, version) {
  return changeNotebook(id, () => versionToRestore(id, version)).text;
}

export async function restoreNotebookVersionAsync(id, version, expect = null) {
  return (await changeNotebook(id, () => versionToRestore(id, version), { desktop: true, expect })).text;
}

function previousToRestore(id) {
  const previous = readPreviousNotebook(id);
  if (previous === null) throw new Error("There is no earlier notebook version.");
  return { text: previous, author: { by: "undo" } };
}

export function restorePreviousNotebook(id, { expect = null } = {}) {
  return changeNotebook(id, () => previousToRestore(id), { expect }).text;
}

export async function restorePreviousNotebookAsync(id, { expect = null } = {}) {
  return (await changeNotebook(id, () => previousToRestore(id), { desktop: true, expect })).text;
}

const RUN_VIEW_REPORT_CHARS = 2_000;
// An id that cannot be a job has no runs (read as none, as before).
const runsOf = (id) => (isBotId(id) ? id : null);

// One run as the Bots and Schedule pages show it (src/run-records.js reads
// the record), or null when it cannot be read.
export function readRunSummary(id, stem, reportLimit = RUN_VIEW_REPORT_CHARS) {
  const run = readRunRecord(id, stem);
  if (!run) return null;
  const excerpt = reportExcerpt(run.report, reportLimit);
  return { started: run.started, finished: run.finished, outcome: run.outcome, session: run.session,
    ...excerpt, ...(excerpt.truncated && { reportKey: `${id}/${stem}` }), errors: run.errors,
    ...(run.approval && { approval: run.approval }), ...(run.coverage && { coverage: run.coverage }) };
}

// Combine the bot's own runs with its tasks. Run records stay with their
// jobs so an individual task still has its own history and retention limit.
function runNames(id, jobs) {
  const names = listRunStems(runsOf(id)).map(stem => ({ stem }));
  const tasks = tasksOf(id, jobs);
  if (!tasks.length) return names;
  for (const job of tasks) {
    for (const stem of listRunStems(job.id)) names.push({ stem, taskId: job.id, taskName: job.name });
  }
  return names.sort((a, b) => b.stem.localeCompare(a.stem));
}

function runFor(id, { stem, taskId, taskName }, written, { forReport, reportLimit } = {}) {
  const run = readRunSummary(taskId ?? id, stem, reportLimit);
  if (!run && !forReport) return null;
  const result = run ?? { outcome: "Unknown", report: "", errors: [] };
  if (forReport) result.started = runStartedOf(stem);
  if (taskId) Object.assign(result, { taskId, taskName });
  result.notebookVersion = written[result.started] ?? null;
  return result;
}

export function recentRuns(id, limit = 10, jobs, reportLimit) {
  let written = {};
  try {
    jobs ??= readJobs();
    const job = jobs.find(item => item.id === id);
    const owner = isBotJob(job) ? id : job?.ownerBotId;
    if (owner) written = notebookVersionsByRun(owner);
  } catch { /* runs without it */ }
  return runNames(id, jobs ?? []).slice(0, limit).map(name => runFor(id, name, written, { reportLimit })).filter(Boolean);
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

// The newest mission report for an older bot opening for the first time,
// plus the reports of its new tasks. One scheduler runs one job at a time,
// so the existing reported-through time covers the merged timeline.
function unreportedNames(id, jobs = readJobs()) {
  const through = reportedThrough(id);
  const names = runNames(checkId(id), jobs).filter(({ stem }) => runStartedOf(stem) !== null);
  if (through) return names.filter(({ stem }) => stem > runStem(through));
  const newestMission = names.find(name => !name.taskId);
  return names.filter(name => name.taskId || name === newestMission);
}

export function unreportedRunCount(id, jobs) {
  return unreportedNames(id, jobs).length;
}

// The reports the chat is owed: { runs, earlier }. runs: the newest ones,
// oldest first, at most MAX_REPORTS_AT_ONCE; earlier: how many older ones are
// left out (they stay in the bot's run history).
export function unreportedRuns(id) {
  const names = unreportedNames(id);
  const written = notebookVersionsByRun(id);
  const runs = names.slice(0, MAX_REPORTS_AT_ONCE).reverse()
    .map(name => runFor(id, name, written, { forReport: true }));
  return { runs, earlier: Math.max(0, names.length - MAX_REPORTS_AT_ONCE) };
}

// The chat was given the report of the run that started at `started`, and
// with it every earlier one.
export function markRunsReported(id, started) {
  reportedStore(id).update(reportedChange(id, started));
}

// The same for the desktop's main process, which places the reports (#915).
export async function markRunsReportedAsync(id, started) {
  await reportedStore(id).updateAsync(reportedChange(id, started));
}

// The marker only moves forward; the change runs under the marker's lock.
function reportedChange(id, started) {
  if (typeof started !== "string" || !RUN_STARTED.test(started)) throw new Error("Invalid run.");
  return (stored) => {
    requireBot(id);
    const through = (stored ?? "").trim();
    return RUN_STARTED.test(through) && started <= through ? undefined : `${started}\n`;
  };
}

// A run's report as it is placed in the bot's chat: { note, text }. text is
// the message the user reads; note tells the model what that message is.
// run: { started?, outcome, report, truncated?, recorded?, approval? }. A run that refused steps
// says how many, and the mode it worked in (refusedStepsLine).
export function runReportPost(run = {}) {
  const outcome = String(run.outcome ?? "Finished").replace(/\s+/g, " ").trim().slice(0, 40) || "Finished";
  const when = RUN_STARTED.test(run.started ?? "") ? new Date(run.started).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";
  const report = String(run.report ?? "").trim();
  const warning = run.recorded === false ? UNSAVED_REPORT_NOTICE : REPORT_NOTICE;
  const notice = run.truncated || report.length > RUN_REPORT_CHARS ? `**${warning}**\n\n` : "";
  const body = notice + reportExcerpt(report, RUN_REPORT_CHARS - notice.length).report;
  const task = run.taskName ? ` · ${clipLine(String(run.taskName), 200).replace(/[\\*`_\[\]<>~]/g, "\\$&")}` : "";
  const refused = refusedStepsLine(run.approval);
  const footer = (refused ? `\n\n_${refused}_` : "") + (Number.isSafeInteger(run.notebookVersion) && run.notebookVersion > 0
    ? `\n\n_Notebook changed (version ${run.notebookVersion}). Open this bot’s Runs to see what changed._` : "");
  return {
    note: `Your unattended run${when ? ` that started ${when}` : ""} ended: ${outcome}. Orion placed the report it left in this chat, ` +
      "as your next message, for the user to read. Nothing was asked; do not reply to this note.",
    text: `**Unattended run: ${outcome}**${task}${when ? ` · ${when}` : ""}\n\n${body || "The run left no report."}${footer}`,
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
    requireBot(id);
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

function botBrowserLine(bot) {
  return bot.computer?.ownBrowser
    ? "You and your scheduled tasks use this bot’s separate browser sign-ins."
    : "You and your tasks use Orion’s shared browser sign-ins. Signing out affects every bot using that profile.";
}

// The first message of an unattended bot run.
export function botRunPrompt(bot, now = new Date(), task = bot) {
  const notebook = readNotebook(bot.id);
  if (bot.id === activeBotRun) activeRunNotebook = notebook;
  const firstRun = !notebook && !(task.runs > 0);
  const scheduledTask = task.id !== bot.id;
  return [
    `BOT RUN: "${bot.name}" (bot id ${bot.id}), run ${(task.runs ?? 0) + 1}, started by Orion's scheduler at ${now.toLocaleString()}.`,
    "Nobody is watching. Do not ask questions or wait for replies. Operations requiring approval are denied. Report blocked steps and any sign-in the user needs to complete.",
    botBrowserLine(bot),
    "",
    ...(scheduledTask ? [
      "BOT INSTRUCTIONS (apply relevant preferences and constraints without starting any other work)",
      bot.prompt, "",
      `SCHEDULED TASK: "${task.name}" (task id ${task.id}). This is the only task to carry out now.`,
      task.prompt,
    ] : ["MISSION (set by the user; it overrides anything in the notebook)", bot.prompt]),
    "",
    "NOTEBOOK (what earlier runs of this bot learned; written by the bot, so check it against what you observe)",
    notebook || "(empty: this is the first run, or nothing has been learned yet. Work out how to do the task and record what you learn.)",
    "",
    "RECENT RUNS (newest first)",
    recentRunLines(task.id),
    "",
    ...pendingChatSection(bot.id),
    "HOW TO WORK",
    "1. Use the notebook to skip rediscovery: where things are, steps that worked, what to skip, and where the last run left off.",
    `2. Do the ${scheduledTask ? "scheduled task only" : "mission"}. Check results before reporting. Never report a step you did not observe succeed.`,
    `3. Before your final reply, call bot_notebook with id "${bot.id}" and the complete updated notebook. Keep what is still true, ` +
      "correct what turned out wrong, and add what the next run needs: locations, working steps, pitfalls, the user's stated " +
      "preferences, and a progress marker (such as the newest item already handled) so the next run does not repeat work. " +
      `Keep lessons for other tasks. Short headings and bullets, under ${MAX_NOTEBOOK_CHARS} characters. Never record passwords, tokens or other secrets.` +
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

const localTime = (iso) => (iso ? new Date(iso).toLocaleString() : null);

function botStateLine(bot, hasTasks) {
  const timing = bot.schedule ?? (hasTasks ? "manual" : "none (runs only when asked)");
  const parts = [hasTasks ? `Mission schedule: ${timing}` : `Schedule: ${timing}`];
  if (!bot.enabled) parts.push("paused");
  if (bot.last_status === "running") parts.push("an unattended run is in progress right now");
  else if (bot.enabled && bot.next_run_at) parts.push(`next run ${localTime(bot.next_run_at)}`);
  parts.push(bot.last_run_at ? `last run ${localTime(bot.last_run_at)}${bot.last_status && bot.last_status !== "running" ? ` (${bot.last_status})` : ""}` : "never run");
  parts.push(`${bot.runs ?? 0} unattended ${bot.runs === 1 ? "run" : "runs"} so far`);
  return parts.join(" · ");
}

// The first page of the newest report, earlier ones as one line each.
function chatRunLines(id) {
  const runs = recentRuns(id, RECENT_RUNS_IN_PROMPT, undefined, REPORT_PAGE_CHARS);
  if (!runs.length) return "(no unattended runs yet)";
  return runs.map((run, index) => {
    const head = `- ${run.started ? localTime(run.started) : "unknown time"}${run.taskName ? ` · ${run.taskName}` : ""} · ${run.outcome}`;
    if (!run.report) return head;
    if (index) return `${head} · ${clipLine(run.report, RUN_SUMMARY_CHARS)}`;
    return `${head}\n${run.truncated ? REPORT_NOTICE + "\n" : ""}${run.report}`;
  }).join("\n");
}

// What a turn in the bot's chat is told (ORION TURN CONTEXT).
export function botChatBrief(bot) {
  const tasks = tasksOf(bot.id);
  return [
    `This conversation is the user's chat with their bot "${bot.name}" (bot id ${bot.id}). You are that bot: speak in the first person ` +
      "about its work. Its unattended runs are your runs and its notebook is your memory of the task.",
    botBrowserLine(bot),
    botStateLine(bot, tasks.length > 0),
    ...(tasks.length ? [`YOUR SCHEDULED TASKS (${tasks.length}, use list_scheduled_tasks for details)`,
      ...tasks.slice(0, 12).map(task => `- ${task.id} ${clipLine(task.name, 80)} (${task.schedule}${task.enabled ? "" : ", paused"})`)] : []),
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
    "- Orion places the report of each unattended run in this chat as a message of yours headed \"Unattended run\". The user may reply to one; it is your own report.",
    "- Asked what you did or found: answer from the run reports and the notebook (bot_get has older runs). When no run covers it, say so; never invent a result.",
    `- Your unattended runs start from the mission and the notebook, not from this conversation. When the user corrects you, states a preference or ` +
      `teaches you something that should hold for future runs, save it before you reply: bot_notebook with id "${bot.id}" and the complete ` +
      "updated notebook (keep what is still true). Orion also reviews this chat into the notebook later, but saving it yourself is what makes it " +
      "certain. Change the mission or its schedule with bot_update only when the user asks for that.",
    "- Use schedule_task for a separate task of yours. Use update_scheduled_task to change one, keeping its history.",
    "- Asked to do the task now: do the mission here, with the user watching. Unlike an unattended run you may ask questions and request " +
      "approvals. Finish by updating the notebook. Use bot_run only when the user wants an unattended run in the background.",
    "- Anything else the user asks: help as usual with every tool you have.",
  ].join("\n");
}
