// Screenshots of pages in Wingman's browser, kept by the shared image store
// (src/image-store.js): a private folder of this process's own, removed when
// the browser closes or the process ends. What a process that was killed
// left behind is removed by the next one, as are the pictures earlier
// versions left in a shared folder.
import { lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processAlive } from "../process-owner.js";
import { createImageStore, leftOver, ownedByThisUser } from "../image-store.js";

// Folders are named wingman-browser-pages-<owner's pid>-<six characters>
// (edith-browser-pages-... before 27.1, still removed when left over).
const KIND = "browser-pages";
// Earlier versions wrote page-<pid>-<n> into one folder with a fixed name.
const LEGACY_FOLDER = "edith-browser";
const LEGACY_FILE = /^page-(\d{1,10})-\d{1,10}\.(?:png|jpg)$/;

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

// options: directory (where the folder is made), keep (how many screenshots
// stay; older ones are removed as new ones arrive).
export function createScreenshotStore({ directory = tmpdir(), keep } = {}) {
  const store = createImageStore({ kind: KIND, file: "page", directory, ...(keep === undefined ? {} : { keep }) });
  return {
    ...store,
    // Removes screenshot folders whose process is gone, never this store's
    // own: only real folders of this user's with exactly our names.
    prune({ pid = process.pid, alive = processAlive } = {}) {
      store.prune({ pid, alive });
      pruneLegacyScreenshots(join(directory, LEGACY_FOLDER), { pid, alive });
    },
  };
}
