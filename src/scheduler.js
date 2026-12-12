// Runs scheduled tasks. One process at a time holds ~/.edith/scheduler.lock
// and runs due jobs: the desktop app, the terminal app, or the headless
// `npm start scheduler` daemon, whichever holds the lock. Each job runs in its
// own child process (`node src/main.js run-job <id>`) in the job's workspace,
// so a failing or hung job cannot take the app down with it.
import { deleteEnv, envPair, readEnv } from "./env-names.js";
import { spawn } from "node:child_process";
import { killProcessTree, stopChildTree } from "./process-tree.js";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, unlinkSync, statSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { CONFIG_DIR } from "./constants.js";
import { readJobs, updateJobs, nextRunAfter, findJob, removeJob, isBotJob } from "./schedule.js";
import { writeRunRecord, runRecordSince, removeRunRecords } from "./run-records.js";
import { isSuccess, isCompleted } from "./outcomes.js";
import { readTunables } from "./config.js";
import { recordDiagnostic } from "./diagnostics.js";
import { reportIncident } from "./incidents.js";
import { taskReceiptReport } from "./task-evidence.js";
import { CLIPBOARD_TOOL_NAMES } from "./clipboard.js";
import { processAlive, PROCESS_STARTED_AT, heartbeatStopped, beatStoppedTwice, touchLock } from "./process-owner.js";
import { HOST_RESULT_PREFIX, startsWithMarker } from "./context.js";
import { DATA_DIR_LABEL } from "./data-dir.js";

const LOCK_PATH = join(CONFIG_DIR, "scheduler.lock");
const MAIN_PATH = fileURLToPath(new URL("./main.js", import.meta.url));
const JOB_TIMEOUT_MS = 35 * 60 * 1000;
// How long a timed-out run's process may take to close after it was stopped
// before the scheduler stops waiting for it.
const KILL_GRACE_MS = 30 * 1000;
// How long a finished run waits for work it started after its task (a
// learning review), and the time kept back to report the run's result.
const BACKGROUND_SETTLE_MS = 5 * 60 * 1000;
const RESULT_MARGIN_MS = 60 * 1000;
// The run may be another release than its scheduler (the launcher starts the
// active one), so this line keeps the name every release reads.
const RESULT_MARKER = "EDITH_JOB_RESULT ";
const SESSIONS_KEPT_PER_JOB = 5;
const DEFAULT_OWNER = randomUUID();
const RECLAIM_MARKER_MAX_AGE_MS = 86_400_000;
const INTERRUPTED_STATUS = "Interrupted";
// A run whose job was removed while it ran. It is not a status a job can
// have: the job is gone.
const REMOVED_OUTCOME = "Removed";
const INTERRUPTED_NOTE = "Wingman's scheduler stopped while this task was running. It was not retried; check its effects before running it again.";

function readLock(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

// The lock records its acquisition time; for locks from older versions that
// time still bounds the owner's start from below, which is all the boot check needs.
// A holder that states beat_ms touches the lock on every tick; one whose
// touches stopped is gone even when another program now has its PID.
const ownerProcessExists = (lock) => processAlive(lock.pid, Number.isFinite(lock.process_started) ? lock.process_started : Date.parse(lock.started));

function lockOwnerAlive(lock, path) {
  if (heartbeatStopped(path, lock.beat_ms)) return false;
  return ownerProcessExists(lock);
}

// Whether a lock whose owner is not alive (lockOwnerAlive) may be reclaimed
// on this check. An owner whose process is gone is not waited for. One whose
// process exists but stopped beating may have slept with the computer: it is
// given one more beat to show itself (beatStoppedTwice).
function lockAbandoned(lock, path) {
  return !ownerProcessExists(lock) || beatStoppedTwice(path, lock.beat_ms);
}

function runningJobs() {
  return readJobs().filter((job) => job.last_status === "running");
}

// A child of the dead owner that is still alive may still be causing effects.
function liveOrphanChild(jobs) {
  return jobs.find((job) => Number.isSafeInteger(job.child_pid) && processAlive(job.child_pid, job.child_started)) ?? null;
}

const withoutChild = ({ child_pid, child_started, ...job }) => job;

// Jobs marked interrupted here whose run has not been recorded and announced
// yet. Reclaiming a lock is synchronous; the scheduler that reclaimed it
// reports them on the same check (reportInterruptedRuns).
const interruptedRuns = [];

// The claimed slot was already consumed (next_run_at advanced) when the job
// started, so marking it interrupted never replays it.
function markInterruptedJobs() {
  const interrupted = [];
  updateJobs((jobs) => jobs.map((job) => {
    if (job.last_status !== "running") return job;
    interrupted.push(job);
    return { ...withoutChild(job), last_status: INTERRUPTED_STATUS, last_error: INTERRUPTED_NOTE };
  }));
  interruptedRuns.push(...interrupted);
}

// Whether two reads of the lock show the same holding of it: one owner
// taking it once. A scheduler keeps its owner token for as long as it runs
// and may take the lock many times, so the token alone does not say which.
function sameHolding(lock, other) {
  return lock.owner === other.owner && lock.pid === other.pid && lock.started === other.started;
}

// The marker of one holding (sameHolding). Named after the owner alone, the
// marker left by a first reclaim refused every later reclaim of that owner,
// and with it every scheduler, for good (#629).
function reclaimMarkerPath(path, lock) {
  const holding = JSON.stringify([lock.owner ?? null, lock.pid ?? null, lock.started ?? null]);
  return `${path}.reclaimed-${createHash("sha256").update(holding).digest("hex").slice(0, 32)}`;
}

function pruneReclaimMarkers(path, now = Date.now()) {
  const prefix = `${basename(path)}.reclaimed-`;
  let names;
  try { names = readdirSync(dirname(path)).filter((name) => name.startsWith(prefix)); } catch { return; }
  for (const name of names) {
    const marker = join(dirname(path), name);
    try { if (now - statSync(marker).mtimeMs > RECLAIM_MARKER_MAX_AGE_MS) unlinkSync(marker); } catch {}
  }
}

// Reclaims a dead owner's lock. Deleting a pathname is not an atomic
// compare-and-delete, so contenders first race to create a marker named after
// the stale holding: exactly one wins, and no slower contender can later
// delete the winner's new lock. Markers age out after a day; they are cleared
// before a reclaim too, so one left by a contender that died between its
// marker and its delete does not hold the lock for ever.
function reclaimStaleLock(path, stale) {
  if (liveOrphanChild(runningJobs())) return false;
  pruneReclaimMarkers(path);
  const marker = reclaimMarkerPath(path, stale);
  try { writeFileSync(marker, String(process.pid), { mode: 0o600, flag: "wx" }); } catch { return false; }
  try {
    const current = readLock(path);
    if (!sameHolding(current, stale)) { rmSync(marker, { force: true }); return false; }
    markInterruptedJobs();
    unlinkSync(path);
  } catch (error) {
    rmSync(marker, { force: true });
    recordDiagnostic("scheduler_lock_reclaim_failed", { phase: "scheduler", error });
    return false;
  }
  recordDiagnostic("scheduler_lock_reclaimed", { phase: "scheduler" });
  return true;
}

// Who may hold the lock, as schedulerStatus reports it.
const SCHEDULER_ROLES = new Set(["desktop", "terminal", "background"]);

function createLock(path, owner, role = null, beatMs = null) {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ pid: process.pid, owner, started: new Date().toISOString(), process_started: PROCESS_STARTED_AT,
      ...(SCHEDULER_ROLES.has(role) ? { role } : {}), ...(Number.isSafeInteger(beatMs) && beatMs > 0 ? { beat_ms: beatMs } : {}) }),
      { mode: 0o600, flag: "wx" });
    return readLock(path).owner === owner;
  } catch { return false; }
}

// Returns true when this process holds the lock afterwards. beatMs: how
// often the holder touches the lock (beatSchedulerLock); omitted, the lock
// is held for as long as its PID lives.
export function acquireSchedulerLock(path = LOCK_PATH, owner = DEFAULT_OWNER, role = null, beatMs = null) {
  let current = null;
  try { current = readLock(path); }
  catch (error) { if (error.code !== "ENOENT") return false; } // Unreadable or mid-write: not ours to touch.
  if (current) {
    if (current.pid === process.pid && current.owner === owner) return true;
    if (lockOwnerAlive(current, path) || !lockAbandoned(current, path) || !reclaimStaleLock(path, current)) return false;
  }
  const acquired = createLock(path, owner, role, beatMs);
  if (acquired) pruneReclaimMarkers(path);
  return acquired;
}

// The holder's beat: touches the lock when this owner holds it.
export function beatSchedulerLock(path = LOCK_PATH, owner = DEFAULT_OWNER) {
  try { if (readLock(path).owner !== owner) return false; } catch { return false; }
  return touchLock(path);
}

function releaseSchedulerLock(path = LOCK_PATH, owner = DEFAULT_OWNER) {
  try {
    const current = readLock(path);
    if (current.pid === process.pid && current.owner === owner) unlinkSync(path);
  } catch {}
}

function blockedReason(lock) {
  let orphan = null;
  try { orphan = liveOrphanChild(runningJobs()); }
  catch { return `The scheduled tasks file is unreadable, so the previous scheduler's work cannot be checked. Fix ${DATA_DIR_LABEL}/schedule.json.`; }
  if (orphan) return `Interrupted task ${orphan.id} still has a running process (pid ${orphan.child_pid}). Stop it; Wingman then clears the lock automatically.`;
  return `The previous scheduler (pid ${lock.pid}) exited without releasing its lock. Wingman reclaims it on its next check and marks any task it was running as interrupted, without re-running it.`;
}

// { running, blocked, reason? , pid?, self?, since?, role? } where role is
// "desktop", "terminal" or "background" (the sign-in daemon), when the
// holder stated it.
export function schedulerStatus(path = LOCK_PATH) {
  let lock;
  try { lock = readLock(path); }
  catch (error) {
    if (error.code === "ENOENT") return { running: false, blocked: false };
    return { running: false, blocked: true, reason: `The scheduler lock file is unreadable. Check that no Wingman scheduler is running, then delete ${DATA_DIR_LABEL}/scheduler.lock.` };
  }
  if (lockOwnerAlive(lock, path)) {
    return { running: true, blocked: false, pid: lock.pid, self: lock.pid === process.pid, since: lock.started,
      ...(SCHEDULER_ROLES.has(lock.role) ? { role: lock.role } : {}) };
  }
  return { running: false, blocked: true, pid: lock.pid, reason: blockedReason(lock) };
}

// Scheduled subprocesses have an IPC lifetime bound to their owner. A lost
// owner stops new work even when the child survives its parent's SIGKILL.
// Returns a disarm function: a job that finished disconnects deliberately,
// and must then exit with its own exit code rather than the fence's.
export function installScheduledJobFence() {
  if (!process.connected) throw new Error('Scheduled job owner IPC is unavailable.');
  const onDisconnect = () => process.exit(1);
  process.once('disconnect', onDisconnect);
  return () => process.removeListener('disconnect', onDisconnect);
}

function parseJobResult(stdout) {
  const line = stdout.split("\n").reverse().find((entry) => entry.startsWith(RESULT_MARKER));
  try { return line ? JSON.parse(line.slice(RESULT_MARKER.length)) : null; } catch { return null; }
}

// Launches one job in a child process and resolves with its result. Under
// Electron, ELECTRON_RUN_AS_NODE makes the same executable behave as Node.
// env: more variables for the run (OWNER_NOTIFIES_ENV when the scheduler's
// owner raises the run's notification itself).
// serve(child): the owner serves the run over its IPC channel (the desktop's
// browser, src/browser/run-channel.js); only such a run is told it may ask.
export function spawnJobProcess(job, { onSpawn = () => {}, timeoutMs = JOB_TIMEOUT_MS, killGraceMs = KILL_GRACE_MS, env = {}, serve = null,
  stop = stopChildTree } = {}) {
  return new Promise((settle) => {
    let settled = false;
    const resolve = (result) => { if (!settled) { settled = true; settle(result); } };
    const cwd = job.workspace && existsSync(job.workspace) ? job.workspace : homedir();
    const runEnv = deleteEnv({ ...process.env, ...env }, "BROWSER_CHANNEL");
    const offers = serve ? envPair("BROWSER_CHANNEL", "1") : {};
    const child = spawn(process.execPath, [MAIN_PATH, "run-job", job.id], {
      cwd, env: { ...runEnv, ...offers, ELECTRON_RUN_AS_NODE: "1", ...envPair("SCHEDULED_CHILD", "1") }, stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true, detached: process.platform !== "win32",
    });
    if (child.pid) {
      try { onSpawn(child.pid); } catch (error) { recordDiagnostic("scheduled_job_spawn_record_failed", { job: job.id, phase: "scheduler", error }); }
    }
    if (serve) {
      try { serve(child); } catch (error) { recordDiagnostic("scheduled_job_serve_failed", { job: job.id, phase: "scheduler", error }); }
    }
    let stdout = "";
    let timedOut = false;
    child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-200_000); });
    child.stderr.on("data", () => {});
    let grace = null;
    // A run that outlives its time is stopped: its tree, then the process
    // itself if the tree kill failed. If it has still not closed after
    // killGraceMs, the run is reported as timed out anyway so the scheduler
    // goes on to its next check.
    const timer = setTimeout(() => {
      timedOut = true;
      Promise.resolve().then(() => stop(child)).catch(() => {});
      grace = setTimeout(() => {
        recordDiagnostic("scheduled_job_kill_unconfirmed", { job: job.id, phase: "scheduler" });
        resolve({ outcome: "Timed out", error: `Job process (pid ${child.pid}) did not exit after it was stopped.` });
      }, killGraceMs);
    }, timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); clearTimeout(grace); resolve({ outcome: "Failed to start", error: error.message }); });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(grace);
      const result = timedOut ? null : parseJobResult(stdout);
      resolve(result ?? { outcome: timedOut ? "Timed out" : "Crashed", error: `Job process exited with code ${code}.` });
    });
  });
}

// Whether the job is still stored. An unreadable store is not taken as
// "removed": the run is then finished and reported as usual.
function jobExists(id) {
  try { return Boolean(findJob(id)); } catch { return true; }
}

// Stops the run a job has in progress. Only a live scheduler's entry is
// acted on: it recorded the run's process when it started the run and clears
// the entry when that process ends. After a scheduler died, the recorded id
// may belong to another program by now, and the run has been stopped by its
// own fence (installScheduledJobFence), so nothing is killed then.
// Returns whether a process was told to stop.
export function stopJobRun(job, { kill = killProcessTree } = {}) {
  if (job?.last_status !== "running" || !Number.isSafeInteger(job.child_pid)) return false;
  if (!schedulerStatus().running || !processAlive(job.child_pid, job.child_started)) return false;
  Promise.resolve(kill(job.child_pid)).then((stopped) => {
    // The tree kill failed (taskkill missing or refused): stop the run itself.
    if (!stopped) { try { process.kill(job.child_pid, "SIGKILL"); } catch { /* already gone */ } }
  }).catch(() => {});
  return true;
}

// Removes a job and stops its run when one is in progress, so a task or bot
// the user deleted does not go on working. The job leaves the store first:
// the scheduler and the run both check it before they record or announce
// anything (runDue, runJobHere). The records of its runs go with it, for a
// task as for a bot; the job is removed even when they cannot be deleted.
export function removeScheduledJob(id) {
  const job = removeJob(id);
  stopJobRun(job);
  try { removeRunRecords(job.id); }
  catch (error) { recordDiagnostic("scheduled_run_records_not_removed", { job: job.id, phase: "scheduler", error }); }
  return job;
}

function recordChildProcess(job, pid) {
  updateJobs((jobs) => jobs.map((entry) => entry.id === job.id && entry.last_status === "running"
    ? { ...entry, child_pid: pid, child_started: Date.now() } : entry));
}

// The next slot of a stored schedule as an ISO time, or null when it has
// none. Throws when the schedule no longer parses (a hand edit, or a spec an
// older version accepted) or its slot is not a valid time.
function nextSlotTime(schedule, now) {
  const next = nextRunAfter(schedule, now, now);
  return next ? new Date(next).toISOString() : null;
}

// A job whose schedule cannot be read is paused with the reason, rather than
// failing on every check while it looks healthy.
function unreadableSchedule(entry, error) {
  const { pause_after_run: _queued, ...rest } = entry;
  return { ...rest, enabled: false, next_run_at: null, last_status: "Failed",
    last_error: `Its schedule can no longer be read: ${error.message} Change the schedule, then turn it back on.` };
}

function markStarted(job, now) {
  let claimed = false;
  let unreadable = false;
  updateJobs((jobs) => jobs.map((entry) => {
    if (entry.id !== job.id) return entry;
    if (!entry.enabled || entry.next_run_at !== job.next_run_at || Date.parse(entry.next_run_at) > now) return entry;
    // A new run starts clean: an earlier run's error note no longer applies.
    // pause_after_run: a paused bot queued with Run now (queueBotRun) runs
    // this once and stays paused.
    const { last_error: _earlierError, pause_after_run: pauseAfterRun, ...rest } = entry;
    // Next run counts from now, so a job missed while Wingman was closed runs
    // once on catch-up rather than once per missed slot.
    let next;
    try { next = entry.schedule && !pauseAfterRun ? nextSlotTime(entry.schedule, now) : null; }
    catch (error) { unreadable = true; return unreadableSchedule(entry, error); }
    claimed = true;
    // A bot with no further slot stays active and waits to be run again.
    return { ...rest, last_run_at: new Date(now).toISOString(), last_status: "running",
      next_run_at: next, enabled: pauseAfterRun ? false : next || isBotJob(entry) ? entry.enabled : false };
  }));
  if (unreadable) recordDiagnostic("scheduled_job_schedule_unreadable", { job: job.id, phase: "scheduler" });
  return claimed;
}

// kept: bounded fields a direct job's kind keeps on the job (keptFields).
function markFinished(job, result, kept = {}) {
  updateJobs((jobs) => jobs.map((entry) => entry.id === job.id
    ? { ...withoutChild(entry), last_status: result.outcome, runs: (entry.runs ?? 0) + 1, last_session: result.sessionId ?? null,
      ...kept } : entry));
}

// Prompt jobs and bots run through an agent. Any other kind is a direct
// job: a feature declares how it runs, with no agent or model (jobKinds in
// src/features/index.js; the Windows admin pack's health checks are one).
const AGENT_JOB_KINDS = new Set([undefined, "bot"]);
export const isDirectJob = (job) => Boolean(job) && !AGENT_JOB_KINDS.has(job.kind);

async function directJobKind(kind) {
  const { featureJobKind } = await import("./features/index.js");
  return featureJobKind(kind);
}

// The fields a direct job's kind keeps on the job entry from its result.
async function keptFields(job, result) {
  if (!isDirectJob(job)) return {};
  try {
    const kept = (await directJobKind(job.kind))?.keep?.(result);
    return kept && typeof kept === "object" ? kept : {};
  } catch { return {}; }
}

// Used when the scheduler itself failed around a job it had claimed.
function markFailed(job) {
  updateJobs((jobs) => jobs.map((entry) => entry.id === job.id && entry.last_status === "running"
    ? { ...withoutChild(entry), last_status: "Failed", last_error: "Wingman's scheduler hit an internal error while running this task." } : entry));
}

function dueJobs(now = Date.now()) {
  return readJobs().filter((job) => job.enabled && job.next_run_at && Date.parse(job.next_run_at) <= now);
}

// ---------------------------------------------------------------------------
// Runs that ended without reporting. A run writes its own record and sends
// its own notification as it finishes (runJobHere). One that timed out,
// crashed, could not start or was cut off with its scheduler never gets that
// far, so the scheduler records and announces it instead. The record is what
// puts a bot's run in the chat with that bot (src/bots.js).
// ---------------------------------------------------------------------------

// The record the run that started at `started` (ISO time) left itself, or
// null (src/run-records.js).
const ownRunRecord = (job, started) => runRecordSince(job.id, started);

// What the scheduler says in place of the report the run never gave.
function silentRunNote(outcome, error) {
  const check = "Check what it changed before running it again.";
  if (outcome === "Timed out") {
    return `Wingman stopped this run after ${Math.round(JOB_TIMEOUT_MS / 60_000)} minutes, the limit for an unattended run, before it reported. ${check}`;
  }
  if (outcome === "Crashed") return `The run's process ended unexpectedly before it reported. ${check}`;
  if (outcome === "Failed to start") return `The run could not be started${error ? `: ${error}` : "."}`;
  if (outcome === INTERRUPTED_STATUS) return INTERRUPTED_NOTE;
  return `The run ended (${outcome}) without leaving a report.`;
}

// Records and announces a run that did neither. run: { started (ISO time),
// outcome, error? }. Resolves the path of the run's record: the one written
// here, the run's own when it got that far after all (it then also sent its
// notification), or null when none could be written.
async function reportSilentRun(job, run, notify) {
  const own = ownRunRecord(job, run.started);
  if (own) return own;
  const note = silentRunNote(run.outcome, run.error);
  let path = null;
  try {
    path = writeRunRecord(job, { started: run.started, finished: new Date().toISOString(), outcome: run.outcome, reply: note,
      errors: run.error ? [String(run.error)] : [], sessionId: null, workspace: job.workspace });
  } catch (error) { recordDiagnostic("scheduled_run_record_failed", { job: job.id, phase: "scheduler", error }); }
  if (notify) {
    try { await notify({ title: noticeTitle(job), message: `${run.outcome}. ${note}`.slice(0, 480), job: noticeJob(job), result: { outcome: run.outcome, runRecord: path } }); } catch {}
  }
  return path;
}

// What a run's notification says. A notification is seen outside Wingman (on
// the lock screen, in the notification centre), so it carries the outcome
// and only the opening of the report: its first sentences, at most
// NOTICE_REPORT_CHARS, without Markdown. The report asks runs to lead with
// what needs the user's attention, so that is what a failure shows. Subagent
// coverage, when a run used helpers, follows it.
const NOTICE_REPORT_CHARS = 200;
const noticeTitle = (job) => `Wingman · ${job.name}`.slice(0, 200);
const noticeJob = (job) => ({ id: job.id, name: job.name, kind: job.kind ?? null });

export function reportOpening(reply, limit = NOTICE_REPORT_CHARS) {
  const paragraph = String(reply ?? "").split(/\n\s*\n/).map((part) => part
    .replace(/^\s{0,3}#{1,6}\s.*$/gm, "").replace(/^\s*[-*+]\s+/gm, "").replace(/[*_`]+/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
  if (paragraph.length <= limit) return paragraph;
  const cut = paragraph.slice(0, limit);
  const sentence = cut.search(/[.!?](?=\s[^.!?]*$)/);
  if (sentence > limit / 3) return cut.slice(0, sentence + 1);
  return `${cut.slice(0, cut.lastIndexOf(" ") > limit / 2 ? cut.lastIndexOf(" ") : limit - 1).trimEnd()}…`;
}

export function runNoticeMessage(outcome, reply, coverage = null) {
  const opening = reportOpening(reply);
  const helpers = coverage ? ` · Helpers ${coverage.partial ? "partial" : "complete"}${coverage.gaps ? ` (${coverage.gaps} ${coverage.gaps === 1 ? "gap" : "gaps"})` : ""}` : "";
  // A run that went as planned speaks for itself; any other leads with how it ended.
  const lead = isSuccess(outcome) && opening ? opening : `${outcome}${opening ? `: ${opening}` : "."}`;
  return `${lead}${helpers}`.slice(0, 480);
}

// Set by a scheduler whose owner raises run notifications itself (the
// desktop app, so a click opens the run): the run then returns its
// notification in its result instead of showing it. Set as
// EDITH_OWNER_NOTIFIES too, for a run of another release (src/env-names.js).
export const OWNER_NOTIFIES_ENV = "WINGMAN_OWNER_NOTIFIES";

// The desktop notification of a run, for startScheduler's `notify`.
export async function sendRunNotification(args) {
  return (await import("./notify.js")).notifyExecute(args);
}

// The in-process loop. onEvent receives { type: "started"|"finished", job, result };
// a "finished" event has removed: true when the job was removed while it ran.
// notify({ title, message, job, result }) announces a run that could not
// announce itself (sendRunNotification in the apps; without it such a run is
// only recorded). ownerNotifies: every run's notification goes through
// notify (the desktop app's, which a click opens); runs then show none.
// role: who runs the scheduler ("desktop", "terminal" or "background"),
// stated in the lock for schedulerStatus.
export function startScheduler({ onEvent = () => {}, intervalMs = 30_000, runJob = spawnJobProcess, keepAlive = false, notify = null, ownerNotifies = false, role = null } = {}) {
  let running = false;
  let stopped = false;
  const owner = randomUUID();
  // Results whose store write failed; retried every tick so a job is not
  // left "running" forever by one transient write error.
  const unfinished = new Map();

  function finishJob(job, result, kept) {
    try { markFinished(job, result, kept); unfinished.delete(job.id); }
    catch (error) {
      unfinished.set(job.id, { job, result, kept });
      recordDiagnostic("scheduled_job_finish_failed", { job: job.id, phase: "scheduler", error });
    }
  }

  function retryUnfinished() {
    for (const { job, result, kept } of [...unfinished.values()]) finishJob(job, result, kept);
  }

  async function runDue(job) {
    const started = Date.now();
    if (!markStarted(job, started)) return;
    recordDiagnostic("scheduled_job_started", { job: job.id });
    onEvent({ type: "started", job });
    let result;
    try { result = await runJob(job, { onSpawn: (pid) => recordChildProcess(job, pid), ...(ownerNotifies && notify ? { env: envPair("OWNER_NOTIFIES", "1") } : {}) }); }
    catch (error) { result = { outcome: "Failed to start", error: error.message }; }
    // The job was removed while it ran, and its process stopped with it
    // (removeScheduledJob): nothing is left to finish, record or announce.
    if (!jobExists(job.id)) {
      recordDiagnostic("scheduled_job_removed_while_running", { job: job.id, phase: "scheduler" });
      onEvent({ type: "finished", job, removed: true, result: { outcome: REMOVED_OUTCOME } });
      return;
    }
    finishJob(job, result, await keptFields(job, result));
    if (ownerNotifies && notify && result.notice?.message) {
      try { await notify({ title: noticeTitle(job), message: String(result.notice.message).slice(0, 480), job: noticeJob(job), result }); } catch {}
    }
    if (!result.runRecord) {
      const runRecord = await reportSilentRun(job, { started: new Date(started).toISOString(), outcome: result.outcome, error: result.error }, notify);
      if (runRecord) result = { ...result, runRecord };
    }
    recordDiagnostic("scheduled_job_finished", { job: job.id, outcome: String(result.outcome).replace(/\s+/g, "_").toLowerCase(), ok: isSuccess(result.outcome) });
    if (!isCompleted(result.outcome)) {
      reportIncident("scheduled_job_failed", { error: result.error || result.outcome, phase: "scheduler" });
    }
    onEvent({ type: "finished", job, result });
  }

  // The runs a dead scheduler left behind (markInterruptedJobs): each is
  // recorded and announced once, by the scheduler that took over.
  async function reportInterruptedRuns() {
    while (interruptedRuns.length) {
      const job = interruptedRuns.shift();
      const began = Date.parse(job.last_run_at);
      const started = new Date(Number.isNaN(began) ? Date.now() : began).toISOString();
      const runRecord = await reportSilentRun(job, { started, outcome: INTERRUPTED_STATUS }, notify);
      onEvent({ type: "finished", job, result: { outcome: INTERRUPTED_STATUS, error: INTERRUPTED_NOTE, ...(runRecord ? { runRecord } : {}) } });
    }
  }

  async function tick() {
    if (stopped) return;
    // Beat before the running check, so the lock stays fresh during a job.
    beatSchedulerLock(LOCK_PATH, owner);
    if (running) return;
    if (!readTunables().tunables.schedulerEnabled || !acquireSchedulerLock(LOCK_PATH, owner, role, intervalMs)) return;
    running = true;
    try {
      await reportInterruptedRuns();
      retryUnfinished();
      for (const job of dueJobs()) {
        if (stopped) break;
        await runIsolated(job);
      }
    } finally { running = false; if (stopped) releaseSchedulerLock(LOCK_PATH, owner); }
  }

  // One bad job must not stop the others or leave itself marked running.
  async function runIsolated(job) {
    try { await runDue(job); }
    catch (error) {
      recordDiagnostic("scheduled_job_error", { job: typeof job?.id === "string" ? job.id : undefined, phase: "scheduler", error });
      try { if (!unfinished.has(job.id)) markFailed(job); }
      catch (markError) { recordDiagnostic("scheduled_job_finish_failed", { job: job.id, phase: "scheduler", error: markError }); }
    }
  }

  const safeTick = () => tick().catch((error) => recordDiagnostic("scheduler_tick_failed", { phase: "scheduler", error }));
  const timer = setInterval(safeTick, intervalMs);
  const first = setTimeout(safeTick, Math.min(5_000, intervalMs));
  if (!keepAlive) { timer.unref?.(); first.unref?.(); }
  return {
    tick,
    stop() {
      stopped = true;
      clearInterval(timer);
      clearTimeout(first);
      if (!running) releaseSchedulerLock(LOCK_PATH, owner);
    },
    get running() { return running; },
  };
}

// ---------------------------------------------------------------------------
// Inside the child process: run one job with a headless agent.
// ---------------------------------------------------------------------------

// A task or bot saved by 6.4 or earlier may have been allowed to control
// desktop apps (allow_computer). Wingman no longer can; its run is told so,
// so that a step needing a desktop app is reported plainly, not worked around.
function desktopControlNote(job) {
  return job.allow_computer === true
    ? "Note: this task was set up when Wingman could control desktop apps. It no longer can (websites still work in its browser). " +
      "If a step needs a desktop app, do not try another way: say plainly in your report that Wingman no longer controls desktop apps, and which steps that leaves undone.\n\n"
    : "";
}

async function runPrompt(job) {
  if (isBotJob(job)) return (await import("./bots.js")).botRunPrompt(job);
  return `SCHEDULED TASK "${job.name}" (id ${job.id}), started by Wingman's scheduler at ${new Date().toLocaleString()}.\n` +
    "Nobody is watching this run. Do not ask questions or wait for replies; operations that need approval are denied. " +
    "Do the task, then finish with a short report of what you found or did, leading with anything that needs the user's attention.\n\n" +
    job.prompt;
}

// Preserve source refs in the private session, not notifications or diagnostics.
function helperCoverage(messages = []) {
  const results = [];
  const calls = new Set(messages.flatMap(message => message.role === 'assistant' ?
    (message.tool_calls ?? []).filter(call => call.function?.name === 'delegate_task').map(call => call.id) : []));
  for (const message of messages) {
    if (typeof message.content !== 'string') continue;
    let text = message.role === 'tool' && calls.has(message.tool_call_id) ? message.content : null;
    if (message.role === 'user' && startsWithMarker(message.content, `${HOST_RESULT_PREFIX}\n`) &&
        message.content.includes('Requested operation: delegate_task\n')) text = message.content.split('\nResult: ').at(-1);
    if (!text) continue;
    // agent_report: subagents (5.0); delegate_findings: helpers in older sessions.
    try { const value = JSON.parse(text); results.push(['agent_report', 'delegate_findings'].includes(value?.action) ? value : { status: 'partial', gaps: ['Subagent did not return a report.'], artifacts: [] }); }
    catch { results.push({ status: 'partial', gaps: ['Subagent result could not be parsed.'], artifacts: [] }); }
  }
  if (!results.length) return null;
  const count = (value, field) => (Array.isArray(value[field]) ? value[field].length : 0);
  return { partial: results.some(value => value.status !== 'complete'),
    gaps: results.reduce((n, value) => n + count(value, 'gaps'), 0),
    artifacts: results.reduce((n, value) => n + count(value, 'artifacts') + count(value, 'findings'), 0),
    changes: results.reduce((n, value) => n + count(value, 'changes'), 0) };
}

async function saveRunSession(agent, job) {
  const { saveSession, listSessions, deleteSession, pruneScheduledSessions } = await import("./sessions.js");
  const title = `${isBotJob(job) ? "[Bot]" : "[Scheduled]"} ${job.name}`;
  // Sessions saved before scheduled runs were marked carry only the title.
  const legacy = listSessions().filter((entry) => !entry.recovery && !entry.scheduled && entry.title === title.slice(0, 60));
  for (const entry of legacy.slice(SESSIONS_KEPT_PER_JOB - 1)) {
    try { deleteSession(entry.id); } catch {}
  }
  try { pruneScheduledSessions(job.id, SESSIONS_KEPT_PER_JOB - 1); }
  catch (error) { recordDiagnostic("scheduled_session_prune_failed", { job: job.id, phase: "run-job", error }); }
  return saveSession({ ...agent.sessionSnapshot(), title }, { scheduledJob: job.id }).id;
}

// A run's conversation is kept as its own scheduled session (saveRunSession).
// The crash-recovery checkpoint the run wrote along the way is then a second
// copy: left behind, it would be listed in History beside the user's chats
// and take one of the places their closed conversations are kept in. It is
// removed once the run's session is saved; a run whose session could not be
// saved keeps its checkpoint, so the conversation is not lost.
async function discardRunCheckpoint(id, job) {
  if (!id) return;
  try {
    const { deleteSession } = await import("./sessions.js");
    deleteSession(id);
  } catch (error) {
    if (error.code !== "ENOENT") recordDiagnostic("scheduled_checkpoint_discard_failed", { job: job.id, phase: "run-job", error });
  }
}

// A direct job runs through its kind's feature: no agent, no model request.
// A kind no loaded feature declares (a health job on a platform without the
// Windows admin pack) fails with a clear error instead of reaching a model.
export async function runDirectJobHere(job, { notify, kind } = {}) {
  const definition = kind ?? await directJobKind(job.kind);
  const label = typeof definition?.label === "string" ? definition.label : "Scheduled task";
  const started = new Date().toISOString();
  const errors = [];
  let outcome = "Failed";
  let reply = "";
  let summary = null;
  let message = null;
  let extra = {};
  try {
    if (!definition) throw new Error(`tasks of kind ${job.kind} need a feature that is not available on this platform`);
    const { writeOutputFile } = await import("./output-files.js");
    const result = await definition.run(job, { writeOutput: writeOutputFile });
    outcome = result.outcome;
    reply = String(result.reply ?? "");
    summary = typeof result.summary === "string" ? result.summary : null;
    message = result.notify ?? null;
    extra = result.result && typeof result.result === "object" ? result.result : {};
  } catch (error) {
    errors.push(error.message);
    message = `${label} could not run: ${error.message}`.slice(0, 480);
  }
  const runRecord = writeRunRecord(job, { started, finished: new Date().toISOString(), outcome, reply, errors, sessionId: null,
    evidence: definition?.evidence ?? "direct job (no model)" });
  recordDiagnostic(`${String(job.kind).replace(/[^a-z0-9]/gi, "_").slice(0, 24)}_job_finished`, { job: job.id, ok: isSuccess(outcome), phase: "run-job" });
  if (notify && message) {
    try { await notify({ title: noticeTitle(job), message }); } catch {}
  }
  return { ...extra, outcome, sessionId: null, runRecord, reply: (summary ?? reply).slice(0, 2_000), error: errors[0],
    ...(message ? { notice: { message: String(message).slice(0, 480) } } : {}) };
}

// With LEARNING_SCHEDULED=1 a run starts a learning review as its task ends,
// and quitting cancels it. The run gives that work time to finish first: not
// past BACKGROUND_SETTLE_MS, and never so long that the owner's timeout
// would end the job before its result is reported.
async function settleRunBackground(agent, job, startedAt) {
  const budget = Math.min(BACKGROUND_SETTLE_MS, JOB_TIMEOUT_MS - RESULT_MARGIN_MS - (Date.now() - startedAt));
  if (budget <= 0 || typeof agent.settleBackground !== "function") return;
  try {
    if (!await agent.settleBackground(budget)) recordDiagnostic("scheduled_background_unfinished", { job: job.id, phase: "run-job" });
  } catch { /* the run's own result is unaffected */ }
}

// What a run returns when its job was removed while it ran. It leaves no run
// record (the job's records went with the job) and sends no notification
// (it would announce something the user deleted). A conversation it already
// saved stays, like the other saved runs of a removed task.
function removedRunResult(sessionId) {
  return { outcome: REMOVED_OUTCOME, sessionId, error: "The task was removed while it was running." };
}

export async function runJobHere(jobId, { createAgent, notify } = {}) {
  const job = findJob(jobId);
  if (!job) return { outcome: "Missing", error: `No scheduled task with id ${jobId}.` };
  if (isDirectJob(job)) return runDirectJobHere(job, { notify });
  const { createHeadlessUI } = await import("./headless-ui.js");
  const started = new Date().toISOString();
  const ui = createHeadlessUI();
  // Nobody is at the computer during a run: it never gets the clipboard.
  const agent = createAgent(ui, { headless: true, scheduledJob: job.id, excludeTools: CLIPBOARD_TOOL_NAMES });
  let sessionId = null;
  let evidence = 'unavailable';
  let coverage = null;
  const errors = [];
  let startedAgent = false;
  // The bot being run may write its own notebook, and nothing else (features/bots.js).
  const bots = isBotJob(job) ? await import("./bots.js") : null;
  bots?.setActiveBotRun(job.id, { started });
  // The run is shown what the bot's chat said since its notebook was last
  // updated; that is settled once the run has rewritten the notebook.
  const chatTakenIn = bots?.handOffPendingChat(job.id);
  try {
    await agent.start();
    startedAgent = true;
    await agent.submit(desktopControlNote(job) + await runPrompt(job));
    const snapshot = agent.sessionSnapshot();
    const task = snapshot.taskEvidence;
    if (task) evidence = taskReceiptReport(task);
    coverage = helperCoverage(snapshot.messages);
    try { sessionId = await saveRunSession(agent, job); }
    catch (error) { errors.push(`Session not saved: ${error.message}`); }
  } catch (error) {
    errors.push(error.message);
  } finally {
    if (startedAgent && !sessionId) {
      try {
        const snapshot = agent.sessionSnapshot();
        coverage ??= helperCoverage(snapshot.messages);
        if (snapshot.taskEvidence) evidence = taskReceiptReport(snapshot.taskEvidence);
        sessionId = await saveRunSession(agent, job);
      } catch { errors.push('Interrupted session could not be saved.'); }
    }
    const checkpoint = agent.recoveryId;
    if (startedAgent) await settleRunBackground(agent, job, Date.parse(started));
    try { await agent.quit(); } finally { chatTakenIn?.(); bots?.setActiveBotRun(null); }
    if (sessionId) await discardRunCheckpoint(checkpoint, job);
  }
  if (!jobExists(job.id)) return removedRunResult(sessionId);
  // The request's own outcome, as the terminal and the desktop chat show it
  // (src/agent/request.js); a helper's partial report is already in it. Only
  // a run that never reported one is judged from its session.
  const outcome = ui.outcome ?? (errors.length ? "Needs attention" : coverage?.partial ? "Partial" : "Finished");
  const reply = ui.finalReply ?? "";
  errors.push(...ui.errors);
  const runRecord = writeRunRecord(job, { started, finished: new Date().toISOString(), outcome, reply, errors, sessionId, evidence, coverage });
  const message = runNoticeMessage(outcome, reply || (errors[0] ?? ""), coverage);
  if (notify) {
    try { await notify({ title: noticeTitle(job), message }); } catch {}
  }
  return { outcome, sessionId, runRecord, reply: reply.slice(0, 2_000), error: errors[0], notice: { message } };
}

async function useOwnersBrowser() {
  const [{ setBrowserHost }, { createRunBrowserHost }] = await Promise.all([import("./browser/host.js"), import("./browser/run-channel.js")]);
  setBrowserHost(createRunBrowserHost());
}

// Entry point for `node src/main.js run-job <id>`.
// The owner reads the result from stdout; the job then disconnects its IPC
// channel so nothing keeps the process alive (a listening channel would hold
// it open until the owner's timeout).
export async function runJobCli(jobId) {
  const disarm = readEnv(process.env, "SCHEDULED_CHILD") === '1' ? installScheduledJobFence() : null;
  try {
    // The scheduler's owner may raise this run's notification itself.
    const notify = readEnv(process.env, "OWNER_NOTIFIES") === "1" ? null : sendRunNotification;
    // Direct jobs (health checks) never load the agent (and so never reach a model).
    const job = findJob(jobId);
    // The run's browser tool asks the desktop app that started it, or says
    // that none did (src/browser/run-channel.js).
    if (disarm && !isDirectJob(job)) await useOwnersBrowser();
    const result = isDirectJob(job) ? await runDirectJobHere(job, { notify })
      : await runJobHere(jobId, { createAgent: (await import("./agent.js")).createAgent, notify });
    await new Promise((resolve) => process.stdout.write(`\n${RESULT_MARKER}${JSON.stringify(result)}\n`, () => resolve()));
    return result;
  } finally {
    if (disarm) { disarm(); if (process.connected) process.disconnect(); }
  }
}
