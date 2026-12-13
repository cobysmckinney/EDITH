// Where a copy under Program Files keeps its running-copy records (#953).
//
// Every Wingman process records the release it runs (versions.js,
// registerRunningVersion), so no update removes a release in use. Up to
// 27.1 those records were in <install>\versions\running, which every user
// could add files to (#924). Under Program Files that let a user put a
// program where AppLocker's default rules run anything. So for a copy under
// Program Files an administrator (the elevated update, the update task,
// `update-task on`) now:
//
// - makes ProgramData\Wingman\running beside the update inbox, with the
//   inbox's protections (src/update/update-inbox.js): built where only
//   administrators can change anything and moved into place whole, whatever
//   was at that path moved aside, owned by Administrators, an
//   administrator's keeper file in it, users allowed to add files (never
//   folders) and to change only their own. AppLocker's default rules run
//   nothing in ProgramData. Only a copy in Program Files\Wingman (which has
//   the inbox) gets it; another copy under Program Files keeps no records.
// - replaces versions\running with the running pointer: a file, written by
//   the administrator, naming that folder and its file ID. Whatever was
//   there is taken out of users' reach: a link or junction is removed
//   (never what it points to), a folder is renamed aside, the records of
//   live processes in it are copied into the new folder as the
//   administrator's, and the rest is removed with it.
//
// A copy an administrator installed elsewhere (outside Program Files, where
// AppLocker's default rules run nothing) keeps #924's versions\running:
// users may add records there, beside an administrator's keeper file.
//
// Wingman 6.4 (a copy the boot guard falls back to, or a 6.4 launcher that
// an older install keeps) looks only in versions\running. With a file there:
// it cannot make the folder (EEXIST), so it records nothing; it reads no
// records (ENOTDIR), so an update 6.4 runs keeps only the channels' releases
// and the one it was asked to keep (--keep, its own); and its elevated
// update, which gives every user write access to versions\running, stops
// at the same EEXIST before it changes any permissions. 27.1's boot guard
// records a release it falls back to in the new folder itself.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { insideFolder, machineFolder, programFilesFolder } from "./system-task.js";
import { ensureUpdateInbox } from "./update-inbox.js";
import { isPlainDirectory, RUNNING_POINTER_FORMAT, runningDir, validCommit, versionsDir } from "./versions.js";
import { windowsSystemTool } from "../windows-system.js";

// A folder of records renamed aside, until it is removed.
export const OLD_RUNNING_PREFIX = ".running-old-";
const RECORD = /^(\d{1,10})\.json$/;
// BUILTIN\Users and CREATOR OWNER, by SID so it works in any language.
const USERS_SID = "*S-1-5-32-545", CREATOR_OWNER_SID = "*S-1-3-0";
// The file that keeps a folder of records from ever being empty: .keep-<uuid>.
// site/public/install.ps1 (Protect-RunningFolder) makes the same.
export const KEEPER_PREFIX = ".keep-";
const KEEPER_TEXT = "Wingman keeps this file here so that this folder is never empty: Windows lets whoever may add files to an empty folder turn it into a link to another folder.\r\n";

// The pointer's text for shared ({ folder, id }, or null: no records).
export function runningPointerText(shared) {
  return `${JSON.stringify({ format: RUNNING_POINTER_FORMAT, folder: shared?.folder ?? null, id: shared?.id ?? null })}\n`;
}

// Removes a link or junction at path, never what it points to.
function removeLink(path) {
  try { unlinkSync(path); } catch { rmdirSync(path); }
}

// Whether path is a link or junction: lstat says so, or it has a link's target.
function isLink(path, stats) {
  if (stats.isSymbolicLink()) return true;
  try { readlinkSync(path); return true; } catch { return false; }
}

// Removes path and everything in it, one entry at a time, never going
// through a link or junction: each is removed itself. Not rmSync: the
// desktop runtime's Node (24) removes what a junction inside the tree points
// to, and users could put one in a folder of records before #924.
function removeTreeNoFollow(path) {
  let stats;
  try { stats = lstatSync(path); } catch { return; }
  if (isLink(path, stats)) return removeLink(path);
  if (stats.isDirectory()) {
    for (const name of readdirSync(path)) removeTreeNoFollow(join(path, name));
    rmdirSync(path);
    return;
  }
  try { unlinkSync(path); }
  catch (error) {
    if (error.code !== "EPERM") throw error;
    chmodSync(path, 0o666);
    unlinkSync(path);
  }
}

// Earlier runs' folders renamed aside and not yet removed.
function removeOldFolders(root) {
  let names = [];
  try { names = readdirSync(versionsDir(root)); } catch { return; }
  for (const name of names.filter((entry) => entry.startsWith(OLD_RUNNING_PREFIX))) {
    try { removeTreeNoFollow(join(versionsDir(root), name)); } catch { /* in use: next time */ }
  }
}

// Copies the records of live processes in folder (renamed aside) into the
// shared folder, as this process's (the administrator's) files. A name
// already there is left as it is. Returns how many were copied.
function copyLiveRecords(folder, shared, root, isAlive) {
  if (!shared) return 0;
  let copied = 0;
  for (const name of readdirSync(folder)) {
    const pid = RECORD.exec(name)?.[1];
    if (!pid) continue;
    let record = null;
    try {
      if (!lstatSync(join(folder, name)).isFile()) continue;
      record = JSON.parse(readFileSync(join(folder, name), "utf8"));
    } catch { continue; }
    if (record?.pid !== Number(pid) || !validCommit(record.commit) || !isAlive(record.pid)) continue;
    try {
      writeFileSync(join(shared.folder, name), JSON.stringify({ pid: record.pid, commit: record.commit, install: resolve(root) }), { flag: "wx" });
      copied++;
    } catch { /* one there already */ }
  }
  return copied;
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
};

// Puts the running pointer for shared at versions\running (see the top of
// this file). Run as an administrator. Returns { status: "ready" |
// "replaced", copied }: replaced when something else was there.
export function lockRunningFolder(root, shared, { isAlive = alive } = {}) {
  const path = runningDir(root);
  const text = runningPointerText(shared);
  removeOldFolders(root);
  let copied = 0, replaced = false;
  for (let attempt = 1; ; attempt++) {
    let stats = null;
    try { stats = lstatSync(path); } catch (error) { if (error.code !== "ENOENT") throw error; }
    if (stats?.isFile() && !stats.isSymbolicLink()) {
      let current = null;
      try { current = readFileSync(path, "utf8"); } catch { /* written again below */ }
      if (current === text) return { status: replaced ? "replaced" : "ready", copied };
    } else if (stats) {
      replaced = true;
      if (isLink(path, stats)) removeLink(path);
      else {
        const aside = join(versionsDir(root), `${OLD_RUNNING_PREFIX}${randomUUID()}`);
        renameSync(path, aside);
        try { copied += copyLiveRecords(aside, shared, root, isAlive); } catch { /* the records are only kept on disk */ }
        try { removeTreeNoFollow(aside); } catch { /* removed by the next run */ }
      }
    }
    const temporary = join(versionsDir(root), `.running-${process.pid}-${randomUUID()}.tmp`);
    writeFileSync(temporary, text, { flag: "wx" });
    try { renameSync(temporary, path); return { status: replaced ? "replaced" : "ready", copied }; }
    catch (error) {
      try { unlinkSync(temporary); } catch { /* gone */ }
      if (attempt >= 3) throw error;
    }
  }
}

// --- Outside Program Files (#924) -------------------------------------------

// versions/running as a folder of its own: a link or junction there is
// removed (never what it points to) and a missing folder made. Throws when
// it is anything else.
function plainRunningFolder(folder) {
  let stats = null;
  try { stats = lstatSync(folder); } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (stats && isLink(folder, stats)) { removeLink(folder); stats = null; }
  if (!stats) mkdirSync(folder, { recursive: true });
  if (!isPlainDirectory(folder)) throw new Error(`${folder} is not a folder.`);
}

// A new keeper file under a name nobody can guess, then every other one
// removed: an earlier update's, or one a user made while every user could
// change the folder (and so could remove it again).
function renewKeeper(folder) {
  const name = `${KEEPER_PREFIX}${randomUUID()}`;
  writeFileSync(join(folder, name), KEEPER_TEXT, { flag: "wx" });
  for (const other of readdirSync(folder)) {
    if (!other.startsWith(KEEPER_PREFIX) || other === name) continue;
    try { unlinkSync(join(folder, other)); } catch { /* a folder, or in use: next time */ }
  }
}

// For a copy outside Program Files: the update (run as an administrator)
// lets every user add files to versions/running and change the ones they
// added, and nothing more. Whoever may add files to an empty folder may
// turn it into a junction to any other, which an update would then read
// and remove records in (#924): so the folder always holds a file of the
// administrator's, which users cannot remove, and a link found there is
// removed first. Releases before #924 let every user change the whole
// folder; that grant is removed. icacls changes the folder itself (/L),
// never what a link there would point to.
export function letUsersRecordRunning(root, { platform = process.platform, run = spawnSync } = {}) {
  if (platform !== "win32") return false;
  const folder = runningDir(root);
  try {
    plainRunningFolder(folder);
    renewKeeper(folder);
  } catch { return false; }
  const result = run(windowsSystemTool("icacls.exe"), [folder, "/remove:g", USERS_SID, "/grant", `${USERS_SID}:(RX,WD)`, `${CREATOR_OWNER_SID}:(OI)(IO)M`, "/L", "/Q"],
    { windowsHide: true, stdio: "ignore" });
  return result.status === 0;
}

// --- Both --------------------------------------------------------------------

// Whether root is in Program Files or Program Files (x86), where
// AppLocker's default rules let anything run.
export function underProgramFiles(root, folders = null) {
  const programFiles = programFilesFolder(folders);
  return insideFolder(root, programFiles) || insideFolder(root, `${programFiles} (x86)`);
}

// Run as an administrator or SYSTEM (the elevated update, the update task,
// `update-task on`). Under Program Files: the records' folder in
// ProgramData (for a copy in Program Files\Wingman) and the running
// pointer. Elsewhere on Windows: #924's versions\running. Never throws.
// Returns { status: "skipped" | "ready" | "replaced" | "in-install" |
// "failed", folder, reason }. folders: stand-ins for Program Files and
// ProgramData (tests).
export function moveRunningRecords({ root, folders = null, run = spawnSync, platform = process.platform, isAlive } = {}) {
  if (platform !== "win32") return { status: "skipped", folder: null, reason: null };
  if (!underProgramFiles(root, folders)) {
    return letUsersRecordRunning(root, { platform, run }) ? { status: "in-install", folder: runningDir(root), reason: null } : { status: "skipped", folder: null, reason: null };
  }
  let shared = null, reason = null;
  if (insideFolder(root, machineFolder(folders))) {
    const made = ensureUpdateInbox({ root, folders, run, platform });
    shared = made.running ?? null;
    reason = made.reason;
  }
  try {
    const { status } = lockRunningFolder(root, shared, isAlive ? { isAlive } : {});
    return { status, folder: shared?.folder ?? null, reason };
  } catch (error) {
    return { status: "failed", folder: null, reason: `Wingman could not protect ${runningDir(root)}: ${error.message}` };
  }
}
