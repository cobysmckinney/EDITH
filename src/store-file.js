// Writing the small JSON stores in ~/.edith that several Wingman processes
// change (the desktop, a terminal session and the scheduler run at once):
//   replaceStoreFile  a whole file replaced in one step, nothing left behind;
//   withStoreLock     a read-change-write that one process does at a time.
// Everything here is synchronous, like the stores that use it.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { PROCESS_STARTED_AT, processAlive } from "./process-owner.js";

const BUSY_ATTEMPTS = 5;
const BUSY_RETRY_MS = 50;
// What Windows reports while antivirus, an indexer or another Wingman process
// briefly holds a file open.
const BUSY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function pauseSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Runs a file operation again, briefly, while Windows refuses it with a busy code.
export function retryWhileBusy(action) {
  for (let attempt = 1; ; attempt++) {
    try { return action(); }
    catch (error) {
      if (attempt >= BUSY_ATTEMPTS || !BUSY_CODES.has(error.code)) throw error;
      pauseSync(BUSY_RETRY_MS * attempt);
    }
  }
}

// Renames a completely written file into place, retried while Windows
// briefly refuses it.
export function renameWithRetry(from, to) {
  retryWhileBusy(() => renameSync(from, to));
}

// Replaces a file through a private (0600) temporary file beside it and a
// rename: readers see the old file or the new one, never part of one. The
// temporary file is flushed to disk before the rename, so a crash soon after
// cannot leave a cut file where the old one was. It is removed when the write
// or the rename fails, so a failed save leaves no copy of the content (API
// keys, for providers.json) behind. This is the one writer for every file
// Wingman keeps in ~/.edith; `mode` is the new file's mode and
// `directoryMode` that of folders created for it.
export function replaceStoreFile(path, text, { mode = 0o600, directoryMode = 0o700 } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: directoryMode });
  const temporary = `${path}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = openSync(temporary, "wx", mode);
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameWithRetry(temporary, path);
  } catch (error) {
    if (fd !== undefined) try { closeSync(fd); } catch { /* the write's own error is the one to report */ }
    rmSync(temporary, { force: true });
    throw error;
  }
}

// A JSON state file written whole the same way, two-space indented.
export function replaceJsonStoreFile(path, value) {
  replaceStoreFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

// Waiting for a lock: a holder is done within milliseconds, so a waiter first
// keeps trying (LOCK_SPIN_MS), then rests (LOCK_REST_MS) and tries again. Only
// trying between rests would rarely find the moment between two writes of a
// process that records one reply after another.
const LOCK_SPIN_MS = 5;
const LOCK_REST_MS = 2;
// How often a waiter looks at who holds the lock.
const OWNER_CHECK_MS = 25;
// The work done under a lock is a few milliseconds of file reads and writes.
// A lock older than this was left by a process that died while its process
// ID went to another program, which the owner check alone cannot tell.
const LOCK_STALE_MS = 30_000;
const UNEXPLAINED_REFUSALS = 3;
const UNREADABLE = Object.freeze({ text: null });

// The lock file's text and time; null when there is no lock file; UNREADABLE
// while it is there but cannot be opened (Windows, as it is being deleted).
function readLockFile(lockPath) {
  try { return { text: readFileSync(lockPath, "utf8"), modified: statSync(lockPath).mtimeMs }; }
  catch (error) { return error.code === "ENOENT" ? null : UNREADABLE; }
}

// A lock nobody holds any more: its process is gone, or it is this process's
// own (the work is synchronous, so that one is a release that failed).
function lockAbandoned(lock, now) {
  if (now - lock.modified > LOCK_STALE_MS) return true;
  let owner;
  try { owner = JSON.parse(lock.text); } catch { return false; } // Mid-write: its age decides.
  if (owner?.pid === process.pid && owner.started === PROCESS_STARTED_AT) return true;
  return !processAlive(owner?.pid, owner?.started);
}

// Removes an abandoned lock, unless another process replaced it meanwhile.
// True when the lock is gone.
function removeAbandonedLock(lockPath, lock) {
  if (readLockFile(lockPath)?.text !== lock.text) return false;
  try { unlinkSync(lockPath); return true; }
  catch (error) { return error.code === "ENOENT"; }
}

// Null when this process now holds the lock, otherwise why it does not.
function createLockFile(lockPath) {
  const text = JSON.stringify({ pid: process.pid, started: PROCESS_STARTED_AT, token: randomUUID() });
  try { writeFileSync(lockPath, text, { mode: 0o600, flag: "wx" }); return null; }
  catch (error) {
    // Windows refuses with a busy code while a lock released a moment ago is
    // still being deleted.
    if (error.code === "EEXIST" || (process.platform === "win32" && BUSY_CODES.has(error.code))) return error;
    throw error;
  }
}

// Why waiting for the lock should stop with this error, or null to go on. A
// lock whose process has exited is removed here, for the next try.
function lockObstacle(lockPath, refused, waiter) {
  const held = readLockFile(lockPath);
  if (held && held !== UNREADABLE && lockAbandoned(held, Date.now())) removeAbandonedLock(lockPath, held);
  // Refused several times in a row with no lock file there: the folder
  // cannot be written, and waiting will not change that.
  waiter.unexplained = !held && refused.code !== "EEXIST" ? waiter.unexplained + 1 : 0;
  return waiter.unexplained > UNEXPLAINED_REFUSALS ? refused : null;
}

function waitForLock(lockPath, path, waitMs) {
  const began = Date.now();
  const waiter = { unexplained: 0, checked: 0, spinning: began };
  for (;;) {
    const refused = createLockFile(lockPath);
    if (!refused) return;
    const time = Date.now();
    if (refused.code === "EEXIST") waiter.unexplained = 0;
    if (refused.code !== "EEXIST" || time - waiter.checked >= OWNER_CHECK_MS) {
      waiter.checked = time;
      const obstacle = lockObstacle(lockPath, refused, waiter);
      if (obstacle) throw obstacle;
    }
    if (time - began >= waitMs) {
      throw Object.assign(new Error(`${path} is being changed by another Wingman process. Try again in a moment.`), { code: "ELOCKED" });
    }
    if (time - waiter.spinning >= LOCK_SPIN_MS) { pauseSync(LOCK_REST_MS); waiter.spinning = Date.now(); }
  }
}

// Runs `work` while this process holds the lock file `<path>.lock`, and
// returns its result. Other processes doing the same wait their turn, so
// what `work` reads from the store is still there when it writes. A lock left
// by a process that has exited is taken over. Throws an error with code
// ELOCKED when a live process keeps the lock for longer than waitMs.
// `work` must be synchronous and must not lock the same path again.
export function withStoreLock(path, work, { waitMs = 2_000 } = {}) {
  const lockPath = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  waitForLock(lockPath, path, waitMs);
  try { return work(); }
  finally {
    try { retryWhileBusy(() => unlinkSync(lockPath)); } catch { /* taken over as this process's own next time */ }
  }
}
