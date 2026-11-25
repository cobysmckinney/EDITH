// Which release's feature tour the user has seen, kept in
// ~/.edith/desktop-tour.json. The renderer decides what to show from it:
// the full tour when none was seen, what is new after an update.
import { mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";

const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;

function readSeenVersion(path) {
  try {
    const seen = JSON.parse(readFileSync(path, "utf8")).seenVersion;
    return typeof seen === "string" && VERSION.test(seen) ? seen : null;
  } catch { return null; }
}

function writeAtomically(path, data) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
    renameSync(temporary, path);
  } finally { try { unlinkSync(temporary); } catch { /* renamed */ } }
}

// version: the installed release. markSeen() records it; the renderer never
// chooses which version is written.
export function createTourStore(path, version) {
  const view = () => ({ version, seenVersion: readSeenVersion(path) });
  return {
    view,
    markSeen() {
      writeAtomically(path, { version: 1, seenVersion: version });
      return view();
    },
  };
}
