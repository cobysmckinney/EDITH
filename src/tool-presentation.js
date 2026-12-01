// How a tool call reads to the user: its step label ("Searching the web" and
// a target such as the query), a one-line summary of its result ("8
// results") and the plain-text detail shown when the step is opened. The
// desktop step row, the terminal and the activity line all come from here.
//
// Core tools are described below. A feature describes its own tools with its
// `present` hook (src/features/index.js), which declares them here when the
// features load; core code never names a feature tool. Each entry:
//
//   label:   "Reading", or (args) => text (an operation's own label)
//   target:  (args) => text shown after the label, optional; the default is
//            the call's path, file name, pattern, title, query, URL or task
//   summary: (result, args) => one line, optional ("" falls back to the
//            generic summary)
//   detail:  (result, args) => plain text, optional ("" falls back to the
//            generic detail)
//
// Everything is plain text, never HTML: the renderer inserts it as text. A
// presentation never sees more than the result the user's step already
// holds, and none of this reaches diagnostics.
import { toolResultDetail, MAX_TOOL_DETAIL_CHARS } from "./tool-results.js";

const presentations = new Map();

// Features call this (through src/features/index.js) with { toolName: entry }.
export function declareToolPresentations(entries = {}) {
  for (const [name, entry] of Object.entries(entries)) {
    if (entry && typeof entry === "object") presentations.set(name, entry);
  }
}

const count = (n, one, many) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const firstLine = (text) => String(text ?? "").split(/\r?\n/).find((line) => line.trim())?.trim().slice(0, 200) ?? "";
// Text on one line: control characters and runs of white space become one
// space. Cut to limit characters when one is given.
export const oneLine = (text, limit) => String(text ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);
const textOf = (value) => (typeof value === "string" ? value : "");

// The usual target of a call: what it reads, searches or opens. Features use
// it for their own targets (src/features/*.js).
export function commonTarget(args = {}) {
  return args.path || args.filename || args.pattern || args.title || args.process || args.query || args.url || args.task || "";
}

const COMPUTER_LABELS = {
  status: "Checking Cua", list_windows: "Finding windows", list_apps: "Finding apps",
  wait: "Waiting",
  get_window_state: "Reading window", get_desktop_state: "Reading desktop",
  get_browser_state: "Reading browser", click: "Clicking", drag: "Dragging",
  type_text: "Entering text", set_value: "Setting field", press_key: "Pressing key",
  hotkey: "Pressing shortcut", scroll: "Scrolling", verify_state: "Verifying state",
  browser_navigate: "Navigating browser", browser_click: "Clicking browser",
  browser_type: "Entering browser text", browser_scroll: "Scrolling page",
  browser_upload: "Attaching files", browser_wait_for: "Waiting for page", launch_app: "Opening app",
  bring_to_front: "Focusing window", zoom: "Inspecting region",
};

// "title — URL" lines for search results, with the snippet under each.
function searchResultLines(results) {
  return results.map((item, index) => {
    const title = oneLine(item?.title, 200) || "(untitled)";
    const snippet = oneLine(item?.snippet, 300);
    return `${index + 1}. ${title} — ${oneLine(item?.url, 500)}${snippet ? `\n   ${snippet}` : ""}`;
  }).join("\n");
}

// "pdf · items 1–12 of 43" for a page of a document, or the part of one
// large item it returned.
function documentSummary(result) {
  const format = textOf(result.format);
  const total = Number.isSafeInteger(result.total_items) ? result.total_items : null;
  const start = Number.isSafeInteger(result.start) ? result.start : 1;
  let range;
  if (typeof result.item_json === "string") range = `part of item ${start}${total !== null ? ` of ${total}` : ""}`;
  else if (Array.isArray(result.items)) {
    const end = start + result.items.length - 1;
    range = !result.items.length ? "no items" : total !== null
      ? `${end > start ? `items ${start}–${end}` : `item ${start}`} of ${total}` : count(result.items.length, "item", "items");
  }
  return [format, range].filter(Boolean).join(" · ");
}

function documentItemText(item) {
  if (typeof item === "string") return item;
  if (item && typeof item === "object" && typeof item.text === "string") return item.text;
  try { return JSON.stringify(item); } catch { return String(item); }
}

function documentDetail(result) {
  const lines = [];
  if (Array.isArray(result.header) && result.header.length) lines.push(`Columns: ${result.header.map((cell) => oneLine(cell, 80)).join(", ")}`);
  if (Array.isArray(result.warnings)) lines.push(...result.warnings.map((warning) => `Warning: ${oneLine(warning, 300)}`));
  if (typeof result.item_json === "string") lines.push(result.item_json);
  else if (Array.isArray(result.items)) {
    const start = Number.isSafeInteger(result.start) ? result.start : 1;
    lines.push(...result.items.map((item, index) => `${start + index}. ${documentItemText(item)}`));
  }
  if (result.has_more && Number.isSafeInteger(result.next_start)) lines.push(`… more from item ${result.next_start}`);
  return lines.join("\n");
}

// "Title · 12,345 characters", or the range of a long page it returned.
function pageSummary(result, args = {}) {
  const title = oneLine(result.title, 80);
  const total = Number.isSafeInteger(result.total_chars) ? result.total_chars : null;
  const returned = typeof result.content === "string" ? result.content.length : 0;
  const start = Math.max(0, Math.trunc(Number(args.start)) || 0);
  const size = total === null ? "" : start || result.truncated
    ? `characters ${start.toLocaleString("en-US")}–${(start + returned).toLocaleString("en-US")} of ${total.toLocaleString("en-US")}`
    : count(total, "character", "characters");
  return [title, size].filter(Boolean).join(" · ");
}

const CORE = {
  read_file: { label: "Reading" }, list_files: { label: "Listing files" }, search_files: { label: "Searching" },
  find_files: { label: "Finding files" }, file_info: { label: "Checking file" }, edit_file: { label: "Editing" },
  run_shell: { label: "Running command" },
  delete_path: { label: "Deleting" }, move_path: { label: "Moving" }, copy_path: { label: "Copying" },
  make_directory: { label: "Creating folder" },
  read_clipboard: { label: "Reading clipboard", summary: (result) => (typeof result.text === "string" ? count(result.total_chars ?? result.text.length, "character", "characters") : "") },
  write_clipboard: { label: "Updating clipboard", summary: (result) => (Number.isSafeInteger(result.bytes_written) ? `copied ${count(result.bytes_written, "byte", "bytes")}` : "") },
  notify: { label: "Sending notification", summary: (result) => (result.error ? "" : "sent") },
  web_search: {
    label: "Searching the web",
    summary: (result) => (Array.isArray(result.results) ? (result.results.length ? count(result.results.length, "result", "results") : "no results") : ""),
    detail: (result) => (Array.isArray(result.results) && result.results.length ? searchResultLines(result.results) : ""),
  },
  web_fetch: { label: "Reading page", summary: pageSummary },
  extract_document: { label: "Reading document", summary: documentSummary, detail: documentDetail },
  read_document_excerpt: { label: "Reading document", target: () => "", summary: documentSummary, detail: documentDetail },
  memory_save: { label: "Remembering", target: (args) => commonTarget(args) || args.name },
  memory_search: {
    label: "Checking memory", target: (args) => commonTarget(args) || args.name,
    summary: (result) => (Array.isArray(result.memories) ? (result.memories.length ? count(result.memories.length, "memory", "memories") : "nothing found") : ""),
    detail: (result) => (Array.isArray(result.memories) && result.memories.length
      ? result.memories.map((memory) => `${oneLine(memory?.name, 80)} — ${oneLine(memory?.description, 200)}`).join("\n") : ""),
  },
  memory_delete: { label: "Forgetting", target: (args) => commonTarget(args) || args.name },
  update_plan: { label: "Updating plan" }, task_notes: { label: "Taking notes" },
  use_skill: { label: "Loading workflow", target: (args) => commonTarget(args) || args.name },
  save_skill: { label: "Saving skill", target: (args) => commonTarget(args) || args.name },
  view_image: { label: "Viewing image" },
  ask_user: { label: "Asking you", target: () => "" },
  load_tools: {
    label: "Loading tools", target: (args) => (Array.isArray(args.groups) ? args.groups.join(", ") : ""),
    summary: (result) => (Array.isArray(result.loaded) ? (result.loaded.length ? `loaded ${count(result.loaded.length, "group", "groups")}` : "already loaded") : ""),
  },
  propose_plan: { label: "Proposing plan" },
  delegate_task: { label: (args) => `Subagent ${typeof args.agent === "string" ? args.agent.slice(0, 40) : "researcher"}` },
  computer: { label: (args) => COMPUTER_LABELS[args.operation] || `Computer: ${args.operation || "working"}` },
};

function presentationOf(name) {
  return presentations.get(name) ?? (Object.hasOwn(CORE, name) ? CORE[name] : null);
}

// The label and target of a call: { label, target }. Never throws.
export function toolStepLabel(tool) {
  const name = String(tool?.name ?? "");
  const args = tool?.args && typeof tool.args === "object" ? tool.args : {};
  const entry = presentationOf(name);
  let label = name, target = "";
  try {
    label = (typeof entry?.label === "function" ? entry.label(args) : entry?.label) || name;
    target = (typeof entry?.target === "function" ? entry.target(args) : commonTarget(args)) || "";
  } catch { /* a feature's presentation failing shows the plain name */ }
  return { label: String(label), target: typeof target === "string" ? target : String(target ?? "") };
}

function genericSummary(result, failed) {
  if (result?.action === "agent_report") {
    const detail = firstLine(result.summary) || firstLine(result.gaps?.[0]);
    return detail ? `${result.status} · ${detail}` : String(result.status ?? "done");
  }
  if (failed) {
    if (result?.error) return firstLine(result.error);
    return `exit ${result?.exit_code} · ${firstLine(result?.stderr) || firstLine(result?.stdout) || "command failed"}`;
  }
  if (typeof result?.exit_code === "number") return firstLine(result.stdout) || "exit 0";
  if (Array.isArray(result?.files)) return count(result.files.length, "entry", "entries");
  if (Array.isArray(result?.matches)) return count(result.matches.length, "match", "matches");
  if (typeof result?.total_lines === "number") return count(result.total_lines, "line", "lines");
  if (typeof result?.action === "string") return result.action.replaceAll("_", " ");
  if (typeof result?.status === "string" && result.status) return oneLine(result.status, 80).replaceAll("_", " ");
  if (Array.isArray(result?.results)) return count(result.results.length, "result", "results");
  if (Array.isArray(result?.items)) return count(result.items.length, "item", "items");
  if (result?.ok === true) return "ok";
  return "done";
}

// One line for a step row. Failures lead with the error or stderr, since
// that is what explains them.
export function toolStepSummary(tool, result, failed = false) {
  if (!failed && result && typeof result === "object" && result.action !== "agent_report") {
    const entry = presentationOf(String(tool?.name ?? ""));
    try {
      const line = typeof entry?.summary === "function" ? oneLine(entry.summary(result, tool?.args ?? {}), 200) : "";
      if (line) return line;
    } catch { /* falls back to the generic summary */ }
  }
  return genericSummary(result, failed);
}

// The step's expanded detail, capped like toolResultDetail.
export function toolStepDetail(tool, result, limit = MAX_TOOL_DETAIL_CHARS) {
  if (result && typeof result === "object" && !result.error) {
    const entry = presentationOf(String(tool?.name ?? ""));
    try {
      const text = typeof entry?.detail === "function" ? String(entry.detail(result, tool?.args ?? {}) ?? "") : "";
      if (text) return text.length > limit ? `${text.slice(0, limit)}\n… (${(text.length - limit).toLocaleString("en-US")} more characters)` : text;
    } catch { /* falls back to the generic detail */ }
  }
  return toolResultDetail(result, limit);
}
