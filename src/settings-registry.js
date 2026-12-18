// Every key of ~/.edith/config, defined once: its type, default, range or
// choices, what it does and where else it shows. Reading the config
// (src/config.js readTunables and the readers of single settings), the
// desktop Settings snapshot and validator (src/desktop/settings.js), the
// /help tuning section, /config and the debug pack's configuration summary
// all come from this table. Adding a setting is one entry here plus its use.
//
// Reading stays tolerant: a missing or empty value is the default, a bad one
// is reported (warnings) and the default is used, and an unknown key is
// reported with the nearest known key and otherwise ignored. Nothing here
// throws while reading.
//
// Entry fields:
//   key          the config key (KEY=value)
//   type         integer | number | boolean (0/1) | flag (1/true/yes/on or
//                0/false/no/off) | enum | tools (comma-separated tool names)
//                | text | url | secret
//   default      the value used when unset or invalid (null: not sent / off);
//                a function (config, env) for a default that depends on
//                other settings
//   min, max     range of an integer or number; clamp: true counts a value
//                above max as max instead of rejecting it
//   values       the choices of an enum (compared in lower case)
//   label        a few words, as in Settings
//   description  one line on what it does
//   scope        request: read before each request; window: the desktop
//                window's own behavior, changed while chats work; app: the
//                rest of Wingman (scheduler, learning, sign-ins); provider: set
//                with the provider flows (/model, Settings, AI model), never
//                with /config
//   env          an environment variable that overrides the saved value, or
//                its names in the order they are read ([WINGMAN_X, EDITH_X],
//                src/env-names.js); the first is the one people are shown
//   aliases      older names still read (the first key found wins)
//   field        the desktop Settings field that shows and saves it
//   invalid      what Settings says when its choice is not one of values
//   help         true: listed in /help's CONFIG TUNING section
//   safeForDiagnostics  true: debug packs may include its value
// The reference in docs/configuration.md is generated from these entries
// (npm run docs:build, scripts/build-docs.js):
//   group        the heading it is listed under (SETTING_GROUPS)
//   changedIn    where the desktop app changes it, when it does
//   docs         its entry, in Markdown: one paragraph, or an array of them
//   docsDefault, docsValues  the reference's wording of the default or the
//                values, where formatSettingValue or describeSettingRange
//                says too little (a default that depends on other settings)
import {
  DEFAULT_MAX_CONTEXT_CHARS, MIN_CONTEXT_CHARS, MAX_CONTEXT_CHARS_LIMIT, DEFAULT_KEEP_RECENT_MESSAGES,
  DEFAULT_OLD_RESULT_CHARS, MAX_TOOL_RESULT_CHARS, REASONING_EFFORTS, MIN_TEMPERATURE, MAX_TEMPERATURE,
  MIN_TOP_P, MAX_TOP_P, MIN_REQUEST_TIMEOUT_MS, MAX_REQUEST_TIMEOUT_MS, MAX_MAX_TOKENS, DEFAULT_REQUEST_RETRIES,
  MAX_REQUEST_RETRIES, CHAT_TIMEOUT_MS, TOOL_NAME_PATTERN, DEFAULT_MAX_TOOL_ROUNDS, HARD_MAX_TOOL_ROUNDS,
} from "./constants.js";
import { RUNTIME_KINDS } from "./model-runtimes/common.js";
import { API_DIALECTS } from "./provider-presets.js";
import { DATA_DIR_LABEL } from "./data-dir.js";
import { envNames } from "./env-names.js";

// OpenAI documents stream_options; other gateways may reject it, so
// STREAM_USAGE is only on by default there.
export function isOpenAiEndpoint(apiUrl) {
  try { return new URL(apiUrl).hostname === "api.openai.com"; } catch { return false; }
}

// The headings docs/configuration.md lists the settings under (group), in order.
export const SETTING_GROUPS = Object.freeze(["Model and provider", "Tools and approvals", "Requests and context", "Desktop app", "Scheduled tasks and bots", "Learning", "Web search", "Microsoft 365", "Cost estimates"]);

export const SEARCH_PROVIDERS = Object.freeze(["duckduckgo", "brave", "tavily", "searxng"]);
export const LEARNING_MODES = Object.freeze(["auto", "suggest", "off"]);
export const ON_CLOSE_CHOICES = Object.freeze(["ask", "background", "stop"]);
export const DEFAULT_MAX_WORKING = 4;
export const HARD_MAX_WORKING = 16;
export const DEFAULT_ADMIN_IDLE_MINUTES = 15;
export const MAX_ADMIN_IDLE_MINUTES = 24 * 60;
export const DEFAULT_SHELL_IDLE_MINUTES = 20;
export const DEFAULT_REQUEST_DEADLINE_MS = 30 * 60 * 1000;
const MIN_REQUEST_DEADLINE_MS = 60 * 1000;
const MAX_REQUEST_DEADLINE_MS = 24 * 60 * 60 * 1000;

const price = (key, field, which, docs) => ({
  key, type: "number", min: 0, max: 10_000, default: null, field, scope: "request",
  label: `Price of ${which}`, description: `US dollars per million ${which} tokens, for the cost estimates in /usage and the desktop (estimates only).`,
  ...docs,
});

export const SETTINGS = Object.freeze([
  // --- The model connection (the provider flows set these) -----------------
  { key: "MODEL_RUNTIME", type: "enum", values: RUNTIME_KINDS, default: "api", scope: "provider", env: "MODEL_RUNTIME",
    label: "Model runtime", description: "api (an API endpoint), codex or claude (a local CLI).",
    group: "Model and provider", changedIn: "Settings, AI model (Connection)",
    docs: "api calls API_URL. codex and claude use the Codex CLI or Claude Code sign-in on this computer instead, with MODEL naming one of their models; see [Providers and models](providers.md)." },
  { key: "API_DIALECT", type: "enum", values: API_DIALECTS, default: "openai", scope: "provider", env: "API_DIALECT",
    label: "API dialect", description: "The request format for the selected service: OpenAI-compatible, Google's Gemini API, or Envision.",
    group: "Model and provider", changedIn: "Settings, AI model (Service)",
    docs: "OpenAI-compatible by default. `google` speaks Google's Gemini API with its key in x-goog-api-key. Palantir LLMs Proxy uses a Foundry bearer token for both Google and OpenAI-compatible routes. Envision (Google) preselects the Google proxy and Neon. The Envision preset uses a fixed Foundry query, its built-in and added models, and the text bridge." },
  { key: "API_URL", type: "url", default: null, scope: "provider", env: "API_URL",
    label: "Endpoint", description: "Base URL of the OpenAI-compatible endpoint, without /chat/completions.",
    group: "Model and provider", changedIn: "Settings, AI model",
    docs: "Base URL of the OpenAI-compatible endpoint, without the /chat/completions suffix, for example https://api.openai.com/v1. No user name, password, query or fragment. The Envision preset instead uses its exact versioned query URL." },
  { key: "API_KEY", type: "secret", default: null, scope: "provider", env: "API_KEY",
    label: "API key", description: "The endpoint's key, kept in the system's protected store where there is one.",
    group: "Model and provider", changedIn: "Settings, AI model",
    docs: [
      "The endpoint's API key. A key set in the environment is used for that process only and never saved; a key typed at a prompt or in Settings is kept in the system's protected store (see Saved API keys above), or here in plain text where there is none.",
      "A saved key is only sent to the address it was saved for: change API_URL and Wingman asks for the key again.",
    ] },
  { key: "MODEL", type: "text", default: null, scope: "provider", env: "MODEL",
    label: "Model", description: "The model chats use unless they choose their own.",
    group: "Model and provider", changedIn: "the chat's model picker", docsValues: "a model ID without spaces, or an Envision model name",
    docs: "The model new chats, the terminal and scheduled runs use. Choosing a model in a desktop chat's picker writes it here." },
  { key: "TOOL_MODE", type: "enum", values: ["bridge", "native"], default: "bridge", scope: "provider", env: "TOOL_MODE",
    label: "Tool mode", description: "bridge (Wingman's text protocol, recommended) or native (the provider's function calling).", safeForDiagnostics: true,
    group: "Model and provider", changedIn: "Settings, AI model",
    docs: "How the model asks for tools: bridge (recommended) has it write machine-readable directives, native uses the API's function calling. See [Tools](tools.md#bridge-and-native-tool-modes)." },

  // --- Each request ---------------------------------------------------------
  { key: "MAX_TOOL_ROUNDS", type: "integer", min: 1, max: HARD_MAX_TOOL_ROUNDS, clamp: true, default: DEFAULT_MAX_TOOL_ROUNDS, scope: "request",
    label: "Tool rounds per request", description: "Maximum host tool rounds in one request. Raise it for long agentic sessions.", help: true, safeForDiagnostics: true,
    group: "Requests and context",
    docs: "Tool rounds one request may take. Raise it for long tasks that need many steps in a row. An unparsable value is reported and the default used. Three identical operations returning the same result stop the request as a loop whatever this is." },
  { key: "REQUEST_DEADLINE_MS", type: "integer", min: MIN_REQUEST_DEADLINE_MS, max: MAX_REQUEST_DEADLINE_MS, default: DEFAULT_REQUEST_DEADLINE_MS, scope: "request",
    label: "Time budget per request", description: "Milliseconds per request; waiting for you does not count. When it is used up Wingman wraps up after its step.", help: true,
    group: "Requests and context",
    docs: "Time budget of one request: every model round and tool of one message. Time spent waiting for you (an approval, a plan, a question) does not count. When it is used up Wingman finishes the step it is on and writes what was done and what remains; only a step still running 5 minutes later is stopped." },
  // The default stays 0 for configurations that do not set it, so existing
  // installs keep their mode; a configuration Wingman creates is written with
  // CONFIRM_TOOLS=1, so new installs start in Asks first (src/config.js, #751).
  { key: "CONFIRM_TOOLS", type: "boolean", default: false, field: "confirmTools", scope: "request",
    label: "New chats start in Asks first", description: "1: chats without a mode of their own start in Asks first (ask before every change); 0: in Works on its own (changes run without asking).", help: true, safeForDiagnostics: true,
    group: "Tools and approvals", changedIn: "Settings, Asking and safety (New chats start in)",
    docs: "The mode a chat without a chosen approval mode is in: 1 is Asks first (ask mode: each operation that may change something asks, including shell, make_directory and custom tools not declared read-only), 0 is Works on its own (auto: changes run without asking). New installs are written with 1; a configuration without the key keeps 0. Only y approves. See [Approvals and modes](approvals.md)." },
  { key: "CONFIRM_TOOLS_SKIP", type: "tools", default: null, scope: "request",
    label: "Tools that never ask", description: "Comma-separated tool names exempted from CONFIRM_TOOLS, e.g. edit_file,make_directory.",
    group: "Tools and approvals",
    docs: "Tools that never ask under CONFIRM_TOOLS=1, for example edit_file,make_directory. No effect with CONFIRM_TOOLS=0. Invalid names are ignored with a warning." },
  { key: "RECOVERY_ENABLED", type: "boolean", default: true, field: "recoveryEnabled", scope: "request",
    label: "Automatic recovery", description: "1: private recovery checkpoints are written at tool and turn boundaries; 0: none are.", safeForDiagnostics: true,
    group: "Requests and context", changedIn: "Settings, General",
    docs: "1 writes private automatic recovery checkpoints. Set 0 before sensitive work to stop future automatic writes; existing records stay until you delete them, and /save still works." },
  { key: "AGENTS_ENABLED", type: "boolean", default: true, aliases: ["NOTES_ENABLED"], field: "agentsEnabled", scope: "request",
    label: "Share AGENTS.md", description: "1: the AGENTS.md files of the chat's folder are sent with requests; 0: they are not.", safeForDiagnostics: true,
    group: "Tools and approvals", changedIn: "Settings, General; /agents on|off",
    docs: "1 sends the AGENTS.md guidance of the chat's folder and the folders above it with each request. NOTES_ENABLED, its old name, is still read when AGENTS_ENABLED is not set." },
  { key: "MAX_CONTEXT_CHARS", type: "integer", min: MIN_CONTEXT_CHARS, max: MAX_CONTEXT_CHARS_LIMIT, default: DEFAULT_MAX_CONTEXT_CHARS, scope: "request",
    label: "Request budget", description: "Characters per request when set; otherwise the budget follows the model's context window.", safeForDiagnostics: true,
    group: "Requests and context", docsDefault: "from the model's context window",
    docs: [
      "The request budget in characters; when set it is used as it is. Unset, an API endpoint's budget follows the model's context window: the one its model listing reports (OpenRouter context_length, vLLM max_model_len, Open WebUI num_ctx and similar), 128000 tokens for the vendors' own APIs (OpenAI, Anthropic, Google, DeepSeek, xAI, Mistral), and otherwise 32000 tokens, since self-hosted servers often run a small window and silently drop the start of a prompt that is too long. Codex and Claude Code keep 400000 characters.",
      "/context shows the budget in use; see [Context and recovery](context-and-recovery.md).",
    ] },
  { key: "CONTEXT_TOKENS", type: "integer", min: 4_000, max: 2_000_000, default: null, field: "contextTokens", scope: "request",
    label: "Context window", description: "The context window in tokens for every model; replaces MAX_CONTEXT_CHARS and the detected window.", help: true, safeForDiagnostics: true,
    group: "Requests and context", changedIn: "Settings, Model details",
    docs: "The model's context window in tokens, for every model. Overrides MAX_CONTEXT_CHARS and the detected window. It becomes characters with the measured characters-per-token ratio (3.5 until measured, never more than 4), keeping 15% (at most 16000 tokens, or MAX_TOKENS) for the reply. /context window <tokens> sets one model's window instead." },
  { key: "KEEP_RECENT_MESSAGES", type: "integer", min: 1, max: 100, default: DEFAULT_KEEP_RECENT_MESSAGES, scope: "request",
    label: "Recent messages kept", description: "Recent messages kept whole when older turns are compacted.", safeForDiagnostics: true,
    group: "Requests and context",
    docs: "How many recent messages compaction tries to keep whole." },
  { key: "OLD_RESULT_CHARS", type: "integer", min: 0, max: MAX_TOOL_RESULT_CHARS, default: DEFAULT_OLD_RESULT_CHARS, scope: "request",
    label: "Earlier tool results", description: "Characters kept of tool results from earlier turns (0 sends them whole).", help: true, safeForDiagnostics: true,
    group: "Requests and context",
    docs: [
      "Tool results from earlier tasks (pages, documents, command output) are sent shortened to this many characters, keeping their beginning and end; 0 sends them whole. Within the current task the latest 4 to 7 rounds of results go whole and older ones are shortened to 6000 characters, the cut moving every 4 rounds so prompt caches keep matching; 0 turns that off too.",
      "The saved history is never shortened: the model repeats a call when it needs an earlier result in full. Every round re-sends the conversation, so this is the main saving on long tasks and on providers with a daily token quota.",
    ] },
  { key: "COMPACTION", type: "enum", values: ["model", "deterministic"], default: "model", field: "compaction", scope: "request",
    invalid: "Choose how older messages are summarized.",
    label: "Summarizing older messages", description: "model asks the model to summarize removed turns; deterministic keeps only Wingman's own record.", safeForDiagnostics: true,
    group: "Requests and context", changedIn: "Settings, Model details",
    docs: "When older turns must be removed, model asks the model to summarize them (goals, findings, what was done, problems, next steps) and keeps a factual record of requests and tool outcomes beside it; deterministic keeps only that record. If summarizing fails, the record is used." },
  { key: "REQUEST_TIMEOUT_MS", type: "integer", min: MIN_REQUEST_TIMEOUT_MS, max: MAX_REQUEST_TIMEOUT_MS, default: CHAT_TIMEOUT_MS, scope: "request",
    label: "Model reply timeout", description: "Milliseconds a model reply may take.", safeForDiagnostics: true,
    group: "Requests and context",
    docs: "How long one model call may wait for the first part of its reply, in milliseconds. Once the reply is coming in, a pause of more than 90 seconds (or this, if shorter) ends it. A shell command's timeout is set per call instead." },
  { key: "REQUEST_RETRIES", type: "integer", min: 0, max: MAX_REQUEST_RETRIES, default: DEFAULT_REQUEST_RETRIES, scope: "request",
    label: "Retries", description: "Retries of a model request after a transient failure.", safeForDiagnostics: true,
    group: "Requests and context",
    docs: "Retries of a model call after a transient failure. The SDK's own retries are off, so this is the one budget, and Wingman never replays a reply after showing its text or reasoning. Moving off a provider whose usage limit is used up does not count." },
  { key: "TEMPERATURE", type: "number", min: MIN_TEMPERATURE, max: MAX_TEMPERATURE, default: null, scope: "request",
    label: "Temperature", description: "Sent to the provider only when set.", safeForDiagnostics: true,
    group: "Model and provider",
    docs: "Sent to the provider only when set. Must be cleared for Codex and Claude Code providers." },
  { key: "TOP_P", type: "number", min: MIN_TOP_P, max: MAX_TOP_P, default: null, scope: "request",
    label: "Top P", description: "Sent to the provider only when set.", safeForDiagnostics: true,
    group: "Model and provider",
    docs: "Sent to the provider only when set. Must be cleared for Codex and Claude Code providers." },
  { key: "MAX_TOKENS", type: "integer", min: 1, max: MAX_MAX_TOKENS, default: null, scope: "request",
    label: "Reply token limit", description: "Sent to the provider only when set.", safeForDiagnostics: true,
    group: "Model and provider",
    docs: "Largest reply the provider may write. Sent only when set; it is also the room kept for the reply when CONTEXT_TOKENS sets the window. Must be cleared for Codex and Claude Code providers." },
  { key: "REASONING_EFFORT", type: "enum", values: REASONING_EFFORTS, default: null, scope: "request",
    label: "Reasoning effort", description: "Sent to the provider only when set; support varies.", safeForDiagnostics: true,
    group: "Model and provider",
    docs: "Sent only when set, and forwarded to Codex and Claude Code where they support it. Provider support varies." },
  { key: "PROMPT_CACHING", type: "boolean", default: false, scope: "request",
    label: "Prompt caching marks", description: "1: marks the static preamble with Anthropic-style cache_control blocks for gateways that use them.", safeForDiagnostics: true,
    group: "Model and provider",
    docs: "1 marks the unchanging start of each request (instructions and tools) as cacheable with Anthropic-style cache_control blocks. Only useful with a provider or gateway that understands them, so it is off unless you turn it on." },
  { key: "STREAM_USAGE", type: "boolean", default: (config, env) => isOpenAiEndpoint(env.API_URL || config.API_URL), field: "streamUsage", scope: "request",
    label: "Ask for token counts", description: "1 asks the endpoint for token counts at the end of streamed replies, 0 never; unset: only api.openai.com is asked.", safeForDiagnostics: true,
    group: "Model and provider", changedIn: "Settings, Model details", docsDefault: "1 for api.openai.com, else 0",
    docs: "1 asks the endpoint for token counts at the end of streamed replies (stream_options.include_usage), 0 never does. Unset, each request decides by the endpoint it goes to, because some gateways reject the field." },
  price("PRICE_INPUT_PER_MTOK", "priceInput", "input", {
    group: "Cost estimates", changedIn: "Settings, Model details",
    docs: "Price per million input tokens, for the cost estimates in /usage and the desktop. Estimates only." }),
  price("PRICE_CACHED_INPUT_PER_MTOK", "priceCachedInput", "cached input", {
    group: "Cost estimates", changedIn: "Settings, Model details",
    docs: "Price per million cached input tokens." }),
  price("PRICE_OUTPUT_PER_MTOK", "priceOutput", "output", {
    group: "Cost estimates", changedIn: "Settings, Model details",
    docs: "Price per million output tokens." }),
  { key: "SEARCH_PROVIDER", type: "enum", values: SEARCH_PROVIDERS, default: "duckduckgo", field: "searchProvider", scope: "request",
    invalid: "Choose a supported search provider.",
    label: "Web search", description: "The web_search backend: duckduckgo (no key), brave or tavily (SEARCH_API_KEY), searxng (SEARCH_URL).", safeForDiagnostics: true,
    group: "Web search", changedIn: "Settings, Web search",
    docs: "Where web_search gets results: duckduckgo needs no key, brave and tavily need SEARCH_API_KEY, searxng needs SEARCH_URL." },
  { key: "SEARCH_API_KEY", type: "secret", default: null, field: "searchKey", scope: "request",
    label: "Search key", description: "The brave or tavily key, kept in the system's protected store where there is one.",
    group: "Web search", changedIn: "Settings, Web search",
    docs: "The key for brave or tavily. It is kept like API_KEY (see Saved API keys above), is read only by Wingman's own processes, and goes only to the provider it was entered for (SEARCH_KEY_PROVIDER)." },
  { key: "SEARCH_KEY_PROVIDER", type: "enum", values: SEARCH_PROVIDERS, default: null, scope: "request",
    label: "Search key's provider", description: "The provider SEARCH_API_KEY was entered for; the key is sent to no other.",
    group: "Web search", changedIn: "Settings, Web search (saved with the key)",
    docs: "The provider SEARCH_API_KEY was entered for. Settings saves it with the key, and web_search refuses instead of sending the key to another provider. Unset, the key counts as the key of the provider in SEARCH_PROVIDER." },
  { key: "SEARCH_URL", type: "url", default: null, field: "searchUrl", scope: "request",
    label: "SearXNG address", description: "Your SearXNG instance, for SEARCH_PROVIDER=searxng.",
    group: "Web search", changedIn: "Settings, Web search",
    docs: "The address of your SearXNG instance, for SEARCH_PROVIDER=searxng." },

  // --- The desktop window ---------------------------------------------------
  { key: "MAX_WORKING_CHATS", type: "integer", min: 1, max: HARD_MAX_WORKING, clamp: true, default: DEFAULT_MAX_WORKING, field: "maxWorkingChats", scope: "window",
    label: "Chats working at once", description: "How many desktop chats may run a task at the same time.", safeForDiagnostics: true,
    group: "Desktop app", changedIn: "Settings, General",
    docs: "How many desktop chats may run a task at once. A change applies to the next message, also while chats work." },
  { key: "KEEP_AWAKE", type: "boolean", default: true, env: envNames("KEEP_AWAKE"), field: "keepAwake", scope: "window",
    label: "Keep the PC awake", description: "1 keeps the PC from idle sleep while a chat or scheduled task works (the display may still lock).", safeForDiagnostics: true,
    group: "Desktop app", changedIn: "Settings, General",
    docs: "1 keeps the computer from idle sleep while a desktop chat or a scheduled task works; the display may still turn off and lock. 0 turns it off at once. WINGMAN_KEEP_AWAKE in the environment overrides it." },
  { key: "NOTIFY_CHATS", type: "boolean", default: true, field: "notifyChats", scope: "window",
    label: "Notify when a chat needs you", description: "1: while Wingman is not in front, a chat that finishes or waits for you flashes the taskbar and notifies.", safeForDiagnostics: true,
    group: "Desktop app", changedIn: "Settings, General",
    docs: "1: while Wingman is not in front, the desktop flashes its taskbar entry and shows a notification (the chat's name and how its task ended, never its text) when a chat finishes or waits for an approval or answer. Clicking it opens that chat." },
  { key: "ON_CLOSE", type: "enum", values: ON_CLOSE_CHOICES, default: "ask", field: "onClose", scope: "window",
    invalid: "Choose what closing the window does with working chats.",
    label: "Closing with chats working", description: "ask, background (they finish without a window) or stop (they stop and Wingman quits).", safeForDiagnostics: true,
    group: "Desktop app", changedIn: "Settings, General",
    docs: "What closing the window does while chats have tasks running: ask (the question has \"Don't ask again\", which saves the answer here), background (they finish without a window) or stop (they stop and Wingman quits). Restart to update always keeps them working." },

  // --- The rest of Wingman ----------------------------------------------------
  { key: "SCHEDULER_ENABLED", type: "boolean", default: true, field: "schedulerEnabled", scope: "app",
    label: "Scheduled tasks", description: "1 lets Wingman run scheduled tasks and bots; 0 pauses them all, in every Wingman process.", safeForDiagnostics: true,
    group: "Scheduled tasks and bots", changedIn: "Settings, General",
    docs: "0 pauses every scheduled task and bot, in every Wingman process." },
  { key: "LEARNING", type: "enum", values: LEARNING_MODES, default: "auto", field: "learningMode", scope: "app",
    invalid: "Choose how Wingman learns from your work.",
    label: "Learning", description: "auto applies learned skills and memories with undo, suggest queues them for review, off learns nothing.",
    group: "Learning", changedIn: "Settings, Learning details",
    docs: "How Wingman learns from finished tasks: auto applies what it learned and notifies you with Undo, suggest queues it for review on the Skills page (memories on the Memory page), off turns learning off, including a bot's learning from its chat. See [Skills and subagents](skills-and-subagents.md)." },
  { key: "LEARNING_DAILY_LIMIT", type: "integer", min: 0, max: 500, default: 20, scope: "app",
    label: "Reflections per day", description: "How many finished tasks Wingman reflects on per day.",
    group: "Learning",
    docs: "Learning reviews per day." },
  { key: "LEARNING_SCHEDULED", type: "flag", default: false, scope: "app",
    label: "Learn from scheduled runs", description: "1 also reflects on scheduled runs (a run waits up to 5 minutes for its review).",
    group: "Learning",
    docs: "1 also reviews scheduled runs; such a run waits up to 5 minutes for its review." },
  { key: "LEARNING_MIN_TOOL_CALLS", type: "integer", min: 1, max: 100, default: 5, scope: "app",
    label: "Complex task size", description: "Tool calls that make a task worth reflecting on.",
    group: "Learning",
    docs: "Tool calls that make a task worth reviewing." },
  { key: "LEARNING_NUDGE_EVERY", type: "integer", min: 0, max: 1000, default: 8, scope: "app",
    label: "Memory nudge", description: "Turns without memory_save before Wingman is reminded to save what it learned (0: never).",
    group: "Learning",
    docs: "Turns without a memory_save before the model is reminded it can save one; 0 never reminds." },
  { key: "LEARNING_CURATE_WEEKLY", type: "flag", default: false, scope: "app",
    label: "Weekly skill curation", description: "1 runs the skill curator weekly in the background.",
    group: "Learning",
    docs: "1 runs the curator (as /skills curate) once a week in the background." },
  { key: "ADMIN_IDLE_MINUTES", type: "integer", min: 1, max: MAX_ADMIN_IDLE_MINUTES, clamp: true, default: DEFAULT_ADMIN_IDLE_MINUTES, scope: "app",
    label: "Administrator session idle time", description: "Minutes without commands before a chat's elevated PowerShell session closes (Windows).",
    group: "Tools and approvals",
    docs: "Windows: minutes the Administrator PowerShell session of run_shell_elevated may sit unused before Wingman closes it." },
  { key: "SHELL_IDLE_MINUTES", type: "integer", min: 0, max: MAX_ADMIN_IDLE_MINUTES, clamp: true, default: DEFAULT_SHELL_IDLE_MINUTES, scope: "app",
    label: "Shell session idle time", description: "Minutes without commands before a chat's PowerShell session closes (Windows; 0: never).", safeForDiagnostics: true,
    group: "Tools and approvals",
    docs: "Windows: minutes a chat's persistent PowerShell session (run_shell) may sit unused before Wingman ends it to free memory; 0 keeps it until the chat closes. The next command starts a new session and its result says the earlier state is gone." },
  { key: "GRAPH_CLIENT_ID", type: "text", default: null, scope: "app", env: "GRAPH_CLIENT_ID",
    label: "Microsoft 365 application", description: "An application registered in your own tenant, instead of the public Graph client.",
    group: "Microsoft 365", docsDefault: "Microsoft Graph Command Line Tools", docsValues: "an application (client) ID",
    docs: "Sign in with an application registered in your own tenant instead of the public client. It needs \"Allow public client flows\" and the redirect URI http://localhost." },
  { key: "GRAPH_CLOUD", type: "text", default: null, scope: "app", env: "GRAPH_CLOUD",
    label: "Microsoft 365 cloud", description: "The cloud a new Microsoft 365 sign-in starts with.",
    group: "Microsoft 365", changedIn: "Settings, Accounts", docsDefault: "Global", docsValues: "Global, USGov or USGovDoD",
    docs: "The cloud a new Microsoft 365 sign-in starts with. See [Microsoft 365](microsoft-365.md)." },
  { key: "GRAPH_TENANT", type: "text", default: null, scope: "app", env: "GRAPH_TENANT",
    label: "Microsoft 365 tenant", description: "The tenant a new Microsoft 365 sign-in starts with.",
    group: "Microsoft 365", changedIn: "Settings, Accounts (More options)", docsDefault: "common (Global), organizations (USGov, USGovDoD)", docsValues: "a tenant ID or verified domain",
    docs: "The tenant to sign in to, for guest accounts." },
].map((entry) => Object.freeze(entry)));

const BY_KEY = new Map();
for (const entry of SETTINGS) {
  for (const key of [entry.key, ...(entry.aliases ?? [])]) {
    if (BY_KEY.has(key)) throw new Error(`Setting ${key} is defined twice.`);
    BY_KEY.set(key, entry);
  }
}

// The registry entry of a key (or of an older name for it), or null.
export function settingDefinition(key) {
  return BY_KEY.get(key) ?? null;
}

function entryOf(keyOrEntry) {
  const entry = typeof keyOrEntry === "string" ? BY_KEY.get(keyOrEntry) : keyOrEntry;
  if (!entry) throw new Error(`Unknown setting ${keyOrEntry}.`);
  return entry;
}

// The default value of a setting for this config and environment.
export function settingDefault(keyOrEntry, config = {}, env = process.env) {
  const entry = entryOf(keyOrEntry);
  if (typeof entry.default === "function") return entry.default(config, env);
  if (entry.type === "tools") return new Set();
  return entry.default;
}

// The environment variables that override a setting, in the order they are
// read; the first is the name people are shown. [] when none does.
export function settingEnvNames(keyOrEntry) {
  return [].concat(entryOf(keyOrEntry).env ?? []);
}

const present = (value) => value !== undefined && value !== null && String(value).trim() !== "";

// Where a setting's value comes from: { source, raw, name }. source is
// "environment" (env, naming the variable that is set), "config" (naming the key or the
// older alias it was saved under) or "default".
export function settingSource(keyOrEntry, config = {}, env = process.env) {
  const entry = entryOf(keyOrEntry);
  const variable = settingEnvNames(entry).find((name) => present(env[name]));
  if (variable) return { source: "environment", raw: env[variable], name: variable };
  for (const name of [entry.key, ...(entry.aliases ?? [])]) {
    if (present(config[name])) return { source: "config", raw: config[name], name };
  }
  return { source: "default", raw: undefined, name: entry.key };
}

// How a value reads in messages and /config.
export function formatSettingValue(entry, value) {
  if (value === null || value === undefined) return "(not set)";
  if (entry.type === "secret") return "(set, not shown)";
  if (value instanceof Set) return value.size ? [...value].join(",") : "(none)";
  if (entry.type === "boolean" || entry.type === "flag") return value ? "1" : "0";
  return String(value);
}

const fallbackText = (entry, fallback) => (fallback === null || fallback === undefined ? "Leaving it unset." : `Using ${formatSettingValue(entry, fallback)}.`);

function parseNumber(entry, text, fallback, warnings) {
  const integer = entry.type === "integer";
  const numeric = Number(text);
  if (!Number.isFinite(numeric) || (integer && !Number.isInteger(numeric))) {
    warnings.push(`${entry.key} must be ${integer ? "a whole number" : "a number"}; got ${JSON.stringify(text)}. ${fallbackText(entry, fallback)}`);
    return fallback;
  }
  if (entry.clamp && numeric > entry.max) return entry.max;
  if (numeric < entry.min || numeric > entry.max) {
    const range = entry.clamp ? `at least ${entry.min}` : `between ${entry.min} and ${entry.max}`;
    warnings.push(`${entry.key} must be ${range}; got ${numeric}. ${fallbackText(entry, fallback)}`);
    return fallback;
  }
  return numeric;
}

const FLAG_ON = /^(?:1|true|yes|on)$/i;
const FLAG_OFF = /^(?:0|false|no|off)$/i;

function parseToolNames(entry, text, warnings) {
  const names = text.split(",").map((name) => name.trim()).filter(Boolean);
  const invalid = names.filter((name) => !TOOL_NAME_PATTERN.test(name));
  if (invalid.length) warnings.push(`${entry.key} contains invalid tool name(s), ignored: ${invalid.join(", ")}.`);
  return new Set(names.filter((name) => TOOL_NAME_PATTERN.test(name)));
}

// The value of one setting from its raw text: the default when it is
// missing or empty, or (with a warning pushed to warnings) when it is
// invalid. Never throws.
export function parseSetting(keyOrEntry, raw, { config = {}, env = process.env, warnings = [] } = {}) {
  const entry = entryOf(keyOrEntry);
  const fallback = settingDefault(entry, config, env);
  if (!present(raw)) return fallback;
  const text = String(raw).trim();
  switch (entry.type) {
    case "integer":
    case "number":
      return parseNumber(entry, text, fallback, warnings);
    case "boolean":
      if (text === "0" || text === "1") return text === "1";
      warnings.push(`${entry.key} must be 0 or 1; got ${JSON.stringify(raw)}. ${fallbackText(entry, fallback)}`);
      return fallback;
    case "flag":
      if (FLAG_ON.test(text)) return true;
      if (FLAG_OFF.test(text)) return false;
      warnings.push(`${entry.key} must be 1 or 0; got ${JSON.stringify(raw)}. ${fallbackText(entry, fallback)}`);
      return fallback;
    case "enum": {
      const value = text.toLowerCase();
      if (entry.values.includes(value)) return value;
      warnings.push(`${entry.key} must be one of ${entry.values.join(", ")}; got ${JSON.stringify(raw)}. ${fallbackText(entry, fallback)}`);
      return fallback;
    }
    case "tools":
      return parseToolNames(entry, text, warnings);
    default:
      return text;
  }
}

// One setting's value from a config (and the environment, for a setting an
// environment variable overrides).
export function readSetting(key, config = {}, { env = process.env, warnings = [] } = {}) {
  const entry = entryOf(key);
  return parseSetting(entry, settingSource(entry, config, env).raw, { config, env, warnings });
}

// The known key nearest to an unknown one, or null when none is close.
export function nearestSettingKey(key) {
  const wanted = String(key).toUpperCase();
  let best = null;
  let bestDistance = Infinity;
  for (const name of BY_KEY.keys()) {
    const distance = editDistance(wanted, name);
    if (distance < bestDistance) { best = name; bestDistance = distance; }
  }
  const limit = Math.max(2, Math.floor(wanted.length / 4));
  return bestDistance <= limit ? settingDefinition(best).key : null;
}

function editDistance(a, b) {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length];
}

// Keys in a config that are no Wingman setting: [{ key, suggestion }].
export function unknownSettingKeys(config = {}) {
  return Object.keys(config).filter((key) => !BY_KEY.has(key)).map((key) => ({ key, suggestion: nearestSettingKey(key) }));
}

export function unknownKeyWarning({ key, suggestion }) {
  return suggestion
    ? `${key} in ${DATA_DIR_LABEL}/config is not a Wingman setting; did you mean ${suggestion}? It is ignored.`
    : `${key} in ${DATA_DIR_LABEL}/config is not a Wingman setting; it is ignored.`;
}

// Every setting's value ({ KEY: value }) and every problem in the config:
// invalid values and unknown keys, one warning each. Provider settings are
// left to their own flows, which check them where they are used.
export function readSettings(config = {}, env = process.env) {
  const warnings = [];
  const values = {};
  for (const entry of SETTINGS) {
    const sink = entry.scope === "provider" ? [] : warnings;
    values[entry.key] = parseSetting(entry, settingSource(entry, config, env).raw, { config, env, warnings: sink });
  }
  for (const unknown of unknownSettingKeys(config)) warnings.push(unknownKeyWarning(unknown));
  return { values, warnings };
}

// What a value may be, in words ("a whole number from 1 to 16"). typed:
// what may be typed (a clamped setting reads a larger value as its maximum,
// but only its range can be saved).
export function describeSettingRange(keyOrEntry, { typed = false } = {}) {
  const entry = entryOf(keyOrEntry);
  switch (entry.type) {
    case "integer":
      return entry.clamp && !typed ? `a whole number of at least ${entry.min} (above ${entry.max} counts as ${entry.max})` : `a whole number from ${entry.min} to ${entry.max}`;
    case "number": return `a number from ${entry.min} to ${entry.max}`;
    case "boolean": return "1 or 0";
    case "flag": return "1 or 0 (also true/false, yes/no, on/off)";
    case "enum": return `one of ${entry.values.join(", ")}`;
    case "tools": return "comma-separated tool names";
    case "url": return "an http:// or https:// address";
    default: return "text";
  }
}

// Checks a value typed for a setting (/config, desktop Settings) and returns
// the text to save; "" clears the setting back to its default. Throws with a
// sentence naming the setting when the value is not valid. Values that read
// back differently than typed are refused, never saved.
export function validateSettingText(keyOrEntry, value) {
  const entry = entryOf(keyOrEntry);
  if (typeof value !== "string" || /[\r\n\0]/.test(value)) throw new Error(`${entry.key} must be single-line text without null characters.`);
  const text = value.trim();
  if (!text) return "";
  const invalid = () => new Error(`${entry.label} (${entry.key}) must be ${describeSettingRange(entry, { typed: true })}.`);
  if (entry.type === "integer" || entry.type === "number") {
    const pattern = entry.type === "integer" ? /^\d+$/ : /^\d+(?:\.\d+)?$/;
    const numeric = Number(text);
    if (!pattern.test(text) || numeric < entry.min || numeric > entry.max) throw invalid();
    return text;
  }
  if (entry.type === "boolean" || entry.type === "flag") {
    if (FLAG_ON.test(text)) return "1";
    if (FLAG_OFF.test(text)) return "0";
    throw invalid();
  }
  if (entry.type === "enum") {
    if (!entry.values.includes(text.toLowerCase())) throw entry.invalid ? new Error(entry.invalid) : invalid();
    return text.toLowerCase();
  }
  if (entry.type === "tools") {
    const warnings = [];
    const names = parseToolNames(entry, text, warnings);
    if (warnings.length) throw new Error(warnings[0]);
    return [...names].join(",");
  }
  return text;
}
