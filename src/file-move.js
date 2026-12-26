import {
  closeSync, constants, copyFileSync, fstatSync, futimesSync, linkSync, lstatSync,
  mkdtempSync, openSync, renameSync, rmdirSync, unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { readFileRevision } from "./file-writes.js";

const stat = path => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const sameFile = (current, expected) => current?.isFile() && expected?.isFile() && expected.ino !== 0n &&
  current.dev === expected.dev && current.ino === expected.ino && current.birthtimeNs === expected.birthtimeNs;

// A check followed by unlink(source) can delete an editor's new save.
// Capture that directory entry first. Only unlink a verified file inside
// our own folder, never either public name, even when rolling back.
export function retireMoveSource(source, check) {
  const folder = mkdtempSync(join(dirname(source), ".move-"));
  const held = join(folder, "original");
  try {
    check(source);
    // A directory cannot be renamed over a file. Leave a newly arrived
    // directory (and everything in it) exactly where it is.
    closeSync(openSync(held, "wx"));
    const placeholder = stat(held);
    try { renameSync(source, held); }
    catch (error) {
      // A remote filesystem can report a failure after the rename took effect.
      if (!sameFile(stat(held), placeholder)) throw new Error(`${error.message} Check the file at ${held}.`);
      unlinkSync(held);
      throw error;
    }
    try {
      check(held);
      unlinkSync(held);
    } catch (error) {
      // Put a captured replacement back only if the name is still free.
      // A second save or a volume without links can prevent recovery.
      try {
        linkSync(held, source);
        unlinkSync(held);
      } catch {
        throw new Error(`${error.message} A file was kept at ${held}.`);
      }
      throw error;
    }
  } finally {
    try { rmdirSync(folder); } catch { /* Never remove a nonempty recovery folder. */ }
  }
}

export function finishLinkedMove(source, destination, entry) {
  try {
    retireMoveSource(source, path => {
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
  const dated = withMoveFile(destination, copy, true, fd => {
    if (readFileRevision(fd, size) !== revision || fstatSync(fd, { bigint: true }).ctimeNs !== copy.ctimeNs) {
      throw new Error("The copy differs from the source.");
    }
    futimesSync(fd, entry.atime, entry.mtime);
    return fstatSync(fd, { bigint: true });
  });
  // Setting dates changes ctime too. It can mask a concurrent write, so
  // don't adopt the new timestamps as proof that the bytes are unchanged.
  if (dated.size !== entry.size || withMoveFile(destination, dated, false, fd => readFileRevision(fd, size)) !== revision) {
    throw new Error("The destination changed while preserving file dates.");
  }
  return dated;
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
    retireMoveSource(source, path => {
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
