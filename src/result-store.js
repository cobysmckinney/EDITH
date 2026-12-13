// Large tool results (#793). A request never carries more than
// SENT_RESULT_CHARS of one tool result. A larger result is
//   - a page of something the model can read again (a file read by lines,
//     output already saved at full_output_path): shortened, and its paging
//     fields say where the next page starts (boundToolResult);
//   - anything else (a web page, a browser read, a custom tool's reply):
//     saved whole in the conversation's own folder, and sent as a preview:
//     the beginning and end of each long text, an outline of the headings
//     (with their line numbers in the file) and links, and full_output_path
//     to read with read_file or search with search_files.
//
// The folder is <data folder>/tool-results/<conversation id>/, which 6.4
// never reads (#826). It goes with the conversation: deleting it, or
// History's budget removing it, removes the folder (src/sessions.js); a
// conversation that was never saved has its folder removed after
// UNSAVED_KEEP_MS. Sizes are bounded per conversation and in total. Stored
// text is conversation content: it is never logged or put in a debug pack.
import { lstatSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { SENT_RESULT_CHARS, SESSION_ID_PATTERN, TOOL_RESULTS_DIR } from "./constants.js";
import { boundToolResult } from "./tool-results.js";
import { fileStamp } from "./output-files.js";
import { removeTreeSync } from "./core/remove-tree.js";
import { isRecord } from "./is-record.js";

const HEAD_CHARS = 4_000;
const TAIL_CHARS = 1_500;
// Every other long text of the same result gets a smaller preview.
const OTHER_HEAD_CHARS = 1_000;
const OTHER_TAIL_CHARS = 400;
const OUTLINE_CHARS = 1_500;
// A text this long is part of what is saved.
const SAVED_TEXT_MIN = 2_000;
export const MAX_CONVERSATION_RESULT_BYTES = 32 * 1024 * 1024;
export const MAX_TOTAL_RESULT_BYTES = 256 * 1024 * 1024;
// A folder whose conversation has no saved record (never saved, or deleted
// by a release that does not know these folders) goes after this long idle.
export const UNSAVED_KEEP_MS = 7 * 86_400_000;
const SWEEP_INTERVAL_MS = 60 * 60_000;

export const STORED_RESULT_NOTE = "This result was too long to send whole: the complete text is saved at full_output_path. " +
  "Read the part you need with read_file (start_line; the outline gives line numbers) or find it with search_files, instead of running the call again.";

// A page of a source the model can read again: a file read by lines, a
// list or document read by items, output a tool already saved whole.
function readableAgain(result) {
  if (typeof result.full_output_path === "string") return true;
  if (typeof result.path !== "string") return false;
  return Number.isInteger(result.start_line) || Number.isInteger(result.start);
}

// Texts long enough to save, longest first: top-level fields and the fields
// of a top-level object (a browser action's page).
function longTexts(result) {
  const found = [];
  for (const [key, value] of Object.entries(result)) {
    if (typeof value === "string" && value.length >= SAVED_TEXT_MIN) found.push({ path: [key], text: value });
    else if (isRecord(value)) {
      for (const [inner, entry] of Object.entries(value)) {
        if (typeof entry === "string" && entry.length >= SAVED_TEXT_MIN) found.push({ path: [key, inner], text: entry });
      }
    }
  }
  return found.sort((a, b) => b.text.length - a.text.length);
}

// What the file holds: the one long text as it is (so its lines are the
// result's lines), several under a heading each, or the whole result as
// indented JSON when its bulk is a list.
function storedText(result, texts) {
  if (texts.length === 1) return texts[0].text;
  if (texts.length > 1) return texts.map(({ path, text }) => `===== ${path.join(".")} =====\n${text}`).join("\n\n");
  return JSON.stringify(result, null, 2);
}

// The beginning and end of a text, cut at line ends where that loses little.
export function textPreview(text, head = HEAD_CHARS, tail = TAIL_CHARS) {
  if (text.length <= head + tail + 200) return text;
  let start = text.slice(0, head);
  const lineEnd = start.lastIndexOf("\n");
  if (lineEnd > head / 2) start = start.slice(0, lineEnd + 1);
  let end = text.slice(text.length - tail);
  const lineStart = end.indexOf("\n");
  if (lineStart >= 0 && lineStart < tail / 2) end = end.slice(lineStart + 1);
  const omitted = text.length - start.length - end.length;
  return `${start}\n[... ${omitted} characters omitted here: all ${text.length} are in the file at full_output_path ...]\n${end}`;
}

// Markdown headings with their line numbers in the saved file, then links,
// within OUTLINE_CHARS. "" when the text has neither.
export function textOutline(text, limit = OUTLINE_CHARS) {
  const headings = [];
  text.split("\n").forEach((line, index) => {
    const heading = /^(#{1,6})\s+(\S.{0,119})/.exec(line);
    if (heading) headings.push(`line ${index + 1}: ${heading[1]} ${heading[2].trim()}`);
  });
  const links = new Map();
  for (const match of text.matchAll(/\[([^\]\n]{1,80})\]\((https?:\/\/[^)\s]{1,200})\)/g)) {
    if (!links.has(match[2])) links.set(match[2], `[${match[1]}](${match[2]})`);
  }
  const lines = [];
  let used = 0;
  const add = (entries, title) => {
    if (!entries.length) return;
    const kept = [];
    for (const entry of entries) {
      if (used + entry.length + 1 > limit) break;
      kept.push(entry);
      used += entry.length + 1;
    }
    if (!kept.length) return;
    lines.push(title, ...kept);
    if (kept.length < entries.length) lines.push(`(${entries.length - kept.length} more)`);
  };
  add(headings, "Headings:");
  add([...links.values()], "Links:");
  return lines.join("\n");
}

function setAt(target, path, value) {
  let place = target;
  for (const key of path.slice(0, -1)) place = place[key];
  place[path.at(-1)] = value;
}

function realFolder(path) {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats && !stats.isDirectory()) throw new Error("The tool results folder is not a folder.");
}

// The conversation's folder, created private.
function conversationFolder(conversationId, root) {
  if (typeof conversationId !== "string" || !SESSION_ID_PATTERN.test(conversationId) || conversationId.startsWith(".")) {
    throw new Error("Invalid conversation id.");
  }
  realFolder(root);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const folder = join(root, conversationId);
  realFolder(folder);
  mkdirSync(folder, { mode: 0o700, recursive: true });
  return folder;
}

const safeName = (name) => String(name || "result").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 40) || "result";

// Files of one folder, oldest first (names begin with their time).
function folderFiles(folder) {
  return readdirSync(folder).filter((name) => name.endsWith(".txt")).sort()
    .map((name) => { try { return { path: join(folder, name), bytes: statSync(join(folder, name)).size }; } catch { return null; } })
    .filter(Boolean);
}

// Keeps the conversation's folder within its budget, oldest files first,
// never the one just written.
function trimFolder(folder, keep) {
  const files = folderFiles(folder);
  let total = files.reduce((sum, file) => sum + file.bytes, 0);
  for (const file of files) {
    if (total <= MAX_CONVERSATION_RESULT_BYTES) break;
    if (file.path === keep) continue;
    try { unlinkSync(file.path); total -= file.bytes; } catch { /* still there: counted */ }
  }
}

export function saveResultText(text, { conversationId, tool, root = TOOL_RESULTS_DIR, now = new Date() }) {
  const folder = conversationFolder(conversationId, root);
  const path = join(folder, `${fileStamp(now)}-${safeName(tool)}-${randomBytes(3).toString("hex")}.txt`);
  writeFileSync(path, text, { mode: 0o600, flag: "wx" });
  trimFolder(folder, path);
  return path;
}

// The result as one request carries it: itself when it is small enough,
// else shortened or saved and previewed (see the top of this file). Never
// throws: when saving fails, the result is shortened instead.
export function referenceLargeResult(result, { conversationId, tool, limit = SENT_RESULT_CHARS, root = TOOL_RESULTS_DIR, now = new Date() } = {}) {
  let text;
  try { text = JSON.stringify(result); } catch { return boundToolResult(result, limit); }
  if (text === undefined || text.length <= limit) return result;
  if (!isRecord(result) || readableAgain(result)) return boundToolResult(result, limit);
  const texts = longTexts(result);
  const whole = storedText(result, texts);
  let path;
  try { path = saveResultText(whole, { conversationId, tool, root, now }); }
  catch { return boundToolResult(result, limit); }
  const outline = texts.length ? textOutline(whole) : "";
  for (const share of [1, 0.5, 0.25]) {
    const sent = JSON.parse(text);
    texts.forEach(({ path: field, text: value }, index) => setAt(sent, field, index === 0
      ? textPreview(value, HEAD_CHARS * share, TAIL_CHARS * share)
      : textPreview(value, OTHER_HEAD_CHARS * share, OTHER_TAIL_CHARS * share)));
    Object.assign(sent, { full_output_path: path, full_output_chars: whole.length,
      ...(outline && !("outline" in sent) ? { outline: share === 1 ? outline : textOutline(whole, OUTLINE_CHARS * share) } : {}),
      full_output_note: STORED_RESULT_NOTE });
    if (JSON.stringify(sent).length <= limit) return sent;
  }
  // Its bulk is not text (a long list): what is left is shortened, and the
  // file holds all of it.
  const sent = boundToolResult({ ...JSON.parse(text), full_output_path: path, full_output_chars: whole.length, full_output_note: STORED_RESULT_NOTE }, limit);
  return sent;
}

// --- Going with the conversation -------------------------------------------

// Removes a conversation's saved results. A bad id removes nothing.
export function removeConversationResults(conversationId, { root = TOOL_RESULTS_DIR } = {}) {
  if (typeof conversationId !== "string" || !SESSION_ID_PATTERN.test(conversationId) || conversationId.startsWith(".")) return false;
  const folder = join(root, conversationId);
  const stats = lstatSync(folder, { throwIfNoEntry: false });
  if (!stats) return false;
  try { removeTreeSync(folder, { maxRetries: 2 }); return true; } catch { return false; }
}

let lastSweep = 0;

// Housekeeping (src/sessions.js, with History's own): removes the folders
// of conversations with no saved record once idle for UNSAVED_KEEP_MS, then,
// past MAX_TOTAL_RESULT_BYTES, the least recently used folders. saved: the
// ids of conversations that have a saved record. At most once an hour in a
// process, unless force.
export function sweepToolResults({ saved, root = TOOL_RESULTS_DIR, now = Date.now(), force = false } = {}) {
  if (!force && now - lastSweep < SWEEP_INTERVAL_MS) return;
  lastSweep = now;
  let names;
  try { names = readdirSync(root); } catch { return; }
  const folders = [];
  for (const name of names) {
    if (!SESSION_ID_PATTERN.test(name) || name.startsWith(".")) continue;
    const folder = join(root, name);
    let files;
    try { if (!lstatSync(folder).isDirectory()) continue; files = folderFiles(folder); } catch { continue; }
    let used = 0;
    try { used = statSync(folder).mtimeMs; } catch { /* below */ }
    for (const file of files) { try { used = Math.max(used, statSync(file.path).mtimeMs); } catch { /* gone */ } }
    if (!saved?.has(name) && now - used > UNSAVED_KEEP_MS) { removeConversationResults(name, { root }); continue; }
    folders.push({ name, used, bytes: files.reduce((sum, file) => sum + file.bytes, 0) });
  }
  let total = folders.reduce((sum, folder) => sum + folder.bytes, 0);
  for (const folder of folders.sort((a, b) => a.used - b.used)) {
    if (total <= MAX_TOTAL_RESULT_BYTES) break;
    if (removeConversationResults(folder.name, { root })) total -= folder.bytes;
  }
}
