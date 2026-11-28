// One Wingman process at a time has the browser's profile folder open.
//
// Two can run at once: a window that closed while chats were working keeps
// its process until they finish (src/desktop/background.js), and Wingman can
// be opened again meanwhile. Chromium does not share a profile between
// processes. Checked with Electron 44: the second process to open the folder
// sees none of the cookies stored there (every site looks signed out), and
// what it stores (cookies, site storage) is gone when it exits.
//
// So the process that opens the profile records itself beside the folder
// (<profile>.owner) and refreshes the record while it runs; another process
// is refused meanwhile. A profile cannot be closed again in a running
// Electron process: the claim lasts until its process exits, which removes
// the record. A record left by a process that crashed is replaced: its
// process is gone (src/process-owner.js), or, when its number has since gone
// to another program, the record is no longer refreshed.
import { readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { PROCESS_STARTED_AT, processAlive } from "../process-owner.js";

// How often the owner refreshes its record, and how long a record without a
// refresh still counts (a busy or suspended computer delays refreshes).
export const PROFILE_REFRESH_MS = 15_000;
const PROFILE_SILENT_MS = 90_000;

// For a process with a window, and for one finishing chats without one.
export const PROFILE_HELD_BY_BACKGROUND = "Wingman's browser is still open in another Wingman process, and only one can use its sign-ins at a time. "
  + "Chats that were working when Wingman's window was closed keep the browser until they finish; it is available here after that.";
export const PROFILE_HELD_BY_WINDOW = "Wingman's browser is now open in another Wingman window, and only one Wingman process can use its sign-ins at a time. "
  + "This task continues without the browser.";

export const profileOwnerPath = (profilePath) => `${profilePath}.owner`;

// { pid, startedAt, refreshedAt } of the record, or null when there is none to read.
function readOwner(path) {
  try {
    const owner = JSON.parse(readFileSync(path, "utf8"));
    return Number.isSafeInteger(owner?.pid) ? { pid: owner.pid, startedAt: owner.startedAt, refreshedAt: statSync(path).mtimeMs } : null;
  } catch { return null; }
}

const sameProcess = (owner, pid, startedAt) => owner?.pid === pid && owner.startedAt === startedAt;

// True when this process holds the profile afterwards: it already did, the
// profile was free, or its last owner is gone.
export function claimProfile(profilePath, { pid = process.pid, startedAt = PROCESS_STARTED_AT, alive = processAlive, now = Date.now() } = {}) {
  const path = profileOwnerPath(profilePath);
  for (let attempt = 0; attempt < 2; attempt++) {
    // wx: only one of two processes that try at once creates the record.
    try { writeFileSync(path, JSON.stringify({ pid, startedAt }), { flag: "wx", mode: 0o600 }); return true; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    const owner = readOwner(path);
    if (sameProcess(owner, pid, startedAt)) return true;
    if (owner && alive(owner.pid, owner.startedAt) && now - owner.refreshedAt < PROFILE_SILENT_MS) return false;
    // Left by a process that is gone, or unreadable: take its place.
    rmSync(path, { force: true });
  }
  return false;
}

// The owner's sign of life, every PROFILE_REFRESH_MS while it runs.
export function refreshProfileClaim(profilePath, { pid = process.pid, startedAt = PROCESS_STARTED_AT, now = Date.now() } = {}) {
  const path = profileOwnerPath(profilePath);
  if (!sameProcess(readOwner(path), pid, startedAt)) return false;
  utimesSync(path, now / 1000, now / 1000);
  return true;
}

// Removes this process's record (when it exits); another's is left alone.
export function releaseProfile(profilePath, { pid = process.pid, startedAt = PROCESS_STARTED_AT } = {}) {
  const path = profileOwnerPath(profilePath);
  if (sameProcess(readOwner(path), pid, startedAt)) rmSync(path, { force: true });
}
