// Runs scheduled tasks. One process at a time holds ~/.edith/scheduler.lock
// and runs due jobs: the desktop app, the terminal app, or the headless
// `npm start scheduler` daemon, whichever holds the lock. Each job runs in its
// own child process (`node src/main.js run-job <id>`) in the job's workspace,
// so a failing or hung job cannot take the app down with it.
import { deleteEnv, childEnv, readEnv } from "./env-names.js";
import { spawn } from "node:child_process";
import { killProcessTree, stopChildTree } from "./process-tree.js";
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, unlinkSync, statSync } from "node:fs";
import { join, dirname, basename, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { CONFIG_DIR } from "./constants.js";
import { machinePolicy, SCHEDULE_BLOCKED } from "./machine-policy.js";
import { ownerOf } from "./bot-tasks.js";
import { botComputer, checkBotFolder, isManagedFolder } from "./bot-computer.js";
import { readJobs, updateJobs, nextRunAfter, findJob, removeJob, removeJobAsync, isBotJob, isRunNow, jobRunMode } from "./schedule.js";
import { writeRunRecord, runRecordSince, removeRunRecords } from "./run-records.js";
import { isSuccess, isCompleted } from "./outcomes.js";
import { readTunables } from "./config.js";
import { DEFAULT_REQUEST_DEADLINE_MS } from "./settings-registry.js";
import { DEADLINE_GRACE_MS } from "./agent/request.js";
import { recordDiagnostic } from "./diagnostics.js";
import { reportIncident } from "./incidents.js";
import { taskReceiptReport } from "./task-evidence.js";
import { CLIPBOARD_TOOL_NAMES } from "./clipboard.js";
import { processAlive, PROCESS_STARTED_AT, heartbeatStopped, beatStoppedTwice, touchLock } from "./process-owner.js";
import { acquireLease } from "./core/lease.js";
import { HOST_RESULT_PREFIX, startsWithMarker } from "./context.js";
import { DATA_DIR_LABEL } from "./data-dir.js";

const LOCK_PATH = join(CONFIG_DIR, "scheduler.lock");
const MAIN_PATH = fileURLToPath(new URL("./main.js", import.meta.url));
// A run's time follows its request's time budget (REQUEST_DEADLINE_MS): the
// budget, then the grace in which a step still running is stopped
// (src/agent/request.js), then RESULT_ROOM_MS to save the run's conversation
// and write its record. Only then does the owner stop the run's process, so a
// run that uses its whole budget still reports (#769).
const RESULT_ROOM_MS = 2 * 60 * 1000;
// Never less than the fixed limit runs had before: a direct job (a health
// check of many hosts) has no request budget and may need that long.
const MIN_JOB_TIMEOUT_MS = 35 * 60 * 1000;
// How long the owner gives the run (ms), told to the run's process, which
// stops its own work RESULT_MARGIN_MS before that (runJobCli).
export const JOB_TIMEOUT_ENV = "ORION_JOB_TIMEOUT_MS";
// How long a timed-out run's process may take to close after it was stopped
// before the scheduler stops waiting for it.
const KILL_GRACE_MS = 30 * 1000;
// How long a finished run waits for work it started after its task (a
// learning review), and the time kept back to report the run's result.
const BACKGROUND_SETTLE_MS = 5 * 60 * 1000;
const RESULT_MARGIN_MS = 60 * 1000;
// How long a run stopped at its time limit may take to wind down, and to
// quit, before it reports anyway.
const STOP_WAIT_MS = 15 * 1000;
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
const INTERRUPTED_NOTE = "Orion's scheduler stopped while this task was running. It was not retried; check its effects before running it again.";
// How long a due run that needs the model waits for the network (#777),
// checked on every tick, before it starts anyway and reports what failed.
const NETWORK_WAIT_MS = 15 * 60 * 1000;
// A gap between ticks this many intervals long means the computer slept.
const SLEEP_GAP_INTERVALS = 4;

// How long the owner lets an unattended run take: REQUEST_DEADLINE_MS plus
// its grace plus RESULT_ROOM_MS, and at least MIN_JOB_TIMEOUT_MS. tunables: from readTunables; read here when
// omitted. A configuration that cannot be read counts as the default budget.
export function scheduledRunTimeoutMs(tunables = null) {
  let deadline = DEFAULT_REQUEST_DEADLINE_MS;
  try { deadline = (tunables ?? readTunables().tunables).requestDeadlineMs ?? deadline; } catch { /* the default budget */ }
  return Math.max(MIN_JOB_TIMEOUT_MS, deadline + Math.min(DEADLINE_GRACE_MS, deadline) + RESULT_ROOM_MS);
}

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

function createLock(path, owner, role = null, beatMs = null, leaseTag = null) {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify({ pid: process.pid, owner, started: new Date().toISOString(), process_started: PROCESS_STARTED_AT,
      ...(SCHEDULER_ROLES.has(role) ? { role } : {}), ...(Number.isSafeInteger(beatMs) && beatMs > 0 ? { beat_ms: beatMs } : {}),
      ...(leaseTag ? { lease: leaseTag } : {}) }),
      { mode: 0o600, flag: "wx" });
    return readLock(path).owner === owner;
  } catch { return false; }
}

// The lock is two things (#779). Among this release's schedulers, a lease
// (src/core/lease.js) decides: only its holder may write the lock file, so a
// lock file written under the lease (one that names it in `lease`) whose
// lease this process now holds was left by a holder that is gone, however
// recently it beat and whoever has its PID now. Against 6.4 and earlier,
// which know no lease, the same file decides as it always has: created, never
// replaced (flag "wx"), beaten while held, and reclaimed by one contender at a
// time (reclaimStaleLock). A file without `lease` keeps the PID and beat rules.
// The lease is taken before the file and given up after it.

// The lease each lock of this process is held under: path -> { owner, lease }.
const lockLeases = new Map();

const lockLeaseName = (path) => `scheduler-${createHash("sha256").update(resolve(path)).digest("hex").slice(0, 16)}`;

// Whether `owner` of this process holds the lock file at path.
function holdsLockFile(path, owner) {
  try { const lock = readLock(path); return lock.pid === process.pid && lock.owner === owner; } catch { return false; }
}

// The lock's lease for `owner`, or null when another process holds it, or
// another scheduler of this process that still holds the lock file. One of
// this process's that no longer does (its file was reclaimed) passes it on.
async function takeLockLease(path, owner, role) {
  const kept = lockLeases.get(path);
  if (kept) {
    if (kept.owner === owner) return kept.lease;
    if (holdsLockFile(path, kept.owner)) return null;
    lockLeases.set(path, { owner, lease: kept.lease });
    return kept.lease;
  }
  const lease = await acquireLease(lockLeaseName(path), { dir: dirname(path), role: SCHEDULER_ROLES.has(role) ? role : null });
  if (!lease) return null;
  // Another scheduler of this process took it meanwhile: only one goes on.
  if (lockLeases.has(path)) { await lease.release(); return null; }
  lockLeases.set(path, { owner, lease });
  return lease;
}

function releaseLockLease(path, owner) {
  const kept = lockLeases.get(path);
  if (kept?.owner !== owner) return Promise.resolve();
  lockLeases.delete(path);
  return kept.lease.release();
}

// The lock file, taken with its lease held. Returns whether owner holds it.
function takeLockFile(path, owner, role, beatMs, lease) {
  let current = null;
  try { current = readLock(path); }
  catch (error) { if (error.code !== "ENOENT") return false; } // Unreadable or mid-write: not ours to touch.
  if (current) {
    if (current.pid === process.pid && current.owner === owner) return true;
    const holderGone = current.lease === lease.tag;
    if (holderGone ? !reclaimStaleLock(path, current)
      : lockOwnerAlive(current, path) || !lockAbandoned(current, path) || !reclaimStaleLock(path, current)) return false;
  }
  const acquired = createLock(path, owner, role, beatMs, lease.tag);
  if (acquired) pruneReclaimMarkers(path);
  return acquired;
}

// Resolves true when this process holds the lock afterwards. beatMs: how
// often the holder touches the lock (beatSchedulerLock); omitted, a 6.4
// scheduler holds it for as long as the PID lives.
export async function acquireSchedulerLock(path = LOCK_PATH, owner = DEFAULT_OWNER, role = null, beatMs = null) {
  if (holdsLockFile(path, owner) && lockLeases.get(path)?.owner === owner) return true;
  let lease;
  try { lease = await takeLockLease(path, owner, role); }
  catch (error) {
    recordDiagnostic("scheduler_lease_failed", { phase: "scheduler", error });
    return false;
  }
  if (!lease) return false;
  let acquired = false;
  try { acquired = takeLockFile(path, owner, role, beatMs, lease); }
  finally { if (!acquired) await releaseLockLease(path, owner); }
  return acquired;
}

// The holder's beat: touches the lock (and its lease's socket) when this owner holds it.
export function beatSchedulerLock(path = LOCK_PATH, owner = DEFAULT_OWNER) {
  try { if (readLock(path).owner !== owner) return false; } catch { return false; }
  const kept = lockLeases.get(path);
  if (kept?.owner === owner) kept.lease.touch();
  return touchLock(path);
}

// The file goes first, then the lease, so no holder of the lease ever finds
// this owner's file and takes it for a gone holder's while this one lives.
function releaseSchedulerLock(path = LOCK_PATH, owner = DEFAULT_OWNER) {
  try {
    const current = readLock(path);
    if (current.pid === process.pid && current.owner === owner) unlinkSync(path);
  } catch {}
  return releaseLockLease(path, owner).catch(() => {});
}

function blockedReason(lock) {
  let orphan = null;
  try { orphan = liveOrphanChild(runningJobs()); }
  catch { return `The scheduled tasks file is unreadable, so the previous scheduler's work cannot be checked. Fix ${DATA_DIR_LABEL}/schedule.json.`; }
  if (orphan) return `Interrupted task ${orphan.id} still has a running process (pid ${orphan.child_pid}). Stop it; Orion then clears the lock automatically.`;
  return `The previous scheduler (pid ${lock.pid}) exited without releasing its lock. Orion reclaims it on its next check and marks any task it was running as interrupted, without re-running it.`;
}

// { running, blocked, reason? , pid?, self?, since?, role? } where role is
// "desktop", "terminal" or "background" (the sign-in daemon), when the
// holder stated it.
export function schedulerStatus(path = LOCK_PATH) {
  let lock;
  try { lock = readLock(path); }
  catch (error) {
    if (error.code === "ENOENT") return { running: false, blocked: false };
    return { running: false, blocked: true, reason: `The scheduler lock file is unreadable. Check that no Orion scheduler is running, then delete ${DATA_DIR_LABEL}/scheduler.lock.` };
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
  const line = stdout.split("\n").findLast((entry) => entry.startsWith(RESULT_MARKER));
  try { return line ? JSON.parse(line.slice(RESULT_MARKER.length)) : null; } catch { return null; }
}

// Whether the job names a folder to work in that is not there now (renamed,
// deleted, or on a drive that is not connected).
function workspaceMissing(job) {
  try {
    const owner = job.ownerBotId ? findJob(job.ownerBotId) : job;
    if (job.ownerBotId && (!isBotJob(owner) || job.workspace !== owner.workspace)) return true;
    const folder = isBotJob(owner) && botComputer(owner).folder;
    if (folder || (ownerOf(job) && job.workspace && isManagedFolder(job.workspace))) {
      checkBotFolder(folder || job.workspace);
      return false;
    }
    return Boolean(job.workspace) && !statSync(job.workspace).isDirectory();
  } catch { return true; }
}

// A timeout report need not mean the child exited. Keep its actual handle
// until exit so a later stop never acts on a recycled timed-out PID.
const stoppingChildren = new Map();

function watchTimedOutChild(job, child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  stoppingChildren.set(job.id, child);
  child.once("exit", () => {
    if (stoppingChildren.get(job.id) !== child) return;
    stoppingChildren.delete(job.id);
    try {
      if (findJob(job.id)?.child_pid !== child.pid) return;
      updateJobs(jobs => jobs.map(entry => entry.id === job.id && entry.child_pid === child.pid && entry.last_status !== "running"
        ? withoutChild(entry) : entry));
    } catch (error) { recordDiagnostic("scheduled_job_finish_failed", { job: job.id, phase: "scheduler", error }); }
  });
  // The child's own fence can still stop it if the system kill failed.
  try { if (child.connected) child.disconnect(); } catch { /* already disconnected */ }
}

// Launches one job in a child process and resolves with its result. Under
// Electron, ELECTRON_RUN_AS_NODE makes the same executable behave as Node.
// env: more variables for the run (OWNER_NOTIFIES_ENV when the scheduler's
// owner raises the run's notification itself).
// serve(child): the owner serves the run over its IPC channel (the desktop's
// browser, src/browser/run-channel.js); only such a run is told it may ask.
export function spawnJobProcess(job, { onSpawn = () => {}, timeoutMs = scheduledRunTimeoutMs(), killGraceMs = KILL_GRACE_MS, env = {}, serve = null,
  stop = stopChildTree } = {}) {
  return new Promise((settle) => {
    let settled = false;
    const resolve = (result) => { if (!settled) { settled = true; settle(result); } };
    // A run whose folder is gone starts at home only to record that and stop (runJobHere).
    const cwd = job.workspace && !workspaceMissing(job) ? job.workspace : homedir();
    const runEnv = deleteEnv({ ...process.env, ...env }, "BROWSER_CHANNEL");
    const offers = serve ? childEnv("BROWSER_CHANNEL", "1") : {};
    const child = spawn(process.execPath, [MAIN_PATH, "run-job", job.id], {
      cwd, env: { ...runEnv, ...offers, ELECTRON_RUN_AS_NODE: "1", ...childEnv("SCHEDULED_CHILD", "1"), [JOB_TIMEOUT_ENV]: String(timeoutMs) }, stdio: ["ignore", "pipe", "pipe", "ipc"],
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
        watchTimedOutChild(job, child);
        resolve({ outcome: "Timed out", error: `Job process (pid ${child.pid}) did not exit after it was stopped.`, timeoutMs });
      }, killGraceMs);
    }, timeoutMs);
    child.on("error", (error) => {
      // A failed kill or IPC send also emits error. A process that started
      // still has to exit, or run through the timeout and grace period.
      if (child.pid) return;
      clearTimeout(timer);
      clearTimeout(grace);
      resolve({ outcome: "Failed to start", error: error.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(grace);
      const result = timedOut ? null : parseJobResult(stdout);
      resolve(result ?? { outcome: timedOut ? "Timed out" : "Crashed", error: `Job process exited with code ${code}.`, ...(timedOut ? { timeoutMs } : {}) });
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
  if (!Number.isSafeInteger(job?.child_pid)) return false;
  const stopping = stoppingChildren.get(job.id);
  if (stopping ? stopping.pid !== job.child_pid : job.last_status !== "running") return false;
  if (!schedulerStatus().running || !processAlive(job.child_pid, job.child_started)) return false;
  Promise.resolve(kill(job.child_pid)).then((stopped) => {
    // The tree kill failed (taskkill missing or refused): stop the run itself.
    if (!stopped) {
      try {
        if (stopping) stopping.kill("SIGKILL");
        else process.kill(job.child_pid, "SIGKILL");
      } catch { /* already gone */ }
    }
  }).catch(() => {});
  return true;
}

// Removes a job and stops its run when one is in progress, so a task or bot
// the user deleted does not go on working. The job leaves the store first:
// the scheduler and the run both check it before they record or announce
// anything (runDue, runJobHere). The records of its runs go with it, for a
// task as for a bot; the job is removed even when they cannot be deleted.
export function removeScheduledJob(id, check) {
  return afterJobRemoved(removeJob(id, undefined, check));
}

// removeScheduledJob for the desktop's main process (#915).
export async function removeScheduledJobAsync(id, check) {
  return afterJobRemoved(await removeJobAsync(id, undefined, check));
}

function afterJobRemoved(job) {
  for (const task of job.removedTasks ?? []) afterJobRemoved(task);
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
function nextSlotTime(job, now) {
  // An early Run now does not spend a future one-off. Intervals still
  // count from now, and a one-off already due has no future slot.
  const next = nextRunAfter(job.schedule, now, isRunNow(job) ? null : now);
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
  let claimed = null;
  let unreadable = false;
  updateJobs((jobs) => jobs.map((entry) => {
    if (entry.id !== job.id) return entry;
    if (!entry.enabled || entry.next_run_at !== job.next_run_at || Date.parse(entry.next_run_at) > now) return entry;
    // A previous run may have timed out without leaving yet, including
    // under another scheduler. Leave its next slot intact until it exits.
    if (stoppingChildren.has(job.id) || processAlive(entry.child_pid, entry.child_started)) return entry;
    // A new run starts clean: an earlier run's error note no longer applies.
    // pause_after_run: a paused bot queued with Run now (queueBotRun) runs
    // this once and stays paused. The slot's Run now and network-wait marks
    // end with it.
    const { last_error: _earlierError, pause_after_run: pauseAfterRun, run_now_at: _runNow, waiting_for_network: _waited, ...rest } = entry;
    // Next run counts from now, so a job missed while Orion was closed runs
    // once on catch-up rather than once per missed slot.
    let next;
    try { next = entry.schedule && !pauseAfterRun ? nextSlotTime(entry, now) : null; }
    catch (error) { unreadable = true; return unreadableSchedule(entry, error); }
    // The user may have edited this very slot while an earlier job ran
    // or the network check was pending. Use the entry we claimed.
    claimed = entry;
    // A bot with no further slot stays active and waits to be run again.
    return { ...withoutChild(rest), last_run_at: new Date(now).toISOString(), last_status: "running",
      next_run_at: next, enabled: pauseAfterRun ? false : next || isBotJob(entry) ? entry.enabled : false };
  }));
  if (unreadable) recordDiagnostic("scheduled_job_schedule_unreadable", { job: job.id, phase: "scheduler" });
  return claimed;
}

// Marks the job's due slot as waiting for the network (isWaitingForNetwork,
// src/schedule.js). The mark names the slot, so it ends when the run starts
// (markStarted) or the slot changes. Best effort: the wait goes on without it.
function markWaitingForNetwork(job) {
  try {
    updateJobs((jobs) => jobs.map((entry) => entry.id === job.id && entry.next_run_at === job.next_run_at
      ? { ...entry, waiting_for_network: job.next_run_at } : entry));
  } catch (error) {
    recordDiagnostic("scheduled_job_mark_failed", { job: job.id, phase: "scheduler", error });
  }
}

// kept: bounded fields a direct job's kind keeps on the job (keptFields).
function markFinished(job, result, kept = {}) {
  const stopping = stoppingChildren.get(job.id);
  updateJobs((jobs) => jobs.map((entry) => entry.id === job.id
    ? { ...(stopping && entry.child_pid === stopping.pid ? entry : withoutChild(entry)),
      last_status: result.outcome, runs: (entry.runs ?? 0) + 1, last_session: result.sessionId ?? null,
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
    ? { ...withoutChild(entry), last_status: "Failed", last_error: "Orion's scheduler hit an internal error while running this task." } : entry));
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
// timeoutMs: the time the run was given, when it timed out.
function silentRunNote(outcome, error, timeoutMs = scheduledRunTimeoutMs()) {
  const check = "Check what it changed before running it again.";
  if (outcome === "Timed out") {
    return `Orion stopped this run after ${Math.round(timeoutMs / 60_000)} minutes, the limit for an unattended run, before it reported. ${check}`;
  }
  if (outcome === "Crashed") return `The run's process ended unexpectedly before it reported. ${check}`;
  if (outcome === "Failed to start") return `The run could not be started${error ? `: ${error}` : "."}`;
  if (outcome === INTERRUPTED_STATUS) return INTERRUPTED_NOTE;
  return `The run ended (${outcome}) without leaving a report.`;
}

// Records and announces a run that did neither. run: { started (ISO time),
// outcome, error?, timeoutMs? }. Resolves the path of the run's record: the one written
// here, the run's own when it got that far after all (it then also sent its
// notification), or null when none could be written.
async function reportSilentRun(job, run, notify) {
  const own = ownRunRecord(job, run.started);
  if (own) return own;
  const note = silentRunNote(run.outcome, run.error, run.timeoutMs);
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

// What a run's notification says. A notification is seen outside Orion (on
// the lock screen, in the notification centre), so it carries the outcome
// and only the opening of the report: its first sentences, at most
// NOTICE_REPORT_CHARS, without Markdown. The report asks runs to lead with
// what needs the user's attention, so that is what a failure shows. Subagent
// coverage, when a run used helpers, follows it.
const NOTICE_REPORT_CHARS = 200;
const noticeTitle = (job) => `Orion · ${job.name}`.slice(0, 200);
const noticeJob = (job) => ({ id: job.id, name: job.name, kind: job.kind ?? null,
  ...(job.ownerBotId ? { ownerBotId: job.ownerBotId } : {}) });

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
export const OWNER_NOTIFIES_ENV = "ORION_OWNER_NOTIFIES";

// The desktop notification of a run, for startScheduler's `notify`.
export async function sendRunNotification(args) {
  return (await import("./notify.js")).notifyExecute(args);
}

// The in-process loop. onEvent receives { type: "started"|"finished", job, result };
// a "finished" event has removed: true when the job was removed while it ran.
// onRunStateChange mirrors runInFlight for wake locks. It also sees jobs
// that stop before a report is ready, and never fires for an idle poll.
// notify({ title, message, job, result }) announces a run that could not
// announce itself (sendRunNotification in the apps; without it such a run is
// only recorded). ownerNotifies: every run's notification goes through
// notify (the desktop app's, which a click opens); runs then show none.
// role: who runs the scheduler ("desktop", "terminal" or "background"),
// stated in the lock for schedulerStatus.
// networkReady(): resolves whether the model provider can be reached (the
// apps pass providerReachable, src/provider-reachable.js; without it nothing
// is checked). A due run that needs the model waits while it
// cannot, up to networkWaitMs of waking time, without using its slot: the
// slot is taken only when the run starts (markStarted). now: the clock.
export function startScheduler({ onEvent = () => {}, onRunStateChange, intervalMs = 30_000, runJob = spawnJobProcess, keepAlive = false, notify = null, ownerNotifies = false, role = null,
  networkReady = null, networkWaitMs = NETWORK_WAIT_MS, now = Date.now, killRun = killProcessTree, policy = machinePolicy() } = {}) {
  let running = false;
  // A window may restart during an idle check, but not between claiming
  // a due slot and finishing its report.
  let runInFlight = false;
  function setRunInFlight(active) {
    runInFlight = active;
    try { onRunStateChange?.(active); }
    catch (error) { recordDiagnostic("scheduled_run_listener_failed", { phase: "scheduler", error }); }
  }
  let acquiring = false;
  let stopped = false;
  // The process of the run in progress, and whether stop({ endRun }) ended it.
  let runPid = null;
  let runEnded = false;
  // idle() callers, told once no check is running or taking the lock.
  const idleWaiters = new Set();
  // The lock's release after stop() (the file, then its lease): idle() waits
  // for it, so a quit from the tray ends only once the lock is free.
  let released = null;
  const releaseLock = () => (released ??= releaseSchedulerLock(LOCK_PATH, owner));
  const tellIdle = () => { for (const done of idleWaiters) done(true); idleWaiters.clear(); };
  const owner = randomUUID();
  // Runs waiting for the network: "<job id> <slot>" -> when the wait began.
  const waitingForNetwork = new Map();
  let lastTick = null;
  // The network check of this round of due jobs: made once, and again after a run.
  let networkCheck = null;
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

  async function runDue(candidate) {
    const started = Date.now();
    const job = markStarted(candidate, started);
    if (!job) return;
    recordDiagnostic("scheduled_job_started", { job: job.id });
    onEvent({ type: "started", job });
    let result;
    try { result = await runJob(job, { onSpawn: (pid) => { runPid = pid; recordChildProcess(job, pid); }, ...(ownerNotifies && notify ? { env: childEnv("OWNER_NOTIFIES", "1") } : {}) }); }
    catch (error) { result = { outcome: "Failed to start", error: error.message }; }
    finally { runPid = null; }
    // Quit ended it (stop({ endRun })): recorded as interrupted, never retried.
    if (runEnded) { runEnded = false; result = { outcome: INTERRUPTED_STATUS, error: INTERRUPTED_NOTE }; }
    const kept = await keptFields(job, result);
    // The job was removed while it ran, and its process stopped with it
    // (removeScheduledJob): nothing is left to finish, record or announce.
    if (!jobExists(job.id)) {
      recordDiagnostic("scheduled_job_removed_while_running", { job: job.id, phase: "scheduler" });
      onEvent({ type: "finished", job, removed: true, result: { outcome: REMOVED_OUTCOME } });
      return;
    }
    finishJob(job, result, kept);
    if (ownerNotifies && notify && result.notice?.message) {
      try { await notify({ title: noticeTitle(job), message: String(result.notice.message).slice(0, 480), job: noticeJob(job), result }); } catch {}
    }
    if (!result.runRecord) {
      const runRecord = await reportSilentRun(job, { started: new Date(started).toISOString(), outcome: result.outcome, error: result.error, timeoutMs: result.timeoutMs }, notify);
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

  // The computer woke: a wait for the network counts from now, so the
  // hours asleep do not use it up before the network is back.
  function resumed() {
    const time = now();
    for (const key of waitingForNetwork.keys()) waitingForNetwork.set(key, time);
  }

  // Whether a due job may start now as far as the network goes. A direct job
  // needs no model, and a Run now has the user watching: it starts at once
  // and fails with the usual network error. Otherwise it waits while the
  // provider cannot be reached, up to networkWaitMs; then it runs and reports
  // the failure itself. The wait is marked on the job (markWaitingForNetwork),
  // so the Bots and Schedule pages say so whichever process runs the scheduler.
  async function networkAllows(job) {
    if (!networkReady || isDirectJob(job) || isRunNow(job)) return true;
    networkCheck ??= Promise.resolve().then(() => networkReady()).then((ready) => ready !== false, () => true);
    const ready = await networkCheck;
    if (stopped) return false;
    const key = `${job.id} ${job.next_run_at}`;
    const since = waitingForNetwork.get(key);
    if (ready || (since !== undefined && now() - since >= networkWaitMs)) {
      if (since !== undefined) {
        waitingForNetwork.delete(key);
        recordDiagnostic(ready ? "scheduled_job_network_back" : "scheduled_job_network_wait_ended", { job: job.id, phase: "scheduler", duration_ms: now() - since });
      }
      return true;
    }
    if (since === undefined) {
      waitingForNetwork.set(key, now());
      markWaitingForNetwork(job);
      recordDiagnostic("scheduled_job_waiting_for_network", { job: job.id, phase: "scheduler" });
    }
    return false;
  }

  async function tick() {
    if (stopped || policy.disableScheduledRuns) return;
    // Beat before the running check, so the lock stays fresh during a job.
    beatSchedulerLock(LOCK_PATH, owner);
    const time = now();
    if (lastTick !== null && time - lastTick > intervalMs * SLEEP_GAP_INTERVALS) resumed();
    lastTick = time;
    if (running || acquiring) return;
    if (!readTunables().tunables.schedulerEnabled) return;
    // Taking the lock waits for its lease: no other tick starts meanwhile.
    acquiring = true;
    let held = false;
    try { held = await acquireSchedulerLock(LOCK_PATH, owner, role, intervalMs); } finally { acquiring = false; }
    if (!held) { tellIdle(); return; }
    // Stopped while the lock was being taken: it is given back at once.
    if (stopped) { await releaseLock(); tellIdle(); return; }
    running = true;
    networkCheck = null;
    try {
      await reportInterruptedRuns();
      retryUnfinished();
      const due = dueJobs();
      // Waits whose slot is no longer due (run, removed, rescheduled) end.
      const slots = new Set(due.map((job) => `${job.id} ${job.next_run_at}`));
      for (const key of waitingForNetwork.keys()) if (!slots.has(key)) waitingForNetwork.delete(key);
      for (const job of due) {
        if (stopped) break;
        if (!await networkAllows(job) || stopped) continue;
        // Pause scheduling applies even to jobs already listed as due.
        if (!readTunables().tunables.schedulerEnabled) break;
        await runIsolated(job);
        networkCheck = null;
      }
    } finally {
      running = false;
      if (stopped) await releaseLock();
      tellIdle();
    }
  }

  // One bad job must not stop the others or leave itself marked running.
  async function runIsolated(job) {
    setRunInFlight(true);
    try { await runDue(job); }
    catch (error) {
      recordDiagnostic("scheduled_job_error", { job: typeof job?.id === "string" ? job.id : undefined, phase: "scheduler", error });
      try { if (!unfinished.has(job.id)) markFailed(job); }
      catch (markError) { recordDiagnostic("scheduled_job_finish_failed", { job: job.id, phase: "scheduler", error: markError }); }
    } finally { setRunInFlight(false); }
  }

  const safeTick = () => tick().catch((error) => recordDiagnostic("scheduler_tick_failed", { phase: "scheduler", error }));
  const timer = setInterval(safeTick, intervalMs);
  const first = setTimeout(safeTick, Math.min(5_000, intervalMs));
  if (!keepAlive) { timer.unref?.(); first.unref?.(); }
  return {
    tick,
    // Called when the computer wakes from sleep (the desktop's powerMonitor).
    resumed,
    // Starts nothing more; the lock is released once no check is running.
    // endRun: a run in progress is stopped too (Quit from the tray, #775):
    // its process tree is ended, and it is recorded as interrupted.
    stop({ endRun = false } = {}) {
      stopped = true;
      clearInterval(timer);
      clearTimeout(first);
      // A tick taking the lock right now gives it back itself.
      if (!running && !acquiring) { releaseLock(); return; }
      if (!running) return;
      if (endRun && Number.isSafeInteger(runPid)) {
        const pid = runPid;
        runEnded = true;
        Promise.resolve(killRun(pid)).then((ended) => {
          // The tree kill failed (taskkill missing or refused): end the run itself.
          if (!ended) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
        }).catch(() => {});
      }
    },
    // Resolves true once no check is running or taking the lock (and, after
    // stop(), the lock file and its lease are released), or false after
    // timeoutMs.
    idle({ timeoutMs = 10_000 } = {}) {
      if (!running && !acquiring) return Promise.resolve(released).then(() => true);
      return new Promise((resolve) => {
        const done = (value) => { clearTimeout(limit); idleWaiters.delete(done); resolve(value); };
        const limit = setTimeout(() => done(false), timeoutMs);
        limit.unref?.();
        idleWaiters.add(done);
      });
    },
    get running() { return running; },
    get runInFlight() { return runInFlight; },
  };
}

// ---------------------------------------------------------------------------
// Inside the child process: run one job with a headless agent.
// ---------------------------------------------------------------------------

// A task or bot saved by 6.4 or earlier may have been allowed to control
// desktop apps (allow_computer). Orion no longer can; its run is told so,
// so that a step needing a desktop app is reported plainly, not worked around.
function desktopControlNote(job) {
  return job.allow_computer === true
    ? "Note: this task was set up when Orion could control desktop apps. It no longer can (websites still work in its browser). " +
      "If a step needs a desktop app, do not try another way: say plainly in your report that Orion no longer controls desktop apps, and which steps that leaves undone.\n\n"
    : "";
}

function runPrompt(job, bots) {
  if (bots) {
    const bot = isBotJob(job) ? job : bots.findBot(job.ownerBotId);
    if (!bot) throw new Error("The bot for this task no longer exists.");
    return bots.botRunPrompt(bot, new Date(), job);
  }
  return `SCHEDULED TASK "${job.name}" (id ${job.id}), started by Orion's scheduler at ${new Date().toLocaleString()}.\n` +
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
  const { saveSession, pruneScheduledSessions } = await import("./sessions.js");
  const title = `${ownerOf(job) ? "[Bot]" : "[Scheduled]"} ${job.name}`;
  // A matching title alone cannot distinguish an old run from a personal
  // conversation. Only prune marked sessions, after the new save succeeded.
  const saved = saveSession({ ...agent.sessionSnapshot(), title }, { scheduledJob: job.id, scheduledBot: ownerOf(job) });
  try { pruneScheduledSessions(job.id, SESSIONS_KEPT_PER_JOB, saved.id); }
  catch (error) { recordDiagnostic("scheduled_session_prune_failed", { job: job.id, phase: "run-job", error }); }
  return saved.id;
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
export async function runDirectJobHere(job, { notify, kind, policy = machinePolicy() } = {}) {
  if (policy.disableScheduledRuns) return { outcome: "Blocked", error: SCHEDULE_BLOCKED };
  // Direct checks can also be invoked on their own, without a schedule.
  const scheduled = jobExists(job.id);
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
    if (scheduled && !jobExists(job.id)) return removedRunResult(null);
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
  if (scheduled && !jobExists(job.id)) return removedRunResult(null);
  const runRecord = writeRunRecord(job, { started, finished: new Date().toISOString(), outcome, reply, errors, sessionId: null,
    evidence: definition?.evidence ?? "direct job (no model)" });
  recordDiagnostic(`${String(job.kind).replace(/[^a-z0-9]/gi, "_").slice(0, 24)}_job_finished`, { job: job.id, ok: isSuccess(outcome), phase: "run-job" });
  if (notify && message) {
    try { await notify({ title: noticeTitle(job), message }); } catch {}
  }
  return { ...extra, outcome, sessionId: null, runRecord, reply: (summary ?? reply).slice(0, 2_000), error: errors[0],
    ...(message ? { notice: { message: String(message).slice(0, 480) } } : {}) };
}

// A task whose folder is gone does not run: in another folder, relative paths
// and the "inside the workspace" approval checks would reach files the task
// was never meant to work on. The run is recorded and announced as failed.
async function failMissingWorkspace(job, { notify }) {
  const error = `The task's folder no longer exists: ${job.workspace}. Nothing was run. Restore or reconnect the folder, ` +
    "or set the task up again from the folder it should work in.";
  const started = new Date().toISOString();
  // The record names the task's folder, not the one this process was started in.
  const runRecord = writeRunRecord(job, { started, finished: started, outcome: "Failed", reply: error, errors: [error], sessionId: null,
    workspace: job.workspace, evidence: "not run" });
  recordDiagnostic("scheduled_job_workspace_missing", { job: job.id, phase: "run-job" });
  const message = runNoticeMessage("Failed", error);
  if (notify) {
    try { await notify({ title: noticeTitle(job), message }); } catch {}
  }
  return { outcome: "Failed", sessionId: null, runRecord, reply: error.slice(0, 2_000), error, notice: { message } };
}

// With LEARNING_SCHEDULED=1 a run starts a learning review as its task ends,
// and quitting cancels it. The run gives that work time to finish first: not
// past BACKGROUND_SETTLE_MS, and never so long that the owner's timeout
// (limitMs from startedAt) would end the job before its result is reported.
async function settleRunBackground(agent, job, startedAt, limitMs) {
  const budget = Math.min(BACKGROUND_SETTLE_MS, limitMs - RESULT_MARGIN_MS - (Date.now() - startedAt));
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

// Resolves after ms, or never when ms is not a number.
function after(ms, value) {
  let timer = null;
  const promise = new Promise((resolve) => { if (Number.isFinite(ms)) timer = setTimeout(resolve, Math.max(0, ms), value); });
  return { promise, clear: () => clearTimeout(timer) };
}

// Runs the task, and stops it when the run's time is up (stopAfterMs), a
// little before its owner would stop the whole process (spawnJobProcess):
// the request is cancelled and given STOP_WAIT_MS to wind down, so its
// conversation can be saved and its record written. Resolves true when the
// time ran out; a failure of the task itself rejects as before.
async function submitWithinLimit(agent, prompt, stopAfterMs, waitMs) {
  const work = agent.submit(prompt);
  const expiry = after(stopAfterMs, "expired");
  try {
    if (await Promise.race([work.then(() => "done"), expiry.promise]) === "done") return false;
  } finally { expiry.clear(); }
  try { agent.cancel(false, "the run's time limit"); } catch { /* the run is reported either way */ }
  const wound = after(waitMs);
  await Promise.race([work.catch(() => {}), wound.promise]);
  wound.clear();
  return true;
}

// The note of a run stopped at its time limit (submitWithinLimit).
const stoppedAtLimitNote = (limitMs) => `The run reached its time limit (about ${Math.round(limitMs / 60_000)} minutes, from REQUEST_DEADLINE_MS) ` +
  "and was stopped. What it did so far is saved; check it before running the task again.";

// limitMs: how long this run has before its owner stops it, counted from
// now (runJobCli: from the owner's ORION_JOB_TIMEOUT_MS); the run stops its
// own work RESULT_MARGIN_MS before that. stopWaitMs: how long a stopped run
// may take to wind down, and to quit.
export async function runJobHere(jobId, { createAgent, notify, limitMs = scheduledRunTimeoutMs(), stopWaitMs = STOP_WAIT_MS, policy = machinePolicy() } = {}) {
  if (policy.disableScheduledRuns) return { outcome: "Blocked", error: SCHEDULE_BLOCKED };
  const job = findJob(jobId);
  if (!job) return { outcome: "Missing", error: `No scheduled task with id ${jobId}.` };
  if (isDirectJob(job)) return runDirectJobHere(job, { notify });
  if (workspaceMissing(job)) return failMissingWorkspace(job, { notify });
  const { createHeadlessUI } = await import("./headless-ui.js");
  const started = new Date().toISOString();
  const ui = createHeadlessUI();
  // Nobody is at the computer during a run: it never gets the clipboard.
  const agent = createAgent(ui, { headless: true, scheduledJob: job.id, scheduledBot: ownerOf(job),
    scheduledApprovalMode: jobRunMode(job), excludeTools: CLIPBOARD_TOOL_NAMES });
  let sessionId = null;
  let evidence = 'unavailable';
  let coverage = null;
  const errors = [];
  let startedAgent = false;
  let stoppedAtLimit = false;
  const startedAt = Date.now();
  // The bot being run may write its own notebook, and nothing else (features/bots.js).
  const owner = ownerOf(job);
  const bots = owner ? await import("./bots.js") : null;
  bots?.setActiveBotRun(owner, { started });
  // The run is shown what the bot's chat said since its notebook was last
  // updated; that is settled once the run has rewritten the notebook.
  const chatTakenIn = bots?.handOffPendingChat(owner);
  try {
    await agent.start();
    startedAgent = true;
    stoppedAtLimit = await submitWithinLimit(agent, desktopControlNote(job) + runPrompt(job, bots), limitMs - RESULT_MARGIN_MS - (Date.now() - startedAt), stopWaitMs);
    if (stoppedAtLimit) errors.push(stoppedAtLimitNote(limitMs));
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
    if (startedAgent && !stoppedAtLimit) await settleRunBackground(agent, job, startedAt, limitMs);
    // A run out of time does not wait long for its quit: its report comes first.
    const quitting = agent.quit();
    try {
      if (!stoppedAtLimit) await quitting;
      else {
        const quitWait = after(stopWaitMs);
        try { await Promise.race([quitting, quitWait.promise]); } finally { quitWait.clear(); }
      }
    } finally { chatTakenIn?.(); bots?.setActiveBotRun(null); }
    if (sessionId) await discardRunCheckpoint(checkpoint, job);
  }
  if (!jobExists(job.id)) return removedRunResult(sessionId);
  // The request's own outcome, as the terminal and the desktop chat show it
  // (src/agent/request.js); a helper's partial report is already in it. Only
  // a run that never reported one is judged from its session.
  const outcome = stoppedAtLimit ? "Timed out" : ui.outcome ?? (errors.length ? "Needs attention" : coverage?.partial ? "Partial" : "Finished");
  const reply = ui.finalReply ?? "";
  errors.push(...ui.errors);
  // The mode the run worked in and how many steps it refused (counts only).
  const approval = startedAgent ? { mode: agent.approvalMode, refused: ui.refusedSteps } : null;
  const runRecord = writeRunRecord(job, { started, finished: new Date().toISOString(), outcome, reply, errors, sessionId, evidence, coverage, approval });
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

// The time this run's process has left before its owner stops it: what the
// owner said (JOB_TIMEOUT_ENV) less the time since this process started.
// Run by hand, without an owner, the same limit an owner would set.
function runTimeLeft() {
  const given = Number(readEnv(process.env, "JOB_TIMEOUT_MS"));
  const limit = Number.isSafeInteger(given) && given > 0 ? given : scheduledRunTimeoutMs();
  return limit - Math.round(process.uptime() * 1000);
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
      : await runJobHere(jobId, { createAgent: (await import("./agent.js")).createAgent, notify, limitMs: runTimeLeft() });
    await new Promise((resolve) => process.stdout.write(`\n${RESULT_MARKER}${JSON.stringify(result)}\n`, () => resolve()));
    return result;
  } finally {
    if (disarm) { disarm(); if (process.connected) process.disconnect(); }
  }
}
