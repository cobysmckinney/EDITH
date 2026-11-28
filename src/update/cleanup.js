// Removes files that earlier releases installed and the current one no
// longer has. Releases up to 5.1.0 update by copying the new files over the
// old ones (their scripts/apply-update.js), which never deletes anything, so
// an install updated that way keeps dead modules, old renderer bundles and the
// vendored Electron parts (about 150 MB). The launcher (src/main.js) calls
// this on each start of an installed copy; once the files are gone it only
// checks that they are absent. Releases staged under versions/ are complete
// copies and are pruned whole, so they need nothing here.
import { existsSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

// Every file a published release shipped that the current tree no longer
// has. scripts/release-ftp.js refuses to publish while one is missing, or
// while a listed file is still part of the release.
export const OBSOLETE_FILES = Object.freeze([
  ".prettierrc",
  "IMPLEMENTATION_PLAN.md",
  "README",
  "scripts/apply-update.js",
  "src/agent/batch-tools.js",
  "src/agent/context.js",
  "src/batch-accounting.js",
  "src/delegate.js",
  "src/desktop/dist/assets/gfs-didot-greek-DZxOyfIP.woff2",
  "src/desktop/dist/assets/gfs-didot-latin-BRiTEmo6.woff2",
  "src/desktop/dist/assets/index-B_wfpfqv.css",
  "src/desktop/dist/assets/index-Bx-HtzmF.js",
  "src/desktop/dist/assets/index-C1u0NFVA.css",
  "src/desktop/dist/assets/index-C2UJsU2_.js",
  "src/desktop/dist/assets/index-CmP-imEY.js",
  "src/desktop/dist/assets/index-D_nhBJ5M.js",
  "src/desktop/dist/assets/index-Dw4aXCgl.css",
  "src/desktop/dist/assets/index-Pmumqlf7.js",
  "src/desktop/dist/assets/index-nohZAMlc.css",
  "src/desktop/dist/assets/index-t8nmEnkm.js",
  "src/desktop/renderer/fonts/OFL.txt",
  "src/desktop/renderer/fonts/gfs-didot-greek.woff2",
  "src/desktop/renderer/fonts/gfs-didot-latin.woff2",
  "src/features/event-log.js",
  "src/workflow-candidate.js",
  "test/core-fixes.test.js",
  "test/delegate-findings.test.js",
  "test/event-log-tool.test.js",
  "test/persistence-fixes.test.js",
  "test/reliability-fixes.test.js",
  "test/tools-fixes.test.js",
  "test/ui-fixes.test.js",
  "test/ui-rebuild.test.js",
  "test/workflow-candidate.test.js",
  "vendor/electron/win32-x64/manifest.json",
  "vendor/electron/win32-x64/part-00",
  "vendor/electron/win32-x64/part-01",
  "vendor/electron/win32-x64/part-02",
  "vendor/electron/win32-x64/part-03",
  "vendor/electron/win32-x64/part-04",
]);

// An installed copy carries the release's release.json; a git checkout is a
// developer's tree and is never touched.
export function isInstalledCopy(root) {
  return existsSync(join(root, "release.json")) && !existsSync(join(root, ".git"));
}

// Removes the listed files that are present, then their folders once empty.
// Returns the paths removed. A file that cannot be removed (locked) is left
// for the next start.
export function removeObsoleteFiles(root, files = OBSOLETE_FILES) {
  if (!isInstalledCopy(root)) return [];
  const base = resolve(root);
  const removed = [];
  for (const file of files) {
    const path = resolve(base, ...file.split("/"));
    if (!path.startsWith(base + sep) || !existsSync(path)) continue;
    try { rmSync(path); removed.push(file); } catch { /* locked, or not a file: left alone */ }
  }
  for (const file of removed) removeEmptyFolders(base, dirname(resolve(base, ...file.split("/"))));
  return removed;
}

function removeEmptyFolders(base, directory) {
  while (directory.startsWith(base + sep)) {
    try {
      if (readdirSync(directory).length) return;
      rmdirSync(directory);
    } catch { return; }
    directory = dirname(directory);
  }
}
