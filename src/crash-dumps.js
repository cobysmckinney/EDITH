// Local crash dumps (#774). When a process of the desktop app (the main
// process, a window's renderer, the GPU process, a utility process) crashes
// in native code, Electron's crash reporter writes a minidump to
// <data>/crashes. Nothing is uploaded: the reporter starts with
// uploadToServer false and no address to send to, and Wingman has no
// support or report feature. A dump holds process memory, so it leaves the
// computer only when the user attaches one themselves.
//
// The newest MAX_CRASH_DUMPS are kept. Debug packs list their names and
// sizes only (listCrashDumps), never their contents.
//
// The reporter keeps its dumps in folders of its own under <data>/crashes
// (reports on Windows, completed and pending elsewhere); a dump still being
// written is in new/ and is never touched.
import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { CRASH_DIR } from "./constants.js";

export const MAX_CRASH_DUMPS = 10;
const DUMP = /^[A-Za-z0-9-]{1,80}\.dmp$/;
const WRITING = "new";

// Every dump under the folder, newest first: { name, path, bytes, at }.
function findDumps(directory) {
  const folders = [directory];
  try {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== WRITING) folders.push(join(directory, entry.name));
    }
  } catch { return []; }
  const dumps = [];
  for (const folder of folders) {
    let names = [];
    try { names = readdirSync(folder).filter((name) => DUMP.test(name)); } catch { continue; }
    for (const name of names) {
      const path = join(folder, name);
      try {
        const stats = statSync(path);
        if (stats.isFile()) dumps.push({ name, path, bytes: stats.size, at: stats.mtime.toISOString() });
      } catch { /* removed meanwhile */ }
    }
  }
  return dumps.sort((a, b) => b.at.localeCompare(a.at) || a.name.localeCompare(b.name));
}

// What a debug pack says of the dumps: names, sizes and times only.
export function listCrashDumps(directory = CRASH_DIR) {
  return findDumps(directory).slice(0, MAX_CRASH_DUMPS).map(({ name, bytes, at }) => ({ name, bytes, at }));
}

// Removes all but the newest `keep` dumps, with the reporter's note beside
// each (<name>.meta). Returns how many were removed. Never throws.
export function pruneCrashDumps(directory = CRASH_DIR, keep = MAX_CRASH_DUMPS) {
  let removed = 0;
  for (const dump of findDumps(directory).slice(keep)) {
    try {
      rmSync(dump.path, { force: true });
      rmSync(dump.path.replace(/\.dmp$/, ".meta"), { force: true });
      removed++;
    } catch { /* the next prune tries again */ }
  }
  return removed;
}

// The reporter's options: local dumps only, with no address to send to. No
// extra annotations either, so a dump carries nothing Wingman added (paths,
// titles, settings).
export const CRASH_REPORTER_OPTIONS = Object.freeze({ uploadToServer: false });

// Starts the crash reporter in Electron's main process, before the app is
// ready, so every process the app starts afterwards is covered. app and
// crashReporter are Electron's. Returns false when it could not start.
export function startCrashDumps({ app, crashReporter, directory = CRASH_DIR, record = () => {} }) {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    app.setPath("crashDumps", directory);
    crashReporter.start({ ...CRASH_REPORTER_OPTIONS });
    pruneCrashDumps(directory);
    return true;
  } catch (error) {
    record(error);
    return false;
  }
}
