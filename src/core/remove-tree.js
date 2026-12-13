import { chmodSync, lstatSync, readdirSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";

// Removes a folder (or file) and everything in it; a path already gone is
// fine. On Windows the desktop runtime's Node (Electron 44, Node 24.21)
// refuses to remove a read-only file (EPERM) where newer Node removes it, so
// a tree holding one (a git repository's objects, files unpacked read-only)
// gets its read-only bits cleared, then a second try. It also fails on a
// junction inside the tree, so links and junctions are taken out first:
// removed, never followed. options go to rmSync (maxRetries, ...).
export function removeTreeSync(path, options = {}, platform = process.platform) {
  const remove = () => rmSync(path, { recursive: true, force: true, ...options });
  try { remove(); }
  catch (error) {
    if (platform !== "win32" || !["EPERM", "ENOTEMPTY", "EISDIR"].includes(error?.code)) throw error;
    prepareForRemoval(path);
    remove();
  }
}

function prepareForRemoval(path) {
  let stat;
  try { stat = lstatSync(path); } catch { return; }
  if (stat.isSymbolicLink()) return removeLink(path);
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) prepareForRemoval(join(path, name));
  } else if (!(stat.mode & 0o200)) {
    try { chmodSync(path, stat.mode | 0o200); } catch { /* the second try reports it */ }
  }
}

// A file link goes with unlink, a directory link or junction with rmdir;
// neither touches what it points to.
function removeLink(path) {
  try { unlinkSync(path); }
  catch { try { rmdirSync(path); } catch { /* the second try reports it */ } }
}
