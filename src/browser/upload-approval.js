// What an approval shows for an upload (the browser tool's `upload`). The
// prompt is the only place the user sees what leaves the computer, so every
// file is named by its full path, one a line. No Electron: used by the
// desktop's browser view (the text) and the browser feature (effect, risk).
import { plainLine } from "../approval-wording.js";

export const MAX_SHOWN_PATH_CHARS = 200;
// Of a path too long to show: how much of its start is kept. The rest of the
// room goes to its end, where the file's name is.
const PATH_HEAD_CHARS = 60;

// A path as one line: a long one loses its middle, never its start or its
// end. Line breaks and direction-changing characters in a name become spaces.
export function shownPath(path) {
  const chars = Array.from(plainLine(String(path), Number.MAX_SAFE_INTEGER));
  if (chars.length <= MAX_SHOWN_PATH_CHARS) return chars.join("");
  const tail = MAX_SHOWN_PATH_CHARS - PATH_HEAD_CHARS - 1;
  return `${chars.slice(0, PATH_HEAD_CHARS).join("")}…${chars.slice(-tail).join("")}`;
}

const fileCount = (count) => `${count} file${count === 1 ? "" : "s"}`;

export function uploadApprovalText(files, target) {
  return [`Attach ${fileCount(files.length)} to ${target}:`, ...files.map(shownPath)].join("\n");
}

export function uploadEffect(args, site) {
  const count = args.files.length;
  return { kind: "share", what: `Send ${fileCount(count)} from this computer to the site`, where: site || "A page in Wingman's browser",
    count, undo: "Cannot be undone from Wingman: the site receives it", undoable: "no" };
}

// A finding makes the card keep the exact request (the paths) in view beside
// the effect's lines, not under Details, and Don't allow its default.
export const UPLOAD_RISK = Object.freeze({ findings: Object.freeze([Object.freeze({
  category: "data_transfer", label: "Sends files from this computer", reason: "Check each path: the site receives what the file holds.",
})]) });
