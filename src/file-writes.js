import {
  openSync, writeFileSync, closeSync, fsyncSync, fchmodSync, renameSync,
  linkSync, unlinkSync, readFileSync, lstatSync, fstatSync, fchownSync,
} from "node:fs";
import { dirname, basename, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";

export function fileRevision(content) {
  return createHash("sha256").update(content).digest("hex");
}

// A same-directory temp keeps replacement atomic on supported filesystems.
// The revision/inode recheck reduces races but is NOT atomic compare-and-swap
// with external writers. Existing symlinks are resolved by the caller; hardlinks
// are refused because rename would silently split their shared identity.
// POSIX ownership/mode are preserved; arbitrary ACLs, xattrs and Windows
// security descriptors are not guaranteed to survive this replacement strategy.
// Filesystems without hard links (FAT32, exFAT, some network shares) refuse
// linkSync; new files are then created exclusively in place instead. They do
// not agree on the error: POSIX systems report EPERM or ENOTSUP, and Windows
// reports ERROR_INVALID_FUNCTION, which Node passes on as EISDIR. So every
// link failure falls back, except the one that says the file already exists.

// A network drive can fail while flushing the new file. Another program
// can replace it once it closes, so don't remove by name alone.
function discardIncompleteFile(fd, target) {
  let partial;
  try { partial = fstatSync(fd, { bigint: true }); } catch { /* keep an unverified file */ }
  try { closeSync(fd); } catch { /* preserve the original write error */ }
  if (!partial) return;
  try {
    const current = lstatSync(target, { bigint: true });
    if (current.isFile() && current.dev === partial.dev && current.ino === partial.ino &&
        current.birthtimeNs === partial.birthtimeNs && current.size === partial.size) unlinkSync(target);
  } catch { /* best effort */ }
}

function writeNewFileExclusively(target, content) {
  // "wx" fails with EEXIST rather than replacing someone else's file.
  const fd = openSync(target, "wx", 0o666 & ~process.umask());
  let complete = false;
  try {
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    complete = true;
  } finally {
    if (complete) closeSync(fd);
    else discardIncompleteFile(fd, target);
  }
}

function installNewFile(temporary, target, content) {
  try {
    // link is an exclusive installation: a concurrently created destination
    // fails with EEXIST, never replacing someone else's file.
    linkSync(temporary, target);
  } catch (err) {
    if (err.code === "EEXIST") throw err;
    // Exclusive creation cannot replace a file either, so falling back on an
    // error this code does not recognise is safe: a failure that would stop
    // any write (the folder is gone, access is denied) fails again here. Only
    // the all-or-nothing installation is lost.
    writeNewFileExclusively(target, content);
  }
}

// Windows can briefly refuse a rename just after a file was read. Check
// identity and contents on each attempt, including after a busy wait.
function replaceUnchangedFile(temporary, target, previous) {
  const current = lstatSync(target);
  if (!current.isFile() || current.nlink > 1 || current.ino !== previous.ino || current.dev !== previous.dev ||
      current.mode !== previous.mode || current.uid !== previous.uid || current.gid !== previous.gid ||
      fileRevision(readFileSync(target)) !== previous.revision) {
    throw new Error("File changed during edit. Read it again before retrying.");
  }
  renameSync(temporary, target);
}

export function atomicWriteFile(target, content, previous = null) {
  // Beside the user's own file: a neutral name, so one an interrupted write
  // leaves behind names no program (#768).
  // A legal target can already fill the filesystem's entire component
  // limit. Leave space for the UUID, including for multibyte names.
  const name = basename(target);
  const stem = Buffer.byteLength(name) <= 200 ? name : "save";
  const temporary = join(dirname(target), `.${stem}.${randomUUID()}.tmp`);
  let fd;
  let succeeded = false;
  let cleanTemporary = false;
  try {
    fd = openSync(temporary, "wx", 0o600);
    cleanTemporary = true;
    writeFileSync(fd, content, "utf8");
    if (previous) {
      if (process.platform !== "win32") {
        const temporaryStats = fstatSync(fd);
        if (temporaryStats.uid !== previous.uid || temporaryStats.gid !== previous.gid) {
          try { fchownSync(fd, previous.uid, previous.gid); }
          catch { throw new Error("Cannot preserve file ownership; original file was not changed."); }
        }
      }
      // chown may clear set-ID bits; restore the mode only after ownership.
      fchmodSync(fd, previous.mode & 0o7777);
    } else fchmodSync(fd, 0o666 & ~process.umask());
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (previous) {
      replaceUnchangedFile(temporary, target, previous);
      cleanTemporary = false;
    } else {
      installNewFile(temporary, target, content);
    }
    succeeded = true;
  } finally {
    // Cleanup failures must not hide the error that is already propagating.
    if (fd !== undefined) try { closeSync(fd); } catch (err) { if (succeeded) throw err; }
    if (cleanTemporary) try { unlinkSync(temporary); }
    catch (err) { if (succeeded && err.code !== "ENOENT") throw err; }
  }
}
