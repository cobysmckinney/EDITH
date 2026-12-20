// The scheduler lock (scheduler.lock in the data folder, through CONFIG_DIR):
// which process runs scheduled tasks, whether a gone holder may be replaced,
// and what the Bots page says about it (schedulerStatus). Taken out of
// src/scheduler.js unchanged; that module re-exports what it always exported.
// The lock file stays readable by 6.4 (#779, test/scheduler-lease.test.js).
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, unlinkSync, statSync } from "node:fs";
import { join, dirname, basename, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { CONFIG_DIR } from "./constants.js";
import { readJobs, updateJobs } from "./schedule.js";
import { recordDiagnostic } from "./diagnostics.js";
import { processAlive, PROCESS_STARTED_AT, heartbeatStopped, beatStoppedTwice, touchLock } from "./process-owner.js";
import { acquireLease } from "./core/lease.js";
import { DATA_DIR_LABEL } from "./data-dir.js";

export const LOCK_PATH = join(CONFIG_DIR, "scheduler.lock");
export const DEFAULT_OWNER = randomUUID();
const RECLAIM_MARKER_MAX_AGE_MS = 86_400_000;
export const INTERRUPTED_STATUS = "Interrupted";
export const INTERRUPTED_NOTE = "Orion's scheduler stopped while this task was running. It was not retried; check its effects before running it again.";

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

export const withoutChild = ({ child_pid, child_started, ...job }) => job;

// Jobs marked interrupted here whose run has not been recorded and announced
// yet. Reclaiming a lock is synchronous; the scheduler that reclaimed it
// reports them on the same check (reportInterruptedRuns).
export const interruptedRuns = [];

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
export function releaseSchedulerLock(path = LOCK_PATH, owner = DEFAULT_OWNER) {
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
