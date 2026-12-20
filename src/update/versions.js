// Side-by-side releases in the install folder (the one the shortcut runs):
//
//   <install>/src/main.js            the launcher; runs the active release
//   <install>/versions/active.json   { channel, stable, beta } commits, and
//                                    previous: { stable, beta }
//   <install>/versions/<commit>/     one complete release (.complete marker)
//   <install>/versions/modules/<fp>/ node_modules for one lockfile; each
//                                    release links to its set
//   <install>/versions/running/<pid>.json  releases a live process runs
//
// Under Program Files no user may write anywhere in the install folder
// (#953): AppLocker's default rules let anything there run. There
// versions/running is a file an administrator wrote instead (the running
// pointer, src/update/running-folder.js), naming where the records go:
//
//   %ProgramData%\Wingman\running\<pid>.json  { pid, commit, install, home }
//
// a folder users may add files to but where those rules run nothing. 6.4
// cannot make a folder where that file is, so it records nothing there and
// reads no records (see running-folder.js).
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
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { win32 } from "node:path";
import { basename, dirname, join, resolve } from "node:path";

export const CHANNELS = Object.freeze(["stable", "beta"]);
const COMMIT = /^[0-9a-f]{7,40}$/;
export const COMPLETE_MARKER = ".complete";

// A signed release ships with release.json. Never register a checkout for
// sign-in or treat it as an installed copy on removal.
export function isInstalledCopy(root) {
  return existsSync(join(root, "release.json")) && !existsSync(join(root, ".git"));
}

export const versionsDir = (root) => join(root, "versions");
export const versionPath = (root, commit) => join(versionsDir(root), commit);
export const activePath = (root) => join(versionsDir(root), "active.json");
export const runningDir = (root) => join(versionsDir(root), "running");
// A record in runningDir: <pid>.json, holding { pid, commit }.
const RUNNING_RECORD = /^(\d{1,10})\.json$/;
// The running pointer: versions/running as a file, { format, folder, id }.
export const RUNNING_POINTER_FORMAT = 1;
const MAX_POINTER_BYTES = 4096;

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
export function writeActive(root, active, rename = renameSync) {
  const saved = readSaved(root) ?? {};
  const value = { channel: CHANNELS.includes(active.channel) ? active.channel : "stable",
    stable: validCommit(active.stable), beta: validCommit(active.beta),
    previous: readPrevious(active.previous ?? saved.previous) };
  // The file's timestamp starts the restart reminder. A routine check
  // that selects the same release must not make it look newly staged.
  const previous = readPrevious(saved.previous);
  if (saved.channel !== value.channel || saved.stable !== value.stable || saved.beta !== value.beta ||
      previous.stable !== value.previous.stable || previous.beta !== value.previous.beta) {
    mkdirSync(versionsDir(root), { recursive: true });
    const extra = saved.previous && typeof saved.previous === "object" && !Array.isArray(saved.previous) ? saved.previous : {};
    replaceActive(activePath(root), { ...saved, ...value, previous: { ...extra, ...value.previous } }, rename);
  }
  return value;
}

function replaceActive(path, value, rename) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx");
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    rename(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* the original failure matters */ }
    throw error;
  }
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
// Users may add records where they are kept, and an update that runs as an
// administrator reads and removes them: through a link it would do that in
// another folder (#924).
export function isPlainDirectory(path) {
  try {
    const stats = lstatSync(path);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch { return false; }
}

// "<volume>:<file id>" of a folder that is itself a folder, else null.
export function folderId(path) {
  try {
    const stats = lstatSync(path, { bigint: true });
    return stats.isDirectory() && !stats.isSymbolicLink() ? `${stats.dev}:${stats.ino}` : null;
  } catch { return null; }
}

// The running pointer at versions/running: { folder, id } (folder and id
// null: this copy keeps no records), or null when versions/running is not
// such a file (a folder of records, or nothing).
export function readRunningPointer(root) {
  try {
    const path = runningDir(root);
    const stats = lstatSync(path);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > MAX_POINTER_BYTES) return null;
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (value?.format !== RUNNING_POINTER_FORMAT) return { folder: null, id: null };
    const folder = typeof value.folder === "string" && win32.isAbsolute(value.folder) ? value.folder : null;
    const id = typeof value.id === "string" && value.id ? value.id : null;
    return folder && id ? { folder, id } : { folder: null, id: null };
  } catch { return null; }
}

// Where the records of the copy at root are: { folder, shared }. shared:
// the folder the running pointer names, used only while it is that very
// folder (the recorded file ID). folder null: nowhere (a pointer that names
// none, or names a folder that changed).
function recordsFolder(root) {
  const pointer = readRunningPointer(root);
  if (!pointer) return { folder: runningDir(root), shared: false };
  return { folder: pointer.folder && folderId(pointer.folder) === pointer.id ? pointer.folder : null, shared: true };
}

const samePath = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();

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

// Which user's home folder a record's process has, so that a shared folder
// of records tells this user's processes from another user's (the data
// folder's move, src/data-folder-move.js): a hash, never the path. Records
// written before 27.1 have none.
export function homeTag(home = homedir(), platform = process.platform) {
  const folder = resolve(home);
  return createHash("sha256").update(platform === "win32" ? folder.toLowerCase() : folder).digest("hex").slice(0, 16);
}

// Marks a release as in use by this process until it exits. A folder of
// records is made when missing; the shared one never is (an administrator
// makes it).
export function registerRunningVersion(root, commit, pid = process.pid) {
  if (!validCommit(commit)) return;
  try {
    const { folder, shared } = recordsFolder(root);
    if (!folder) return;
    if (!shared) mkdirSync(folder, { recursive: true });
    if (!isPlainDirectory(folder)) return;
    const path = join(folder, `${pid}.json`);
    createFile(path, JSON.stringify(shared ? { pid, commit, install: resolve(root), home: homeTag() } : { pid, commit, home: homeTag() }));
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

// Commits that live processes run, from the records in folder (only those
// of the copy at root, where the folder is shared). Records of exited
// processes are removed. Only records are read or removed, and only in the
// folder itself: when it is a link to another folder, nothing is (#924).
export function recordedCommits(folder, { root = null, isAlive = alive } = {}) {
  const commits = new Set();
  if (!folder || !isPlainDirectory(folder)) return commits;
  let names = [];
  try { names = readdirSync(folder); } catch { return commits; }
  for (const name of names) {
    const path = join(folder, name);
    const record = readRunningRecord(path, name);
    if (!record) continue;
    if (isAlive(record.pid)) {
      const ours = !root || typeof record.install !== "string" || samePath(record.install, root);
      if (ours && validCommit(record.commit)) commits.add(record.commit);
    } else {
      try { unlinkSync(path); } catch { /* raced, or another user's */ }
    }
  }
  return commits;
}

// The records of live processes of the copy at root, whatever they run:
// [{ pid, home }] (home null in a record written before 27.1). Nothing is
// removed. null when the copy's records cannot be read where they should be
// (a running pointer naming no folder, or one that changed).
export function liveRunningRecords(root, { isAlive = alive } = {}) {
  const { folder, shared } = recordsFolder(root);
  if (!folder) return null;
  if (!isPlainDirectory(folder)) return [];
  let names = [];
  try { names = readdirSync(folder); } catch (error) { return error.code === "ENOENT" ? [] : null; }
  const live = [];
  for (const name of names) {
    const record = readRunningRecord(join(folder, name), name);
    if (!record || !isAlive(record.pid)) continue;
    if (shared && typeof record.install === "string" && !samePath(record.install, root)) continue;
    live.push({ pid: record.pid, home: typeof record.home === "string" ? record.home : null });
  }
  return live;
}

// Whether the copy at root has running records to rely on: false when its
// running pointer names no folder (a copy under Program Files outside
// Program Files\Wingman, or the shared folder could not be made) or a folder
// that is no longer the one recorded. Then nobody knows which releases are
// in use, and pruneVersions removes none (owner decision on #965).
export function runningRecordsKnown(root) {
  return recordsFolder(root).folder !== null;
}

// Commits that live processes run from the copy at root: the records in
// versions/running, or in the folder its running pointer names.
export function runningCommits(root, { isAlive = alive } = {}) {
  const { folder, shared } = recordsFolder(root);
  return recordedCommits(folder, { root: shared ? root : null, isAlive });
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
