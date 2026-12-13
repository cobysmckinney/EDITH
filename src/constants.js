import { join, dirname, resolve as _resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { powerShellHost } from "./windows-system.js";
import { DATA_DIR } from "./data-dir.js";

// Wingman's data folder, as src/data-dir.js resolves it. Every message that
// names the folder or a file in it writes it as DATA_DIR_LABEL from there.
export const CONFIG_DIR = DATA_DIR;
export const CONFIG_PATH = join(CONFIG_DIR, "config");
export const SESSION_DIR = join(CONFIG_DIR, "sessions");
export const AGENTS_FILENAME = "AGENTS.md";
export const LEGACY_NOTES_PATH = join(CONFIG_DIR, "notes.md");
export const SKILLS_DIR = join(CONFIG_DIR, "skills");
export const TOOLS_DIR = join(CONFIG_DIR, "tools");
export const SUBAGENTS_DIR = join(CONFIG_DIR, "subagents");
// The Windows admin pack's script library (src/scripts.js).
export const SCRIPTS_DIR = join(CONFIG_DIR, "scripts");
// The Windows admin pack's recorded changes (src/change-records.js changesDir()).
export const CHANGES_DIR = join(CONFIG_DIR, "changes");
export const SCRATCH_DIR = join(CONFIG_DIR, "scratch");
export const LOG_DIR = join(CONFIG_DIR, "logs");
export const DEBUG_DIR = join(CONFIG_DIR, "debug");
// The desktop's local crash dumps (src/crash-dumps.js). Never uploaded.
export const CRASH_DIR = join(CONFIG_DIR, "crashes");
export const MEMORY_DIR = join(CONFIG_DIR, "memory");
export const ATTACHMENTS_DIR = join(CONFIG_DIR, "attachments");
export const DOWNLOADS_DIR = join(CONFIG_DIR, "downloads");
// The embedded browser's own profile: cookies and site data, private to it.
export const BROWSER_PROFILE_DIR = join(CONFIG_DIR, "browser");
// Documents Wingman creates as artifacts when no other place is given.
export const ARTIFACTS_DIR = join(CONFIG_DIR, "artifacts");
// Large tool results saved whole, one folder per conversation
// (src/result-store.js); 6.4 does not look here (#826).
export const TOOL_RESULTS_DIR = join(CONFIG_DIR, "tool-results");
export const SCHEDULE_PATH = join(CONFIG_DIR, "schedule.json");
export const SCHEDULE_RUNS_DIR = join(CONFIG_DIR, "schedule-runs");
export const BOTS_DIR = join(CONFIG_DIR, "bots");
export const APPROVALS_PATH = join(CONFIG_DIR, "approvals.json");
export const USAGE_PATH = join(CONFIG_DIR, "usage.json");
export const PROVIDERS_PATH = join(CONFIG_DIR, "providers.json");
// The desktop's open chats (src/desktop/chats.js). Each entry names the
// recovery record its conversation reopens from.
export const OPEN_CHATS_PATH = join(CONFIG_DIR, "desktop-chats.json");

// The manual ships with the program, not with the workspace, so /docs works
// from any working directory, including inside the packaged desktop app.
export const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const PACKAGE_ROOT = _resolve(MODULE_DIR, "..");

// The manual: docs/ in the program's own folder (releases ship it), never a
// folder of the workspace.
export const DOCS_DIR = join(PACKAGE_ROOT, "docs");

export const MAX_GUIDANCE_CHARS = 64_000;
export const MAX_SKILLS_CHARS = 40_000;
// Full workflow text sent in one request's turn context (#785): one workflow
// at a time, so keyword-selected workflows cannot add 10k+ to every round.
export const MAX_WORKFLOW_CHARS = 6_000;
// How long a model reply may take to start (REQUEST_TIMEOUT_MS's default):
// a reasoning model may think for minutes before its first output.
export const CHAT_TIMEOUT_MS = 300_000;
// Once a reply has started, a pause longer than this ends it: the provider
// has stalled (an overloaded gateway, a half-open VPN) (#777).
export const STREAM_GAP_TIMEOUT_MS = 90_000;
// After this long with nothing from the provider, the chat's live status
// line says so, and again every time this much more passes.
export const SILENCE_NOTICE_MS = 30_000;
export const DEFAULT_SHELL_TIMEOUT_MS = 60_000;
export const MAX_SHELL_TIMEOUT_MS = 300_000;
// Wingman's own long runs (a change's apply or rollback script, a WinRM
// fan-out) may raise a session's limit up to this; a tool argument never can.
export const MAX_INTERNAL_TIMEOUT_MS = 4 * 3_600_000;
// The PowerShell this process starts (src/windows-system.js): PowerShell 7
// when installed, else Windows PowerShell 5.1. Worked out once, so the label
// the model reads, the syntax it is told to write and the program that runs
// its commands never disagree.
export const POWERSHELL_HOST = powerShellHost();

function hostFor(env) {
  return env === process.env ? POWERSHELL_HOST : powerShellHost(env);
}

export function shellLabel(platform = process.platform, env = process.env) {
  return platform === "win32" ? hostFor(env).label : "bash";
}
export const SHELL_DESCRIPTION = shellLabel();

// One sentence for the model on which PowerShell syntax it may write; "" for
// bash. PowerShell 7's operators are parse errors in Windows PowerShell 5.1.
export function shellSyntaxNote(platform = process.platform, host = POWERSHELL_HOST) {
  if (platform !== "win32") return "";
  return host.edition === "core"
    ? "PowerShell 7 syntax works: && and ||, ?? and ??=, and the ternary a ? b : c."
    : "This is Windows PowerShell 5.1: &&, ||, ?? and the ternary operator are parse errors; use ';', if ($?) and if/else.";
}
export const SHELL_SYNTAX_NOTE = shellSyntaxNote();

// Names for custom tools.
export const TOOL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

// Conversation management. MAX_CONTEXT_CHARS is an approximate request budget
// measured in characters, not a provider token count. Unless it is set, the
// budget for an API endpoint follows the model's context window instead
// (src/context-window.js); this default applies to local model runtimes.
export const DEFAULT_MAX_CONTEXT_CHARS = 400_000;
export const MIN_CONTEXT_CHARS = 20_000;
export const MAX_CONTEXT_CHARS_LIMIT = 4_000_000;
export const DEFAULT_KEEP_RECENT_MESSAGES = 8;
// Earlier turns' tool results are sent shortened to this many characters.
export const DEFAULT_OLD_RESULT_CHARS = 3_000;
export const MAX_TOOL_RESULT_CHARS = 60_000;
// The most of one tool result a request carries (#793): a larger result is
// saved whole and sent as a preview with its file's path (src/result-store.js).
export const SENT_RESULT_CHARS = 12_000;

// Request tuning defaults. Values are optional: Wingman only sends the fields the
// user configures, so gateways that reject unknown keys keep working.
export const REASONING_EFFORTS = ["minimal", "low", "medium", "high"];
// The effort Claude Code is asked for at each setting: it has no "minimal".
export const CLAUDE_REASONING_EFFORTS = { minimal: "low", low: "low", medium: "medium", high: "high" };
export const MIN_TEMPERATURE = 0;
export const MAX_TEMPERATURE = 2;
export const MIN_TOP_P = 0;
export const MAX_TOP_P = 1;
export const MIN_REQUEST_TIMEOUT_MS = 1_000;
export const MAX_REQUEST_TIMEOUT_MS = 900_000;
export const MAX_MAX_TOKENS = 1_000_000;

// Retry policy for transient provider failures (429, 5xx, network resets).
export const DEFAULT_REQUEST_RETRIES = 3;
export const MAX_REQUEST_RETRIES = 8;
export const RETRY_BASE_DELAY_MS = 750;
export const RETRY_MAX_DELAY_MS = 20_000;
export const MAX_RETRY_AFTER_MS = 120_000;

// Tool execution limits.
export const DEFAULT_READ_MAX_LINES = 2_000;
export const MAX_BINARY_SAMPLE_BYTES = 8_000;
export const MAX_SEARCH_RESULTS = 200;
export const MAX_GLOB_RESULTS = 500;
export const MAX_PARALLEL_TOOLS = 8;
export const DEFAULT_SEARCH_TIMEOUT_MS = 30_000;
export const MAX_AGENTS_FILES = 8;
// The most AGENTS.md text one request carries, all files together (#799);
// beyond it, files are shortened (src/guidance-budget.js).
export const MAX_AGENTS_TOTAL_CHARS = 20_000;
// A saved session's id (also its file name without .json). Memories name
// the conversation they were learned in with it.
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
export const MAX_SESSION_BYTES = 8_000_000;
export const MAX_SESSION_MESSAGES = 5_000;
export const SESSION_TITLE_CHARS = 60;
// A name the user gave a conversation (a chat's name): as long as a chat's.
export const CUSTOM_TITLE_CHARS = 80;
// History keeps every conversation until it is deleted, within one budget:
// past either limit the oldest conversations that are not kept (Keep) are
// removed. Shown in Settings, Tools and folders.
export const HISTORY_MAX_CONVERSATIONS = 1_000;
export const HISTORY_MAX_BYTES = 1_000_000_000;

// Long agentic sessions need many tool rounds, so the limit is generous by
// default and can be raised per workspace via MAX_TOOL_ROUNDS in ~/.edith/config.
export const DEFAULT_MAX_TOOL_ROUNDS = 200;
export const HARD_MAX_TOOL_ROUNDS = 2_000;
export const MAX_TOOL_CALLS = 16;
export const SHELL_TOOL_NAME = "run_shell";
export const MAX_RESPONSE_CHARS = 2_000_000;
// The largest document extract_document reads, and so the largest one
// web_fetch saves for it and a Microsoft 365 download or upload carries.
// Office files with images are often several MB; the ZIP reader's per-part
// and total decompression limits remain the zip-bomb protection.
export const MAX_DOCUMENT_BYTES = 25_000_000;
