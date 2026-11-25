import {
  readFileSync, readdirSync, existsSync, statSync, lstatSync,
  rmSync, rmdirSync, mkdirSync, renameSync, cpSync,
} from "node:fs";
import { join, basename } from "node:path";
import {
  MAX_SEARCH_RESULTS, MAX_GLOB_RESULTS, DEFAULT_SEARCH_TIMEOUT_MS,
} from "./constants.js";
import {
  resolveAbsPath, describeProtection, describeDestructivePath, isPrivateConfigFile,
  createPrivateFileChecker, sameFile, wildcardToRegExp,
} from "./paths.js";
import { isProbablyBinaryFile, decodeText } from "./binary.js";

// The search worker is killed at DEFAULT_SEARCH_TIMEOUT_MS. Walks stop on
// their own earlier so they can still return partial results.
export const SEARCH_WORK_BUDGET_MS = DEFAULT_SEARCH_TIMEOUT_MS - 5_000;
const SEARCH_BUDGET_LABEL = `${SEARCH_WORK_BUDGET_MS / 1000} second`;

// Shared walking limits keep a search from stalling the agent loop on a huge
// tree. The deadline is a wall-clock budget, not a per-file timeout. This
// list is deliberately conservative: only directories that are near-universally
// build output, dependency trees, or VCS/tooling metadata, never something a
// project might keep source in (e.g. "vendor" is excluded on purpose).
const SKIPPED_DIRECTORIES = new Set([
  ".git", "node_modules", "$RECYCLE.BIN", "System Volume Information",
  ".svn", ".hg", "__pycache__", ".venv", "venv", "dist", "build", ".next", ".cache",
  "bin", "obj", "target", ".gradle", ".idea", ".vs", ".vscode",
  ".pytest_cache", ".tox", ".mypy_cache", ".ruff_cache", "coverage",
  ".turbo", ".parcel-cache", ".nuxt", ".output", ".svelte-kit",
]);

function isSkipped(name, includeSkipped) {
  if (includeSkipped) return false;
  return SKIPPED_DIRECTORIES.has(name);
}

// Wildcard patterns are translated into a regular expression so no external
// program (findstr, Get-ChildItem -Filter, ripgrep) has to be present. Names
// match case-insensitively and support {a,b} alternatives.
export function globToRegExp(pattern) {
  const source = String(pattern ?? "").trim();
  if (!source) throw new Error("A wildcard or name pattern is required.");
  return wildcardToRegExp(source);
}

export function compileSearchPattern(pattern, caseSensitive) {
  const source = String(pattern ?? "");
  if (!source) throw new Error("A search pattern is required.");
  try {
    return new RegExp(source, caseSensitive ? "" : "i");
  } catch (err) {
    throw new Error(`Invalid regular expression: ${err.message}`);
  }
}

function globToMatcher(glob) {
  return glob === undefined ? null : globToRegExp(glob);
}

function walk(root, { includeDirectories = false, onFile, onDirectory, deadline, includeSkipped = false }) {
  const stack = [root];
  let visited = 0;
  let truncated = false;

  while (stack.length) {
    if (deadline && Date.now() > deadline) {
      truncated = true;
      break;
    }

    const directory = stack.pop();
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (++visited > 200_000) {
        truncated = true;
        break;
      }

      const fullPath = join(directory, entry.name);

      if (entry.isDirectory()) {
        if (isSkipped(entry.name, includeSkipped)) continue;
        if (includeDirectories && onDirectory?.(fullPath, entry.name) === false) return { truncated };
        stack.push(fullPath);
      } else if (entry.isFile()) {
        if (onFile?.(fullPath, entry.name) === false) return { truncated };
      }
    }
  }

  return { truncated };
}

export function searchFilesTool(args = {}) {
  const pattern = args.pattern;
  const rootPath = resolveAbsPath(args.path || ".");
  const maxResults = Math.min(
    Math.max(Number.isInteger(args.max_results) && args.max_results > 0 ? args.max_results : 100, 1),
    MAX_SEARCH_RESULTS,
  );
  const deadline = Date.now() + SEARCH_WORK_BUDGET_MS;

  let regex;
  let matcher;
  let isPrivate;
  try {
    isPrivate = createPrivateFileChecker();
    if (isPrivate(rootPath)) return { path: rootPath, error: describeProtection(rootPath) };
    if (!existsSync(rootPath)) return { path: rootPath, error: "Search path does not exist.", complete: false };
    const rootStats = statSync(rootPath);
    if (!rootStats.isFile() && !rootStats.isDirectory()) return { path: rootPath, error: "Search path must be a regular file or directory.", complete: false };
    regex = compileSearchPattern(pattern, args.case_sensitive === true);
    matcher = globToMatcher(args.glob);
  } catch (err) {
    return { error: err.message };
  }

  const matches = [];
  let filesScanned = 0;
  let stopReason = "";

  const inspectFile = (fullPath, name) => {
    if (matches.length >= maxResults) {
      stopReason = `Stopped at ${maxResults} matches (max_results cap).`;
      return false;
    }
    if (matcher && !matcher.test(name)) return undefined;
    let stats;
    try { stats = statSync(fullPath); } catch { return undefined; }
    if (stats.size > 4_000_000 || isPrivate(fullPath, stats)) return undefined;
    if (isProbablyBinaryFile(fullPath)) return undefined;

    filesScanned++;

    let content;
    try {
      content = decodeText(readFileSync(fullPath)).text;
    } catch {
      return undefined;
    }

    const lines = content.split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      if (Date.now() > deadline) {
        stopReason = `Search stopped at the ${SEARCH_BUDGET_LABEL} time budget; results are partial.`;
        return false;
      }
      if (!regex.test(lines[index])) continue;
      matches.push({
        file: fullPath,
        line: index + 1,
        text: lines[index].length > 400 ? `${lines[index].slice(0, 400)}...` : lines[index],
      });
      if (matches.length >= maxResults) {
        stopReason = `Stopped at ${maxResults} matches (max_results cap).`;
        return false;
      }
    }
    return undefined;
  };

  let walkResult;
  try {
    if (existsSync(rootPath) && statSync(rootPath).isFile()) {
      walkResult = { truncated: false };
      inspectFile(rootPath, basename(rootPath));
    } else {
      walkResult = walk(rootPath, { onFile: inspectFile, deadline });
    }
  } catch (err) {
    return { pattern, path: rootPath, error: err.message };
  }

  if (!matches.length) {
    return {
      pattern: String(pattern ?? ""),
      path: rootPath,
      files_scanned: filesScanned,
      matches: [],
      complete: !stopReason && !walkResult?.truncated,
      note: stopReason || (walkResult?.truncated ? "Directory walk was cut short by the search limits." : "No matches found. Widen the pattern or drop the glob filter."),
    };
  }

  return {
    pattern: String(pattern ?? ""),
    path: rootPath,
    files_scanned: filesScanned,
    match_count: matches.length,
    matches,
    complete: !stopReason && !walkResult?.truncated,
    ...(stopReason ? { note: stopReason } : {}),
    ...(walkResult?.truncated && !stopReason ? { note: "Directory walk was cut short by the search limits." } : {}),
  };
}

export function findFilesTool(args = {}) {
  const rootPath = resolveAbsPath(args.path || ".");
  const maxResults = Math.min(
    Math.max(Number.isInteger(args.max_results) && args.max_results > 0 ? args.max_results : 100, 1),
    MAX_GLOB_RESULTS,
  );
  const includeDirectories = args.include_directories === true;

  // A pattern with no wildcard becomes an exact, case-insensitive name match,
  // so "main.js" does not accidentally become a substring search.
  let matcher;
  try {
    matcher = globToMatcher(String(args.pattern ?? "").trim());
    if (!existsSync(rootPath)) return { path: rootPath, error: "Search path does not exist.", complete: false };
    const rootStats = statSync(rootPath);
    if (!rootStats.isFile() && !rootStats.isDirectory()) return { path: rootPath, error: "Search path must be a regular file or directory.", complete: false };
  } catch (err) {
    return { error: err.message };
  }

  const found = [];
  // capped: stopped at max_results. cutShort: the walk ran out of its time or
  // entry budget, so names may exist that were never reached.
  let capped = false, cutShort = false;
  const collect = (fullPath, name) => {
    if (matcher.test(name)) {
      found.push(fullPath);
      if (found.length >= maxResults) {
        capped = true;
        return false;
      }
    }
    return undefined;
  };

  try {
    if (existsSync(rootPath) && !statSync(rootPath).isDirectory()) {
      if (matcher.test(basename(rootPath))) found.push(rootPath);
    } else {
      const result = walk(rootPath, {
        includeDirectories,
        onFile: collect,
        onDirectory: collect,
        deadline: Date.now() + SEARCH_WORK_BUDGET_MS,
      });
      cutShort = !capped && result.truncated === true;
    }
  } catch (err) {
    return { pattern: String(args.pattern ?? ""), path: rootPath, error: err.message };
  }

  return {
    pattern: String(args.pattern ?? ""),
    path: rootPath,
    count: found.length,
    files: found,
    complete: !capped && !cutShort,
    ...(capped ? { truncated: true, note: `Stopped at ${maxResults} results (max_results cap).` } : {}),
    ...(cutShort ? { truncated: true, note: "Directory walk was cut short by the search limits; names may exist that were not reached. Search a narrower directory." } : {}),
    ...(found.length || cutShort ? {} : { note: "No names matched. Widen the pattern or search a different directory." }),
  };
}

export function fileInfoTool(args = {}) {
  const target = resolveAbsPath(args.path || ".");
  let stats;
  try {
    stats = lstatSync(target);
  } catch (err) {
    return { path: target, exists: false, error: err.message };
  }

  const info = {
    path: target,
    exists: true,
    type: stats.isDirectory() ? "dir" : stats.isSymbolicLink() ? "link" : stats.isFile() ? "file" : "other",
    size_bytes: stats.size,
    modified: stats.mtime.toISOString(),
    created: stats.birthtime?.toISOString?.() ?? null,
  };

  if (isProtectedLookup(target)) {
    info.note = describeProtection(target) || "EDITH internal path.";
  }

  if (stats.isDirectory()) {
    try {
      info.entries = readdirSync(target).length;
    } catch {}
    return info;
  }

  if (stats.isFile() && !isPrivateConfigFile(target)) {
    const binary = isProbablyBinaryFile(target);
    info.binary = binary;
    if (!binary && stats.size <= 4_000_000) {
      try {
        const content = decodeText(readFileSync(target)).text;
        info.lines = content.split(/\r?\n/).length;
        info.characters = content.length;
        info.crlf = content.includes("\r\n");
      } catch {}
    }
  }

  return info;
}

function isProtectedLookup(path) {
  return Boolean(describeProtection(path));
}

export function deletePathTool(args = {}) {
  const target = resolveAbsPath(args.path || ".");
  const recursive = args.recursive === true;

  if (target === resolveAbsPath(".")) {
    return { path: target, error: "Refusing to delete the working directory itself." };
  }
  const protection = describeDestructivePath(target);
  if (protection) return { path: target, error: protection };

  let stats;
  try {
    stats = lstatSync(target);
  } catch (err) {
    return { path: target, exists: false, error: err.message };
  }

  if (stats.isDirectory()) {

    let entries = [];
    try {
      entries = readdirSync(target);
    } catch {}
    if (entries.length > 0 && !recursive) {
      return {
        path: target,
        error: `Directory is not empty (${entries.length} entries). Pass recursive: true to delete it and its contents.`,
      };
    }
  }

  try {
    if (stats.isDirectory() && !recursive) rmdirSync(target);
    else rmSync(target, { recursive, force: true });
    return {
      path: target,
      action: stats.isDirectory() ? "directory_deleted" : "file_deleted",
      deleted_type: stats.isDirectory() ? "dir" : "file",
      size_bytes: stats.isDirectory() ? null : stats.size,
    };
  } catch (err) {
    return { path: target, error: err.message };
  }
}

export function movePathTool(args = {}) {
  const source = resolveAbsPath(args.source || "");
  const destination = resolveAbsPath(args.destination || "");

  if (!args.source || !args.destination) {
    return { error: "move_path needs both source and destination." };
  }
  const protection = describeDestructivePath(source) || describeDestructivePath(destination);
  if (protection) return { source, destination, error: protection };

  try {
    if (!existsSync(source)) return { source, destination, error: `Source does not exist: ${source}` };
    if (existsSync(destination) && !isCaseOnlyRename(source, destination)) {
      return { source, destination, error: `Destination already exists: ${destination}. EDITH never overwrites on move.` };
    }
    try {
      renameSync(source, destination);
    } catch (err) {
      if (err.code !== "EXDEV") throw err;
      copyThenRemove(source, destination);
      return { source, destination, action: "moved", note: "Moved across volumes by copying and then deleting the source." };
    }
    return { source, destination, action: "moved" };
  } catch (err) {
    return { source, destination, error: err.message };
  }
}

// On case-insensitive filesystems "Report.txt" -> "report.txt" names the same
// entry, so the destination "exists". Allow that only for the very same file.
function isCaseOnlyRename(source, destination) {
  return source !== destination && source.toLowerCase() === destination.toLowerCase() &&
    sameFile(source, destination);
}

// rename cannot cross drives or volumes (EXDEV). Copy without overwriting,
// then delete the source; a failed copy removes only what it created.
function copyThenRemove(source, destination) {
  try {
    cpSync(source, destination, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
  } catch (err) {
    try { rmSync(destination, { recursive: true, force: true }); } catch {}
    throw new Error(`Cross-volume move failed while copying; the source was not changed: ${err.message}`);
  }
  rmSync(source, { recursive: true, force: true });
}

export function makeDirectoryTool(args = {}) {
  const target = resolveAbsPath(args.path || "");
  if (!args.path) return { error: "make_directory needs a path." };
  const protection = describeProtection(target);
  if (protection) return { path: target, error: protection };
  try {
    const existed = existsSync(target);
    mkdirSync(target, { recursive: true });
    return { path: target, action: existed ? "directory_ready" : "directory_created" };
  } catch (err) {
    return { path: target, error: err.message };
  }
}
