// Side-by-side releases in the install folder (the one the shortcut runs):
//
//   <install>/src/main.js            the launcher; runs the active release
//   <install>/versions/active.json   { channel, stable, beta } commits, and
//                                    previous: { stable, beta }
//   <install>/versions/<commit>/     one complete release (.complete marker)
//   <install>/versions/modules/<fp>/ node_modules for one lockfile; each
//                                    release links to its set
//   <install>/versions/running/<pid>.json  releases a live process runs
//   <install>/versions/running/.keep-<id>  keeps that folder from being empty
//                                    (src/update/update-cli.js, #924)
//
// One stable and one beta release are kept, so switching channels needs no
// download, and the release each ran before, to fall back to. A release that a running process still uses (for example one
// finishing chats in the background after an update) is kept until that
// process exits, so no running code ever has its files replaced.
//
// The launcher contract: src/main.js reads active.json and starts
// versions/<commit>/src/main.js. An installed copy keeps the launcher it was
// first installed with, so this file uses Node built-ins only and its format
// must stay readable by older launchers.
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const CHANNELS = Object.freeze(["stable", "beta"]);
const COMMIT = /^[0-9a-f]{7,40}$/;
export const COMPLETE_MARKER = ".complete";

export const versionsDir = (root) => join(root, "versions");
export const versionPath = (root, commit) => join(versionsDir(root), commit);
export const activePath = (root) => join(versionsDir(root), "active.json");
export const runningDir = (root) => join(versionsDir(root), "running");
// A record in runningDir: <pid>.json, holding { pid, commit }.
const RUNNING_RECORD = /^(\d{1,10})\.json$/;

// The install folder for code at packageRoot: a release under
// <install>/versions/<commit> belongs to <install>; any other copy is its own.
export function installRoot(packageRoot) {
  const parent = dirname(resolve(packageRoot));
  return basename(parent) === "versions" && COMMIT.test(basename(packageRoot)) ? dirname(parent) : resolve(packageRoot);
}

export function validCommit(value) {
  return typeof value === "string" && COMMIT.test(value) ? value : null;
}

// The commit of the release that code at packageRoot is, when it runs from
// <install>/versions/<commit>; null for any other copy.
export function releaseCommitOf(packageRoot) {
  const directory = resolve(packageRoot);
  return basename(dirname(directory)) === "versions" ? validCommit(basename(directory)) : null;
}

const readSaved = (root) => {
  try {
    const saved = JSON.parse(readFileSync(activePath(root), "utf8"));
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : null;
  } catch { return null; }
};

// Each channel's release before its current one, for the boot guard
// (src/update/boot-guard.js) to fall back to. Releases up to 6.4 drop it when
// they write active.json, so it may be missing: never rely on it alone.
const readPrevious = (value) => ({ stable: validCommit(value?.stable), beta: validCommit(value?.beta) });

// { channel, stable, beta, previous: { stable, beta } }: the chosen channel,
// each channel's release (null: the install folder's own copy) and the one
// each channel ran before it.
export function readActive(root) {
  const saved = readSaved(root);
  return {
    channel: CHANNELS.includes(saved?.channel) ? saved.channel : "stable",
    stable: validCommit(saved?.stable), beta: validCommit(saved?.beta),
    previous: readPrevious(saved?.previous),
  };
}

// Fields active.json holds that this release does not know are kept as they
// are, so a newer release's record survives this one's writes. previous
// comes from `active` when it has one, else from the file.
export function writeActive(root, active) {
  const saved = readSaved(root) ?? {};
  const value = { ...saved, channel: CHANNELS.includes(active.channel) ? active.channel : "stable",
    stable: validCommit(active.stable), beta: validCommit(active.beta),
    previous: readPrevious(active.previous ?? saved.previous) };
  mkdirSync(versionsDir(root), { recursive: true });
  const temporary = `${activePath(root)}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, activePath(root));
  return { channel: value.channel, stable: value.stable, beta: value.beta, previous: value.previous };
}

export function isCompleteVersion(directory) {
  return existsSync(join(directory, COMPLETE_MARKER)) && existsSync(join(directory, "src", "main.js"));
}

// The commit a channel runs: beta without its own release runs stable's.
export function channelCommit(active, channel = active.channel) {
  return channel === "beta" ? active.beta ?? active.stable : active.stable;
}

// The folder of the release the launcher starts: the chosen channel's
// complete release, else the install folder itself.
export function activeVersionRoot(root) {
  const commit = channelCommit(readActive(root));
  const directory = commit ? versionPath(root, commit) : null;
  return directory && isCompleteVersion(directory) ? directory : resolve(root);
}

// src/main.js of the release to run instead of the copy at root, or null.
export function activeVersionEntry(root) {
  try {
    const directory = activeVersionRoot(root);
    return directory === resolve(root) ? null : join(directory, "src", "main.js");
  } catch { return null; }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}

// Whether path is a folder itself: not a link or junction to one elsewhere.
// Every user may add records to runningDir under Program Files, and an
// update that runs as an administrator reads and removes them: through a
// link it would do that in another folder (#924).
export function isPlainDirectory(path) {
  try {
    const stats = lstatSync(path);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch { return false; }
}

// Creates the file, never writing through one already there (a link put
// under this name); an earlier process's record under the same pid is
// replaced.
function createFile(path, text) {
  try { writeFileSync(path, text, { flag: "wx" }); return; }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  if (!lstatSync(path).isFile()) throw new Error(`${path} is not a file.`);
  unlinkSync(path);
  writeFileSync(path, text, { flag: "wx" });
}

// Marks a release as in use by this process until it exits.
export function registerRunningVersion(root, commit, pid = process.pid) {
  if (!validCommit(commit)) return;
  const path = join(runningDir(root), `${pid}.json`);
  try {
    mkdirSync(runningDir(root), { recursive: true });
    if (!isPlainDirectory(runningDir(root))) return;
    createFile(path, JSON.stringify({ pid, commit }));
    process.once("exit", () => { try { unlinkSync(path); } catch { /* already gone */ } });
  } catch { /* GC then keeps only the active releases; this one stays active */ }
}

// Marks the release that code at packageRoot is (if it is one) as in use by
// this process. The desktop's main process calls it for itself: started with
// --detach, the launcher that registered the release exits at once, while
// this process may go on finishing chats in the background (#381).
export function registerThisRelease(packageRoot, pid = process.pid) {
  registerRunningVersion(installRoot(packageRoot), releaseCommitOf(packageRoot), pid);
}

// The record at path: a file (never a link) named <pid>.json that holds that
// pid. null for anything else, which is left alone.
function readRunningRecord(path, name) {
  const pid = RUNNING_RECORD.exec(name)?.[1];
  if (!pid) return null;
  try {
    if (!lstatSync(path).isFile()) return null;
    const record = JSON.parse(readFileSync(path, "utf8"));
    return record?.pid === Number(pid) ? record : null;
  } catch { return null; /* partial write */ }
}

// Commits that live processes run. Records of exited processes are removed.
// Only records are read or removed, and only in the folder itself: when it
// is a link to another folder, nothing is (#924).
export function runningCommits(root, { isAlive = alive } = {}) {
  const commits = new Set();
  const folder = runningDir(root);
  if (!isPlainDirectory(folder)) return commits;
  let names = [];
  try { names = readdirSync(folder); } catch { return commits; }
  for (const name of names) {
    const path = join(folder, name);
    const record = readRunningRecord(path, name);
    if (!record) continue;
    if (isAlive(record.pid)) {
      if (validCommit(record.commit)) commits.add(record.commit);
    } else {
      try { unlinkSync(path); } catch { /* raced, or another user's */ }
    }
  }
  return commits;
}

// A lock that one process holds while it stages into versions/. Returns a
// release function, or null when another live process holds it.
export function lockStaging(root, { isAlive = alive } = {}) {
  const path = join(versionsDir(root), ".staging.lock");
  mkdirSync(versionsDir(root), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = openSync(path, "wx");
      writeSync(handle, String(process.pid));
      closeSync(handle);
      return () => { try { unlinkSync(path); } catch { /* gone */ } };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const seen = readLock(path);
      if (seen === null) continue; // released meanwhile
      if (!staleLock(path, seen, isAlive)) return null;
      // Remove it only if it still names the same stale owner: another
      // process may have reclaimed it since it was read.
      if (readLock(path) !== seen) return null;
      rmSync(path, { force: true });
    }
  }
  return null;
}

const readLock = (path) => {
  try { return readFileSync(path, "utf8"); } catch { return null; }
};

// The pid is written just after the file is created, so an empty or
// unreadable lock is a holder still writing it, unless it is old enough
// that the holder must have died in between.
const UNWRITTEN_LOCK_MS = 30_000;
function staleLock(path, text, isAlive) {
  const owner = /^\d+$/.test(text.trim()) ? Number(text.trim()) : NaN;
  if (Number.isSafeInteger(owner) && owner > 0) return owner === process.pid || !isAlive(owner);
  try { return Date.now() - statSync(path).mtimeMs > UNWRITTEN_LOCK_MS; } catch { return false; }
}
