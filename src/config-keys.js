// Every key of ~/.edith/config, described once. docs/configuration.md is
// generated from this table (npm run docs:build), and test/docs.test.js fails
// when the code reads a key that is missing here, or this table lists one the
// code no longer reads.
//
// Hook for the settings registry (#226): this table only documents keys; the
// code that reads and validates them is still spread over src/config.js and
// the modules that use them. When one registry of settings exists, have it
// export entries of this shape (or build CONFIG_KEYS from it) and keep
// scripts/build-docs.js reading CONFIG_KEYS; nothing else uses this file.
//
// key: the name in the file. group: the heading it is listed under.
// default: what applies when it is not set ("" for no value). values: what it
// accepts. settings: where the desktop app changes it, when it does.
// text: Markdown, one paragraph per array item.
import {
  CHAT_TIMEOUT_MS, DEFAULT_KEEP_RECENT_MESSAGES, DEFAULT_MAX_TOOL_ROUNDS, DEFAULT_OLD_RESULT_CHARS,
  DEFAULT_REQUEST_RETRIES, HARD_MAX_TOOL_ROUNDS, MAX_CONTEXT_CHARS_LIMIT, MAX_MAX_TOKENS,
  MAX_REQUEST_RETRIES, MAX_REQUEST_TIMEOUT_MS, MIN_CONTEXT_CHARS, MIN_REQUEST_TIMEOUT_MS, REASONING_EFFORTS,
} from "./constants.js";

export const CONFIG_GROUPS = Object.freeze([
  "Model and provider", "Tools and approvals", "Requests and context", "Desktop app",
  "Scheduled tasks and bots", "Learning", "Web search", "Microsoft 365", "Cost estimates",
]);

const key = (entry) => Object.freeze({ default: "", settings: "", ...entry, text: Object.freeze([].concat(entry.text)) });

export const CONFIG_KEYS = Object.freeze([
  key({ key: "API_URL", group: "Model and provider", values: "an http:// or https:// base URL",
    settings: "Settings, Model providers",
    text: "Base URL of the OpenAI-compatible endpoint, without the /chat/completions suffix, for example https://api.openai.com/v1. No user name, password, query or fragment." }),
  key({ key: "API_KEY", group: "Model and provider", values: "text", settings: "Settings, Model providers",
    text: ["The endpoint's API key. A key set in the environment is used for that process only and never written here; a key typed at a prompt or in Settings is saved here in plain text.",
      "A saved key is only sent to the address it was saved for: change API_URL and EDITH asks for the key again."] }),
  key({ key: "MODEL", group: "Model and provider", values: "a model ID without spaces", settings: "the chat's model picker",
    text: "The model new chats, the terminal and scheduled runs use. Choosing a model in a desktop chat's picker writes it here." }),
  key({ key: "MODEL_RUNTIME", group: "Model and provider", default: "api", values: "api, codex or claude",
    settings: "Settings, Model providers (Connection)",
    text: "api calls API_URL. codex and claude use the Codex CLI or Claude Code sign-in on this computer instead, with MODEL naming one of their models; see [Providers and models](providers.md)." }),
  key({ key: "TOOL_MODE", group: "Model and provider", default: "bridge", values: "bridge or native", settings: "Settings, Model providers",
    text: "How the model asks for tools: bridge (recommended) has it write machine-readable directives, native uses the API's function calling. See [Tools](tools.md#bridge-and-native-tool-modes)." }),
  key({ key: "TEMPERATURE", group: "Model and provider", values: "0 to 2",
    text: "Sent to the provider only when set. Must be cleared for Codex and Claude Code providers." }),
  key({ key: "TOP_P", group: "Model and provider", values: "0 to 1",
    text: "Sent to the provider only when set. Must be cleared for Codex and Claude Code providers." }),
  key({ key: "MAX_TOKENS", group: "Model and provider", values: `1 to ${MAX_MAX_TOKENS}`,
    text: "Largest reply the provider may write. Sent only when set; it is also the room kept for the reply when CONTEXT_TOKENS sets the window. Must be cleared for Codex and Claude Code providers." }),
  key({ key: "REASONING_EFFORT", group: "Model and provider", values: REASONING_EFFORTS.join(", "),
    text: "Sent only when set, and forwarded to Codex and Claude Code where they support it. Provider support varies." }),
  key({ key: "STREAM_USAGE", group: "Model and provider", default: "1 for api.openai.com, else 0", values: "0 or 1", settings: "Settings",
    text: "1 asks the endpoint for token counts at the end of streamed replies (stream_options.include_usage), 0 never does. Unset, each request decides by the endpoint it goes to, because some gateways reject the field." }),
  key({ key: "PROMPT_CACHING", group: "Model and provider", default: "0", values: "0 or 1",
    text: "1 marks the unchanging start of each request (instructions and tools) as cacheable with Anthropic-style cache_control blocks. Only useful with a provider or gateway that understands them, so it is off unless you turn it on." }),
  key({ key: "REQUEST_TIMEOUT_MS", group: "Requests and context", default: String(CHAT_TIMEOUT_MS), values: `${MIN_REQUEST_TIMEOUT_MS} to ${MAX_REQUEST_TIMEOUT_MS}`,
    text: "How long one model call may take, in milliseconds. A shell command's timeout is set per call instead." }),
  key({ key: "REQUEST_RETRIES", group: "Requests and context", default: String(DEFAULT_REQUEST_RETRIES), values: `0 to ${MAX_REQUEST_RETRIES}`,
    text: "Retries of a model call after a transient failure. The SDK's own retries are off, so this is the one budget, and EDITH never replays a reply after showing its text or reasoning. Moving off a provider whose usage limit is used up does not count." }),
  key({ key: "REQUEST_DEADLINE_MS", group: "Requests and context", default: "1800000 (30 minutes)", values: "60000 to 86400000",
    text: "Time budget of one request: every model round and tool of one message. Time spent waiting for you (an approval, a plan, a question) does not count. When it is used up EDITH finishes the step it is on and writes what was done and what remains; only a step still running 5 minutes later is stopped." }),
  key({ key: "MAX_TOOL_ROUNDS", group: "Requests and context", default: String(DEFAULT_MAX_TOOL_ROUNDS), values: `1 or more (at most ${HARD_MAX_TOOL_ROUNDS} apply)`,
    text: "Tool rounds one request may take. Raise it for long tasks that need many steps in a row. An unparsable value is reported and the default used. Three identical operations returning the same result stop the request as a loop whatever this is." }),
  key({ key: "MAX_CONTEXT_CHARS", group: "Requests and context", default: "from the model's context window", values: `${MIN_CONTEXT_CHARS} to ${MAX_CONTEXT_CHARS_LIMIT}`,
    text: ["The request budget in characters; when set it is used as it is. Unset, an API endpoint's budget follows the model's context window: the one its model listing reports (OpenRouter context_length, vLLM max_model_len, Open WebUI num_ctx and similar), 128000 tokens for the vendors' own APIs (OpenAI, Anthropic, Google, DeepSeek, xAI, Mistral), and otherwise 32000 tokens, since self-hosted servers often run a small window and silently drop the start of a prompt that is too long. Codex and Claude Code keep 400000 characters.",
      "/context shows the budget in use; see [Context and recovery](context-and-recovery.md)."] }),
  key({ key: "CONTEXT_TOKENS", group: "Requests and context", values: "4000 to 2000000", settings: "Settings",
    text: "The model's context window in tokens, for every model. Overrides MAX_CONTEXT_CHARS and the detected window. It becomes characters with the measured characters-per-token ratio (3.5 until measured, never more than 4), keeping 15% (at most 16000 tokens, or MAX_TOKENS) for the reply. /context window <tokens> sets one model's window instead." }),
  key({ key: "KEEP_RECENT_MESSAGES", group: "Requests and context", default: String(DEFAULT_KEEP_RECENT_MESSAGES), values: "1 to 100",
    text: "How many recent messages compaction tries to keep whole." }),
  key({ key: "OLD_RESULT_CHARS", group: "Requests and context", default: String(DEFAULT_OLD_RESULT_CHARS), values: "0 to 60000",
    text: ["Tool results from earlier tasks (pages, documents, command output) are sent shortened to this many characters, keeping their beginning and end; 0 sends them whole. Within the current task the latest 4 to 7 rounds of results go whole and older ones are shortened to 6000 characters, the cut moving every 4 rounds so prompt caches keep matching; 0 turns that off too.",
      "The saved history is never shortened: the model repeats a call when it needs an earlier result in full. Every round re-sends the conversation, so this is the main saving on long tasks and on providers with a daily token quota."] }),
  key({ key: "COMPACTION", group: "Requests and context", default: "model", values: "model or deterministic", settings: "Settings",
    text: "When older turns must be removed, model asks the model to summarize them (goals, findings, what was done, problems, next steps) and keeps a factual record of requests and tool outcomes beside it; deterministic keeps only that record. If summarizing fails, the record is used." }),
  key({ key: "RECOVERY_ENABLED", group: "Requests and context", default: "1", values: "0 or 1", settings: "Settings",
    
    text: "1 writes private automatic recovery checkpoints. Set 0 before sensitive work to stop future automatic writes; existing records stay until you delete them, and /save still works." }),
  key({ key: "CONFIRM_TOOLS", group: "Tools and approvals", default: "0", values: "0 or 1", settings: "Settings",
    
    text: "What a chat without a chosen approval mode does: 0 runs changes without asking (auto), 1 asks before each operation that may change something (ask), including shell, computer, make_directory and custom tools not declared read-only. Only y approves. See [Approvals and modes](approvals.md)." }),
  key({ key: "CONFIRM_TOOLS_SKIP", group: "Tools and approvals", values: "tool names, separated by commas",
    text: "Tools that never ask under CONFIRM_TOOLS=1, for example edit_file,make_directory. No effect with CONFIRM_TOOLS=0. Invalid names are ignored with a warning." }),
  key({ key: "AGENTS_ENABLED", group: "Tools and approvals", default: "1", values: "0 or 1", settings: "Settings; /agents on|off",
    text: "1 sends the AGENTS.md guidance of the chat's folder and the folders above it with each request. NOTES_ENABLED, its old name, is still read when AGENTS_ENABLED is not set." }),
  key({ key: "NOTES_ENABLED", group: "Tools and approvals", values: "0 or 1",
    text: "The old name of AGENTS_ENABLED, read only when that is not set." }),
  key({ key: "ADMIN_IDLE_MINUTES", group: "Tools and approvals", default: "15", values: "1 to 1440",
    text: "Windows: minutes the Administrator PowerShell session of run_shell_elevated may sit unused before EDITH closes it." }),
  key({ key: "MAX_WORKING_CHATS", group: "Desktop app", default: "4", values: "1 to 16", settings: "Settings, Working chats",
    text: "How many desktop chats may run a task at once. A change applies to the next message, also while chats work." }),
  key({ key: "KEEP_AWAKE", group: "Desktop app", default: "1", values: "0 or 1", settings: "Settings",
    
    text: "1 keeps the computer from idle sleep while a desktop chat or a scheduled task works; the display may still turn off and lock. 0 turns it off at once. EDITH_KEEP_AWAKE in the environment overrides it." }),
  key({ key: "NOTIFY_CHATS", group: "Desktop app", default: "1", values: "0 or 1", settings: "Settings",
    
    text: "1: while EDITH is not in front, the desktop flashes its taskbar entry and shows a notification (the chat's name and how its task ended, never its text) when a chat finishes or waits for an approval or answer. Clicking it opens that chat." }),
  key({ key: "ON_CLOSE", group: "Desktop app", default: "ask", values: "ask, background or stop", settings: "Settings",
    
    text: "What closing the window does while chats have tasks running: ask (the question has \"Don't ask again\", which saves the answer here), background (they finish without a window) or stop (they stop and EDITH quits). Restart to update always keeps them working." }),
  key({ key: "SCHEDULER_ENABLED", group: "Scheduled tasks and bots", default: "1", values: "0 or 1", settings: "Settings",
    
    text: "0 pauses every scheduled task and bot, in every EDITH process." }),
  key({ key: "LEARNING", group: "Learning", default: "auto", values: "auto, suggest or off", settings: "Settings; the Skills page",
    text: "How EDITH learns from finished tasks: auto applies what it learned and notifies you with Undo, suggest queues it for review on the Skills page (memories on the Memory page), off turns learning off, including a bot's learning from its chat. See [Skills and subagents](skills-and-subagents.md)." }),
  key({ key: "LEARNING_DAILY_LIMIT", group: "Learning", default: "20", values: "0 to 500",
    text: "Learning reviews per day." }),
  key({ key: "LEARNING_SCHEDULED", group: "Learning", default: "0", values: "0 or 1",
    text: "1 also reviews scheduled runs; such a run waits up to 5 minutes for its review." }),
  key({ key: "LEARNING_MIN_TOOL_CALLS", group: "Learning", default: "5", values: "1 to 100",
    text: "Tool calls that make a task worth reviewing." }),
  key({ key: "LEARNING_NUDGE_EVERY", group: "Learning", default: "8", values: "0 to 1000",
    text: "Turns without a memory_save before the model is reminded it can save one; 0 never reminds." }),
  key({ key: "LEARNING_CURATE_WEEKLY", group: "Learning", default: "0", values: "0 or 1",
    text: "1 runs the curator (as /skills curate) once a week in the background." }),
  key({ key: "SEARCH_PROVIDER", group: "Web search", default: "duckduckgo", values: "duckduckgo, brave, tavily or searxng", settings: "Settings, Web search",
    text: "Where web_search gets results: duckduckgo needs no key, brave and tavily need SEARCH_API_KEY, searxng needs SEARCH_URL." }),
  key({ key: "SEARCH_API_KEY", group: "Web search", values: "text", settings: "Settings, Web search",
    text: "The key for brave or tavily. It stays in this file and EDITH's main process." }),
  key({ key: "SEARCH_URL", group: "Web search", values: "a URL", settings: "Settings, Web search",
    text: "The address of your SearXNG instance, for SEARCH_PROVIDER=searxng." }),
  key({ key: "GRAPH_CLOUD", group: "Microsoft 365", default: "Global", values: "Global, USGov or USGovDoD", settings: "Settings, Connections",
    text: "The cloud a new Microsoft 365 sign-in starts with. See [Microsoft 365](microsoft-365.md)." }),
  key({ key: "GRAPH_TENANT", group: "Microsoft 365", default: "common (Global), organizations (USGov, USGovDoD)", values: "a tenant ID or verified domain", settings: "Settings, Connections (More options)",
    text: "The tenant to sign in to, for guest accounts." }),
  key({ key: "GRAPH_CLIENT_ID", group: "Microsoft 365", default: "Microsoft Graph Command Line Tools", values: "an application (client) ID",
    text: "Sign in with an application registered in your own tenant instead of the public client. It needs \"Allow public client flows\" and the redirect URI http://localhost." }),
  key({ key: "PRICE_INPUT_PER_MTOK", group: "Cost estimates", values: "US dollars, 0 to 10000", settings: "Settings, Usage and cost",
    text: "Price per million input tokens, for the cost estimates in /usage and the desktop. Estimates only." }),
  key({ key: "PRICE_CACHED_INPUT_PER_MTOK", group: "Cost estimates", values: "US dollars, 0 to 10000", settings: "Settings, Usage and cost",
    text: "Price per million cached input tokens." }),
  key({ key: "PRICE_OUTPUT_PER_MTOK", group: "Cost estimates", values: "US dollars, 0 to 10000", settings: "Settings, Usage and cost",
    text: "Price per million output tokens." }),
]);
