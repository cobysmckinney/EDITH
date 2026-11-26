// Screenshots of pages in EDITH's browser. Each is for one model request and
// may show a signed-in page, so they are kept in a folder of this process's
// own: made new under a random name (nobody can prepare the folder, or a
// link inside it, beforehand), readable by this user only, and removed when
// the browser closes or the process ends. What a process that was killed
// left behind is removed by the next one, as are the pictures earlier
// versions left in a shared folder.
import { lstatSync, mkdtempSync, readdirSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processAlive } from "../process-owner.js";

const FOLDER_PREFIX = "edith-browser-pages-";
// <prefix><owner's pid>-<mkdtemp's six characters>
const FOLDER = /^edith-browser-pages-(\d{1,10})-[A-Za-z0-9]{6}$/;
// Earlier versions wrote page-<pid>-<n> into one folder with a fixed name.
const LEGACY_FOLDER = "edith-browser";
const LEGACY_FILE = /^page-(\d{1,10})-\d{1,10}\.(?:png|jpg)$/;
const MAX_SCREENSHOTS = 12;

// On Windows the temporary folder is the user's own.
const ownedByThisUser = (stats) => typeof process.getuid !== "function" || stats.uid === process.getuid();

// Whether what a process wrote is left over: this process's own number from
// an earlier life, or a process that is gone. modifiedAt is a time the owner
// was still running: before the last boot, it is gone whatever has its
// number now (src/process-owner.js).
const leftOver = (owner, modifiedAt, { pid, alive }) => owner === pid || !alive(owner, modifiedAt);

function pruneLegacyScreenshots(folder, options) {
  try {
    const stats = lstatSync(folder);
    if (!stats.isDirectory() || !ownedByThisUser(stats)) return;
    for (const name of readdirSync(folder)) {
      const owner = Number(LEGACY_FILE.exec(name)?.[1]);
      if (!owner) continue;
      try { if (leftOver(owner, lstatSync(join(folder, name)).mtimeMs, options)) unlinkSync(join(folder, name)); } catch { /* in use, or gone */ }
    }
    // Only once it is empty: an earlier version still running keeps its own.
    rmdirSync(folder);
  } catch { /* not there, not empty, or not ours */ }
}

// Removes screenshot folders whose process is gone. keep: this process's
// own folder. Only real folders of this user's with exactly our names.
export function pruneStaleScreenshots(directory = tmpdir(), { keep = null, pid = process.pid, alive = processAlive } = {}) {
  let names;
  try { names = readdirSync(directory); } catch { return; }
  for (const name of names) {
    const owner = Number(FOLDER.exec(name)?.[1]);
    const path = join(directory, name);
    if (!owner || path === keep) continue;
    try {
      const stats = lstatSync(path);
      if (stats.isDirectory() && ownedByThisUser(stats) && leftOver(owner, stats.mtimeMs, { pid, alive })) rmSync(path, { recursive: true, force: true });
    } catch { /* another process may be removing it */ }
  }
  pruneLegacyScreenshots(join(directory, LEGACY_FOLDER), { pid, alive });
}

// options: directory (where the folder is made), keep (how many screenshots
// stay; older ones are removed as new ones arrive).
export function createScreenshotStore({ directory = tmpdir(), keep = MAX_SCREENSHOTS } = {}) {
  let folder = null, next = 1;
  let kept = [];

  function write(bytes, extension) {
    if (!folder) folder = mkdtempSync(join(directory, `${FOLDER_PREFIX}${process.pid}-`));
    const path = join(folder, `page-${next++}.${extension}`);
    // wx: a new file of ours, never one (or a link) already there.
    writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
    return path;
  }

  return {
    // Stores one screenshot and returns its path.
    save(bytes, extension) {
      let path;
      try { path = write(bytes, extension); }
      catch (error) {
        // The folder was cleared away under us (a temp cleaner): start a new one.
        if (error.code !== "ENOENT" || !folder) throw error;
        folder = null; kept = [];
        path = write(bytes, extension);
      }
      kept.push(path);
      while (kept.length > keep) { try { unlinkSync(kept.shift()); } catch { /* already gone */ } }
      return path;
    },
    // Removes what processes that are gone left behind.
    prune() { pruneStaleScreenshots(directory, { keep: folder }); },
    // Removes every screenshot of this process.
    dispose() {
      if (!folder) return;
      try { rmSync(folder, { recursive: true, force: true }); } catch { /* left for the next start */ }
      folder = null; kept = [];
    },
  };
}
