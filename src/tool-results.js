import { MAX_TOOL_RESULT_CHARS } from "./constants.js";

// What a failed call did, in the words dispatch, recovery, the context
// summary and the task record read (src/task-evidence.js). Build such a
// result with one of these, so the words never drift:
//   notExecuted     nothing was done: refused, or stopped before anything was
//                   sent. Safe to correct and try again.
//   outcomeUnknown  it may have taken effect: check before repeating it.
// details: more fields of the result (a diagnostic, the tab, ...).
export const notExecuted = (error, details = {}) => ({ error, ...details, not_executed: true });
export const outcomeUnknown = (error, details = {}) => ({ error, ...details, outcome_unknown: true });

// A tool result counts as failed when it carries an error or a non-zero exit code.
export function isToolFailure(result) {
  return Boolean(result?.error || (typeof result?.exit_code === "number" && result.exit_code !== 0));
}

// Never slice serialized JSON or alter revisions, paths, exit status or errors.
// Paging metadata must describe the shortened payload, not the original page.
//
// Every paged result says where its page begins and, as next_start, where the
// next one does: the value to pass back as the tool's start parameter. So the
// shortener needs to know the unit of a page, not the tool it came from:
//   lines       text with start_line (read_file)
//   characters  text with total_chars (web_fetch); with offset, the next
//               page is next_offset (the browser's read)
//   items       a list with start (extract_document, list_files)
// A tool that returns pages in one of these forms needs no code here.
function shortenLinePage(result, field, length) {
  let content = result[field].slice(0, length);
  const lastNewline = content.lastIndexOf("\n");
  if (lastNewline >= 0) content = content.slice(0, lastNewline + 1);
  // Avoid exposing half a CRLF terminator in a single overlong line.
  else if (content.endsWith("\r")) content = content.slice(0, -1);
  const completeLines = (content.match(/\n/g) || []).length;
  result[field] = content;
  result.returned_lines = completeLines;
  if (completeLines) result.next_start = result.start_line + completeLines;
  else delete result.next_start;
  result.note = completeLines
    ? `Returned complete lines ${result.start_line}-${result.start_line + completeLines - 1}. Request the next range with start_line ${result.start_line + completeLines}.`
    : `Only a prefix of line ${result.start_line} fits; no complete lines returned. Re-read start_line ${result.start_line} with max_lines 1. If that line still exceeds the limit, use a bounded byte/character-range inspection; do not skip this line.`;
}

// next_start must follow the characters actually returned, or the omitted
// ones would be skipped silently.
function shortenCharacterPage(result, field, length) {
  // A page that says where it began as offset (the browser's read) goes on
  // from offset + what is kept, under its own next_offset.
  if (Number.isInteger(result.offset) && !Number.isInteger(result.next_start)) {
    const end = result.offset + length;
    result[field] = result[field].slice(0, length);
    result.next_offset = end;
    result.note = `Returned characters ${result.offset}-${end} of ${result.total_chars}. Call again with offset ${end} for more.`;
    return;
  }
  const removed = result[field].length - length;
  const end = (Number.isInteger(result.next_start) ? result.next_start : result.total_chars) - removed;
  const start = end - length;
  result[field] = result[field].slice(0, length);
  result.next_start = end;
  result.note = `Returned characters ${start}-${end} of ${result.total_chars}. Call the tool again with start ${end} for more.`;
}

// The items left out are the start of the next page. A page is never
// emptied: "more follows from the same start" would loop.
function shortenItemPage(result, field, length) {
  if (length < 1) return;
  result[field] = result[field].slice(0, length);
  result.next_start = result.start + length;
  if ("has_more" in result) result.has_more = true;
}

// What a slice of one oversized item is, and how to get the next one.
// `end` is where this slice stops; `last` when it completes the item.
export function itemSliceNote(item, offset, end, total, last) {
  return `Item ${item} is larger than one page. item_json holds characters ${offset}-${end} of its ${total}-character JSON text; ` +
    `join the slices in order to read the item.${last ? "" : ` Continue with start ${item} and offset ${end}.`}`;
}

// A slice of one oversized item (extract_document): the next page continues
// where the shortened slice ends, inside the same item.
function shortenItemSlice(result, length) {
  // Keep a surrogate pair in one slice.
  if (length > 1 && (result.item_json.charCodeAt(length - 1) & 0xfc00) === 0xd800) length--;
  if (length < 1) return;
  const end = result.item_offset + length;
  result.item_json = result.item_json.slice(0, length);
  result.has_more = true;
  result.next_start = result.start;
  result.next_offset = end;
  result.note = itemSliceNote(result.start, result.item_offset, end, result.item_chars, false);
}

// Command output keeps its beginning and its end, where errors usually are.
function shortenStream(value, length) {
  const half = Math.floor(length / 2);
  const omitted = value.length - half * 2;
  return `${value.slice(0, half)}\n… [${omitted.toLocaleString("en-US")} characters omitted to fit the result budget] …\n${value.slice(value.length - half)}`;
}

function shortenField(bounded, field, length) {
  const value = bounded[field];
  const text = typeof value === "string" && field !== "stdout" && field !== "stderr";
  if (field === "item_json" && typeof value === "string" && Number.isInteger(bounded.item_offset) && Number.isInteger(bounded.start)) {
    shortenItemSlice(bounded, length);
  } else if (text && Number.isInteger(bounded.start_line)) {
    shortenLinePage(bounded, field, length);
  } else if (text && Number.isInteger(bounded.total_chars)) {
    shortenCharacterPage(bounded, field, length);
  } else if (Array.isArray(value) && Number.isInteger(bounded.start)) {
    shortenItemPage(bounded, field, length);
  } else if ((field === "stdout" || field === "stderr") && typeof value === "string") {
    bounded[field] = shortenStream(value, length);
  } else {
    bounded[field] = value.slice(0, length);
  }
}

// The result as plain JSON data, as boundToolResult reads it (a plain value
// kept under `result`), or null when it is not JSON. A large result is saved
// whole from this, never from its bounded copy (#990).
export function toolResultData(result) {
  if (result === null || ["string", "number", "boolean"].includes(typeof result)) result = { result };
  try {
    const text = JSON.stringify(result);
    return text === undefined ? null : JSON.parse(text);
  } catch { return null; }
}

const PAYLOAD_FIELDS = ["content", "stdout", "stderr", "text", "files", "matches", "results", "items", "item_json", "memories", "lines", "entries"];
// Always an object (or an array): a custom tool may return null or a plain
// value, which is kept under `result` so callers can read fields safely.
// A result that cannot be returned at all says nothing about what the call
// did: its outcome is unknown, so a changing call is not repeated blindly.
export function boundToolResult(result, limit = MAX_TOOL_RESULT_CHARS) {
  if (result === null || ["string", "number", "boolean"].includes(typeof result)) result = { result };
  let text;
  try { text = JSON.stringify(result); } catch {
    return outcomeUnknown("Tool returned a non-JSON-serializable result. It may already have performed its operation.");
  }
  if (text === undefined) return outcomeUnknown("Tool returned no JSON result. It may already have performed its operation.");
  if (text.length <= limit) return JSON.parse(text);
  const bounded = result && typeof result === "object" && !Array.isArray(result) ? JSON.parse(text) : {};
  bounded.truncated = true;
  bounded.result_notice = "Payload shortened by Wingman; request a smaller page/range for omitted data. File revisions remain unchanged; paging instructions describe the returned content.";
  for (const field of PAYLOAD_FIELDS) {
    while (JSON.stringify(bounded).length > limit && bounded[field]?.length) {
      const value = bounded[field];
      if (typeof value !== "string" && !Array.isArray(value)) break;
      const before = JSON.stringify(bounded).length;
      shortenField(bounded, field, Math.floor(value.length / 2));
      // A marker can outweigh a tiny remainder; stop instead of looping.
      if (JSON.stringify(bounded).length >= before) break;
    }
  }
  if (JSON.stringify(bounded).length <= limit && typeof result === "object" && !Array.isArray(result)) return bounded;
  return outcomeUnknown("Tool result omitted: required metadata or custom payload exceeds the result budget. The operation may have completed; do not repeat mutations blindly. Inspect state with a smaller read-only request.",
    { result_omitted: true });
}

// JSON with every object's keys sorted, so equal values give equal text.
export function canonicalJson(value) {
  const canonical = (item) => Array.isArray(item) ? item.map(canonical)
    : item && typeof item === "object" ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, canonical(item[key])])) : item;
  return JSON.stringify(canonical(value));
}

export function toolOperationKey(tool) {
  return `${tool.name}:${canonicalJson(tool.args)}`;
}

export function toolResultFingerprint(result) {
  const volatile = new Set(["duration_ms", "started_at", "finished_at", "observed_at", "elapsed_ms"]);
  const stable = (value) => Array.isArray(value) ? value.map(stable)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).filter(([key]) => !volatile.has(key)).map(([key, entry]) => [key, stable(entry)]))
      : typeof value === "string" ? value.replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)\b/g, "<time>") : value;
  return JSON.stringify(stable(result));
}

// Extension code may ignore cancellation. Detach its eventual result without
// letting it update history/UI. Its signal remains aborted for cooperative work.
export function awaitWithSignal(promise, signal) {
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

// Plain-text view of a tool result for the desktop step details. Shows the
// part a person would look at first, capped so a large result cannot flood
// the window. Never HTML: the renderer inserts it as text.
export const MAX_TOOL_DETAIL_CHARS = 4_000;

function resultDetailText(result) {
  if (!result || typeof result !== "object") return String(result ?? "");
  const parts = [];
  if (result.error) parts.push(String(result.error));
  if (typeof result.exit_code === "number") {
    if (!result.error) parts.push(`exit ${result.exit_code}`);
    if (result.stdout) parts.push(String(result.stdout).trimEnd());
    if (result.stderr) parts.push(String(result.stderr).trimEnd());
    return parts.join("\n\n");
  }
  if (typeof result.content === "string") parts.push(result.content);
  else if (Array.isArray(result.files)) parts.push(result.files.map((file) => typeof file === "string" ? file : file?.name ?? JSON.stringify(file)).join("\n"));
  else if (Array.isArray(result.matches)) parts.push(result.matches.map((match) => `${match.file}:${match.line}: ${match.text}`).join("\n"));
  else if (!result.error) parts.push(JSON.stringify(result, null, 2));
  return parts.join("\n\n");
}

export function toolResultDetail(result, limit = MAX_TOOL_DETAIL_CHARS) {
  const text = resultDetailText(result);
  return text.length > limit ? `${text.slice(0, limit)}\n… (${(text.length - limit).toLocaleString("en-US")} more characters)` : text;
}
