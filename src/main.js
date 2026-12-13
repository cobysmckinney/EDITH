// Wingman's entry point and launcher: node src/main.js [mode] (the modes are in
// src/cli.js; --help lists them).
//
// In an installed copy, updates live side by side under versions/ (see
// src/update/versions.js). The launcher starts the active release's
// src/main.js, through its run(argv) export, and otherwise this copy. Old
// launchers keep calling run(argv), so that export must stay. run(argv)
// starts the release through its boot guard (src/update/boot-guard.js),
// which starts the release before it when this one fails to start.
//
// On Windows the shortcuts run this file with the desktop runtime
// (electron.exe) instead of Node.js; run(argv) then hands the mode to
// src/desktop/electron-launcher.js. Node built-ins, versions.js,
// entry-point.js, boot-guard.js and data-dir.js only before run() (a test
// checks); run() then moves the data folder (src/data-folder-move.js)
// before it loads anything else.
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { settleDataDir } from "./data-dir.js";
import { isEntryPoint } from "./entry-point.js";
import { fallbackTarget, launchRelease, launchRole, updateArgumentsEveryReleaseKnows } from "./update/boot-guard.js";
import { activeVersionEntry, registerRunningVersion } from "./update/versions.js";

const PACKAGE_ROOT = fileURLToPath(new URL("../", import.meta.url));

export async function run(argv = process.argv) {
  await settleDataFolder(argv);
  return launchRelease(argv, { packageRoot: PACKAGE_ROOT, report: reportFallback, showNotice: showFallbackNotice, relaunch: relaunchDesktop,
    start: async (args, hooks) => {
      const { runCli } = await import("./cli.js");
      return runCli(args, hooks);
    } });
}

// The data folder's move to ~/.wingman (#765, src/data-folder-move.js), at
// the start of a host, before anything opens a file in the folder: the
// modules that read it (src/constants.js and the rest) load only after this.
// Once per process (a release the boot guard hands over to runs this
// again), and never in the way of a start: code that does not load, or any
// failure, leaves the folder where it is until the next start.
const DATA_FOLDER_SETTLED = Symbol.for("wingman.dataFolderSettled");

async function settleDataFolder(argv) {
  if (globalThis[DATA_FOLDER_SETTLED]) return;
  globalThis[DATA_FOLDER_SETTLED] = true;
  const role = launchRole(argv);
  let move = null, result = null;
  try {
    move = await import("./data-folder-move.js");
    result = await move.settleDataFolderAtStart({ role, packageRoot: PACKAGE_ROOT });
  } catch { /* the folder stays where it is */ }
  const folder = settleDataDir();
  // Not a host, or a test's process on this computer's own home
  // (realHomeUnderTest): nothing is recorded in the folder.
  if (!move?.MOVE_ROLES.has(role) || result?.reason === "test_home") return;
  move.recordHostProcess(folder, { role });
  const fields = move.moveDiagnostic(result);
  if (!fields) return;
  try {
    const { recordDiagnostic } = await import("./diagnostics.js");
    recordDiagnostic("data_folder_move", fields);
  } catch { /* best effort */ }
}

// For the boot guard, from this release's own modules, which may be the
// ones that failed: each is best effort.
async function reportFallback({ reason, role, source, attempts, error, fromVersion }) {
  const [{ recordDiagnostic }, { reportIncident }] = await Promise.all([import("./diagnostics.js"), import("./incidents.js")]);
  recordDiagnostic("update_rollback", { kind: reason, mode: role, outcome: source, attempt: attempts ?? undefined, error });
  reportIncident("update_rollback", { error: error ?? new Error(`${reason}: ${fromVersion}`), phase: role ?? "start" });
}

// A text file opened for the user, as a launch failure is shown.
async function showFallbackNotice(heading, detail) {
  const { showDetachedFailure } = await import("./desktop/launch.js");
  if (!showDetachedFailure(new Error(detail), { heading })) throw new Error("The notice could not be shown.");
}

// Starts the desktop app again (the same launcher and mode) and ends this
// process; the new one runs the fallback.
async function relaunchDesktop() {
  const { app } = await import("electron");
  app.relaunch();
  app.exit(0);
}

async function launch(argv) {
  const root = PACKAGE_ROOT;
  const entry = activeVersionEntry(root);
  if (!entry) return run(argv);
  const commit = resolve(entry, "..", "..").split(/[\\/]/).pop();
  let release;
  try { release = await import(pathToFileURL(entry).href); }
  catch (error) {
    // A release that cannot even load must not lock the user out: the
    // release before it runs (or this copy), and Settings, Updates can
    // install a working release.
    const target = fallbackTarget(root, commit);
    console.error(`Wingman: the installed update could not load (${error.message}); starting ${target?.commit ? `Wingman ${target.version ?? target.commit}` : "the original copy"}.`);
    if (!target?.commit) return run(argv);
    try { release = await import(pathToFileURL(target.entry).href); }
    catch { return run(argv); }
    registerRunningVersion(root, target.commit);
    return release.run(launchRole(argv) === "update" ? updateArgumentsEveryReleaseKnows(argv) : argv);
  }
  registerRunningVersion(root, commit);
  return release.run(argv);
}

if (isEntryPoint(import.meta.url)) {
  const started = launch(process.argv).catch(async (error) => {
    console.error(`Wingman: ${error.message}`);
    process.exitCode = 1;
    // Electron's main process does not end by itself.
    if (process.type === "browser") (await import("electron")).app.exit(1);
  });
  // Inside Electron, the desktop's modules load before Electron is ready.
  if (process.type === "browser") await started;
}
