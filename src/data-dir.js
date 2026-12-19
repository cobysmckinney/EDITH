// One resolver for runtime paths, tool safeguards and labels. A host moves
// an old data folder or restores its link in data-folder-move.js before
// opening stores. A marked install keeps its location across rebrands.
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

export const LEGACY_DATA_FOLDER_NAME = ".edith";
const PREVIOUS_FOLDER = ".wingman";
export const DATA_FOLDER_NAME = ".orion";
export const DATA_FOLDER_MARKER = ".orion-data";
export const DATA_FOLDER_NAMES = Object.freeze([LEGACY_DATA_FOLDER_NAME, PREVIOUS_FOLDER, DATA_FOLDER_NAME]);
export const DATA_DIR_VARIABLE = "ORION_HOME";
export const DATA_DIR_VARIABLES = Object.freeze([DATA_DIR_VARIABLE, "WINGMAN_HOME"]);

// 6.4 never had a home override. A relative path is never an override.
export function chosenDataVariable(env) {
  return DATA_DIR_VARIABLES.find(name => isAbsolute(String(env?.[name] ?? "").trim()));
}

export const folderMarker = path => basename(path) === PREVIOUS_FOLDER ? ".wingman-data" : DATA_FOLDER_MARKER;

// An established installation stays where it is. Only a marked folder
// belongs to the app. A similarly named directory may be another program's.
export function markedDataDir(home, fileExists = isFile) {
  for (const name of [DATA_FOLDER_NAME, PREVIOUS_FOLDER]) {
    const folder = join(home, name);
    if (fileExists(join(folder, folderMarker(folder)))) return folder;
  }
  return null;
}

function isFile(path) {
  try { return statSync(path).isFile(); } catch { return false; }
}

// Prefer an explicit home, then a marked install, then the legacy path.
export function dataDir({ home = homedir(), env = process.env, fileExists = isFile } = {}) {
  const name = chosenDataVariable(env);
  if (name) return resolve(String(env[name]).trim());
  return markedDataDir(home, fileExists) ?? join(home, LEGACY_DATA_FOLDER_NAME);
}

// Protect every possible data root, including inactive overrides. An
// unmarked directory might become active after just one file is written.
export function dataDirCandidates({ current = DATA_DIR, home = homedir(), env = process.env } = {}) {
  const folders = [current, ...DATA_FOLDER_NAMES.map((name) => join(home, name))];
  for (const name of DATA_DIR_VARIABLES) {
    const value = String(env?.[name] ?? "").trim();
    if (isAbsolute(value)) folders.push(value);
  }
  return [...new Set(folders.map((folder) => resolve(folder)))];
}

// The folder as people read it: relative to ~ with forward slashes
// ("~/.edith"), or the full path when it is outside the home folder.
export function dataDirLabel(dir, { home = homedir() } = {}) {
  const rest = relative(resolve(home), resolve(dir));
  if (!rest) return "~";
  if (rest === ".." || rest.startsWith(`..${sep}`) || isAbsolute(rest)) return resolve(dir);
  return `~/${rest.split(sep).join("/")}`;
}

// Resolved when this module loads, and again (settleDataDir) right after the
// move at a host's start: src/main.js loads this module before run(), and
// the move happens in run(), before any module that reads these
// (src/constants.js and the rest) is loaded.
export let DATA_DIR = dataDir();
export let DATA_DIR_LABEL = dataDirLabel(DATA_DIR);

export function settleDataDir() {
  DATA_DIR = dataDir();
  DATA_DIR_LABEL = dataDirLabel(DATA_DIR);
  return DATA_DIR;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A regular expression source matching a mention of the data folder by
// name, for the checks that protect it in text (src/command-safety.js,
// src/learning/safety.js): .edith, .wingman, .orion, and the resolved folder's own
// name. A name without a leading dot is matched only right after a path
// separator, so a folder named like an ordinary word is not matched
// everywhere that word appears. lowerCase is for text already lowercased.
export function dataFolderNamePattern(dir = DATA_DIR, { lowerCase = false } = {}) {
  const own = basename(dir);
  const names = [...new Set([...DATA_FOLDER_NAMES, own].filter(Boolean).map((name) => (lowerCase ? name.toLowerCase() : name)))];
  return names.map((name) => (name.startsWith(".") ? escapeRegExp(name) : `(?<=[\\\\/])${escapeRegExp(name)}`)).join("|");
}
