import {
  openSync, writeFileSync, closeSync, fsyncSync, fchmodSync, renameSync,
  linkSync, unlinkSync, lstatSync, fstatSync, fchownSync, readSync, writeSync, constants,
} from "node:fs";
import { dirname, basename, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";

export function fileRevision(content) {
  return createHash("sha256").update(content).digest("hex");
}

const changed = () => new Error("File changed during edit. Read it again before retrying.");

function checkTarget(current, previous) {
  if (!current.isFile() || current.nlink > 1 || current.ino !== previous.ino || current.dev !== previous.dev ||
      current.mode !== previous.mode || current.uid !== previous.uid || current.gid !== previous.gid ||
      (previous.size !== undefined && current.size !== previous.size)) throw changed();
}

// Hash from a newly opened descriptor, bounded by the size at open even
// if another program keeps appending. Callers check the file's identity.
export function readFileRevision(fd, size) {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, size));
  let remaining = size;
  while (remaining > 0) {
    const read = readSync(fd, chunk, 0, Math.min(remaining, chunk.length), null);
    if (!read) throw changed();
    hash.update(chunk.subarray(0, read));
    remaining -= read;
  }
  return hash.digest("hex");
}

export function fileRevisionOnDisk(path, expected) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    checkTarget(opened, expected);
    const revision = readFileRevision(fd, opened.size);
    const current = lstatSync(path);
    checkTarget(current, opened);
    if (current.mtimeMs !== opened.mtimeMs) throw changed();
    return revision;
  } finally { closeSync(fd); }
}

// A successful writeSync can accept just part of the buffer.
export function writeAll(fd, buffer, length = buffer.length) {
  let done = 0;
  while (done < length) {
    const written = writeSync(fd, buffer, done, length - done);
    if (!(written > 0)) throw Object.assign(new Error("File write made no progress."), { code: "EIO" });
    done += written;
  }
  return done;
}

// Append a regular file to an open descriptor in bounded chunks.
export function copyFileInto(targetFd, sourcePath, chunk = Buffer.allocUnsafe(64 * 1024)) {
  const sourceFd = openSync(sourcePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let copied = 0;
  try {
    let read;
    while ((read = readSync(sourceFd, chunk, 0, chunk.length, null)) > 0) copied += writeAll(targetFd, chunk, read);
  } finally { closeSync(sourceFd); }
  return copied;
}

// Keep the identity of an exclusively created file through the final close.
// If writing or closing failed, never unlink another program's replacement.
export function writeExclusiveFile(target, write, mode = 0o600) {
  const fd = openSync(target, "wx", mode);
  let result, failure, written;
  try { result = write(fd); } catch (error) { failure = error; }
  try { written = fstatSync(fd, { bigint: true }); } catch { /* keep an unverified file on failure */ }
  try { closeSync(fd); } catch (error) { failure ??= error; }
  if (!failure) return result;
  if (written) {
    try {
      const current = lstatSync(target, { bigint: true });
      if (current.isFile() && current.dev === written.dev && current.ino === written.ino &&
          current.birthtimeNs === written.birthtimeNs && current.size === written.size) unlinkSync(target);
    } catch { /* preserve the original error */ }
  }
  throw failure;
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
    writeExclusiveFile(target, fd => {
      writeFileSync(fd, content, "utf8");
      fsyncSync(fd);
    }, 0o666 & ~process.umask());
  }
}

// Windows can briefly refuse a rename just after a file was read. Check
// identity and contents on each attempt, including after a busy wait.
function replaceUnchangedFile(temporary, target, previous) {
  const current = lstatSync(target);
  checkTarget(current, previous);
  if (fileRevisionOnDisk(target, current) !== previous.revision) throw changed();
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
    // Forget the descriptor before closing it: a close that fails has still
    // released the number, which another open may already reuse.
    const written = fd;
    fd = undefined;
    closeSync(written);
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
