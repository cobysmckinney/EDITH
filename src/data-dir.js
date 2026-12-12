// Where Wingman keeps its data: the one place that decides it. Everything
// else takes the folder from here (CONFIG_DIR in src/constants.js is
// DATA_DIR) and names it to people as DATA_DIR_LABEL, so the folder can
// move (#765) without a hard-coded path left behind.
//
// Nothing here creates or moves a folder. Today the answer is ~/.edith on
// every copy that has not been told otherwise.
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

// The folder Wingman has always used, and the one it moves to. Both stay
// protected by name in the safety checks whichever is in use, so a command
// or skill aimed at the other one is still caught.
export const LEGACY_DATA_FOLDER_NAME = ".edith";
export const DATA_FOLDER_NAME = ".wingman";
export const DATA_FOLDER_NAMES = Object.freeze([LEGACY_DATA_FOLDER_NAME, DATA_FOLDER_NAME]);
// "wingman" is a common tool name, so ~/.wingman is Wingman's only when it
// holds this file. A stranger's ~/.wingman is never adopted.
export const DATA_FOLDER_MARKER = ".wingman-data";
// The one WINGMAN_ variable this release reads: an absolute folder that
// replaces the default.
export const DATA_DIR_VARIABLE = "WINGMAN_HOME";

function isFile(path) {
  try { return statSync(path).isFile(); } catch { return false; }
}

// The data folder, in order: WINGMAN_HOME (absolute paths only; anything
// else is ignored); ~/.wingman when it holds the marker file; ~/.edith.
export function dataDir({ home = homedir(), env = process.env, fileExists = isFile } = {}) {
  const chosen = String(env?.[DATA_DIR_VARIABLE] ?? "").trim();
  if (chosen && isAbsolute(chosen)) return resolve(chosen);
  const moved = join(home, DATA_FOLDER_NAME);
  if (fileExists(join(moved, DATA_FOLDER_MARKER))) return moved;
  return join(home, LEGACY_DATA_FOLDER_NAME);
}

// The folder as people read it: relative to ~ with forward slashes
// ("~/.edith"), or the full path when it is outside the home folder.
export function dataDirLabel(dir, { home = homedir() } = {}) {
  const rest = relative(resolve(home), resolve(dir));
  if (!rest) return "~";
  if (rest === ".." || rest.startsWith(`..${sep}`) || isAbsolute(rest)) return resolve(dir);
  return `~/${rest.split(sep).join("/")}`;
}

export const DATA_DIR = dataDir();
export const DATA_DIR_LABEL = dataDirLabel(DATA_DIR);

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A regular expression source matching a mention of the data folder by
// name, for the checks that protect it in text (src/command-safety.js,
// src/learning/safety.js): .edith, .wingman, and the resolved folder's own
// name. A name without a leading dot is matched only right after a path
// separator, so a folder named like an ordinary word is not matched
// everywhere that word appears. lowerCase is for text already lowercased.
export function dataFolderNamePattern(dir = DATA_DIR, { lowerCase = false } = {}) {
  const own = basename(dir);
  const names = [...new Set([...DATA_FOLDER_NAMES, own].filter(Boolean).map((name) => (lowerCase ? name.toLowerCase() : name)))];
  return names.map((name) => (name.startsWith(".") ? escapeRegExp(name) : `(?<=[\\\\/])${escapeRegExp(name)}`)).join("|");
}
