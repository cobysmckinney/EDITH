// The desktop's small state files under ~/.edith (the open-chat list, the
// tour, the window's place): written whole to a temporary file, then renamed
// over the old one, so a crash mid-write never leaves half a file.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function writeJsonAtomic(path, data) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, path);
  } finally { try { unlinkSync(temporary); } catch { /* renamed */ } }
}

// The parsed file, or null when it is missing or not JSON.
export function readJsonFile(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}
