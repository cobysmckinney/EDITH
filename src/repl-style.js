import { stripVTControlCharacters } from "node:util";

export const COMMAND_DETAILS = [
  ["/help", "Browse all commands"],
  ["/new", "Start a fresh conversation"],
  ["/task", "Show the current task ID and update status"],
  ["/continue", "Continue the active task", "<task-id> <message>"],
  ["/update", "Correct a running task", "<task-id> <message>"],
  ["/scope-drop", "Remove an unresolved obligation", "<action-id>"],
  ["/save", "Save this conversation"],
  ["/sessions", "Browse saved conversations"],
  ["/resume", "Continue a saved conversation", "<id> [--here]"],
  ["/settings", "Configure EDITH"],
  ["/model", "Show or change the active model", "[model-id]"],
  ["/models", "Browse available models", "[filter]"],
  ["/skills", "Browse your workflows"],
  ["/skills list", "List available workflows"],
  ["/skills show", "Read a workflow", "<name>"],
  ["/skills run", "Start a workflow", "<name> <task>"],
  ["/author-skill", "Create a reusable workflow", "<name> [description]"],
  ["/agents", "Manage workspace instructions"],
  ["/tools", "Inspect or configure tools"],
  ["/activity", "Show or hide activity details"],
  ["/attach", "Attach a file to your next message", "<path>"],
  ["/schedule", "Manage scheduled tasks", "[list|pause|resume|run|remove] [id]"],
  ["/usage", "Show token usage and cost"],
  ["/debug", "List saved debug packs", "[save]"],
  ["/thinking", "Show or hide reasoning"],
  ["/status", "See what EDITH is doing"],
  ["/stop", "Stop the current task"],
  ["/docs", "Read the EDITH manual"],
  ["/exit", "Leave EDITH"],
].map(([command, description, usage = ""]) => ({ command, description, usage }));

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
  run_shell: "Running command", delete_path: "Deleting", move_path: "Moving",
  make_directory: "Creating folder", read_clipboard: "Reading clipboard",
  write_clipboard: "Updating clipboard", notify: "Sending notification",
  web_search: "Searching the web", web_fetch: "Reading page", memory_save: "Remembering",
  memory_search: "Checking memory", memory_delete: "Forgetting", update_plan: "Updating plan",
  use_skill: "Loading workflow", view_image: "Viewing image", delegate_task: "Delegating",
  schedule_task: "Scheduling", list_scheduled_tasks: "Checking schedule", cancel_scheduled_task: "Cancelling schedule",
};

const COMPUTER_LABELS = {
  status: "Checking Cua", list_windows: "Finding windows", list_apps: "Finding apps",
  wait: "Waiting",
  get_window_state: "Reading window", get_desktop_state: "Reading desktop",
  get_browser_state: "Reading browser", click: "Clicking", drag: "Dragging",
  type_text: "Entering text", set_value: "Setting field", press_key: "Pressing key",
  hotkey: "Pressing shortcut", scroll: "Scrolling", verify_state: "Verifying state",
  browser_navigate: "Navigating browser", browser_click: "Clicking browser",
  browser_type: "Entering browser text", launch_app: "Opening app",
  bring_to_front: "Focusing window", zoom: "Inspecting region",
};

export function describeTool(tool) {
  const args = tool.args ?? {};
  const label = tool.name === "computer"
    ? COMPUTER_LABELS[args.operation] || `Computer: ${args.operation || "working"}`
    : TOOL_LABELS[tool.name] || tool.name;
  // Avoid echoing typed text, clipboard contents, or entire shell commands.
  const target = args.path || args.filename || args.pattern || args.title || args.process ||
    args.query || args.url || args.task || (tool.name === "use_skill" || tool.name.startsWith("memory_") ? args.name : "");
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
