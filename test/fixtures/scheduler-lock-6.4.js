// Wingman 6.4's scheduler lock (src/scheduler.js at 0a05503, from
// readLock to acquireSchedulerLock, copied unchanged), so a test can race it
// against this release's lock (#779). Only what the lock needs from the rest
// of 6.4 is stood in for below: the jobs it reads while reclaiming (none are
// running) and its diagnostics. src/process-owner.js has not changed since 6.4.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, unlinkSync, statSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { processAlive, PROCESS_STARTED_AT, heartbeatStopped, beatStoppedTwice } from "../../src/process-owner.js";

const LOCK_PATH = null;
const DEFAULT_OWNER = randomUUID();
const RECLAIM_MARKER_MAX_AGE_MS = 86_400_000;
const INTERRUPTED_STATUS = "Interrupted";
const INTERRUPTED_NOTE = "";
const readJobs = () => [];
const updateJobs = () => {};
const recordDiagnostic = () => {};

// --- 6.4, unchanged ---------------------------------------------------------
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
