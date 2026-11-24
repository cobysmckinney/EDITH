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
export function atomicWriteFile(target, content, previous = null) {
  const temporary = join(dirname(target), `.${basename(target)}.edith-${randomUUID()}.tmp`);
  let fd;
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
      // link is an exclusive installation: a concurrently created destination
      // fails with EEXIST, never replacing someone else's file.
      linkSync(temporary, target);
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temporary); } catch (err) { if (err.code !== "ENOENT") throw err; }
  }
}
