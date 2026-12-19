import fs, { chmodSync, rmdirSync, unlinkSync } from "node:fs";
import { chmod, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";

// Inspect entries on disk. Electron's virtual filesystem can open .asar
// files as folders, or throw before cleanup if an archive is incomplete.
const disk = process.getBuiltinModule?.("original-fs") ?? fs;
const { lstatSync, readdirSync, readlinkSync } = disk;
const { lstat, readdir, readlink } = disk.promises;

// Removes a folder (or file) and everything in it, one entry at a time,
// never going through a link or junction: each link is removed itself and
// what it points to is left alone. A path already gone is fine.
//
// Every recursive removal in Orion goes through here
// (test/remove-tree.test.js checks), never a recursive rmSync or
// rm: the desktop runtime's Node (Electron 44, Node 24.21) follows a
// junction inside the tree and deletes what it points to (#967), so a
// junction planted in a folder a user can write to would make an
// administrator's or SYSTEM's cleanup delete files the user cannot. That
// Node also refuses a read-only file (EPERM): its read-only bit is cleared,
// unless the file has other names (hard links), whose bit it would change.
//
// options: maxRetries and retryDelay as rmSync takes them. A busy file
// (EBUSY, EPERM, ENOTEMPTY while Windows finishes a deletion, ...) is tried
// again after retryDelay, then twice that, and so on.
export function removeTreeSync(path, { maxRetries = 0, retryDelay = 100 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return removeEntrySync(path); }
    catch (error) {
      if (attempt > maxRetries || !RETRIED.has(error?.code)) throw error;
      sleepSync(retryDelay * attempt);
    }
  }
}

// The same, without blocking the process.
export async function removeTree(path, { maxRetries = 0, retryDelay = 100 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return await removeEntry(path); }
    catch (error) {
      if (attempt > maxRetries || !RETRIED.has(error?.code)) throw error;
      await new Promise((done) => setTimeout(done, retryDelay * attempt));
    }
  }
}

// The codes rmSync tries again.
const RETRIED = new Set(["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"]);
const GONE = new Set(["ENOENT", "ENOTDIR"]);

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function removeEntrySync(path) {
  let stats;
  try { stats = lstatSync(path); }
  catch (error) { if (GONE.has(error.code)) return; throw error; }
  if (stats.isSymbolicLink() || (stats.isDirectory() && hasLinkTargetSync(path))) return removeLinkSync(path);
  if (!stats.isDirectory()) return removeFileSync(path, stats);
  for (const name of readdirSync(path)) removeEntrySync(join(path, name));
  ignoreGone(() => rmdirSync(path));
}

async function removeEntry(path) {
  let stats;
  try { stats = await lstat(path); }
  catch (error) { if (GONE.has(error.code)) return; throw error; }
  if (stats.isSymbolicLink() || (stats.isDirectory() && await hasLinkTarget(path))) return removeLink(path);
  if (!stats.isDirectory()) return removeFile(path, stats);
  for (const name of await readdir(path)) await removeEntry(join(path, name));
  await ignoreGoneAsync(() => rmdir(path));
}

// A folder lstat does not call a link but that has a link's target (a
// reparse point Node does not report as one) is treated as a link too.
function hasLinkTargetSync(path) {
  try { readlinkSync(path); return true; } catch { return false; }
}

async function hasLinkTarget(path) {
  try { await readlink(path); return true; } catch { return false; }
}

// A file link goes with unlink, a directory link or junction with rmdir
// where unlink refuses it; neither touches what it points to.
function removeLinkSync(path) {
  try { unlinkSync(path); }
  catch (error) {
    if (GONE.has(error.code)) return;
    try { rmdirSync(path); }
    catch (second) { if (second.code !== "ENOENT") throw error; }
  }
}

async function removeLink(path) {
  try { await unlink(path); }
  catch (error) {
    if (GONE.has(error.code)) return;
    try { await rmdir(path); }
    catch (second) { if (second.code !== "ENOENT") throw error; }
  }
}

function removeFileSync(path, stats) {
  try { unlinkSync(path); }
  catch (error) {
    if (GONE.has(error.code)) return;
    if (!mayClearReadOnly(error, stats)) throw error;
    chmodSync(path, stats.mode | 0o200);
    ignoreGone(() => unlinkSync(path));
  }
}

async function removeFile(path, stats) {
  try { await unlink(path); }
  catch (error) {
    if (GONE.has(error.code)) return;
    if (!mayClearReadOnly(error, stats)) throw error;
    await chmod(path, stats.mode | 0o200);
    await ignoreGoneAsync(() => unlink(path));
  }
}

// Only a read-only file with no other name: clearing the bit on a hard link
// would change it for the file's other names too.
function mayClearReadOnly(error, stats) {
  return ["EPERM", "EACCES"].includes(error.code) && !(stats.mode & 0o200) && stats.nlink <= 1;
}

function ignoreGone(remove) {
  try { remove(); } catch (error) { if (!GONE.has(error.code)) throw error; }
}

async function ignoreGoneAsync(remove) {
  try { await remove(); } catch (error) { if (!GONE.has(error.code)) throw error; }
}
