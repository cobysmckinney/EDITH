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
// entry-point.js and boot-guard.js only before run() (a test checks).
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isEntryPoint } from "./entry-point.js";
import { fallbackTarget, launchRelease, launchRole, updateArgumentsEveryReleaseKnows } from "./update/boot-guard.js";
import { activeVersionEntry, registerRunningVersion } from "./update/versions.js";

const PACKAGE_ROOT = fileURLToPath(new URL("../", import.meta.url));

export async function run(argv = process.argv) {
  return launchRelease(argv, { packageRoot: PACKAGE_ROOT, start: async (args, hooks) => {
    const { runCli } = await import("./cli.js");
    return runCli(args, hooks);
  } });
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
