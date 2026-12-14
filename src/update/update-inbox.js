// The update inbox (#739): where the desktop leaves what an update needs for
// the update task (src/update/system-task.js). The task runs as SYSTEM, which
// may not get through the network's proxy the way the signed-in user does,
// so the desktop downloads for it.
//
//   %ProgramData%\Wingman\inbox\
//     blob-<sha256>-<id>             a file the signed manifest lists by that SHA-256
//     envelope-<channel>-<id>.json   a channel's signed release envelope (format 3)
//     .keep-<id>                     keeps the folder from ever being empty
//   %ProgramData%\Wingman\running\  the running-copy records of a copy under
//                                    Program Files (src/update/running-folder.js, #953)
//
// Who may do what:
// - An administrator or SYSTEM makes it (ensureUpdateInbox): first in
//   Program Files\Wingman, where users may only read, with its permissions
//   set there, then moved into ProgramData whole. No user ever had a moment
//   in which to open, change or redirect it. The install folder records the
//   folders' file IDs (versions/update-inbox.json); the task and later
//   registrations use only that very folder. Anything else at that path
//   (another program's, or a user's who made it first) is moved aside, never
//   opened, changed or removed.
// - Wingman\: SYSTEM and Administrators in full control, Users read only.
//   inbox\ and running\: Users may list them and add files, and change or remove only the
//   files they added (CREATOR OWNER). They cannot add folders, so nothing in
//   it is a junction, and the administrator's keeper file keeps the folder
//   itself from becoming one (Windows lets whoever may add files to an empty
//   folder turn it into a link, #924).
// - The desktop (the user) writes each file under a temporary name, checks it
//   against the signed manifest, then names it. It keeps the inbox under
//   INBOX_CAP_BYTES and removes what it added once the task has run.
// - The task (SYSTEM) only reads a file there when the inbox is the recorded
//   one and the file is a plain file with one link, of the size the signed
//   manifest gives, and the file it opened is the one it looked at (same file
//   ID). It copies it to where the update would have downloaded it, in the
//   install folder, which only administrators can change, and the update
//   checks it there against the signed manifest as it checks any download.
//   Nothing in the inbox is ever run. After a successful update the task
//   empties the inbox: the recorded folder can hold only files, and removing
//   a link removes the link, never what it points to.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { removeTreeSync } from "../core/remove-tree.js";
import { join, win32 } from "node:path";
import { windowsSystemTool } from "../windows-system.js";
import { versionsDir } from "./versions.js";
import { inboxFolders, machineFolder, programDataFolder } from "./system-task.js";
import { readEnvelope, MAX_ENVELOPE_BYTES } from "./release-envelope.js";
import { downloadRelease } from "./updater.js";

export { inboxFolders, programDataFolder };

// Most an inbox may hold: a release's source and dependencies archives, with room to spare.
export const INBOX_CAP_BYTES = 2_000_000_000;
const INBOX_RECORD_FILE = "update-inbox.json";
const KEEPER_PREFIX = ".keep-";
const KEEPER_TEXT = "Wingman keeps this file here so that this folder is never empty: Windows lets whoever may add files to an empty folder turn it into a link to another folder.\r\n";
// The most candidates read for one file; anything past them is ignored.
const MAX_CANDIDATES = 8;
const COPY_CHUNK = 8 << 20;
const SHA256 = /^[0-9a-f]{64}$/;
const BLOB = /^blob-([0-9a-f]{64})-[0-9a-f-]{8,40}$/;
const ENVELOPE = /^envelope-(stable|beta)-[0-9a-f-]{8,40}\.json$/;
// SYSTEM, Administrators, Users, CREATOR OWNER: by SID, so in any language.
const SYSTEM = "*S-1-5-18", ADMINISTRATORS = "*S-1-5-32-544", USERS = "*S-1-5-32-545", CREATOR_OWNER = "*S-1-3-0";

export const inboxRecordPath = (root) => join(versionsDir(root), INBOX_RECORD_FILE);

// "<volume>:<file id>" of a folder that is itself a folder (not a link or
// junction), else null.
function folderId(path) {
  try {
    const stats = lstatSync(path, { bigint: true });
    return stats.isDirectory() && !stats.isSymbolicLink() ? `${stats.dev}:${stats.ino}` : null;
  } catch { return null; }
}

function readRecord(root) {
  try {
    const record = JSON.parse(readFileSync(inboxRecordPath(root), "utf8"));
    return record && typeof record.parent === "string" && typeof record.inbox === "string" ? record : null;
  } catch { return null; }
}

// The inbox when it is the one this install made (its folders have the
// recorded file IDs), else null. Nothing else at that path is ever used.
// folders: stand-ins for Program Files and ProgramData (tests).
export function verifiedInbox(root, folders = null) {
  const record = readRecord(root);
  const { parent, inbox } = inboxFolders(folders);
  if (!record || folderId(parent) !== record.parent || folderId(inbox) !== record.inbox) return null;
  return inbox;
}

// The running-copy records' folder (src/update/running-folder.js) when it
// is the one this install made, in the recorded inbox's parent: { folder,
// id }, else null.
export function verifiedRunningFolder(root, folders = null) {
  const record = readRecord(root);
  const { parent, running } = inboxFolders(folders);
  if (!record || typeof record.running !== "string" || folderId(parent) !== record.parent || folderId(running) !== record.running) return null;
  return { folder: running, id: record.running };
}

// icacls.exe from System32 on path itself (/L: never through a link).
function icacls(path, args, { run }) {
  const result = run(windowsSystemTool("icacls.exe"), [path, ...args, "/L", "/Q"], { windowsHide: true, timeout: 60_000 });
  if (result.error || result.status !== 0) throw new Error(`Could not set who may change ${path}.`);
}

const protect = (path, grants, context) => icacls(path, ["/inheritance:r", "/grant:r", ...grants], context);

// Moves whatever is at path out of the way (a rename never follows a link).
function moveAside(path) {
  try { lstatSync(path); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  renameSync(path, `${path}.replaced-${randomUUID()}`);
}

// Puts the folder built at source at target, moving aside whatever another
// program (or a user, who may make folders in ProgramData) put there,
// even again in between, a few times.
function moveIntoPlace(source, target) {
  for (let attempt = 1; ; attempt++) {
    moveAside(target);
    try { renameSync(source, target); return; }
    catch (error) { if (attempt >= 3 || !["EEXIST", "EPERM", "ENOTEMPTY"].includes(error.code)) throw error; }
  }
}

// A folder users may add files to and change only the files they added:
// inbox\ and running\. Users cannot add folders, so nothing in it is a
// junction, and the administrator's keeper file keeps the folder itself
// from becoming one.
function makeDropFolder(path, context) {
  mkdirSync(path);
  protect(path, [`${SYSTEM}:(OI)(CI)F`, `${ADMINISTRATORS}:(OI)(CI)F`, `${USERS}:(RX,WD)`, `${CREATOR_OWNER}:(OI)(IO)M`], context);
  writeFileSync(win32.join(path, `${KEEPER_PREFIX}${randomUUID()}`), KEEPER_TEXT, { flag: "wx" });
}

// Writes the install's record of the folders it made, whole.
function writeRecord(root, record) {
  const temporary = `${inboxRecordPath(root)}.${process.pid}.tmp`;
  try {
    mkdirSync(versionsDir(root), { recursive: true });
    writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`);
    renameSync(temporary, inboxRecordPath(root));
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

// Adds running\ to the recorded parent, which only administrators can
// change: built beside it under a name of its own, then renamed into place.
function addRunningFolder(root, record, { parent, running }, context) {
  const building = win32.join(parent, `.running-new-${randomUUID()}`);
  try {
    makeDropFolder(building, context);
    icacls(building, ["/setowner", ADMINISTRATORS, "/T"], context);
    moveIntoPlace(building, running);
  } catch (error) {
    try { removeTreeSync(building); } catch { /* left in the parent */ }
    throw error;
  }
  const id = folderId(running);
  if (!id) throw new Error(`${running} changed while Wingman made it.`);
  writeRecord(root, { ...record, running: id });
  return { folder: running, id };
}

// Makes the inbox and the running-copy records' folder, unless the recorded
// ones are there. Run as an administrator or SYSTEM (the update task's
// registration, the elevated update, and the task itself when the inbox
// went missing). root: the install folder. Returns { status: "ready" |
// "created" | "unavailable", inbox, running: { folder, id } | null, reason }.
export function ensureUpdateInbox({ root, folders = null, run = spawnSync, platform = process.platform } = {}) {
  const paths = inboxFolders(folders);
  const { parent, inbox, running } = paths;
  const context = { run };
  if (platform !== "win32") return { status: "unavailable", inbox: null, running: null, reason: "The update inbox is only for Windows." };
  if (verifiedInbox(root, folders)) {
    let made = verifiedRunningFolder(root, folders);
    if (!made) {
      try { made = addRunningFolder(root, readRecord(root), paths, context); }
      catch (error) { return { status: "ready", inbox, running: null, reason: `Wingman could not make ${running}: ${error.message}` }; }
    }
    return { status: "ready", inbox, running: made, reason: null };
  }
  // Built where only administrators can change anything, then moved whole.
  const building = win32.join(machineFolder(folders), `.inbox-new-${randomUUID()}`);
  try {
    mkdirSync(building);
    makeDropFolder(win32.join(building, "inbox"), context);
    makeDropFolder(win32.join(building, "running"), context);
    protect(building, [`${SYSTEM}:(OI)(CI)F`, `${ADMINISTRATORS}:(OI)(CI)F`, `${USERS}:(OI)(CI)RX`], context);
    // Owned by Administrators, whoever made it: the uninstaller removes
    // only an inbox that they own.
    icacls(building, ["/setowner", ADMINISTRATORS, "/T"], context);
    mkdirSync(programDataFolder(folders), { recursive: true });
    moveIntoPlace(building, parent);
  } catch (error) {
    try { removeTreeSync(building); } catch { /* left in Program Files\Wingman */ }
    return { status: "unavailable", inbox: null, running: null, reason: `Wingman could not make its update inbox in ${parent}: ${error.message}` };
  }
  const record = { format: 1, parent: folderId(parent), inbox: folderId(inbox), running: folderId(running) };
  if (!record.parent || !record.inbox || !record.running) return { status: "unavailable", inbox: null, running: null, reason: `${parent} changed while Wingman made it.` };
  try { writeRecord(root, record); }
  catch (error) { return { status: "unavailable", inbox: null, running: null, reason: `Wingman could not record its update inbox: ${error.message}` }; }
  return { status: "created", inbox, running: { folder: running, id: record.running }, reason: null };
}

// --- The task's side (SYSTEM) -----------------------------------------------

// Names in the inbox that match pattern, at most MAX_CANDIDATES, newest
// first. Listing a folder follows nothing.
function candidates(inbox, test) {
  let names = [];
  try { names = readdirSync(inbox); } catch { return []; }
  const found = [];
  for (const name of names.filter(test)) {
    try { found.push({ name, time: lstatSync(join(inbox, name)).mtimeMs }); } catch { /* gone */ }
  }
  return found.sort((a, b) => b.time - a.time).slice(0, MAX_CANDIDATES).map(({ name }) => name);
}

// Opens path for reading when it is a plain file with one link and, when
// given, that size, and the file opened is the one looked at. Returns the
// descriptor or null.
function openPlainFile(path, size = null) {
  let seen;
  try { seen = lstatSync(path, { bigint: true }); } catch { return null; }
  if (!seen.isFile() || seen.isSymbolicLink() || seen.nlink !== 1n || (size !== null && seen.size !== BigInt(size))) return null;
  let descriptor;
  try { descriptor = openSync(path, "r"); } catch { return null; }
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (opened.isFile() && opened.nlink === 1n && opened.dev === seen.dev && opened.ino === seen.ino && opened.size === seen.size) return descriptor;
  } catch { /* closed below */ }
  closeSync(descriptor);
  return null;
}

// Copies the open file to destination, at most size bytes, and returns
// its { size, sha256 }.
function copyOpenFile(descriptor, destination, size) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(COPY_CHUNK);
  const output = openSync(destination, "w", 0o600);
  let copied = 0;
  try {
    for (let read; copied <= size && (read = readSync(descriptor, buffer, 0, buffer.length, null)) > 0;) {
      const chunk = buffer.subarray(0, read);
      hash.update(chunk);
      for (let offset = 0; offset < chunk.length;) offset += writeSync(output, chunk, offset);
      copied += read;
    }
  } finally { closeSync(output); }
  return { size: copied, sha256: hash.digest("hex") };
}

// Copies a file the inbox holds for this SHA-256 and size to destination.
// Returns true when one matched; destination is then that file, and the
// update checks it again. False (destination removed) otherwise.
export function copyInboxBlob(inbox, { sha256, size, destination }) {
  if (!SHA256.test(sha256 ?? "") || !Number.isSafeInteger(size) || size < 0) return false;
  for (const name of candidates(inbox, (entry) => BLOB.exec(entry)?.[1] === sha256)) {
    const descriptor = openPlainFile(join(inbox, name), size);
    if (descriptor === null) continue;
    let copied;
    try { copied = copyOpenFile(descriptor, destination, size); } catch { copied = null; } finally { closeSync(descriptor); }
    if (copied?.size === size && copied.sha256 === sha256) return true;
    rmSync(destination, { force: true });
  }
  return false;
}

// The bytes of the newest envelope for channel in the inbox whose
// signature verifies (readEnvelope), or null.
export function inboxEnvelope(inbox, channel, { publicKeys } = {}) {
  let best = null;
  for (const name of candidates(inbox, (entry) => ENVELOPE.exec(entry)?.[1] === channel)) {
    const descriptor = openPlainFile(join(inbox, name));
    if (descriptor === null) continue;
    let bytes;
    try {
      const size = Number(fstatSync(descriptor).size);
      if (size > MAX_ENVELOPE_BYTES) continue;
      bytes = Buffer.alloc(size);
      for (let offset = 0; offset < size;) {
        const read = readSync(descriptor, bytes, offset, size - offset, offset);
        if (!read) break;
        offset += read;
      }
    } catch { continue; } finally { closeSync(descriptor); }
    let release;
    try { release = readEnvelope(bytes, channel, publicKeys ? { publicKeys } : {}); } catch { continue; }
    if (!best || Date.parse(release.releasedAt) > Date.parse(best.release.releasedAt)) best = { bytes, release };
  }
  return best?.bytes ?? null;
}

// The channel a release envelope's address names, for the inbox, or null.
export function envelopeChannel(url) {
  return /\/releases\/(stable|beta)\.json$/.exec(String(url))?.[1] ?? null;
}

// downloads ({ download, downloadFile }, src/update/install-release.js)
// with the inbox in front: a file the signed manifest names by its SHA-256
// is copied from the inbox when it holds it, else downloaded; a release
// envelope is downloaded, and taken from the inbox only when the network
// does not answer (one quick try when the inbox has one).
export function inboxDownloads(downloads, inbox, { publicKeys } = {}) {
  return {
    ...downloads,
    download: async (url, options = {}) => {
      const channel = envelopeChannel(url);
      const waiting = channel ? inboxEnvelope(inbox, channel, { publicKeys }) : null;
      try { return await downloads.download(url, waiting ? { ...options, attempts: 1, timeoutMs: 15_000 } : options); }
      catch (error) {
        if (error.notFound || !waiting) throw error;
        return waiting;
      }
    },
    downloadFile: async (url, path, options = {}) => {
      if (options.sha256 && copyInboxBlob(inbox, { sha256: options.sha256, size: options.maxBytes, destination: path })) {
        options.onProgress?.({ received: options.maxBytes });
        return;
      }
      return downloads.downloadFile(url, path, options);
    },
  };
}

// The files in the inbox, without the keeper: [{ name, size, time }].
function inboxEntries(inbox) {
  let names = [];
  try { names = readdirSync(inbox); } catch { return []; }
  const entries = [];
  for (const name of names) {
    if (name.startsWith(KEEPER_PREFIX)) continue;
    try {
      const stats = lstatSync(join(inbox, name));
      if (!stats.isDirectory()) entries.push({ name, size: stats.size, time: stats.mtimeMs });
    } catch { /* gone */ }
  }
  return entries;
}

export const inboxSize = (inbox) => inboxEntries(inbox).reduce((sum, entry) => sum + entry.size, 0);

// The task, after its run: removes what was there before it started
// (after a successful update: all of it), then the oldest files while the
// inbox is over its cap. Only on the recorded inbox (verifiedInbox), which
// holds nothing but files; removing a link removes only the link.
export function cleanInbox(inbox, { before = null, cap = INBOX_CAP_BYTES } = {}) {
  const remove = (name) => { try { unlinkSync(join(inbox, name)); return true; } catch { return false; } };
  let entries = inboxEntries(inbox);
  if (before !== null) entries = entries.filter((entry) => !(entry.time < before && remove(entry.name)));
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  for (const entry of entries.sort((a, b) => a.time - b.time)) {
    if (total <= cap) break;
    if (remove(entry.name)) total -= entry.size;
  }
}

// --- The desktop's side (the signed-in user) --------------------------------

// The inbox when it is a folder (not a link), else null. The desktop only
// writes its own files there; the task decides what it trusts.
export function inboxForDesktop(folders = null) {
  const { inbox } = inboxFolders(folders);
  return folderId(inbox) ? inbox : null;
}

const newId = () => randomUUID();

// Removes this user's own files from the inbox (others' cannot be removed),
// all of them or only those named.
export function removeOwnInboxFiles(inbox, names = null) {
  for (const name of names ?? inboxEntries(inbox).map((entry) => entry.name)) {
    try { unlinkSync(join(inbox, name)); } catch { /* another user's, or gone */ }
  }
}

// Downloads file ({ url, size, sha256 }, from the signed manifest) into the
// inbox, checked against its size and SHA-256 (downloadRelease) before it
// gets its name. Returns that name. Throws when the inbox would go over its
// cap. options: downloadRelease's (retrieve, downloadFile, signal, onProgress).
export async function putInboxBlob(inbox, file, { cap = INBOX_CAP_BYTES, ...options } = {}) {
  if (!SHA256.test(file.sha256 ?? "") || !Number.isSafeInteger(file.size)) throw new Error("The release names a file without a valid size and SHA-256.");
  if (inboxSize(inbox) + file.size > cap) throw new Error("The update inbox is full, so this update is downloaded by the update task itself.");
  const name = `blob-${file.sha256}-${newId()}`;
  await downloadRelease({ url: file.url, file: file.file, size: file.size, sha256: file.sha256 }, join(inbox, name), options);
  return name;
}

// Leaves a channel's release envelope (the bytes the check read and
// verified) in the inbox. Returns its name.
export function putInboxEnvelope(inbox, channel, bytes) {
  if (!["stable", "beta"].includes(channel) || bytes.length > MAX_ENVELOPE_BYTES) throw new Error("Not a release envelope.");
  const name = `envelope-${channel}-${newId()}.json`;
  writeFileSync(join(inbox, name), bytes, { flag: "wx" });
  return name;
}
