// Writing the small JSON stores in ~/.edith that several Wingman processes
// change (the desktop, a terminal session and the scheduler run at once):
//   replaceStoreFile    a whole file replaced in one step, nothing left behind;
//   withStoreLock       a read-change-write that one process does at a time;
//   withStoreLockAsync  the same for the desktop's main process: waiting for
//                       another process's lock never holds up its event loop.
// These are the building blocks of the store layer (src/core/store.js),
// which is what a store uses: it adds the policy for a damaged file.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { PROCESS_STARTED_AT, processAlive } from "./process-owner.js";

const BUSY_RETRY_MS = [50, 100, 150, 200];
// What Windows reports while antivirus, an indexer or another Wingman process
// briefly holds a file open.
const BUSY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function pauseSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Runs a file operation again, briefly, while Windows refuses it with a busy code.
export function retryWhileBusy(action, delays = BUSY_RETRY_MS) {
  for (let attempt = 0; ; attempt++) {
    try { return action(); }
    catch (error) {
      if (attempt >= delays.length || !BUSY_CODES.has(error.code)) throw error;
      pauseSync(delays[attempt]);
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

// A JSON file's value, or `fallback` when it is missing or cannot be parsed:
// for small records whose loss only means starting over (a lock's owner, a
// process's record). A store whose content matters uses src/core/store.js.
export function readJsonOr(path, fallback) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; }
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
// A store read can itself refresh a backup. A nested attempt must never
// take the outer writer's lock for a failed release from this process.
const heldHere = new Set();

// The lock file's text and time; null when there is no lock file; UNREADABLE
// while it is there but cannot be opened (Windows, as it is being deleted).
function readLockFile(lockPath) {
  try { return { text: readFileSync(lockPath, "utf8"), modified: statSync(lockPath).mtimeMs }; }
  catch (error) { return error.code === "ENOENT" ? null : UNREADABLE; }
}

// A lock nobody holds any more: its process is gone, or it is this process's
// own (the work is synchronous, so that one is a release that failed).
function lockAbandoned(lock, now) {
  if (heldHere.has(lock.text)) return false;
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
function createLockFile(lockPath, text) {
  try { writeFileSync(lockPath, text, { mode: 0o600, flag: "wx" }); return null; }
  catch (error) {
    // Windows refuses with a busy code while a lock released a moment ago is
    // still being deleted.
    if (error.code === "EEXIST" || (process.platform === "win32" && BUSY_CODES.has(error.code))) return error;
    throw error;
  }
}

// True after clearing an abandoned lock. Fail early on repeated refusals
// unrelated to an existing writer.
function clearAbandonedLock(lockPath, refused, waiter) {
  const held = readLockFile(lockPath);
  if (held && held !== UNREADABLE && lockAbandoned(held, Date.now())) return removeAbandonedLock(lockPath, held);
  // Refused several times in a row with no lock file there: the folder
  // cannot be written, and waiting will not change that.
  waiter.unexplained = !held && refused.code !== "EEXIST" ? waiter.unexplained + 1 : 0;
  if (waiter.unexplained > UNEXPLAINED_REFUSALS) throw refused;
  return false;
}

function newWaiter() {
  const began = Date.now();
  const text = JSON.stringify({ pid: process.pid, started: PROCESS_STARTED_AT, token: randomUUID() });
  return { text, began, unexplained: 0, checked: 0, spinning: began };
}

// One try at the lock: true when this process now holds it, false to try
// again. Throws when waiting should stop.
function tryLock(lockPath, path, waitMs, waiter) {
  const refused = createLockFile(lockPath, waiter.text);
  if (!refused) return true;
  const time = Date.now();
  if (refused.code === "EEXIST") waiter.unexplained = 0;
  if (refused.code !== "EEXIST" || time - waiter.checked >= OWNER_CHECK_MS) {
    waiter.checked = time;
    // Reclaim a dead writer's lock immediately, even for a caller that
    // cannot wait (waitMs = 0). A live writer can still win the race.
    if (clearAbandonedLock(lockPath, refused, waiter) && !createLockFile(lockPath, waiter.text)) return true;
  }
  if (time - waiter.began >= waitMs) {
    throw Object.assign(new Error(`${path} is being changed by another Wingman process. Try again in a moment.`), { code: "ELOCKED" });
  }
  return false;
}

function waitForLock(lockPath, path, waitMs) {
  const waiter = newWaiter();
  while (!tryLock(lockPath, path, waitMs, waiter)) {
    if (Date.now() - waiter.spinning >= LOCK_SPIN_MS) { pauseSync(LOCK_REST_MS); waiter.spinning = Date.now(); }
  }
  return waiter.text;
}

// Between tries the asynchronous waiter gives the event loop back.
const ASYNC_LOCK_REST_MS = 4;
const rest = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function runLocked(lockPath, text, work) {
  heldHere.add(text);
  try { return work(); }
  finally {
    // A writer that stalled past the stale limit may no longer own the
    // lock. Check its token again on each retry, including on Windows.
    try {
      retryWhileBusy(() => {
        if (readFileSync(lockPath, "utf8") === text) unlinkSync(lockPath);
      });
    } catch { /* taken over as this process's own next time */ }
    heldHere.delete(text);
  }
}

// Runs `work` while this process holds the lock file `<path>.lock`, and
// returns its result. Other processes doing the same wait their turn, so
// what `work` reads from the store is still there when it writes. A lock left
// by a process that has exited is taken over. Throws an error with code
// ELOCKED when a live process keeps the lock for longer than waitMs.
// `work` must be synchronous and must not lock the same path again.
// Five seconds, as the asynchronous waiter: on a slow or busy machine several
// processes saving one file in a row can keep one waiting past two seconds.
export function withStoreLock(path, work, { waitMs = 5_000 } = {}) {
  const lockPath = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return runLocked(lockPath, waitForLock(lockPath, path, waitMs), work);
}

// withStoreLock for the desktop's main process: while another process holds
// the lock, the wait yields to the event loop between tries, so the window
// stays responsive. `work` is still synchronous, so this process never holds
// a lock across an await (lockAbandoned relies on that). A longer wait costs
// nothing here, hence the default.
export async function withStoreLockAsync(path, work, { waitMs = 5_000 } = {}) {
  const lockPath = `${path}.lock`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Keep the first write asynchronous (callers can still cancel a pending
  // save), but yield before taking the lock. Yielding after a successful
  // try lets another save in this process treat the lock as abandoned.
  await Promise.resolve();
  const waiter = newWaiter();
  while (!tryLock(lockPath, path, waitMs, waiter)) await rest(ASYNC_LOCK_REST_MS);
  return runLocked(lockPath, waiter.text, work);
}
