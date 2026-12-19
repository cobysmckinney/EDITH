// Moves the data folder from ~/.edith to ~/.wingman (#765), and back on
// request (`data-folder --revert`).
//
// The move runs once, at a host's start (src/main.js run(), before any
// module that opens a file in the data folder is loaded), and only when
// nothing else may be using the folder. It is three steps, each of which
// leaves a state every release can start on:
//
//   1. write the marker (.wingman-data) inside ~/.edith; 6.4 and this
//      resolver ignore it there;
//   2. rename ~/.edith to ~/.wingman on the same volume: the folder and its
//      marker arrive together, so src/data-dir.js finds ~/.wingman at once;
//   3. make ~/.edith a junction (Windows; no administrator needed) or a
//      symlink (macOS, Linux) to ~/.wingman, so 6.4 (which knows only
//      ~/.edith, #826) and every absolute path saved under the old name keep
//      working.
//
// A start after a crash between 2 and 3 finds a marked ~/.wingman and no
// ~/.edith, and makes the link. Nothing is ever copied or deleted: a folder
// on another volume, a locked file, a ~/.wingman that is not Wingman's (no
// marker), a folder synced by OneDrive, or anything else unexpected leaves
// the folder where it is, records a diagnostic, and the next start tries
// again.
//
// Liveness ("nothing else may be using the folder") is judged
// conservatively, from every record a Wingman process leaves: the running
// records of this install (versions/running, or the shared folder its
// running pointer names), the launch record (run/<role>.json), the
// processes record of this module (run/processes/<pid>.json), background
// chats (background/<pid>.json), the scheduler's lock and claim files and
// their leases. A record that cannot be read counts as a live process. On
// Windows a file held open anywhere in the folder also makes the rename
// fail, which is one more stop.
//
// The revert puts it back: a no-move file first (so no later start moves it
// again), the link removed without following it, then ~/.wingman renamed to
// ~/.edith.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { chosenDataVariable, markedDataDir, folderMarker, DATA_FOLDER_MARKER, DATA_FOLDER_NAME, LEGACY_DATA_FOLDER_NAME } from "./data-dir.js";
import { readEnv } from "./env-names.js";
import { processAlive } from "./process-owner.js";
import { homeTag, installRoot, liveRunningRecords } from "./update/versions.js";

// The roles whose start moves the folder (src/update/boot-guard.js
// launchRole): the processes that use the data folder as the signed-in user.
// update, uninstall and update-task may run elevated, as SYSTEM or as
// another account, so they never move a home's folder; nor do one-off modes
// (check, debug, export, import, data-folder, --version).
export const MOVE_ROLES = Object.freeze(new Set(["desktop", "terminal", "scheduler", "run-job"]));

// Kept in the data folder after a revert: while it is there, no start moves
// the folder again. `data-folder --move` removes it.
export const NO_MOVE_FILE = ".wingman-no-move";

const MARKER_TEXT = "This folder holds Wingman's data: chats, settings, skills and sign-ins.\n" +
  "Wingman finds it by this file. Do not delete it.\n";
const NO_MOVE_TEXT = "Wingman's data folder was moved back here on request (data-folder --revert).\n" +
  "While this file is here, Wingman does not move it again. Run `wingman data-folder --move` to move it.\n";

// Error codes that mean "something is using it, try again later".
const IN_USE_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

// --- What is on disk -------------------------------------------------------------

// "missing", "link", "folder" or "other" for the entry at path, never
// following a link or junction.
export function entryKind(path) {
  let stats;
  try { stats = lstatSync(path); } catch (error) { return error.code === "ENOENT" ? "missing" : "other"; }
  if (stats.isSymbolicLink()) return "link";
  if (stats.isDirectory()) {
    // A junction lstat does not report as a link still has a target.
    try { readlinkSync(path); return "link"; } catch { return "folder"; }
  }
  return "other";
}

const isFile = (path) => { try { return statSync(path).isFile(); } catch { return false; } };

function realPath(path) {
  try { return realpathSync.native(path); } catch { return null; }
}

const samePath = (a, b, platform) => (platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);

// Whether inner is outer or inside it (both real paths).
function within(inner, outer, platform) {
  const rest = relative(platform === "win32" ? outer.toLowerCase() : outer, platform === "win32" ? inner.toLowerCase() : inner);
  return rest === "" || (!rest.startsWith(`..${sep}`) && rest !== ".." && !isAbsolute(rest));
}

// The two folders of a home: { home, legacy (~/.edith), moved (~/.wingman) }.
export function dataFolders(home = homedir()) {
  const root = resolve(home);
  return { home: root, legacy: join(root, LEGACY_DATA_FOLDER_NAME), moved: markedDataDir(root) ?? join(root, DATA_FOLDER_NAME) };
}

// Whether the link at legacy leads to moved.
function linksTo(legacy, moved, platform) {
  const target = realPath(legacy), real = realPath(moved);
  return Boolean(target && real && samePath(target, real, platform));
}

// The state of a home's data folders:
//   chosen     WINGMAN_HOME names the folder; nothing here touches it
//   fresh      neither folder exists
//   legacy     ~/.edith is a folder and ~/.wingman does not exist: to move
//   moved      ~/.wingman is marked and ~/.edith is a link to it: done
//   unlinked   ~/.wingman is marked and ~/.edith is missing: make the link
//   pinned     ~/.edith holds the no-move file (a revert)
//   taken      ~/.wingman exists without the marker (not Wingman's)
//   both       ~/.wingman is marked and ~/.edith is a folder of its own
//   linked     ~/.edith is a link that is not to a marked ~/.wingman
//   odd        anything else (a file where a folder should be, ...)
export function dataFolderState({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const folders = dataFolders(home);
  if (chosenDataVariable(env)) return { state: "chosen", ...folders };
  const legacy = entryKind(folders.legacy), moved = entryKind(folders.moved);
  const marked = moved === "folder" && isFile(join(folders.moved, folderMarker(folders.moved)));
  let state = "odd";
  if (legacy === "missing" && moved === "missing") state = "fresh";
  else if (legacy === "folder" && isFile(join(folders.legacy, NO_MOVE_FILE))) state = "pinned";
  else if (marked && legacy === "link") state = linksTo(folders.legacy, folders.moved, platform) ? "moved" : "linked";
  else if (marked && legacy === "missing") state = "unlinked";
  else if (marked && legacy === "folder") state = "both";
  else if (moved !== "missing") state = "taken";
  else if (legacy === "folder") state = "legacy";
  else if (legacy === "link") state = "linked";
  return { state, ...folders };
}

// Under Node's test runner (NODE_TEST_CONTEXT, set in every test process and
// inherited by the processes it starts; see src/test-elevation-guard.js), a
// home outside the temporary folder is this computer's own: a test that
// starts a host without a home of its own never moves, makes or records
// anything in it. Test homes are made in the temporary folder.
export function realHomeUnderTest({ home = homedir(), env = process.env, platform = process.platform, temp = tmpdir() } = {}) {
  if (!env?.NODE_TEST_CONTEXT) return false;
  const realHome = realPath(home) ?? resolve(home), realTemp = realPath(temp) ?? resolve(temp);
  return !within(realHome, realTemp, platform);
}

// --- Is anything using it? ------------------------------------------------------

const RECORD_NAME = /^(\d{1,10})\.json$/;
const PROCESSES_FOLDER = ["run", "processes"];

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
}

const startedOf = (record, ...fields) => {
  for (const field of fields) {
    const value = record?.[field];
    if (Number.isFinite(value)) return value;
    if (typeof value === "string" && Number.isFinite(Date.parse(value))) return Date.parse(value);
  }
  return undefined;
};

// <folder>/<pid>.json records: the first live one other than this process,
// as a reason, or null. A record that cannot be read is judged by the pid in
// its name alone.
function liveRecordIn(folder, { pid, isAlive, startedFields, reason }) {
  let names = [];
  try { names = readdirSync(folder); } catch (error) { return error.code === "ENOENT" || error.code === "ENOTDIR" ? null : `${reason}_unreadable`; }
  for (const name of names) {
    const owner = Number(RECORD_NAME.exec(name)?.[1]);
    if (!owner || owner === pid) continue;
    const record = readJson(join(folder, name));
    if (isAlive(owner, startedOf(record, ...startedFields))) return reason;
  }
  return null;
}

// A lock file { pid, ... }: a live holder other than this process, or one
// that cannot be read (in doubt).
function liveLock(path, { pid, isAlive, reason }) {
  let text;
  try { text = readFileSync(path, "utf8"); } catch (error) { return error.code === "ENOENT" ? null : `${reason}_unreadable`; }
  let lock;
  try { lock = JSON.parse(text); } catch { return `${reason}_unreadable`; }
  if (!Number.isSafeInteger(lock?.pid)) return `${reason}_unreadable`;
  if (lock.pid === pid) return null;
  return isAlive(lock.pid, startedOf(lock, "process_started", "started")) ? reason : null;
}

// The scheduler's lease names (src/scheduler.js lockLeaseName,
// src/scheduler-daemon.js claimLeaseName); a test keeps them equal.
export const schedulerLeaseName = (lockPath) => `scheduler-${createHash("sha256").update(resolve(lockPath)).digest("hex").slice(0, 16)}`;
export const daemonLeaseName = (lockPath) => `scheduler-daemon-${createHash("sha256").update(resolve(lockPath)).digest("hex").slice(0, 16)}`;

async function heldLease(folder) {
  const { leaseHolder } = await import("./core/lease.js");
  for (const [name, file] of [[schedulerLeaseName, "scheduler.lock"], [daemonLeaseName, "scheduler-daemon.lock"]]) {
    try { if (await leaseHolder(name(join(folder, file)), { dir: folder })) return "scheduler_lease"; }
    catch { return "scheduler_lease_unknown"; }
  }
  return null;
}

// Why the folder may be in use: a short reason, or null when no other
// Wingman process is known to be alive. folder is the data folder as it is
// now; packageRoot this copy's code (its install's running records).
export async function folderInUse(folder, { packageRoot = null, pid = process.pid, isAlive = processAlive, home = homedir(), leases = heldLease } = {}) {
  if (packageRoot) {
    const records = liveRunningRecords(installRoot(packageRoot), { isAlive: (owner) => isAlive(owner) });
    if (records === null) return "running_records_unknown";
    const own = homeTag(home);
    // Another user's process (a different home) does not use this folder; a
    // record without a home (written before 27.1) might.
    if (records.some((record) => record.pid !== pid && (record.home === null || record.home === own))) return "running_record";
  }
  const checks = [
    () => liveRecordIn(join(folder, ...PROCESSES_FOLDER), { pid, isAlive, startedFields: ["startedAt"], reason: "host_process" }),
    () => liveRecordIn(join(folder, "background"), { pid, isAlive, startedFields: ["startedAt"], reason: "background_chats" }),
    () => liveLock(join(folder, "scheduler.lock"), { pid, isAlive, reason: "scheduler" }),
    () => liveLock(join(folder, "scheduler-daemon.lock"), { pid, isAlive, reason: "scheduler" }),
    () => liveLaunch(join(folder, "run"), { pid, isAlive }),
  ];
  for (const check of checks) {
    const reason = check();
    if (reason) return reason;
  }
  return leases(folder);
}

// run/<role>.json launch records (src/update/boot-guard.js): a process that
// has not said it quit.
function liveLaunch(folder, { pid, isAlive }) {
  let names = [];
  try { names = readdirSync(folder); } catch (error) { return error.code === "ENOENT" ? null : "launch_record_unreadable"; }
  for (const name of names.filter((entry) => /^[a-z][a-z-]{0,30}\.json$/.test(entry))) {
    const record = readJson(join(folder, name));
    if (record === undefined) return "launch_record_unreadable";
    if (!Number.isSafeInteger(record?.pid) || record.pid === pid || record.closedAt) continue;
    if (isAlive(record.pid, startedOf(record, "started"))) return "launch_record";
  }
  return null;
}

// --- Cloud folders and volumes --------------------------------------------------

// The folders OneDrive syncs, from its variables.
function cloudFolders(env) {
  return ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"].map((name) => String(env?.[name] ?? "").trim()).filter((value) => isAbsolute(value));
}

// Why the folder cannot be renamed where it is, or null: OneDrive syncs the
// home or the folder (a rename there is a delete and an upload), or the
// folder is on another volume than its home.
export function placeProblem({ home, legacy }, { env = process.env, platform = process.platform, stat = statSync, lstat = lstatSync } = {}) {
  const realHome = realPath(home), realLegacy = realPath(legacy);
  if (!realHome || !realLegacy) return "unreadable";
  for (const cloud of cloudFolders(env)) {
    const real = realPath(cloud) ?? resolve(cloud);
    if (within(realLegacy, real, platform) || within(realHome, real, platform)) return "cloud_folder";
  }
  // The home followed (it may itself be a link), the folder not.
  try { if (stat(home).dev !== lstat(legacy).dev) return "other_volume"; }
  catch { return "unreadable"; }
  return null;
}

// --- The steps ------------------------------------------------------------------

// Writes the marker into folder (never through a link: folder is a folder).
function writeMarker(folder) {
  const path = join(folder, DATA_FOLDER_MARKER);
  if (isFile(path)) return;
  writeFileSync(path, MARKER_TEXT, { flag: "wx" });
}

// Makes legacy a link to moved: a junction on Windows (an absolute target;
// no administrator needed), a relative symlink elsewhere (it survives the
// home folder being renamed).
export function makeLink({ legacy, moved }, { platform = process.platform, link = symlinkSync } = {}) {
  if (platform === "win32") link(moved, legacy, "junction");
  else link(relative(dirname(legacy), moved), legacy, "dir");
}

// Removes a link or junction itself, never what it points to.
export function removeLink(path) {
  const kind = entryKind(path);
  if (kind === "missing") return;
  if (kind !== "link") throw Object.assign(new Error("Not a link."), { code: "ENOTLINK" });
  try { unlinkSync(path); }
  catch (error) {
    if (!["EPERM", "EISDIR", "EACCES"].includes(error.code)) throw error;
    rmdirSync(path);
  }
}

// Wraps a step's error with the step it failed at.
function failure(step, error) {
  return { step, code: typeof error?.code === "string" ? error.code : null, error };
}

// The move itself, for a folder in the legacy state (no other check made):
// { outcome: "moved" | "stayed" | "unlinked", reason?, step?, error? }.
export function moveFolder(folders, { platform = process.platform, rename = renameSync, link = symlinkSync } = {}) {
  try { writeMarker(folders.legacy); }
  catch (error) { return { outcome: "stayed", reason: "marker", ...failure("marker", error) }; }
  try { rename(folders.legacy, folders.moved); }
  catch (error) {
    // Nothing moved: the marker goes again, so ~/.edith is as it was.
    try { unlinkSync(join(folders.legacy, DATA_FOLDER_MARKER)); } catch { /* harmless where it is */ }
    const reason = error?.code === "EXDEV" ? "other_volume" : IN_USE_CODES.has(error?.code) ? "in_use" : error?.code === "EEXIST" || error?.code === "ENOTEMPTY" ? "taken" : "rename";
    return { outcome: "stayed", reason, ...failure("rename", error) };
  }
  return completeLink(folders, { platform, link, moved: true });
}

// Step 3, alone after a crash: the link at legacy. The data is in its new
// place whatever happens here.
export function completeLink(folders, { platform = process.platform, link = symlinkSync, moved = false } = {}) {
  try { makeLink(folders, { platform, link }); }
  catch (error) {
    // Another host starting at the same moment (the desktop and the
    // scheduler at sign-in) may have made it first: the same link is done.
    if (!linksTo(folders.legacy, folders.moved, platform)) return { outcome: "unlinked", reason: "link", ...failure("link", error) };
  }
  if (!linksTo(folders.legacy, folders.moved, platform)) return { outcome: "unlinked", reason: "link_mismatch", step: "verify" };
  return { outcome: moved ? "moved" : "repaired" };
}

// A brand-new home ends as a moved one does (#765, owner's decision): the
// real ~/.wingman with its marker, and ~/.edith a link to it, so every state
// is the same and text that names ~/.edith (skills, notes, scripts, 6.4)
// keeps working. ~/.wingman is made under a temporary name with its marker,
// then renamed into place, so it never exists unmarked; then the link. If
// the link cannot be made, the data is in ~/.wingman all the same and the
// next start ("unlinked") makes it. Nothing to lose here, so no liveness
// check. Two starts at once: the second rename fails (the first ~/.wingman
// is not empty), its staging folder goes, and it uses the first one's.
export function createFresh(folders, { platform = process.platform, link = symlinkSync, pid = process.pid } = {}) {
  const staging = join(folders.home, `${DATA_FOLDER_NAME}-new-${pid}-${Date.now().toString(36)}`);
  try {
    mkdirSync(staging, { mode: 0o700 });
    writeMarker(staging);
    renameSync(staging, folders.moved);
  } catch (error) {
    try { unlinkSync(join(staging, DATA_FOLDER_MARKER)); } catch { /* not written */ }
    try { rmdirSync(staging); } catch { /* not made */ }
    return { outcome: "stayed", reason: "create", ...failure("create", error) };
  }
  const result = completeLink(folders, { platform, link, moved: true });
  return result.outcome === "moved" ? { outcome: "created" } : result;
}

// --- At a host's start ----------------------------------------------------------

// Moves or repairs the data folder of this home when it should and safely
// can. Never throws. Returns { state, outcome, reason?, step?, code?, error? }:
// outcome "moved", "created", "repaired", "stayed", "unlinked" or "none".
export async function settleDataFolderAtStart({ role, packageRoot = null, home = homedir(), env = process.env, platform = process.platform,
  pid = process.pid, inUse = folderInUse, place = placeProblem, temp = tmpdir() } = {}) {
  let current;
  try {
    current = dataFolderState({ home, env, platform });
    if (!MOVE_ROLES.has(role)) return { state: current.state, outcome: "none" };
    // A scheduled run started by a running host (src/scheduler.js,
    // spawnJobProcess): its parent has the folder open, so it never moves.
    if (readEnv(env, "SCHEDULED_CHILD") === "1") return { state: current.state, outcome: "none" };
    if (current.state !== "chosen" && realHomeUnderTest({ home, env, platform, temp })) return { state: current.state, outcome: "none", reason: "test_home" };
    switch (current.state) {
      case "fresh": return { state: current.state, ...createFresh(current, { platform, pid }) };
      case "unlinked": return { state: current.state, ...completeLink(current, { platform }) };
      case "legacy": break;
      case "taken": case "both": case "linked": case "odd":
        return { state: current.state, outcome: "stayed", reason: current.state };
      default: return { state: current.state, outcome: "none" };
    }
    const problem = place(current, { env, platform });
    if (problem) return { state: current.state, outcome: "stayed", reason: problem };
    const busy = await inUse(current.legacy, { packageRoot, pid, home });
    if (busy) return { state: current.state, outcome: "stayed", reason: busy };
    return { state: current.state, ...moveFolder(current, { platform }) };
  } catch (error) {
    return { state: current?.state ?? "unknown", outcome: "stayed", reason: "error", ...failure("check", error) };
  }
}

// The fields of the diagnostic a start records about the move (src/diagnostics.js):
// names and codes only, never a path.
export function moveDiagnostic(result) {
  if (!result || result.outcome === "none") return null;
  return { outcome: result.outcome, kind: result.reason ?? result.state, phase: result.step, ...(result.error ? { error: result.error } : {}) };
}

// While this process runs, a record of it in <data>/run/processes, so that
// another start does not move the folder under it. Removed when it exits.
export function recordHostProcess(folder, { pid = process.pid, role = null, startedAt = Math.round(Date.now() - process.uptime() * 1000) } = {}) {
  try {
    const directory = join(folder, ...PROCESSES_FOLDER);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `${pid}.json`);
    writeFileSync(path, JSON.stringify({ pid, startedAt, role }));
    process.once("exit", () => { try { unlinkSync(path); } catch { /* gone */ } });
    return path;
  } catch { return null; }
}

// --- Support: data-folder [--revert | --move] ----------------------------------

// Moves the folder back to ~/.edith: { outcome: "reverted" | "refused", reason? }.
// The steps: the no-move file into the folder (it travels with it, so a
// start after a crash anywhere below never moves it forward again), the link
// at ~/.edith removed (never followed), the rename back, the marker out, and
// a link left at ~/.wingman, so paths saved while the data was there (an
// artifact's record, a shortcut's icon) still lead to it.
export async function revertDataFolder({ home = homedir(), env = process.env, platform = process.platform, pid = process.pid,
  packageRoot = null, inUse = folderInUse, temp = tmpdir() } = {}) {
  if (realHomeUnderTest({ home, env, platform, temp })) return { outcome: "refused", reason: "test_home" };
  const current = dataFolderState({ home, env, platform });
  if (current.state === "pinned") return { outcome: "reverted", already: true };
  if (current.state === "legacy" || current.state === "fresh") return { outcome: "refused", reason: "not_moved" };
  if (!["moved", "unlinked"].includes(current.state)) return { outcome: "refused", reason: current.state };
  const busy = await inUse(current.moved, { packageRoot, pid, home });
  if (busy) return { outcome: "refused", reason: busy };
  const pin = join(current.moved, NO_MOVE_FILE);
  try {
    writeFileSync(pin, NO_MOVE_TEXT);
    if (current.state === "moved") removeLink(current.legacy);
  } catch (error) {
    try { unlinkSync(pin); } catch { /* not written */ }
    return { outcome: "refused", reason: "link", code: error?.code ?? null };
  }
  try { renameSync(current.moved, current.legacy); }
  catch (error) {
    // Still in its new place: the link goes back, so 6.4 keeps working.
    try { unlinkSync(pin); } catch { /* kept: harmless */ }
    try { makeLink(current, { platform }); } catch { /* the next start makes it */ }
    return { outcome: "refused", reason: IN_USE_CODES.has(error?.code) ? "in_use" : "rename", code: error?.code ?? null };
  }
  // A marker left in ~/.edith would be seen through the link at ~/.wingman:
  // the link is made only once the marker is gone.
  try { unlinkSync(join(current.legacy, folderMarker(current.moved))); }
  catch (error) { if (error.code !== "ENOENT") return { outcome: "reverted", backLink: false }; }
  try { makeLink({ legacy: current.moved, moved: current.legacy }, { platform }); return { outcome: "reverted", backLink: true }; }
  catch { return { outcome: "reverted", backLink: false }; }
}

// Undoes a revert: the link at ~/.wingman and the no-move file go, and the
// folder moves now.
export async function moveDataFolderNow({ home = homedir(), env = process.env, platform = process.platform, pid = process.pid,
  packageRoot = null, inUse = folderInUse, place = placeProblem, temp = tmpdir() } = {}) {
  if (realHomeUnderTest({ home, env, platform, temp })) return { outcome: "stayed", reason: "test_home" };
  const current = dataFolderState({ home, env, platform });
  if (current.state === "pinned") {
    const busy = await inUse(current.legacy, { packageRoot, pid, home });
    if (busy) return { outcome: "stayed", reason: busy };
    if (entryKind(current.moved) === "link" && linksTo(current.moved, current.legacy, platform)) removeLink(current.moved);
    unlinkSync(join(current.legacy, NO_MOVE_FILE));
  }
  return settleDataFolderAtStart({ role: "terminal", home, env, platform, pid, packageRoot, inUse, place, temp });
}
