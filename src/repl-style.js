import { stripVTControlCharacters } from "node:util";
import { COMMAND_DETAILS } from "./agent/command-catalog.js";

// The command list lives in the agent command catalog; re-exported for the
// REPL picker and the desktop menu.
export { COMMAND_DETAILS };

export const REPL_COMMANDS = COMMAND_DETAILS.map(({ command }) => command);

export function commandSuggestions(line) {
  if (!line.startsWith("/")) return [];
  return COMMAND_DETAILS.filter(({ command }) => command.startsWith(line));
}

export function completeCommand(line) {
  if (!line.startsWith("/")) return [[], line];
  return [REPL_COMMANDS.filter((command) => command.startsWith(line)), line];
}

// Status must occupy one physical terminal row. Wide Unicode characters are
// conservatively counted as two cells; combining marks consume none.
export function compactLine(value, width = 80, { preserveSpacing = false } = {}) {
  const clean = stripVTControlCharacters(String(value)).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
  const text = preserveSpacing ? clean : clean.replace(/\s+/g, " ").trim();
  const limit = Math.max(1, width);
  let cells = 0;
  let result = "";
  for (const character of text) {
    const size = /\p{Mark}/u.test(character) ? 0 : character.codePointAt(0) >= 0x1100 ? 2 : 1;
    if (cells + size > limit - 1) return result + "…";
    result += character;
    cells += size;
  }
  return result;
}

export function elapsedLabel(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const TOOL_LABELS = {
  read_file: "Reading", list_files: "Listing files", search_files: "Searching",
  find_files: "Finding files", file_info: "Checking file", edit_file: "Editing",
  run_shell: "Running command", run_shell_elevated: "Running as Administrator", admin_session: "Checking admin session",
  delete_path: "Deleting", move_path: "Moving", copy_path: "Copying",
  make_directory: "Creating folder", write_document: "Saving document", read_clipboard: "Reading clipboard",
  write_clipboard: "Updating clipboard", notify: "Sending notification",
  web_search: "Searching the web", web_fetch: "Reading page", memory_save: "Remembering",
  memory_search: "Checking memory", memory_delete: "Forgetting", update_plan: "Updating plan", task_notes: "Taking notes",
  use_skill: "Loading workflow", view_image: "Viewing image", delegate_task: "Delegating",
  schedule_task: "Scheduling", list_scheduled_tasks: "Checking schedule", cancel_scheduled_task: "Cancelling schedule",
  script_save: "Saving script", script_list: "Checking script library", script_show: "Reading saved script",
  script_run: "Running saved script", script_test: "Testing saved script", script_generate_tests: "Writing script tests",
  script_delete: "Deleting saved script", script_export: "Exporting script",
  run_remote: "Running on hosts", host_list: "Listing hosts", host_add: "Adding host", host_update: "Updating host",
  host_remove: "Removing host", host_test: "Testing host", host_credential_set: "Storing credential", host_facts: "Checking host facts",
  host_note: "Noting host fact",
  bot_create: "Creating bot", bot_list: "Checking bots", bot_get: "Reading bot", bot_update: "Updating bot",
  bot_run: "Starting bot", bot_notebook: "Updating bot notebook", bot_delete: "Deleting bot",
  graph_status: "Checking Microsoft 365 sign-in", graph_sign_in: "Signing in to Microsoft 365",
  graph_sign_out: "Signing out of Microsoft 365", graph_request: "Microsoft 365",
};

// "POST /me/messages/AAMkAGI2…/send": long ids are shortened so the action
// at the end of a Graph path stays visible.
function graphTarget(args) {
  const path = String(args.path ?? "").split("?")[0].replace(/^https?:\/\/[^/]+/i, "")
    .split("/").map((part) => part.length > 24 ? `${part.slice(0, 8)}…` : part).join("/");
  return `${String(args.method ?? "GET").toUpperCase()} ${path}`;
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

// EDITH's own browser (the browser tool), by operation.
const BROWSER_LABELS = {
  status: "Checking browser", tabs: "Listing tabs", open: "Opening page", navigate: "Opening page", back: "Going back",
  forward: "Going forward", reload: "Reloading page", close_tab: "Closing tab", show: "Showing tab", snapshot: "Reading page",
  read: "Reading page text", screenshot: "Looking at page", click: "Clicking on page", type: "Typing on page", fill: "Filling in form",
  press: "Pressing key", select: "Choosing option", scroll: "Scrolling page", upload: "Attaching files",
  wait_for: "Waiting for page", dialog: "Answering page dialog", downloads: "Checking downloads",
};

export function describeTool(tool) {
  const args = tool.args ?? {};
  const label = tool.name === "computer"
    ? COMPUTER_LABELS[args.operation] || `Computer: ${args.operation || "working"}`
    : tool.name === "browser" ? BROWSER_LABELS[args.operation] || "Using browser"
    : tool.name === "delegate_task" ? `Subagent ${typeof args.agent === "string" ? args.agent.slice(0, 40) : "researcher"}`
    : tool.name === "update_skill" ? (typeof args.content === "string" ? "Updating skill" : "Reading skill")
    : TOOL_LABELS[tool.name] || tool.name;
  // Avoid echoing typed text, clipboard contents, or entire shell commands.
  const target = (tool.name === "graph_request" ? graphTarget(args) : "") ||
    args.path || args.filename || args.pattern || args.title || args.process ||
    args.query || args.url || args.task ||
    (tool.name === "use_skill" || tool.name === "update_skill" || tool.name.startsWith("memory_") || tool.name.startsWith("script_") ? args.name : "") ||
    (tool.name.startsWith("host_") ? args.name || args.host : "") ||
    (tool.name === "run_remote" && Array.isArray(args.hosts) ? args.hosts.join(", ") : "");
  return target ? `${label} · ${compactLine(target, 65)}` : label;
}

export function welcomeLines({ model, workspace, toolMode, skillCount }, width = 80) {
  return [
    "E D I T H",
    "Even Dead I'm The Hero",
    "",
    compactLine(`${model || "Choose a model in /settings"} · ${toolMode} tools`, width),
    compactLine(workspace, width),
    "",
    "What would you like to get done?",
    compactLine(`/skills  ${skillCount} workflows    /resume  continue work    /help  commands`, width),
    "Type / for commands · Ctrl+C stops work",
  ];
}
