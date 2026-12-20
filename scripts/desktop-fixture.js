// The smoke tests and site recorder load the real desktop entrypoint.
// A different userData alone still lets startup refresh this checkout's
// shortcuts and terminal commands, or prune the user's temporary files.
// Set these paths before importing the desktop. Children get the same home.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { removeTree, removeTreeSync } from "../src/core/remove-tree.js";
import { isEntryPoint } from "../src/entry-point.js";

const PARENT = "--orion-fixture-parent=";

// Chromium keeps parts of its profile open until Electron exits. The
// attached launcher waits for that exit, then removes only its own folder.
// Keep screenshots and the design review in the caller's usual temp folder.
export async function runDesktopFixture([entrypoint, ...args], launch) {
  if (!entrypoint || args.includes("--detach")) throw new Error("A desktop check needs an attached entrypoint.");
  const parent = mkdtempSync(join(tmpdir(), "orion-ui-"));
  try {
    await launch(resolve(entrypoint), { args: [...args, PARENT + parent] });
  } finally {
    // A child can retain the recorder's working directory briefly after
    // Electron exits on Windows. Allow up to 21 seconds for that handle.
    await removeTree(parent, { maxRetries: process.platform === "win32" ? 20 : 8, retryDelay: 100 });
  }
}

// Even when run directly, create a fresh child folder. Never take a
// directory to clean from an argument.
export function desktopFixtureFolder(prefix, args = process.argv) {
  const parent = args.findLast(arg => arg.startsWith(PARENT))?.slice(PARENT.length);
  const fixture = mkdtempSync(join(parent || tmpdir(), prefix));
  const release = () => {
    if (parent) return;
    try { removeTreeSync(fixture); } catch { /* a direct launch may still hold a profile lock */ }
  };
  return { fixture, release };
}

if (isEntryPoint(import.meta.url)) {
  const { launchDesktop } = await import("../src/desktop/launch.js");
  await runDesktopFixture(process.argv.slice(2), launchDesktop);
}

export function useDesktopFixture(app, root, { home = root, env = process.env } = {}) {
  const folder = (...parts) => {
    const path = join(root, ...parts);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const temp = folder("tmp");
  delete env.ORION_HOME;
  delete env.WINGMAN_HOME;
  Object.assign(env, {
    HOME: home, USERPROFILE: home, TEMP: temp, TMP: temp, TMPDIR: temp,
    ORION_BIN_DIR: folder("bin"), XDG_DATA_HOME: folder("share"),
    APPDATA: folder("AppData", "Roaming"), LOCALAPPDATA: folder("AppData", "Local"),
  });
  app.setPath("userData", folder("electron"));
  app.setPath("desktop", folder("Desktop"));
  app.setPath("documents", folder("Documents"));
  app.setPath("downloads", folder("Downloads"));
  app.setPath("temp", temp);
}
