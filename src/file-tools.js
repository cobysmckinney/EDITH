import {
  readFileSync, readdirSync, existsSync, statSync, lstatSync,
  rmdirSync, mkdirSync, mkdtempSync, renameSync, cpSync, copyFileSync, readlinkSync, symlinkSync,
  chmodSync, utimesSync, linkSync, unlinkSync, constants as fsConstants,
} from "node:fs";
import { copyFile, cp, link, mkdtemp, readdir, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { removeTree, removeTreeSync } from "./core/remove-tree.js";
import { deleteApprovalChanged, moveSourceRevision } from "./file-change-preview.js";
import { retryBusyFile, retryBusyFileSync } from "./file-destination.js";
import { beforeFileChange, rememberFileChange } from "./file-undo.js";
import { join, basename, dirname, relative } from "node:path";
import {
  MAX_SEARCH_RESULTS, MAX_GLOB_RESULTS, DEFAULT_SEARCH_TIMEOUT_MS,
} from "./constants.js";
import {
  resolveAbsPath, describeProtection, describeDestructivePath, isPrivateConfigFile,
  createPrivateFileChecker, holdsConfigDirectory, sameFile, wildcardToRegExp, isOtherConversationResultPath,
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

// A walk reads files up to the first limit so one huge log cannot use up the
// time budget. A file named as the search path is deliberate, so it is read
// up to read_file's limit.
const MAX_WALKED_FILE_BYTES = 4_000_000;
const MAX_NAMED_FILE_BYTES = 32_000_000;
const MAX_LISTED_SKIPPED_FOLDERS = 20;

const counted = (count, noun) => `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;

// What a search left out, for its result. "No matches" must not read as "not
// there" when part of the tree was never looked at: the result names it,
// says how to include it, and is not complete. Binary files are the
// exception: a text search has nothing to find in them, so they are counted
// without making the result incomplete.
function describeSkipped({ folders = [], moreFolders = 0, unreadable = 0, largeFiles = 0, binaryFiles = 0 }) {
  const skipped = {};
  const parts = [];
  if (folders.length) {
    skipped.folders = folders;
    if (moreFolders) skipped.more_folders = moreFolders;
    parts.push(`${counted(folders.length + moreFolders, "folder")} skipped by default (include_skipped: true searches them)`);
  }
  if (largeFiles) {
    skipped.large_files = largeFiles;
    parts.push(`${counted(largeFiles, "file")} over ${MAX_WALKED_FILE_BYTES / 1_000_000} MB (pass one as path to search it)`);
  }
  if (unreadable) {
    skipped.unreadable = unreadable;
    parts.push(`${counted(unreadable, "item")} that could not be read`);
  }
  if (binaryFiles) {
    skipped.binary_files = binaryFiles;
    parts.push(`${counted(binaryFiles, "binary file")} (extract_document reads PDF and Office files)`);
  }
  return {
    fields: parts.length ? { skipped } : {},
    note: parts.length ? `Not searched: ${parts.join("; ")}.` : "",
    incomplete: Boolean(folders.length || largeFiles || unreadable),
  };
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

// Returns whether the walk was cut short, and what it did not enter: `folders`
// (paths below root that are skipped by default, the first few by name and
// the rest as a count) and the number of folders that could not be listed.
function walk(root, { includeDirectories = false, onFile, onDirectory, deadline, includeSkipped = false }) {
  const stack = [root];
  let visited = 0;
  const outcome = { truncated: false, folders: [], moreFolders: 0, unreadable: 0 };

  while (stack.length) {
    if (deadline && Date.now() > deadline) {
      outcome.truncated = true;
      break;
    }

    const directory = stack.pop();
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      outcome.unreadable++;
      continue;
    }

    for (const entry of entries) {
      if (++visited > 200_000) {
        outcome.truncated = true;
        break;
      }

      const fullPath = join(directory, entry.name);

      if (entry.isDirectory()) {
        // A skipped folder can still be found by its name; it is not entered.
        if (includeDirectories && onDirectory?.(fullPath, entry.name) === false) return outcome;
        if (!isSkipped(entry.name, includeSkipped)) stack.push(fullPath);
        else if (outcome.folders.length < MAX_LISTED_SKIPPED_FOLDERS) outcome.folders.push(relative(root, fullPath));
        else outcome.moreFolders++;
      } else if (entry.isFile()) {
        if (onFile?.(fullPath, entry.name) === false) return outcome;
      }
    }
  }

  return outcome;
}

// Keep the match in view even on a single-line file. If the match itself
// is wider than the excerpt, show its beginning.
function searchExcerpt(line, match) {
  const width = 400;
  if (line.length <= width) return line;
  const before = Math.max(0, Math.floor((width - match[0].length) / 2));
  let start = Math.max(0, Math.min(match.index - before, line.length - width));
  let end = start + width;
  if (start > 0 && (line.charCodeAt(start) & 0xfc00) === 0xdc00) start--;
  if ((line.charCodeAt(end - 1) & 0xfc00) === 0xd800) end++;
  return (start ? "..." : "") + line.slice(start, end) + (end < line.length ? "..." : "");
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
  let rootStats;
  try {
    isPrivate = createPrivateFileChecker();
    if (isPrivate(rootPath)) return { path: rootPath, error: describeProtection(rootPath) };
    if (!existsSync(rootPath)) return { path: rootPath, error: "Search path does not exist.", complete: false };
    rootStats = statSync(rootPath);
    if (!rootStats.isFile() && !rootStats.isDirectory()) return { path: rootPath, error: "Search path must be a regular file or directory.", complete: false };
    regex = compileSearchPattern(pattern, args.case_sensitive === true);
    matcher = globToMatcher(args.glob);
  } catch (err) {
    return { error: err.message };
  }

  const matches = [];
  let filesScanned = 0;
  let stopReason = "";
  const left = { largeFiles: 0, binaryFiles: 0, unreadable: 0 };
  const namedFile = rootStats.isFile();
  if (namedFile) {
    // The file the model asked about: say why it cannot be searched instead
    // of answering "no matches" about a file that was never read.
    if (rootStats.size > MAX_NAMED_FILE_BYTES) {
      return { pattern: String(pattern ?? ""), path: rootPath, size_bytes: rootStats.size, complete: false,
        error: `File is larger than the ${MAX_NAMED_FILE_BYTES / 1_000_000} MB search_files limit, so it was not searched. Use run_shell for a targeted search.` };
    }
    if (isProbablyBinaryFile(rootPath)) {
      return { pattern: String(pattern ?? ""), path: rootPath, complete: false,
        error: "File looks like binary data, so it was not searched. extract_document reads PDF and Office files; use run_shell for other formats." };
    }
  }

  const inspectFile = (fullPath, name) => {
    if (matches.length >= maxResults) {
      stopReason = `Stopped at ${maxResults} matches (max_results cap).`;
      return false;
    }
    if (matcher && !matcher.test(name)) return undefined;
    let stats;
    try { stats = statSync(fullPath); } catch { left.unreadable++; return undefined; }
    // Private files are left out without a trace: they are not the model's to search.
    if (isPrivate(fullPath, stats)) return undefined;
    if (!namedFile) {
      if (stats.size > MAX_WALKED_FILE_BYTES) { left.largeFiles++; return undefined; }
      if (isProbablyBinaryFile(fullPath)) { left.binaryFiles++; return undefined; }
    }

    filesScanned++;

    let content;
    try {
      content = decodeText(readFileSync(fullPath)).text;
    } catch {
      filesScanned--;
      left.unreadable++;
      return undefined;
    }

    // Walk one line at a time, including the empty line after a final LF.
    let start = 0;
    for (let number = 1; ; number++) {
      if (Date.now() > deadline) {
        stopReason = `Search stopped at the ${SEARCH_BUDGET_LABEL} time budget; results are partial.`;
        return false;
      }
      const lf = content.indexOf("\n", start);
      const end = lf < 0 ? content.length : content[lf - 1] === "\r" ? lf - 1 : lf;
      const line = content.slice(start, end);
      const match = regex.exec(line);
      if (match) matches.push({ file: fullPath, line: number, text: searchExcerpt(line, match) });
      if (matches.length >= maxResults) {
        stopReason = `Stopped at ${maxResults} matches (max_results cap).`;
        return false;
      }
      if (lf < 0) break;
      start = lf + 1;
    }
    return undefined;
  };

  let walkResult = { truncated: false };
  try {
    if (namedFile) inspectFile(rootPath, basename(rootPath));
    else walkResult = walk(rootPath, { onFile: inspectFile, deadline, includeSkipped: args.include_skipped === true });
  } catch (err) {
    return { pattern, path: rootPath, error: err.message };
  }

  const skipped = describeSkipped({ ...walkResult, ...left, unreadable: left.unreadable + (walkResult.unreadable ?? 0) });
  const limit = stopReason || (walkResult.truncated ? "Directory walk was cut short by the search limits." : "");
  const nothing = skipped.note ? "No matches in what was searched." : "No matches found. Widen the pattern or drop the glob filter.";
  const note = [limit || (matches.length ? "" : nothing), skipped.note].filter(Boolean).join(" ");

  return {
    pattern: String(pattern ?? ""),
    path: rootPath,
    files_scanned: filesScanned,
    ...(matches.length ? { match_count: matches.length } : {}),
    matches,
    complete: !limit && !skipped.incomplete,
    ...skipped.fields,
    ...(note ? { note } : {}),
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

  let walkResult = {};
  try {
    if (existsSync(rootPath) && !statSync(rootPath).isDirectory()) {
      if (matcher.test(basename(rootPath))) found.push(rootPath);
    } else {
      walkResult = walk(rootPath, {
        includeDirectories,
        onFile: collect,
        onDirectory: collect,
        deadline: Date.now() + SEARCH_WORK_BUDGET_MS,
        includeSkipped: args.include_skipped === true,
      });
      cutShort = !capped && walkResult.truncated === true;
    }
  } catch (err) {
    return { pattern: String(args.pattern ?? ""), path: rootPath, error: err.message };
  }

  const skipped = describeSkipped(walkResult);
  const limit = capped ? `Stopped at ${maxResults} results (max_results cap).`
    : cutShort ? "Directory walk was cut short by the search limits; names may exist that were not reached. Search a narrower directory." : "";
  const nothing = skipped.note ? "No names matched in what was searched." : "No names matched. Widen the pattern or search a different directory.";
  const note = [limit || (found.length ? "" : nothing), skipped.note].filter(Boolean).join(" ");

  return {
    pattern: String(args.pattern ?? ""),
    path: rootPath,
    count: found.length,
    files: found,
    complete: !limit && !skipped.incomplete,
    ...(limit ? { truncated: true } : {}),
    ...skipped.fields,
    ...(note ? { note } : {}),
  };
}

// --- Listing a folder ----------------------------------------------------------

const DEFAULT_LIST_ITEMS = 200;
const MAX_LIST_ITEMS = 500;
// Ordering by date or size reads the details of every entry first.
const MAX_SORTED_ENTRIES = 20_000;
const LIST_ORDERS = ["name", "modified", "size"];

function entryType(entry) {
  return entry.isDirectory() ? "dir" : entry.isSymbolicLink() ? "link" : entry.isFile() ? "file" : "other";
}

// One entry as the model sees it. Whole seconds tell files apart and keep a
// long listing short; a folder's own size says nothing about its contents,
// so only files have one. An entry that cannot be read keeps its name and type.
function describeEntry(directory, entry) {
  const described = { name: entry.name, type: entryType(entry) };
  try {
    const stats = lstatSync(join(directory, entry.name));
    if (described.type === "file") described.size_bytes = stats.size;
    described.modified = stats.mtime.toISOString().replace(/\.\d+Z$/, "Z");
  } catch {}
  return described;
}

// The same order on every system: by name without regard to case.
function byName(a, b) {
  const left = a.name.toLowerCase(), right = b.name.toLowerCase();
  return left < right ? -1 : left > right ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}
// Newest or largest first; entries without the detail come last, by name.
const descendingBy = (field) => (a, b) => {
  if (a[field] === undefined || b[field] === undefined) return (a[field] === undefined) - (b[field] === undefined) || byName(a, b);
  return a[field] < b[field] ? 1 : a[field] > b[field] ? -1 : byName(a, b);
};
const LIST_COMPARATORS = { modified: descendingBy("modified"), size: descendingBy("size_bytes") };

function wholeNumber(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

export function listFilesTool(args = {}) {
  const fullPath = resolveAbsPath(args.path || ".");
  const order = args.sort ?? "name";
  if (!LIST_ORDERS.includes(order)) return { path: fullPath, error: `sort must be one of: ${LIST_ORDERS.join(", ")}.` };
  const start = wholeNumber(args.start, 1);
  const maxItems = Math.min(wholeNumber(args.max_items, DEFAULT_LIST_ITEMS), MAX_LIST_ITEMS);
  // Another chat's saved tool results, and the folder of every chat's, are
  // not listed either (src/paths.js).
  if (isOtherConversationResultPath(fullPath)) return { path: fullPath, error: describeProtection(fullPath) };

  try {
    const entries = readdirSync(fullPath, { withFileTypes: true });
    const total = entries.length;
    if (start > Math.max(total, 1)) {
      return { path: fullPath, total_items: total, error: `start ${start} is past the end of the listing (${total} entries).` };
    }
    let page;
    if (order === "name") {
      // Only the entries of this page are looked up.
      page = entries.sort(byName).slice(start - 1, start - 1 + maxItems).map((entry) => describeEntry(fullPath, entry));
    } else {
      if (total > MAX_SORTED_ENTRIES) {
        return { path: fullPath, total_items: total,
          error: `This folder has ${total.toLocaleString("en-US")} entries; ordering by ${order} is limited to ${MAX_SORTED_ENTRIES.toLocaleString("en-US")}. List it by name, or narrow it with find_files.` };
      }
      page = entries.map((entry) => describeEntry(fullPath, entry)).sort(LIST_COMPARATORS[order]).slice(start - 1, start - 1 + maxItems);
    }
    const end = start - 1 + page.length;
    return {
      path: fullPath,
      total_items: total,
      start,
      files: page,
      ...(end < total ? {
        truncated: true,
        next_start: end + 1,
        note: `Entries ${start}-${end} of ${total}, ordered by ${order}. Pass start ${end + 1} for the next page.`,
      } : {}),
    };
  } catch (err) {
    return { path: fullPath, error: err.message };
  }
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
    info.note = describeProtection(target) || "Orion internal path.";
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
    return { path: target, ...(err.code === "ENOENT" ? { exists: false } : {}), error: err.message };
  }
  if (deleteApprovalChanged(args, target)) {
    return { path: target, error: "The file or folder changed or could not be checked during approval. Review it again. Nothing was deleted.", not_executed: true };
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
    // A link (also a junction) is removed itself, never what it points to.
    if (stats.isDirectory() && !recursive) rmdirSync(target);
    else removeTreeSync(target);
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

export function movePathTool(args = {}, context = {}) {
  const { signal } = context;
  const source = resolveAbsPath(args.source || "");
  const destination = resolveAbsPath(args.destination || "");

  if (!args.source || !args.destination) {
    return { error: "move_path needs both source and destination." };
  }
  const protection = describeDestructivePath(source) || describeDestructivePath(destination);
  if (protection) return { source, destination, error: protection };
  if (signal?.aborted) return { source, destination, error: "Move cancelled. Nothing was moved." };

  try {
    // lstat: a link whose target is gone is still an entry, to move or to find in the way.
    const entry = lstatSync(source, { throwIfNoEntry: false, bigint: true });
    if (!entry) return { source, destination, error: `Source does not exist: ${source}` };
    const existing = lstatSync(destination, { throwIfNoEntry: false });
    if (existing && !isCaseOnlyRename(source, destination)) {
      return { source, destination, error: `Destination already exists: ${destination}. Orion never overwrites on move.` };
    }
    const change = signal && beforeFileChange(context, source);
    if (signal?.aborted) return { source, destination, error: "Move cancelled. Nothing was moved." };
    if (!existing && entry.isFile()) {
      try { linkSync(source, destination); }
      catch (err) {
        if (err.code === "EEXIST") return { source, destination, error: `Destination already exists: ${destination}. Orion never overwrites on move.` };
        // FAT volumes and some shares cannot create hard links. The copy
        // path also creates the file exclusively, even on the same drive.
        if (!["EXDEV", "ENOTSUP", "ENOSYS", "EISDIR", "EPERM", "UNKNOWN"].includes(err.code)) throw err;
        if (!sameMoveFile(source, entry)) throw new Error("The source changed before the copy. Nothing moved.");
        return copyThenRemove(source, destination, signal, err.code === "EXDEV");
      }
      finishLinkedMove(source, destination, entry);
    } else {
      // Keep native rename semantics for folders, links and a change in
      // spelling of the same directory entry.
      try { renameSync(source, destination); }
      catch (err) {
        if (err.code !== "EXDEV") throw err;
        return copyThenRemove(source, destination, signal);
      }
    }
    const result = { source, destination, action: "moved" };
    return change ? rememberFileChange(change, result) : result;
  } catch (err) {
    return { source, destination, error: err.message };
  }
}

function sameMoveFile(path, entry) {
  const current = lstatSync(path, { bigint: true });
  return current.isFile() && current.dev === entry.dev && current.ino === entry.ino;
}

// A rename can overwrite a file created while undo was reading the source.
// The exclusive link claimed the destination. Only drop the original name
// if both names still identify the file we started with.
function finishLinkedMove(source, destination, entry) {
  const linked = () => entry.ino && sameMoveFile(destination, entry) && sameMoveFile(source, entry);
  try {
    if (!linked()) throw new Error("A file changed during the move.");
    unlinkSync(source);
  } catch (error) {
    // Undo only the link we made, and only while the original still exists.
    try { if (linked()) unlinkSync(destination); } catch { /* Check both locations. */ }
    throw new Error(`Could not finish moving the file. Check both locations before retrying. ${error.message}`);
  }
}

// On case-insensitive filesystems "Report.txt" -> "report.txt" names the same
// entry, so the destination "exists". Links can share a target or even a
// file identity while still being separate names in a case-sensitive folder.
function isCaseOnlyRename(source, destination) {
  if (basename(source) === basename(destination) || source.toLowerCase() !== destination.toLowerCase()) return false;
  if (!sameFile(dirname(source), dirname(destination))) return false;
  const from = lstatSync(source, { bigint: true }), to = lstatSync(destination, { bigint: true });
  if (from.dev !== to.dev || from.ino !== to.ino) return false;
  const name = basename(destination).toLowerCase();
  return readdirSync(dirname(destination)).filter((entry) => entry.toLowerCase() === name).length === 1;
}

// Copy into a private sibling. Until publication another program can create
// the requested folder and write into it. Never merge into that folder or
// remove it while cleaning up a cancelled or failed copy.
const copyPrefix = (destination) => join(dirname(destination), ".copy-");
function publishFolder(staging, destination, mode) {
  if (process.platform !== "win32") chmodSync(staging, mode & 0o777);
  if (lstatSync(destination, { throwIfNoEntry: false })) throw new Error(`Destination already exists: ${destination}.`);
  renameSync(staging, destination);
}

// rename cannot cross drives or volumes (EXDEV). Copy without overwriting,
// then delete the source; a failed copy removes only what it created.
// Links keep their targets as written (verbatimSymlinks): fs.cp would
// otherwise point a relative link into the source, which is then deleted.
const COPY_TREE_OPTIONS = Object.freeze({ recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
const COPY_CLEANUP = { maxRetries: 4, retryDelay: 50 };

function finishMove(source, destination, unchanged, crossVolume) {
  if (!unchanged) {
    return { source, destination, error: `Copied to ${destination}, but the source changed or could not be checked during the copy. The source was not removed. Check both locations before retrying.` };
  }
  try { removeTreeSync(source); }
  catch (err) { return { source, destination, error: `Copied to ${destination} but could not finish removing the source: ${err.message}` }; }
  const note = crossVolume ? "Moved across volumes by copying and then deleting the source."
    : "Hard links unavailable. Moved by copying and then deleting the source.";
  return { source, destination, action: "moved", note };
}

function copyThenRemove(source, destination, signal, crossVolume = true) {
  const before = moveSourceRevision(source);
  let staging;
  const failed = (err) => {
    const reason = signal?.aborted ? "Move cancelled." : `${crossVolume ? "Cross-volume move" : "Move"} failed while copying: ${err.message}`;
    if (staging) {
      try { removeTreeSync(staging, COPY_CLEANUP); }
      catch { return { source, destination, error: `${reason} The source was not changed. A partial copy may remain at ${staging}.` }; }
    }
    return { source, destination, error: `${reason} The source was not changed.` };
  };
  try {
    const stats = lstatSync(source);
    if (stats.isSymbolicLink()) {
      symlinkSync(readlinkSync(source), destination);
    } else if (stats.isDirectory()) {
      staging = mkdtempSync(copyPrefix(destination));
      // Some Node releases apply errorOnExist to the top-level folder
      // too. Only the staging root exists, never an entry passed to cp.
      const options = { ...COPY_TREE_OPTIONS, preserveTimestamps: true };
      for (const name of readdirSync(source)) cpSync(join(source, name), join(staging, name), options);
    } else if (stats.isFile()) {
      copyFileSync(source, destination, fsConstants.COPYFILE_EXCL);
      try { utimesSync(destination, stats.atime, stats.mtime); }
      catch (error) { throw new Error(`Could not set the copy's dates. Check the file at ${destination}: ${error.message}`); }
    } else {
      throw new Error("Only files, folders and links can be moved across volumes.");
    }
    // The source can change while copying or waiting on a lock. Check
    // again before each rename. Never retry the source removal itself.
    const publish = () => {
      let unchanged = false;
      try { unchanged = moveSourceRevision(source) === before; } catch { /* keep both copies */ }
      if (staging) publishFolder(staging, destination, stats.mode);
      // Finish in the same turn as the check, without an await between
      // publication and removal. Removal failures are returned as results.
      return finishMove(source, destination, unchanged, crossVolume);
    };
    if (!staging) return publish();
    if (signal) return retryBusyFile(publish, signal).catch(failed);
    return retryBusyFileSync(publish);
  } catch (err) { return failed(err); }
}

// --- Copying -------------------------------------------------------------------

const PRIVATE_SOURCE = "Orion private configuration is not exposed to the model.";
const COPY_CANCELLED = "Copy cancelled. Nothing was copied.";

// copyFile cannot be interrupted. If the request can be stopped, copy to a
// separate name first. Unlinking the public path after cancellation could
// delete a replacement that another program has already put there.
async function copySingleFile(source, destination, signal) {
  if (!signal) return copyFile(source, destination, fsConstants.COPYFILE_EXCL);
  const staging = `${copyPrefix(destination)}${randomUUID()}.tmp`;
  await copyFile(source, staging, fsConstants.COPYFILE_EXCL);
  let published = false;
  try {
    if (signal.aborted) throw new Error(COPY_CANCELLED);
    try { await link(staging, destination); }
    catch (error) {
      if (error.code === "EEXIST") throw error;
      // Some drives have no hard links. The exclusive copy still refuses
      // any intervening file. Once publishing starts, keep the result.
      if (signal.aborted) throw new Error(COPY_CANCELLED);
      await copyFile(staging, destination, fsConstants.COPYFILE_EXCL);
    }
    published = true;
  } finally {
    try { await unlink(staging); }
    catch (error) {
      if (error.code !== "ENOENT") {
        const status = published ? "The file was copied." : "The copy did not finish.";
        throw new Error(`${status} A temporary copy may remain at ${staging}.`);
      }
    }
  }
}

// A folder is copied entry by entry without blocking other chats. Each entry
// is checked first: a private file anywhere in the tree (also one reached by a
// link) stops the copy, and so does stopping the request.
async function copyTree(source, destination, { isPrivate, signal }) {
  const staging = await mkdtemp(copyPrefix(destination));
  const options = {
    // A relative link in the copy stays relative, not pointing back into the source tree.
    ...COPY_TREE_OPTIONS,
    filter: (entry) => {
      if (signal?.aborted) throw new Error("Copy cancelled.");
      if (isPrivate(entry)) throw new Error(`${PRIVATE_SOURCE} The folder contains ${entry}.`);
      return true;
    },
  };
  try {
    for (const name of await readdir(source)) await cp(join(source, name), join(staging, name), options);
    // The filter never runs for an empty folder or after the last entry.
    if (signal?.aborted) throw new Error("Copy cancelled.");
    await retryBusyFile(() => publishFolder(staging, destination, 0o777 & ~process.umask()), signal);
  } catch (err) {
    const reason = signal?.aborted ? "Copy cancelled." : err.message;
    try { await removeTree(staging, COPY_CLEANUP); }
    catch { throw new Error(`${reason} A partial copy may remain at ${staging}.`); }
    throw new Error(`${reason} Nothing was copied.`);
  }
}

// Like move_path, a copy never replaces what is already there. It is also a
// second way to read a file, so it follows the read rules for its source and
// the write rules for its destination.
export async function copyPathTool(args = {}, context = {}) {
  if (!args.source || !args.destination) return { error: "copy_path needs both source and destination." };
  const source = resolveAbsPath(args.source);
  const destination = resolveAbsPath(args.destination);
  try {
    if (context.signal?.aborted) return { source, destination, error: COPY_CANCELLED };
    const isPrivate = createPrivateFileChecker();
    if (isPrivate(source)) return { source, destination, error: PRIVATE_SOURCE };
    const protection = describeProtection(destination);
    if (protection) return { source, destination, error: protection };
    if (!existsSync(source)) return { source, destination, error: `Source does not exist: ${source}` };
    // lstat: a dangling link at the destination is still something there.
    if (lstatSync(destination, { throwIfNoEntry: false })) {
      return { source, destination, error: `Destination already exists: ${destination}. Orion never overwrites on copy.` };
    }
    const stats = statSync(source);
    if (!stats.isDirectory()) {
      await copySingleFile(source, destination, context.signal);
      return { source, destination, action: "copied", type: "file", size_bytes: stats.size };
    }
    if (holdsConfigDirectory(source)) {
      return { source, destination, error: "This folder contains Orion's own directory, which holds private configuration. Copy a narrower folder." };
    }
    await copyTree(source, destination, { isPrivate, signal: context.signal });
    return { source, destination, action: "copied", type: "dir" };
  } catch (err) {
    return { source, destination, error: err.message };
  }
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
