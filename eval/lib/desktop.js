// Whether this computer can run a task that needs the desktop (Wingman's own
// browser lives in the desktop app): the desktop runtime Wingman would start,
// and a display to start it on. Nothing is downloaded: on Windows x64 only
// the approved runtime already prepared (under Program Files first, as the
// desktop launch finds it: src/desktop/launch.js) is used; elsewhere the
// Electron binary already installed beside Wingman, or WINGMAN_ELECTRON_PATH.
//
// Without one, eval/run.js skips such tasks and says so; a skipped task has
// no result line, so it never counts as a failure.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

function installedElectron(platform) {
  try {
    const directory = dirname(require.resolve("electron/package.json"));
    const relative = platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : platform === "win32" ? "electron.exe" : "electron";
    const path = join(directory, "dist", relative);
    return existsSync(path) ? path : null;
  } catch { return null; }
}

// { executable } or { executable: null, reason } (a few words for the log).
export async function desktopRuntime({ env = process.env, platform = process.platform } = {}) {
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return { executable: null, reason: "no display" };
  const { preparedDesktopRuntime } = await import("../../src/desktop/launch.js");
  const prepared = preparedDesktopRuntime({ env, platform });
  if (prepared) return { executable: prepared };
  if (prepared === null) return { executable: null, reason: "the desktop runtime is not installed" };
  const installed = installedElectron(platform);
  return installed ? { executable: installed } : { executable: null, reason: "no desktop runtime" };
}

// The desktop runtime's environment for a run: the run's own, started as
// the app (not as Node).
export function desktopEnvironment(env) {
  const { ELECTRON_RUN_AS_NODE: _asNode, ...rest } = env;
  return rest;
}
