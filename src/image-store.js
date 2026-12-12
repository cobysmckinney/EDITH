// Images saved for one model request: page screenshots from Wingman's browser
// (src/browser/screenshots.js). They may show a signed-in page, so each store keeps
// them in a folder of this process's own: made new under a random name
// (nobody can prepare the folder, or a link inside it, beforehand), readable
// by this user only, and removed when the store is disposed or the process
// ends. What a process that was killed left behind is removed by the next
// one. One retention rule for every store: the newest MAX_IMAGES, and no
// more than MAX_IMAGE_BYTES_KEPT together.
import { lstatSync, mkdtempSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processAlive } from "./process-owner.js";

export const MAX_IMAGES = 12;
export const MAX_IMAGE_BYTES_KEPT = 20_000_000;

// On Windows the temporary folder is the user's own.
export const ownedByThisUser = (stats) => typeof process.getuid !== "function" || stats.uid === process.getuid();

// Whether what a process wrote is left over: this process's own number from
// an earlier life, or a process that is gone. modifiedAt is a time the owner
// was still running: before the last boot, it is gone whatever has its
// number now (src/process-owner.js).
export const leftOver = (owner, modifiedAt, { pid, alive }) => owner === pid || !alive(owner, modifiedAt);

// wingman-<kind>-<owner's pid>-<mkdtemp's six characters>. Releases before
// 27.1 named them edith-<kind>-...: what those left is removed too (#768).
const folderPrefix = (kind) => `wingman-${kind}-`;
const folderPattern = (kind) => new RegExp(`^(?:wingman|edith)-${kind}-(\\d{1,10})-[A-Za-z0-9]{6}$`);

// Removes the folders of a kind whose process is gone. keep: this process's
// own folder. Only real folders of this user's with exactly our names.
export function pruneStaleImageFolders(kind, directory = tmpdir(), { keep = null, pid = process.pid, alive = processAlive } = {}) {
  const pattern = folderPattern(kind);
  let names;
  try { names = readdirSync(directory); } catch { return; }
  for (const name of names) {
    const owner = Number(pattern.exec(name)?.[1]);
    const path = join(directory, name);
    if (!owner || path === keep) continue;
    try {
      const stats = lstatSync(path);
      if (stats.isDirectory() && ownedByThisUser(stats) && leftOver(owner, stats.mtimeMs, { pid, alive })) rmSync(path, { recursive: true, force: true });
    } catch { /* another process may be removing it */ }
  }
}

// Screenshot folders the computer tool of 6.4 and earlier (Cua) left behind:
// edith-cua-screens-<pid>-<six> of a process that is gone, and the older
// edith-cua-<six>, untouched for a day. Only real folders with exactly those
// names are removed.
const OLDER_CUA_FOLDER = /^edith-cua-[A-Za-z0-9]{6}$/;
const OLDER_CUA_FOLDER_AGE_MS = 86_400_000;
export function pruneRetiredCuaFolders(directory = tmpdir(), { now = Date.now(), pid = process.pid, alive = processAlive } = {}) {
  pruneStaleImageFolders("cua-screens", directory, { pid, alive });
  let names;
  try { names = readdirSync(directory).filter((name) => OLDER_CUA_FOLDER.test(name)); } catch { return; }
  for (const name of names) {
    const path = join(directory, name);
    try {
      const stats = statSync(path);
      if (stats.isDirectory() && now - stats.mtimeMs > OLDER_CUA_FOLDER_AGE_MS) rmSync(path, { recursive: true, force: true });
    } catch { /* another process may be removing it */ }
  }
}

// kind: names the folder (lowercase letters and hyphens). file: the start
// of each image's name. directory: where the folder is made. keep and
// maxBytes: the retention rule; older images are removed as new ones arrive.
export function createImageStore({ kind, file = "image", directory = tmpdir(), keep = MAX_IMAGES, maxBytes = MAX_IMAGE_BYTES_KEPT }) {
  if (!/^[a-z]+(?:-[a-z]+)*$/.test(kind)) throw new Error("An image store needs a kind of lowercase words.");
  let folder = null, next = 1;
  let kept = [], keptBytes = 0;

  function write(bytes, extension) {
    if (!folder) folder = mkdtempSync(join(directory, `${folderPrefix(kind)}${process.pid}-`));
    const path = join(folder, `${file}-${next++}.${extension}`);
    // wx: a new file of ours, never one (or a link) already there.
    writeFileSync(path, bytes, { mode: 0o600, flag: "wx" });
    return path;
  }

  return {
    // Stores one image and returns its path.
    save(bytes, extension) {
      let path;
      try { path = write(bytes, extension); }
      catch (error) {
        // The folder was cleared away under us (a temp cleaner): start a new one.
        if (error.code !== "ENOENT" || !folder) throw error;
        folder = null; kept = []; keptBytes = 0;
        path = write(bytes, extension);
      }
      kept.push({ path, bytes: bytes.length });
      keptBytes += bytes.length;
      // The newest image always stays.
      while (kept.length > keep || (keptBytes > maxBytes && kept.length > 1)) {
        const oldest = kept.shift();
        keptBytes -= oldest.bytes;
        try { unlinkSync(oldest.path); } catch { /* already gone */ }
      }
      return path;
    },
    // Removes what processes that are gone left behind. options: pid and
    // alive, as pruneStaleImageFolders takes them.
    prune(options = {}) { pruneStaleImageFolders(kind, directory, { ...options, keep: folder }); },
    // Removes every image of this store.
    dispose() {
      if (!folder) return;
      try { rmSync(folder, { recursive: true, force: true }); } catch { /* left for the next start */ }
      folder = null; kept = []; keptBytes = 0;
    },
  };
}
