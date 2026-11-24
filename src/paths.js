import { realpathSync, statSync, readdirSync } from "node:fs";
import { join, isAbsolute, resolve as _resolve, dirname, parse, basename, relative } from "node:path";
import { homedir } from "node:os";
import {
  CONFIG_PATH, CONFIG_DIR, LEGACY_NOTES_PATH, AGENTS_PATH, SESSION_DIR, SCRATCH_DIR,
} from "./constants.js";

// Path resolution and safety checks live here so the file tools and the
// read/edit tools share one definition of "the user's own configuration".

export function expandHome(value) {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

export function resolveAbsPath(pathStr) {
  const expanded = expandHome(String(pathStr));
  return isAbsolute(expanded) ? expanded : _resolve(process.cwd(), expanded);
}

export function canonicalPath(value) {
  let result;
  try {
    result = realpathSync(value);
  } catch {
    // Resolve the nearest existing parent too: new files below a directory
    // symlink must receive the same protection as existing targets.
    const absolute = _resolve(value);
    const parent = dirname(absolute);
    result = parent === absolute ? absolute : join(canonicalPath(parent), basename(absolute));
  }
  return process.platform === "win32" ? result.toLowerCase() : result;
}

export function sameFile(pathA, pathB) {
  if (canonicalPath(pathA) === canonicalPath(pathB)) return true;
  try {
    const a = statSync(pathA);
    const b = statSync(pathB);
    return a.ino !== 0 && a.ino === b.ino && a.dev === b.dev;
  } catch {
    return false;
  }
}

export function isPrivateConfigFile(path) {
  if ([CONFIG_PATH, LEGACY_NOTES_PATH, join(CONFIG_DIR, "connections.json")].some((candidate) => sameFile(path, candidate)) ||
      containsPath(canonicalPath(SESSION_DIR), canonicalPath(resolveAbsPath(path)))) return true;

  // realpath resolves symlinks, not hardlinks. Only multiply linked files need
  // the identity scan; refresh each time so new checkpoints are protected too.
  let target;
  try { target = statSync(path); } catch { return false; }
  if (!target.isFile() || target.nlink <= 1) return false;
  try {
    for (const entry of readdirSync(SESSION_DIR)) {
      try {
        const candidate = statSync(join(SESSION_DIR, entry));
        if (target.ino !== 0 && target.ino === candidate.ino && target.dev === candidate.dev) return true;
      } catch (err) {
        if (err.code !== "ENOENT") return true; // Cannot establish privacy safely.
      }
    }
  } catch (err) {
    if (err.code !== "ENOENT") return true;
  }
  return false;
}

export function isSettingsFile(path) {
  return [CONFIG_PATH, LEGACY_NOTES_PATH, AGENTS_PATH].some((candidate) =>
    sameFile(path, candidate)
  );
}

// Anything the user manages through /settings, /agents, or saved sessions is off
// limits to destructive tools. Matching is done on canonical paths so a symlink
// or a ".." segment cannot slip past the check.
const protectedRoots = () => [CONFIG_PATH, LEGACY_NOTES_PATH, AGENTS_PATH, SESSION_DIR, CONFIG_DIR, SCRATCH_DIR];

function containsPath(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel));
}

export function isProtectedPath(path) {
  const target = canonicalPath(resolveAbsPath(path));
  return protectedRoots().some((root) =>
    containsPath(canonicalPath(root), target) || sameFile(path, root));
}

// Used for deletes and moves, where removing a parent also removes protection.
export function describeDestructivePath(path) {
  const protection = describeProtection(path);
  if (protection) return protection;
  const target = canonicalPath(resolveAbsPath(path));
  if (protectedRoots().some((root) => containsPath(target, canonicalPath(root)))) {
    return "Refusing to remove or move a directory containing EDITH user-managed files.";
  }
  return describeDeletionHazard(path);
}

export function describeProtection(path) {
  if (isPrivateConfigFile(path)) return "EDITH private configuration is not exposed to the model.";
  if (isSettingsFile(path)) return "EDITH settings and AGENTS.md are user-managed. Use /settings or /agents instead.";
  if (isProtectedPath(path)) return "EDITH's own configuration, skills, tools, and session files are user-managed.";
  return "";
}

// Refuse to remove a directory that contains the workspace, the home directory,
// or a filesystem root: a mistaken recursive delete there would be unrecoverable.
export function describeDeletionHazard(path) {
  const target = canonicalPath(resolveAbsPath(path));
  const forbidden = [process.cwd(), homedir()];
  for (const candidate of forbidden) {
    const canonical = canonicalPath(candidate);
    if (target === canonical) {
      return `refusing to delete ${resolveAbsPath(path)}: it is the ${candidate === process.cwd() ? "current workspace" : "home directory"}.`;
    }
    if (canonical.startsWith(target + "\\") || canonical.startsWith(target + "/")) {
      return `refusing to delete ${resolveAbsPath(path)}: it contains the ${candidate === process.cwd() ? "current workspace" : "home directory"}.`;
    }
  }
  const root = canonicalPath(parse(resolveAbsPath(path)).root);
  if (target === root) return "refusing to delete a filesystem root.";
  return "";
}
