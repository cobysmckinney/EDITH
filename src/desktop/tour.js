// Which release's feature tour the user has seen, kept in
// ~/.edith/desktop-tour.json. The renderer decides what to show from it:
// the full tour when none was seen, the What's new card after an update
// (#736), with the release notes the installed release carries.
import { readFileSync } from "node:fs";
import { writeJsonAtomic } from "./json-file.js";

const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;

function readSeenVersion(path) {
  try {
    const seen = JSON.parse(readFileSync(path, "utf8")).seenVersion;
    return typeof seen === "string" && VERSION.test(seen) ? seen : null;
  } catch { return null; }
}

// version: the installed release. markSeen() records it; the renderer never
// chooses which version is written. notes: that release's notes
// (releaseNotesOf in src/update/release.js), "" when it has none.
export function createTourStore(path, version, notes = "") {
  const view = () => ({ version, seenVersion: readSeenVersion(path), notes: typeof notes === "string" ? notes : "" });
  return {
    view,
    markSeen() {
      writeJsonAtomic(path, { version: 1, seenVersion: version });
      return view();
    },
  };
}
