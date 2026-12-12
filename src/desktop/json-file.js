// The desktop's small state files under ~/.edith (the open-chat list, the
// tour, the window's place): written whole to a temporary file, then renamed
// over the old one, so a crash mid-write never leaves half a file. Windows
// briefly refusing a file (antivirus, an indexer) is retried (src/store-file.js).
import { readFileSync, renameSync } from "node:fs";
import { retryWhileBusy } from "../store-file.js";
import { readJsonOr, writeWholeFile } from "../core/store.js";

export function writeJsonAtomic(path, data) {
  writeWholeFile(path, JSON.stringify(data));
}

// The file's text, or null when it is missing. Any other failure throws.
export function readStateText(path) {
  try { return retryWhileBusy(() => readFileSync(path, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

// Moves a file that cannot be used out of the way, keeping it for the user.
export function setAsideFile(path, aside) {
  retryWhileBusy(() => renameSync(path, aside));
}

// The parsed file, or null when it is missing or not JSON.
export function readJsonFile(path) {
  return readJsonOr(path, null);
}
