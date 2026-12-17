// What an approval for a file change shows beyond the call's arguments: the
// lines a whole-file overwrite removes and adds, and how much a recursive
// delete removes. These are the approvalDetail of edit_file and delete_path
// (src/tool-definitions.js). They only read, within bounds on size, entries
// and time, and return nothing (the usual approval text) when they cannot
// tell: a protected or private path, a file that is too large or not text,
// a path that is not there.
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { resolveAbsPath, describeProtection, describeDestructivePath } from "./paths.js";
import { isProbablyBinaryFile, decodeText } from "./binary.js";

// The current file is compared only up to this size.
const MAX_COMPARED_BYTES = 2 * 1024 * 1024;
// Lines between the first and last difference are matched exactly up to this
// many line pairs; beyond it they are shown as removed, then added.
const MAX_DIFF_CELLS = 1_000_000;
const MAX_SHOWN_LINES = 200;
const CONTEXT_LINES = 2;
// A recursive delete is measured up to this many entries or this long.
const MAX_MEASURED_ENTRIES = 20_000;
const MEASURE_BUDGET_MS = 1_500;

const plural = (count, word) => `${count.toLocaleString("en-US")} ${word}${count === 1 ? "" : "s"}`;

export function formatBytes(bytes) {
  if (bytes < 1024) return plural(bytes, "byte");
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

// Lines without their endings; a final line ending adds no empty line.
function splitLines(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

// The longest common subsequence of a and b, as [kind, line] steps:
// " " kept, "-" removed, "+" added.
function matchLines(a, b) {
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const steps = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { steps.push([" ", a[i]]); i++; j++; }
    else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) steps.push(["-", a[i++]]);
    else steps.push(["+", b[j++]]);
  }
  while (i < a.length) steps.push(["-", a[i++]]);
  while (j < b.length) steps.push(["+", b[j++]]);
  return steps;
}

// A line diff of before and after (arrays of lines). Common leading and
// trailing lines are set aside first; what is left is matched exactly when
// small enough, else shown as removed then added.
export function lineDiff(before, after) {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) { endBefore--; endAfter--; }
  const removed = before.slice(start, endBefore);
  const added = after.slice(start, endAfter);
  const middle = (removed.length + 1) * (added.length + 1) > MAX_DIFF_CELLS
    ? [...removed.map((line) => ["-", line]), ...added.map((line) => ["+", line])]
    : matchLines(removed, added);
  return [...before.slice(0, start).map((line) => [" ", line]), ...middle, ...before.slice(endBefore).map((line) => [" ", line])];
}

// The changed lines with a little context, each group headed by the line of
// the current file where it starts, and a summary line first.
export function formatDiff(steps) {
  const removed = steps.filter(([kind]) => kind === "-").length;
  const added = steps.filter(([kind]) => kind === "+").length;
  if (!removed && !added) return "Replaces the whole file with the same text.";
  const shown = new Array(steps.length).fill(false);
  steps.forEach(([kind], index) => {
    if (kind === " ") return;
    for (let near = Math.max(0, index - CONTEXT_LINES); near <= Math.min(steps.length - 1, index + CONTEXT_LINES); near++) shown[near] = true;
  });
  const lines = [`Replaces the whole file: ${plural(removed, "line")} removed, ${plural(added, "line")} added, ${plural(steps.length - added - removed, "line")} unchanged.`];
  let line = 1;
  let previous = -2;
  steps.forEach(([kind, text], index) => {
    if (shown[index]) {
      if (index !== previous + 1) lines.push(`@@ line ${line} @@`);
      lines.push(`${kind} ${text}`);
      previous = index;
    }
    if (kind !== "+") line++;
  });
  if (lines.length <= MAX_SHOWN_LINES + 1) return lines.join("\n");
  return `${lines.slice(0, MAX_SHOWN_LINES + 1).join("\n")}\n... (${lines.length - MAX_SHOWN_LINES - 1} more lines of the comparison, truncated for review)`;
}

// edit_file with overwrite: what the new text removes from the file and adds.
export function overwriteApprovalDetail(args = {}) {
  if (args.overwrite !== true || typeof args.path !== "string" || !args.path.trim() || typeof args.new_str !== "string") return null;
  if (typeof args.old_str === "string" && args.old_str !== "") return null;
  try {
    const fullPath = resolveAbsPath(args.path);
    if (describeProtection(fullPath)) return null;
    const target = realpathSync(fullPath);
    if (describeProtection(target)) return null;
    const stats = statSync(target);
    if (!stats.isFile() || stats.size > MAX_COMPARED_BYTES || isProbablyBinaryFile(target)) return null;
    const decoded = decodeText(readFileSync(target));
    if (decoded.encoding !== "utf-8" && !decoded.encoding.startsWith("utf-16")) return null;
    return { approval_text: formatDiff(lineDiff(splitLines(decoded.text), splitLines(args.new_str))) };
  } catch {
    return null;
  }
}

// Files, folders and links below root and the files' total size, without
// following links. complete is false when the bounds stopped the count.
export function measureTree(root, { maxEntries = MAX_MEASURED_ENTRIES, budgetMs = MEASURE_BUDGET_MS, now = Date.now, observe } = {}) {
  const deadline = now() + budgetMs;
  const total = { files: 0, folders: 0, links: 0, bytes: 0, unreadable: 0, complete: true };
  const stack = [root];
  while (stack.length && total.complete) {
    const folder = stack.pop();
    let entries;
    try { entries = readdirSync(folder, { withFileTypes: true }); } catch { total.unreadable++; continue; }
    for (const entry of entries) {
      const path = join(folder, entry.name);
      if (total.files + total.folders + total.links >= maxEntries || now() > deadline) { total.complete = false; break; }
      let stats;
      if (observe || (!entry.isSymbolicLink() && !entry.isDirectory())) {
        try { stats = lstatSync(path, { bigint: true }); } catch { /* counted below even when the size is unknown */ }
      }
      observe?.(path, stats);
      const kind = stats ?? entry;
      if (kind.isSymbolicLink()) total.links++;
      else if (kind.isDirectory()) { total.folders++; stack.push(path); }
      else {
        total.files++;
        if (stats) total.bytes += Number(stats.size);
      }
    }
  }
  return total;
}

export function describeMeasure(total) {
  const entries = total.files + total.folders + total.links;
  if (!total.complete) return `Removes at least ${entries.toLocaleString("en-US")} ${entries === 1 ? "entry" : "entries"} (${formatBytes(total.bytes)} or more); counting stopped there.`;
  if (!entries && !total.unreadable) return "The folder is empty.";
  const parts = [`Removes ${plural(total.files, "file")} and ${plural(total.folders, "folder")} inside it, ${formatBytes(total.bytes)} in all`];
  if (total.links) parts.push(`, and ${plural(total.links, "link")} (not what they point to)`);
  const unreadable = total.unreadable ? ` ${plural(total.unreadable, "folder")} could not be read, so it may remove more.` : "";
  return `${parts.join("")}.${unreadable}`;
}

// Keep a digest of the entries measured for this approval. Include names,
// identity and modification times so a replacement of the same size and a
// change deep in a folder both invalidate the review. Never open file contents.
const reviewedDeletes = new WeakMap();
function inspectTree(target, recursive, { maxEntries, budgetMs } = {}) {
  const hash = createHash("sha256");
  let checked = true;
  const observe = (path, stats) => {
    if (!stats) checked = false;
    hash.update(path).update("\0");
    hash.update(stats ? `${stats.dev}:${stats.ino}:${stats.mode}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}\0` : "?\0");
  };
  const root = lstatSync(target, { bigint: true });
  observe(target, root);
  const total = recursive && root.isDirectory() ? measureTree(target, { observe, maxEntries, budgetMs }) : null;
  // For a partial count compare the same prefix, even if the second walk is faster.
  const measured = total && !total.complete ? total.files + total.folders + total.links : undefined;
  return { total, measured, digest: hash.digest("hex"), checked };
}

// A move that falls back to copy and delete must check the whole source.
// A bounded sample of a large folder could miss a later edit or arrival.
export function moveSourceRevision(target) {
  const { total, checked, digest } = inspectTree(target, true, { maxEntries: Infinity, budgetMs: Infinity });
  if (!checked || total?.unreadable) throw new Error("Could not check every entry in the source folder.");
  return digest;
}

export function deleteApprovalChanged(args, target) {
  if (!reviewedDeletes.has(args)) return false;
  const review = reviewedDeletes.get(args);
  if (!review) return true;
  try { return inspectTree(target, args.recursive === true, { maxEntries: review.measured }).digest !== review.digest; }
  catch { return true; }
}

// A single file still has the usual path-only prompt. Recursive deletes
// also show how many entries and how much data go with the folder.
export function deleteApprovalDetail(args = {}) {
  if (typeof args.path !== "string" || !args.path.trim()) return null;
  reviewedDeletes.set(args, null);
  try {
    const target = resolveAbsPath(args.path);
    if (describeDestructivePath(target)) return null;
    const review = inspectTree(target, args.recursive === true);
    reviewedDeletes.set(args, review);
    const { total } = review;
    if (!total) return null;
    // The approval's count: the folder and every entry in it, when all were counted.
    const count = total.complete && !total.unreadable ? total.files + total.folders + total.links + 1 : null;
    return { approval_text: [target, "  recursive: true", describeMeasure(total)].join("\n"), ...(count === null ? {} : { effect: { count } }) };
  } catch {
    return null;
  }
}
