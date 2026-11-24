import {
  openSync, writeFileSync, closeSync, fsyncSync, fchmodSync, renameSync,
  linkSync, unlinkSync, readFileSync, statSync, fstatSync, fchownSync,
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
// linkSync; new files are then created exclusively in place instead.
const NO_HARDLINK_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL", "EMLINK"]);

function writeNewFileExclusively(target, content) {
  // "wx" fails with EEXIST rather than replacing someone else's file.
  const fd = openSync(target, "wx", 0o666 & ~process.umask());
  let complete = false;
  try {
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    complete = true;
  } finally {
    closeSync(fd);
    if (!complete) try { unlinkSync(target); } catch {}
  }
}

function installNewFile(temporary, target, content) {
  try {
    // link is an exclusive installation: a concurrently created destination
    // fails with EEXIST, never replacing someone else's file.
    linkSync(temporary, target);
  } catch (err) {
    if (!NO_HARDLINK_CODES.has(err.code)) throw err;
    writeNewFileExclusively(target, content);
  }
}

export function atomicWriteFile(target, content, previous = null) {
  const temporary = join(dirname(target), `.${basename(target)}.edith-${randomUUID()}.tmp`);
  let fd;
  let succeeded = false;
  try {
    fd = openSync(temporary, "wx", 0o600);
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
      const current = statSync(target);
      if (!current.isFile() || current.nlink > 1 || current.ino !== previous.ino || current.dev !== previous.dev ||
          current.mode !== previous.mode || current.uid !== previous.uid || current.gid !== previous.gid ||
          fileRevision(readFileSync(target)) !== previous.revision) {
        throw new Error("File changed during edit. Read it again before retrying.");
      }
      renameSync(temporary, target);
    } else {
      installNewFile(temporary, target, content);
    }
    succeeded = true;
  } finally {
    // Cleanup failures must not hide the error that is already propagating.
    if (fd !== undefined) try { closeSync(fd); } catch (err) { if (succeeded) throw err; }
    try { unlinkSync(temporary); } catch (err) { if (succeeded && err.code !== "ENOENT") throw err; }
  }
}
