// The one list of slash commands. The REPL picker, the desktop command menu,
// /help and the agent's command table (src/agent/commands.js) all read it.
// Pure data: no agent state, so UI modules can import it cheaply.
import { CONFIG_PATH, LEGACY_NOTES_PATH } from "../constants.js";
import { KEEP_PLAIN_COPIES } from "../key-store.js";
import { SETTINGS, describeSettingRange, formatSettingValue } from "../settings-registry.js";
import { DATA_DIR_LABEL } from "../data-dir.js";

// name: what the user types. aliases: other spellings with the same handler.
// description/usage: one-line picker text. help: the /help entry body.
// helpUsage: the /help heading when it differs from `name usage`.
// picker: extra picker-only entries (subcommands) listed after the command.
// desktop: false for commands the desktop app has a control for instead.
export const COMMANDS = [
  { name: "/help", description: "Browse all commands", help: "Show this help. In the desktop app, opens Help on the commands." },
  { name: "/new", description: "Start fresh with an empty message history", help:
    "Clear the current message context. Use /task new to keep earlier messages.\n" +
    "Saved configuration, AGENTS.md, selected model, and workspace files remain." },
  { name: "/task", description: "Show the current task and its open actions", helpUsage: "/task [new]", help:
    "Show the active task, its objective and its open actions (numbered for\n" +
    "/scope-drop). After an unfinished task (stopped, a limit, an error, open\n" +
    "actions) your next message continues it. Use /task new to start another task.",
  picker: [{ command: "/task new", description: "Start a new task and keep earlier messages" }] },
  { name: "/continue", description: "Continue the active task", usage: "[message]", help:
    "Continue the active task, finished or not, with its plan and obligations." },
  { name: "/update", desktop: false, description: "Send a follow-up to a running task", usage: "<message>", help:
    "Queue a follow-up for the running task. Orion reads it before its next action or\n" +
    "final answer; prior effects cannot be undone. In the desktop app, just type while\n" +
    "a task runs." },
  { name: "/btw", description: "Ask a side question while Orion works", usage: "<question>", help:
    "Ask a quick side question. Orion answers from the conversation so far, without\n" +
    "tools, while the running task keeps going. The answer is shown beside the\n" +
    "conversation and is not added to it." },
  { name: "/scope-drop", description: "Stop counting an open action", usage: "<number|all>", help:
    "Remove an open action (its number in /task, or all) from completion scope,\n" +
    "retaining its historical outcome and unknown-effect retry protection." },
  { name: "/save", description: "Save and pin these messages", help:
    `Save the idle conversation privately in ${DATA_DIR_LABEL}/sessions and pin it:\n` +
    "History never removes a pinned conversation to stay within its budget." },
  { name: "/sessions", description: "List or delete saved sessions", helpUsage: "/sessions [delete <id> [<id> ...]]", help:
    "List saved conversations (pinned ones say so) and recovery checkpoints, or\n" +
    "delete a saved record." },
  { name: "/resume", description: "Reopen saved work", usage: "<id> [--here]", help:
    "On desktop, reopen saved work with its bot. Saved operations stay idle.\n" +
    "Use --here to accept a different workspace. The current model and endpoint\n" +
    "stay unchanged. Check uncertain tool outcomes before continuing. Orion\n" +
    "restores the tool mode for this session.\n" +
    "Automatic atomic recovery is on by default at tool/turn boundaries. Every\n" +
    "conversation is kept until you delete it, within History's budget (the\n" +
    "oldest conversations not pinned go first; /save pins one).\n" +
    `Set RECOVERY_ENABLED=0 in ${DATA_DIR_LABEL}/config to disable future checkpoints.` },
  { name: "/settings", description: "Configure Orion", help:
    "Open Settings. Change API URL, API key, model, tool mode, and AGENTS.md." },
  { name: "/config", description: `Show or change a setting in ${DATA_DIR_LABEL}/config`, usage: "[all|<KEY> [value|default]]", help:
    `Every setting in ${DATA_DIR_LABEL}/config is known to Orion. /config lists the ones that\n` +
    "differ from their defaults and where each comes from (the file or the\n" +
    "environment), plus any problem with the file, such as a misspelt key.\n" +
    "/config all lists every setting. /config <KEY> explains one: what it does, its\n" +
    "value, default and range. /config <KEY> <value> checks the value and saves it;\n" +
    "/config <KEY> default removes it. Secrets are never shown and are set in\n" +
    "Settings; the model, endpoint and key are set with /model and Settings, AI model." },
  { name: "/model", description: "Show or change the active model", usage: "[model-id]", help:
    "Show or change the active model." },
  { name: "/models", description: "Browse available models", usage: "[filter]", help:
    "Fetch models from the configured endpoint and pick one by number." },
  { name: "/skills", description: "Browse your workflows", helpUsage: "/skills [list|show <name>|run <name> <task>|undo <name>|curate|path]", help:
    "Browse built-in and personal workflows, read one, or start a task with it.\n" +
    "Includes ticket triage, research, inbox triage, data entry, weekly review\n" +
    `and troubleshooting. Personal workflows live in ${DATA_DIR_LABEL}/skills.\n` +
    "Orion also learns skills from finished multi-step tasks (LEARNING=auto|suggest|off\n" +
    `in ${DATA_DIR_LABEL}/config). /skills undo <name> restores a skill's previous version;\n` +
    "/skills curate merges near-duplicate learned skills and archives unused ones.",
  picker: [
    { command: "/skills list", description: "List available workflows" },
    { command: "/skills show", description: "Read a workflow", usage: "<name>" },
    { command: "/skills run", description: "Start a workflow", usage: "<name> <task>" },
    { command: "/skills undo", description: "Undo the last learned change to a skill", usage: "<name>" },
    { command: "/skills curate", description: "Merge and tidy learned skills" },
  ] },
  { name: "/author-skill", description: "Create a reusable workflow", usage: "<name> [description]", help:
    "Teach Orion a new reusable skill by describing the task in conversation\n" +
    "instead of recording one. Orion interviews you with follow-up questions\n" +
    "(and may look at a website itself in its browser) until it understands\n" +
    "the task, then writes\n" +
    `${DATA_DIR_LABEL}/skills/<name>.md. The name is lowercase letters, digits and\n` +
    "dashes (for example weekly-report). The skill passes the same safety\n" +
    "checks as a learned one and keeps a history: /skills undo <name> removes\n" +
    "it again. Keep answering normally; there is no separate stop step." },
  { name: "/learn", description: "Learn skills from documents, a page or a workflow", usage: "<what to learn from>", help:
    "Have Orion learn from something and save it as skills: a folder of SOPs or\n" +
    "manuals, a single document (text, PDF, Word, Excel, PowerPoint), a web page, a\n" +
    "workflow you describe, or what was just done in this conversation. Attached\n" +
    "files count too. Examples:\n" +
    "  /learn the SOPs in C:\\Company\\SOPs\n" +
    "  /learn https://docs.example.com/returns-policy, focus on refunds\n" +
    "  /learn how I just filed that expense report\n" +
    "Orion reads the source one document at a time and saves one skill per\n" +
    `procedure in ${DATA_DIR_LABEL}/skills, each naming the document it came from. It keeps\n` +
    "the source's order, roles, thresholds and required approvals, and adds nothing\n" +
    "the source does not say. Learning again from a changed source updates the same\n" +
    "skills; earlier versions stay in their history (/skills undo <name>). Each save\n" +
    "follows the chat's approval mode: in ask mode you see every skill first.\n" +
    "Skills with passwords or keys, or that tell Orion to skip approvals, are refused.\n" +
    "Afterwards Orion follows a learned skill when a task matches it, or start one\n" +
    "with /skills run <name> <task>." },
  { name: "/mode", description: "Choose when to ask for approval", usage: "[ask|auto|plan]", help:
    "ask (Asks first): every change waits for your approval. auto (Works on its own):\n" +
    "changes run without asking. plan (Plans first): read-only. Orion investigates and\n" +
    "presents a plan. Approve it and Orion switches to auto to carry out the plan.\n" +
    "In every mode, risky commands and Administrator actions still ask. Works while a task\n" +
    "runs. The default follows CONFIRM_TOOLS (ask when set, else auto).\n" +
    "Saved with the conversation.",
  picker: [
    { command: "/mode ask", description: "Asks first: approve every change" },
    { command: "/mode auto", description: "Works on its own: run changes without asking" },
    { command: "/mode plan", description: "Plans first: read-only, then run the plan on approval" },
  ] },
  { name: "/subagents", description: "Browse the subagents Orion can delegate to", helpUsage: "/subagents [list|show <name>|path]", help:
    "Orion hands self-contained work to subagents with delegate_task. Each works in\n" +
    "its own context with its own tools and budget and returns a checked report.\n" +
    "Built in: researcher and verifier (read-only) and worker (can make changes;\n" +
    "every change goes through your usual approvals). Several run at once.\n" +
    `Add your own as ${DATA_DIR_LABEL}/subagents/<name>.md: front matter (description, tools:\n` +
    "read-only | all | names, access: read-only | act, model, max_rounds,\n" +
    "max_tool_calls) followed by the subagent's instructions.\n" +
    "In the desktop app, Settings, Subagents switches delegation or single subagents\n" +
    `off and changes their model and budget (${DATA_DIR_LABEL}/subagents/settings.json).`,
  picker: [
    { command: "/subagents list", description: "List subagents" },
    { command: "/subagents show", description: "Read a subagent's role and tools", usage: "<name>" },
  ] },
  { name: "/agents", aliases: ["/notes"], description: "Manage workspace instructions", helpUsage: "/agents [status|edit|on|off|path]", help:
    "Inspect or manage the current workspace AGENTS.md.\n" +
    "/notes remains as a compatibility alias and points here." },
  { name: "/tools", description: "Inspect or configure tools", helpUsage: "/tools [status|bridge|native|test|new <name>]", help:
    "Inspect/change the host protocol or run a read-only connection test.\n" +
    "Bridge mode asks the Orion client for local operations using machine-readable text;\n" +
    "it does not require the provider to attach filesystem functions to the model.\n" +
    "Built-in tools include run_shell, which executes PowerShell on Windows or\n" +
    "bash on Unix with your own privileges. Orion does not control desktop apps:\n" +
    "web work goes to its own browser in the desktop app.\n" +
    `Custom user tools located in ${DATA_DIR_LABEL}/tools (*.js) are automatically loaded;\n` +
    "/tools new <name> writes a commented template there (never over a file)." },
  { name: "/activity", description: "Show or hide activity details", help:
    "Toggle diagnostic detail and show recent activity. Off by default." },
  { name: "/attach", desktop: false, description: "Attach a file to your next message", usage: "<path>", helpUsage: "/attach <path> | /attach clear", help:
    "Attach a file to your next message. Text files are included directly, images\n" +
    `are shown to the model, and every file is copied into ${DATA_DIR_LABEL}/attachments.\n` +
    "In the desktop app, use the paperclip, drag files in, or paste an image." },
  { name: "/schedule", description: "Manage scheduled tasks", usage: "[list|pause|resume|run|remove] [id]",
    helpUsage: "/schedule [list | pause <id> | resume <id> | run <id> | remove <id>]", help:
    "Manage scheduled tasks. Ask Orion in plain words to schedule one. Tasks run\n" +
    "while Orion is open, or headless with npm start scheduler. Each run is saved\n" +
    `as a session, logged in ${DATA_DIR_LABEL}/schedule-runs and announced by notification.\n` +
    "A stale lock from a scheduler that exited uncleanly is reclaimed automatically,\n" +
    "unless a task process it started is still running; stop that process first.\n" +
    "An interrupted task is marked interrupted and never re-run automatically.\n" +
    "On desktop, /schedule opens Tasks for the selected bot. Use /schedule list\n" +
    "for task ids. In the terminal the list includes all bots. Pause, resume, run\n" +
    "or remove a task by id. Removing a bot’s own schedule leaves the bot and\n" +
    "its other tasks in place." },
  { name: "/usage", description: "Show token usage and cost", help:
    "Token counts (and cost estimates when PRICE_* is set) for the last request,\n" +
    `this conversation, today and recent days. Totals are kept in ${DATA_DIR_LABEL}/usage.json.` },
  { name: "/context", description: "Show how full the context window is", usage: "[window <tokens>|window clear]", help:
    "The model's context window and where it comes from, how much of the request\n" +
    "budget the conversation uses (instructions and tools, conversation, tool\n" +
    "results), and how often older turns were compacted. /context window <tokens>\n" +
    "saves the window of this chat's model on its provider when Orion cannot\n" +
    "detect it (also in Settings, AI model); CONTEXT_TOKENS sets one for every model." },
  { name: "/debug", description: "List saved debug packs", usage: "[save]", help:
    `List debug packs saved in ${DATA_DIR_LABEL}/debug, or take a snapshot now. Orion saves\n` +
    "one automatically whenever a request, tool or the app itself fails." },
  { name: "/thinking", description: "Show or hide reasoning", help:
    "Show or hide model reasoning (THINKING blocks). Hidden by default." },
  { name: "/status", description: "See what Orion is doing", help:
    "Show the current action, elapsed time, model, and tool mode." },
  { name: "/stop", description: "Stop the current task", help: "Cancel the active request." },
  { name: "/docs", description: "Read the Orion manual", usage: "[topic]", help:
    "List the manual's topics, or show one (/docs bots). In the desktop app this\n" +
    "opens the Help page, where topics and headings can be searched." },
  { name: "/exit", desktop: false, aliases: ["/bye", "/quit"], description: "Leave Orion", helpUsage: "/bye  /exit  /quit", help:
    "Exit Orion. Ctrl+C stops a request, or quits when idle.\n" +
    "Ctrl+D on an empty prompt quits too." },
];

// A command's picker entries: itself (when it has a description) and its
// subcommands.
const commandDetails = (entry) => [
  ...(entry.description ? [{ command: entry.name, description: entry.description, usage: entry.usage ?? "" }] : []),
  ...(entry.picker ?? []).map(({ command, description, usage = "" }) => ({ command, description, usage })),
];

// Picker/menu entries in display order. Commands without a description
// are documented in /help but not offered in the picker.
export const COMMAND_DETAILS = COMMANDS.flatMap(commandDetails);

// The desktop's command menu: every entry, everyday commands first (the rest
// keep catalog order), each subcommand right after its command. Commands the
// desktop has a control for, and /exit, carry desktop: false; the menu leaves
// them out, but the composer still knows them as commands.
const DESKTOP_FIRST = ["/task", "/continue", "/schedule", "/btw", "/mode", "/skills", "/learn", "/model", "/models", "/usage", "/context",
  "/stop", "/help", "/docs", "/save", "/new", "/sessions", "/resume", "/status", "/thinking", "/activity"];
const desktopRank = (entry) => { const rank = DESKTOP_FIRST.indexOf(entry.name); return rank < 0 ? DESKTOP_FIRST.length : rank; };
export const DESKTOP_COMMAND_DETAILS = COMMANDS
  .toSorted((a, b) => desktopRank(a) - desktopRank(b))
  .flatMap(entry => commandDetails(entry).map((detail) => (entry.desktop === false ? { ...detail, desktop: false } : detail)));

function helpEntry(entry) {
  const heading = entry.helpUsage ?? (entry.usage ? `${entry.name} ${entry.usage}` : entry.name);
  return `${heading}\n${entry.help.split("\n").map((line) => `  ${line}`).join("\n")}`;
}

// The settings marked help in src/settings-registry.js: what each does, its
// default and its range. /config lists the rest.
function wrapHelp(text, indent) {
  const lines = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && line.length + word.length + 1 > 76 - indent.length) { lines.push(line); line = word; } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines.map((part) => `${indent}${part}`).join("\n");
}

const CONFIG_TUNING = [
  ...SETTINGS.filter((entry) => entry.help).map((entry) => `${entry.key}\n${wrapHelp(
    `${entry.description} Default ${formatSettingValue(entry, entry.default)}; ${describeSettingRange(entry)}.`, "                   ")}`),
  wrapHelp(`Read from ${DATA_DIR_LABEL}/config before each request; edits apply to the next one. /config lists every setting with its value and where it comes from, and changes one; /docs configuration describes every key.`, ""),
].join("\n");

const HELP_REFERENCE = `DOCUMENTS AND BATCHES
  extract_document/read_document_excerpt read bounded text/CSV/TSV, PDF text
  layers, and strict DOCX/XLSX/PPTX subsets with source locations and warnings.
  Handles are process-local; OCR is unavailable and unsupported content is
  partial or refused. PDF worker time/V8 limits do not cap total process RSS.
  batch_begin/interpret/read/report account for at most 100 exact CSV IDs,
  20 per page; after batch_begin the others need only its revision. A
  batch_link ties one edit_file (exact file destination), browser or
  graph_request call to a proposed row under normal approval; proposals are
  not writes. batch_export writes the results as a CSV file.

KEYS

Enter              Send (an empty line is ignored)
Ctrl+C             Stop a request, or quit when idle
Ctrl+D             Quit from an empty prompt

EXTENSIBILITY (${DATA_DIR_LABEL})

${DATA_DIR_LABEL}/skills/  Store .md/.txt skill files (e.g. refactor.md) to add reusable domain knowledge.
${DATA_DIR_LABEL}/tools/   Store .js/.mjs tool modules exporting default { name, description, parameters, execute }.
                   /tools new <name> writes a template; load errors show in Activity.
${DATA_DIR_LABEL}/subagents/  Store <name>.md subagents: front matter (description, tools, access, model,
                   max_rounds, max_tool_calls) and instructions. See /subagents.

CONFIG TUNING

${CONFIG_TUNING}

PROJECT GUIDANCE

Orion reads AGENTS.md from the folder a chat works in, and from the folders
above it, before each request when AGENTS is enabled. /agents path shows the
file /agents edits. The model cannot change these files itself. This is
project guidance, not a replacement system prompt. The provider's own identity,
policy, and formatting instructions remain in force. Orion describes its local
client operations as the user-operated local file/code environment available to that prompt.

The old ${LEGACY_NOTES_PATH} file is preserved but no longer injected automatically.
If it exists and AGENTS.md does not, Settings offers an import action.

API keys typed into Orion are kept in the system's protected store where there
is one (DPAPI on Windows, the Keychain on macOS, the Secret Service on Linux),
otherwise in plain text in ${CONFIG_PATH} and providers.json.${KEEP_PLAIN_COPIES ? `
For now a plain-text copy also stays in those files, so an older Orion still works.` : ""}`;

export const HELP_TEXT = `ORION COMMANDS\n\n${COMMANDS.map(helpEntry).join("\n\n")}\n\n${HELP_REFERENCE}`;
