// Wingman's entry point and launcher: node src/main.js [mode] (the modes are in
// src/cli.js; --help lists them).
//
// In an installed copy, updates live side by side under versions/ (see
// src/update/versions.js). The launcher starts the active release's
// src/main.js, through its run(argv) export, and otherwise this copy. Old
// launchers keep calling run(argv), so that export must stay.
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isEntryPoint } from "./entry-point.js";
import { removeObsoleteFiles } from "./update/cleanup.js";
import { activeVersionEntry, registerRunningVersion } from "./update/versions.js";

export async function run(argv = process.argv) {
  const { runCli } = await import("./cli.js");
  return runCli(argv);
}

// Files an earlier update left behind (src/update/cleanup.js). Never blocks
// the start: a failure here only means they stay until the next one.
function cleanUpAfterUpdate(root) {
  let removed = [];
  try { removed = removeObsoleteFiles(root); } catch { return; }
  if (!removed.length) return;
  import("./diagnostics.js")
    .then(({ recordDiagnostic }) => recordDiagnostic("update_cleanup", { count: removed.length }))
    .catch(() => {});
}

async function launch(argv) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  cleanUpAfterUpdate(root);
  const entry = activeVersionEntry(root);
  if (!entry) return run(argv);
  let release;
  try { release = await import(pathToFileURL(entry).href); }
  catch (error) {
    // A release that cannot even load must not lock the user out: this copy
    // still runs, and Settings, Updates can install a working release.
    console.error(`Wingman: the installed update could not load (${error.message}); starting the original copy.`);
    return run(argv);
  }
  registerRunningVersion(root, resolve(entry, "..", "..").split(/[\\/]/).pop());
  return release.run(argv);
}

if (isEntryPoint(import.meta.url)) {
  launch(process.argv).catch((error) => {
    console.error(`Wingman: ${error.message}`);
    process.exitCode = 1;
  });
}
