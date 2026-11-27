// The files a reply created, changed, moved, copied or saved, as its tools
// reported them. The chat's UI collects them while a run works and sends them
// with the run as plain display data (name, folder, kind and an id). The
// paths stay here: "Show in folder" names a file by its id, and the main
// process reveals only a file this record holds (never a path from the page).
import { basename, dirname, isAbsolute } from "node:path";
import { isToolFailure } from "../tool-results.js";

export const MAX_TURN_FILES = 20;
// Files a chat remembers for "Show in folder"; the oldest are forgotten first.
export const MAX_RECORDED_FILES = 500;
const MAX_PATH_CHARS = 4096;

const usablePath = (value) => typeof value === "string" && value.length > 0 && value.length <= MAX_PATH_CHARS && isAbsolute(value) && !value.includes("\0");

// What one tool result says it wrote: [{ path, kind }]. kind: created,
// changed, moved, copied or saved (a downloaded document).
export function filesFromResult(result) {
  if (!result || typeof result !== "object" || isToolFailure(result)) return [];
  const found = [];
  const add = (path, kind) => { if (usablePath(path)) found.push({ path, kind }); };
  if (result.action === "file_created") add(result.path, "created");
  else if (result.action === "modified") add(result.path, "changed");
  else if (result.action === "moved") add(result.destination, "moved");
  else if (result.action === "copied") add(result.destination, "copied");
  if (typeof result.saved_path === "string") add(result.saved_path, "saved");
  return found;
}

// One chat's record. startRun() begins a reply; add(result) takes a tool's
// result; finishRun() returns the reply's files as display data, or [] when
// it wrote none; pathOf(id) is the path behind an id (null when unknown).
export function createFileRecord({ maxPerRun = MAX_TURN_FILES, maxRecorded = MAX_RECORDED_FILES } = {}) {
  const paths = new Map();
  let serial = 0, run = new Map(), more = 0;
  return {
    startRun() { run = new Map(); more = 0; },
    add(result) {
      for (const { path, kind } of filesFromResult(result)) {
        const key = process.platform === "win32" ? path.toLowerCase() : path;
        // The first report says what the reply did: created, then changed, is created.
        if (run.has(key)) continue;
        if (run.size >= maxPerRun) { more++; continue; }
        run.set(key, { path, kind });
      }
    },
    finishRun() {
      const files = [...run.values()].map(({ path, kind }) => {
        const id = ++serial;
        paths.set(id, path);
        if (paths.size > maxRecorded) paths.delete(paths.keys().next().value);
        return { id, name: basename(path).slice(0, 255), folder: dirname(path).slice(0, 1024), kind };
      });
      const view = { files, more };
      run = new Map(); more = 0;
      return view;
    },
    pathOf: (id) => (Number.isSafeInteger(id) ? paths.get(id) ?? null : null),
    clear() { paths.clear(); run = new Map(); more = 0; },
  };
}
