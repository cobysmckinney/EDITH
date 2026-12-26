import {
  closeSync, constants, copyFileSync, fstatSync, fsyncSync, futimesSync, linkSync, lstatSync,
  mkdtempSync, openSync, readSync, renameSync, rmdirSync, unlinkSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { readFileRevision, writeAll } from "./file-writes.js";
import { shellEnvironment } from "./shell-environment.js";
import { powerShellChildEnv, powerShellHost } from "./windows-system.js";

const stat = path => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const sameFile = (current, expected) => current?.isFile() && expected?.isFile() && expected.ino !== 0n &&
  current.dev === expected.dev && current.ino === expected.ino && current.birthtimeNs === expected.birthtimeNs;

// Windows can rename a whole folder over a file. When we captured one,
// or the volume cannot link a captured file back, use the non-overwriting
// .NET move. Node's rename would replace another save at the old name.
// Only this exceptional recovery starts PowerShell. Paths are data.
function restoreWindowsEntry(held, source) {
  const current = stat(held);
  if (stat(source) || !(current?.isDirectory() || current?.isFile())) return false;
  const host = powerShellHost();
  const move = current.isDirectory() ? "[IO.Directory]::Move" : "[IO.File]::Move";
  const command = `try { ${move}($env:ORION_HELD, $env:ORION_ORIGINAL) } catch { exit 1 }`;
  const env = powerShellChildEnv(host, shellEnvironment({ ORION_HELD: held, ORION_ORIGINAL: source }));
  const result = spawnSync(host.path, ["-NoProfile", "-NonInteractive", "-Command", command],
    { env, windowsHide: true, stdio: "ignore", timeout: 15_000 });
  return result.status === 0 && !stat(held);
}

function restoreCapturedEntry(held, source) {
  try { linkSync(held, source); }
  catch {
    return process.platform === "win32" && restoreWindowsEntry(held, source);
  }
  unlinkSync(held);
  return true;
}

// A hard link follows even an in-place edit through an open handle.
// A separate copy cannot. Compare the two after removing the private
// name, while the handle still lets us recover a save made during unlink.
function moveIntact(fd, file, destination, published) {
  if (!sameFile(stat(destination), published)) return false;
  if (sameFile(file, published)) return true;
  const current = fstatSync(fd, { bigint: true });
  if (current.size !== published.size) return false;
  const size = Number(current.size);
  const copy = withMoveFile(destination, published, false, target => readFileRevision(target, size));
  if (readFileRevision(fd, size) !== copy) return false;
  const final = stat(destination);
  return unchanged(final, published) && final.ctimeNs === published.ctimeNs && unchanged(fstatSync(fd, { bigint: true }), current);
}

// Copy from offset zero even after reading the file to compare it.
function recoverBytes(fd, path) {
  const out = openSync(path, "wx", 0o600);
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const size = fstatSync(fd).size;
    let remaining = size;
    while (remaining > 0) {
      const n = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), size - remaining);
      if (!n) throw new Error("Could not read the original file.");
      remaining -= writeAll(out, buffer, n);
    }
    fsyncSync(out);
  } finally { closeSync(out); }
}

function dropCapturedFile(held, destination, check) {
  const file = stat(held);
  if (!file?.isFile()) throw new Error("The source changed during the move.");
  const fd = openSync(held, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameFile(fstatSync(fd, { bigint: true }), file)) throw new Error("The source changed during the move.");
    const published = stat(destination);
    check(held);
    unlinkSync(held);
    try { if (moveIntact(fd, file, destination, published)) return; } catch { /* Recover below. */ }
    const recovered = join(dirname(held), "recovered");
    try { recoverBytes(fd, recovered); }
    catch (error) {
      throw new Error(`A file changed and recovery failed. A partial copy may remain at ${recovered}. ${error.message}`);
    }
    return recovered;
  } finally { closeSync(fd); }
}

// A check followed by unlink(source) can delete an editor's new save.
// Capture that directory entry first. Only unlink a verified file inside
// our own folder, never either public name, even when rolling back.
export function retireMoveSource(source, destination, check) {
  const folder = mkdtempSync(join(dirname(source), ".move-"));
  const held = join(folder, "original");
  try {
    check(source);
    // On POSIX a directory cannot be renamed over a file. Windows can
    // take it, so check the captured entry on every platform.
    closeSync(openSync(held, "wx"));
    const placeholder = stat(held);
    try { renameSync(source, held); }
    catch (error) {
      // A remote filesystem can report a failure after the rename took effect.
      if (!sameFile(stat(held), placeholder)) throw new Error(`${error.message} Check the file at ${held}.`);
      unlinkSync(held);
      throw error;
    }
    let recovery = held;
    try {
      const recovered = dropCapturedFile(held, destination, check);
      if (!recovered) return;
      recovery = recovered;
      throw new Error("A file changed as the move finished. Orion recovered the source file's contents.");
    } catch (error) {
      // Put a captured replacement back only if the name is still free.
      // A second save or a volume without links can prevent recovery.
      let restored = false;
      try { restored = !stat(recovery) || restoreCapturedEntry(recovery, source); } catch { /* Give the recovery path. */ }
      if (restored) throw error;
      throw new Error(`${error.message} Check the file or folder at ${recovery}.`);
    }
  } finally {
    try { rmdirSync(folder); } catch { /* Never remove a nonempty recovery folder. */ }
  }
}

export function finishLinkedMove(source, destination, entry) {
  try {
    retireMoveSource(source, destination, path => {
      if (!sameFile(stat(path), entry) || !sameFile(stat(destination), entry)) {
        throw new Error("A file changed during the move.");
      }
    });
  } catch (error) {
    throw new Error(`Could not finish moving the file. Check both locations before retrying. ${error.message}`);
  }
}

function unchanged(current, expected) {
  return sameFile(current, expected) && current.size === expected.size && current.mtimeNs === expected.mtimeNs &&
    current.mode === expected.mode && current.uid === expected.uid && current.gid === expected.gid;
}

function withMoveFile(path, expected, write, action) {
  const flags = write && process.platform === "win32" ? constants.O_RDWR : constants.O_RDONLY;
  const fd = openSync(path, flags | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!unchanged(opened, expected) || opened.ctimeNs !== expected.ctimeNs) throw new Error("A file changed during the copy.");
    return action(fd);
  } finally { closeSync(fd); }
}

// Native copy preserves platform metadata, but returns no descriptor.
// Check the bytes in case a replacement arrived before the first stat.
// Only the verified open copy may have its dates set.
function verifyCopy(source, destination, entry) {
  const copy = stat(destination);
  if (!copy?.isFile() || copy.nlink !== 1n || copy.size !== entry.size) throw new Error("The destination changed.");
  const size = Number(entry.size);
  const revision = withMoveFile(source, entry, false, fd => readFileRevision(fd, size));
  return withMoveFile(destination, copy, true, fd => {
    if (readFileRevision(fd, size) !== revision || fstatSync(fd, { bigint: true }).ctimeNs !== copy.ctimeNs) {
      throw new Error("The copy differs from the source.");
    }
    futimesSync(fd, entry.atime, entry.mtime);
    return fstatSync(fd, { bigint: true });
  });
}

export function moveFileByCopy(source, destination, entry, crossVolume) {
  const checkSource = path => {
    const current = stat(path);
    // Renaming to our private folder can itself change ctime.
    if (!unchanged(current, entry) || (path === source && current.ctimeNs !== entry.ctimeNs)) {
      throw new Error("The source changed during the copy. The source was not removed.");
    }
  };
  checkSource(source);
  copyFileSync(source, destination, constants.COPYFILE_EXCL);
  try {
    checkSource(source);
    const copy = verifyCopy(source, destination, entry);
    retireMoveSource(source, destination, path => {
      checkSource(path);
      const current = stat(destination);
      if (!unchanged(current, copy) || current.ctimeNs !== copy.ctimeNs) throw new Error("The destination changed.");
    });
  } catch (error) {
    throw new Error(`Copied to ${destination} but could not finish removing the source. Check both locations. ${error.message}`);
  }
  const note = crossVolume ? "Moved across volumes by copying and then deleting the source."
    : "Hard links unavailable. Moved by copying and then deleting the source.";
  return { source, destination, action: "moved", note };
}
