# Configuration

<!-- help: administrators -->

Use the desktop app’s **Settings** to change how Orion works. Your choices are saved in `~/.orion/config` on every platform. The file has one `KEY=value` per line. Lines starting with `#` are comments. You can also edit it directly. Orion checks request limits and other tuning settings before each request.

Orion works on its own, saves progress automatically and prevents idle sleep while the desktop app is working. Your display can still turn off or lock. Installed copies start at sign-in. Use **Settings → Behavior** to change the default limit of eight concurrent tasks or pause scheduled tasks. Expand **Advanced** if Behavior is hidden. For actions that require your review, see [Approvals](approvals.md).

Every key is defined once in `src/settings-registry.js` (its type, default and range). `/config` lists the settings that are set and where each comes from (the file or the environment), `/config all` lists every one, `/config <KEY>` explains one and `/config <KEY> <value>` checks and saves it (`/config <KEY> default` removes it). Secrets are never shown there and are set in Settings; the model connection is set with `/model` and Settings, AI model. A key Orion does not know (a typo such as `MAX_TOOL_ROUND`) and a value it cannot use are listed in Settings in the desktop app (above every tab, with a dot on the Settings button) and reported once in a terminal chat, naming the likely intended key; the default is used instead.

A key can also come from the environment (`API_URL`, `API_KEY`, `MODEL` and the others). A value from the environment is used for that process only: an `API_KEY` given that way is never saved. Saved providers are in `~/.orion/providers.json` (see [Providers and models](providers.md)).

## Saved API keys

API keys typed at a prompt or in Settings (`API_KEY`, `SEARCH_API_KEY` and each saved provider's key) are kept in the system's protected store:

- Windows: `~/.orion/keys`, one file per key encrypted with DPAPI for your Windows account (only that account on that computer can read it), in a folder only you can open.
- macOS: the login Keychain, as `Orion` items.
- Linux: the desktop's keyring through the Secret Service (`secret-tool`, from libsecret), as `Orion` items.

Where there is no such store (Linux without `secret-tool`, for example), or it fails, keys stay in `~/.orion/config` and `providers.json` in plain text, as before. A key you type into one of those files by hand is moved into the store the next time Orion reads it. `~/.orion/keys/index.json` says which keys are stored, for which address, without the keys themselves. Keys are read only in Orion's own processes: never sent to the window, a tool result or a debug pack, and a saved key is still only sent to the address it was saved for.

For now a plain-text copy of each key also stays in `config` and `providers.json`, so that an older Orion (6.4), which an update can fall back to, still finds a working key. A later release removes those copies; an older Orion started after that asks for the key again. `orion export --with-keys` writes keys in plain text, labelled as such.

## Environment variables

These are read from the environment only:

| Variable | What it does |
| --- | --- |
| `ORION_ELECTRON_PATH` | Use this Electron executable for the desktop app instead of the downloaded runtime (needed outside Windows). |
| `ORION_CODEX_PATH`, `ORION_CLAUDE_PATH` | Where the Codex CLI or Claude Code is, when Orion cannot find it. A full path, not a shell command. Orion does not include Claude Code; see [Providers and models](providers.md). |
| `ORION_NODE` | macOS, Linux and Git Bash: the node executable the shortcut scripts use, when node is not on PATH. (Windows runs on the desktop runtime's own Node.js; the desktop sets this for itself.) |
| `ORION_LOG` | `0` turns the event log off; `1` turns it on in test runs. |
| `ORION_UPDATE_URL` | Another update server (https:// or http://). |
| `ORION_CLASSIC_CLI` | `1` keeps the plain line-by-line [terminal](terminal.md) instead of the full-screen one. |
| `ORION_CHANNEL` | The channel (stable or beta) the website installer installs or updates. |
| `ORION_INSTALL_DIR`, `ORION_BIN_DIR` | Where the website installer puts Orion, and the `orion` and `edith` commands (Windows: `%LOCALAPPDATA%\Microsoft\WindowsApps` by default). |
| `ORION_PER_USER` | Windows: `1` has the website installer put Orion and its desktop runtime in your own folder (`%LOCALAPPDATA%\Programs\Orion`, `%LOCALAPPDATA%\edith-electron`) instead of under Program Files, so it needs no administrator. |
| `ORION_SHORTCUT_DIRS` | Folders for the shortcuts `scripts/install-orion.sh` makes, separated by `;`. |
| `ORION_HOME` | Another folder for Orion's data, instead of `~/.orion` (an absolute path). |
| `NO_COLOR` | No colors in the terminal and the installers. |
| `TERM=dumb` | No interactive rendering in the terminal. |

Use the `ORION_` spelling for new settings. When more than one value is set, Orion looks for `ORION_`, then `WINGMAN_`, then `EDITH_`. Home overrides only accept absolute paths in `ORION_HOME` or `WINGMAN_HOME`. Version 6.4 always looks in `~/.edith` and cannot find a custom home after a rollback.

<!-- BEGIN GENERATED from src/settings-registry.js by npm run docs:build; edit that file, not this part -->

## All keys

| Key | Default | Values |
| --- | --- | --- |
| MODEL_RUNTIME | api | one of api, codex, claude |
| API_DIALECT | openai | one of openai, google, envision |
| API_URL | none | an http:// or https:// address |
| API_KEY | none | text |
| MODEL | none | a model ID without spaces, or an Envision model name |
| TOOL_MODE | bridge | one of bridge, native |
| TEMPERATURE | none | a number from 0 to 2 |
| TOP_P | none | a number from 0 to 1 |
| MAX_TOKENS | none | a whole number from 1 to 1000000 |
| REASONING_EFFORT | none | one of minimal, low, medium, high |
| PROMPT_CACHING | 0 | 1 or 0 |
| STREAM_USAGE | 1 for api.openai.com, else 0 | 1 or 0 |
| CONFIRM_TOOLS | 0 | 1 or 0 |
| CONFIRM_TOOLS_SKIP | none | comma-separated tool names |
| AGENTS_ENABLED | 1 | 1 or 0 |
| ADMIN_IDLE_MINUTES | 15 | a whole number of at least 1 (above 1440 counts as 1440) |
| SHELL_IDLE_MINUTES | 20 | a whole number of at least 0 (above 1440 counts as 1440) |
| MAX_TOOL_ROUNDS | 200 | a whole number of at least 1 (above 2000 counts as 2000) |
| REQUEST_DEADLINE_MS | 1800000 | a whole number from 60000 to 86400000 |
| RECOVERY_ENABLED | 1 | 1 or 0 |
| MAX_CONTEXT_CHARS | from the model's context window | a whole number from 20000 to 4000000 |
| CONTEXT_TOKENS | none | a whole number from 4000 to 2000000 |
| KEEP_RECENT_MESSAGES | 8 | a whole number from 1 to 100 |
| OLD_RESULT_CHARS | 3000 | a whole number from 0 to 60000 |
| COMPACTION | model | one of model, deterministic |
| REQUEST_TIMEOUT_MS | 300000 | a whole number from 1000 to 900000 |
| REQUEST_RETRIES | 3 | a whole number from 0 to 8 |
| MAX_WORKING_CHATS | 4 | a whole number of at least 1 (above 16 counts as 16) |
| KEEP_AWAKE | 1 | 1 or 0 |
| NOTIFY_CHATS | 1 | 1 or 0 |
| ON_CLOSE | ask | one of ask, background, stop |
| SCHEDULER_ENABLED | 1 | 1 or 0 |
| LEARNING | auto | one of auto, suggest, off |
| LEARNING_DAILY_LIMIT | 20 | a whole number from 0 to 500 |
| LEARNING_SCHEDULED | 0 | 1 or 0 (also true/false, yes/no, on/off) |
| LEARNING_MIN_TOOL_CALLS | 5 | a whole number from 1 to 100 |
| LEARNING_NUDGE_EVERY | 8 | a whole number from 0 to 1000 |
| LEARNING_CURATE_WEEKLY | 0 | 1 or 0 (also true/false, yes/no, on/off) |
| SEARCH_PROVIDER | duckduckgo | one of duckduckgo, brave, tavily, searxng |
| SEARCH_API_KEY | none | text |
| SEARCH_KEY_PROVIDER | none | one of duckduckgo, brave, tavily, searxng |
| SEARCH_URL | none | an http:// or https:// address |
| GRAPH_CLIENT_ID | Microsoft Graph Command Line Tools | an application (client) ID |
| GRAPH_CLOUD | Global | Global, USGov or USGovDoD |
| GRAPH_TENANT | common (Global), organizations (USGov, USGovDoD) | a tenant ID or verified domain |
| PRICE_INPUT_PER_MTOK | none | a number from 0 to 10000 |
| PRICE_CACHED_INPUT_PER_MTOK | none | a number from 0 to 10000 |
| PRICE_OUTPUT_PER_MTOK | none | a number from 0 to 10000 |

## Model and provider

### MODEL_RUNTIME

api calls API_URL. codex and claude use the Codex CLI or Claude Code sign-in on this computer instead, with MODEL naming one of their models; see [Providers and models](providers.md).

*Default: api · Values: one of api, codex, claude · Overridden by the environment variable MODEL_RUNTIME · Changed in: Settings, AI model (Connection)*

### API_DIALECT

OpenAI-compatible by default. `google` speaks Google's Gemini API with its key in x-goog-api-key. Palantir LLMs Proxy uses a Foundry bearer token for both Google and OpenAI-compatible routes. Envision (Google) preselects the Google proxy and Neon. The Envision preset uses a fixed Foundry query, its built-in and added models, and the text bridge.

*Default: openai · Values: one of openai, google, envision · Overridden by the environment variable API_DIALECT · Changed in: Settings, AI model (Service)*

### API_URL

Base URL of the OpenAI-compatible endpoint, without the /chat/completions suffix, for example https://api.openai.com/v1. No user name, password, query or fragment. The Envision preset instead uses its exact versioned query URL.

*Default: none · Values: an http:// or https:// address · Overridden by the environment variable API_URL · Changed in: Settings, AI model*

### API_KEY

The endpoint's API key. A key set in the environment is used for that process only and never saved; a key typed at a prompt or in Settings is kept in the system's protected store (see Saved API keys above), or here in plain text where there is none.

A saved key is only sent to the address it was saved for: change API_URL and Orion asks for the key again.

*Default: none · Values: text · Overridden by the environment variable API_KEY · Changed in: Settings, AI model*

### MODEL

The default model for new sessions, the terminal and scheduled runs. Choosing a model below the message box sets this default.

*Default: none · Values: a model ID without spaces, or an Envision model name · Overridden by the environment variable MODEL · Changed in: the model picker below the message box*

### TOOL_MODE

How the model asks for tools: bridge (recommended) has it write machine-readable directives, native uses the API's function calling. See [Tools](tools.md#bridge-and-native-tool-modes).

*Default: bridge · Values: one of bridge, native · Overridden by the environment variable TOOL_MODE · Changed in: Settings, AI model*

### TEMPERATURE

Sent to the provider only when set. Must be cleared for Codex and Claude Code providers.

*Default: none · Values: a number from 0 to 2*

### TOP_P

Sent to the provider only when set. Must be cleared for Codex and Claude Code providers.

*Default: none · Values: a number from 0 to 1*

### MAX_TOKENS

Largest reply the provider may write. Sent only when set; it is also the room kept for the reply when CONTEXT_TOKENS sets the window. Must be cleared for Codex and Claude Code providers.

*Default: none · Values: a whole number from 1 to 1000000*

### REASONING_EFFORT

Sent only when set, and forwarded to Codex and Claude Code where they support it. Provider support varies.

*Default: none · Values: one of minimal, low, medium, high*

### PROMPT_CACHING

1 marks the unchanging start of each request (instructions and tools) as cacheable with Anthropic-style cache_control blocks. Only useful with a provider or gateway that understands them, so it is off unless you turn it on.

*Default: 0 · Values: 1 or 0*

### STREAM_USAGE

1 asks the endpoint for token counts at the end of streamed replies (stream_options.include_usage), 0 never does. Unset, each request decides by the endpoint it goes to, because some gateways reject the field.

*Default: 1 for api.openai.com, else 0 · Values: 1 or 0 · Changed in: Settings, Model details*

## Tools and approvals

### CONFIRM_TOOLS

When you haven’t chosen a mode, 1 is Asks first (ask mode: each operation that may change something asks, including shell, make_directory and custom tools not declared read-only), 0 is Works on its own (auto: changes run without asking). New installs are written with 1; a configuration without the key keeps 0. Only y approves. See [Approvals and modes](approvals.md).

*Default: 0 · Values: 1 or 0 · Changed in: Settings, Asking and safety (Default approval mode)*

### CONFIRM_TOOLS_SKIP

Tools that never ask under CONFIRM_TOOLS=1, for example edit_file,make_directory. No effect with CONFIRM_TOOLS=0. Invalid names are ignored with a warning.

*Default: none · Values: comma-separated tool names*

### AGENTS_ENABLED

1 sends the AGENTS.md guidance of the working folder and the folders above it with each request. NOTES_ENABLED, its old name, is still read when AGENTS_ENABLED is not set.

*Default: 1 · Values: 1 or 0 · Old name, still read: NOTES_ENABLED · Changed in: Settings, Bots and tasks; /agents on|off*

### ADMIN_IDLE_MINUTES

Windows: minutes the Administrator PowerShell session of run_shell_elevated may sit unused before Orion closes it.

*Default: 15 · Values: a whole number of at least 1 (above 1440 counts as 1440)*

### SHELL_IDLE_MINUTES

On Windows, how many minutes a persistent PowerShell session (run_shell) may sit unused before Orion ends it to free memory. 0 keeps it until the bot's session ends. The next command starts a new session and its result says the earlier state is gone.

*Default: 20 · Values: a whole number of at least 0 (above 1440 counts as 1440)*

## Requests and context

### MAX_TOOL_ROUNDS

Tool rounds one request may take. Raise it for long tasks that need many steps in a row. An unparsable value is reported and the default used. Three identical operations returning the same result stop the request as a loop whatever this is.

*Default: 200 · Values: a whole number of at least 1 (above 2000 counts as 2000)*

### REQUEST_DEADLINE_MS

Time budget of one request: every model round and tool of one message. Time spent waiting for you (an approval, a plan, a question) does not count. When it is used up Orion finishes the step it is on and writes what was done and what remains; only a step still running 5 minutes later is stopped.

*Default: 1800000 · Values: a whole number from 60000 to 86400000*

### RECOVERY_ENABLED

1 writes private automatic recovery checkpoints. Set 0 before sensitive work to stop future automatic writes; existing records stay until you delete them, and /save still works.

*Default: 1 · Values: 1 or 0 · Changed in: Settings, Bots and tasks*

### MAX_CONTEXT_CHARS

The request budget in characters; when set it is used as it is. Unset, an API endpoint's budget follows the model's context window: the one its model listing reports (OpenRouter context_length, vLLM max_model_len, Open WebUI num_ctx and similar), 128000 tokens for the vendors' own APIs (OpenAI, Anthropic, Google, DeepSeek, xAI, Mistral), and otherwise 32000 tokens, since self-hosted servers often run a small window and silently drop the start of a prompt that is too long. Codex and Claude Code keep 400000 characters.

/context shows the budget in use; see [Context and recovery](context-and-recovery.md).

*Default: from the model's context window · Values: a whole number from 20000 to 4000000*

### CONTEXT_TOKENS

The model's context window in tokens, for every model. Overrides MAX_CONTEXT_CHARS and the detected window. It becomes characters with the measured characters-per-token ratio (3.5 until measured, never more than 4), keeping 15% (at most 16000 tokens, or MAX_TOKENS) for the reply. /context window `<tokens>` sets one model's window instead.

*Default: none · Values: a whole number from 4000 to 2000000 · Changed in: Settings, Model details*

### KEEP_RECENT_MESSAGES

How many recent messages compaction tries to keep whole.

*Default: 8 · Values: a whole number from 1 to 100*

### OLD_RESULT_CHARS

Tool results from earlier tasks (pages, documents, command output) are sent shortened to this many characters, keeping their beginning and end; 0 sends them whole. Within the current task the latest 4 to 7 rounds of results go whole and older ones are shortened to 6000 characters, the cut moving every 4 rounds so prompt caches keep matching; 0 turns that off too.

The saved history is never shortened: the model repeats a call when it needs an earlier result in full. Every round re-sends the conversation, so this is the main saving on long tasks and on providers with a daily token quota.

*Default: 3000 · Values: a whole number from 0 to 60000*

### COMPACTION

When older turns must be removed, model asks the model to summarize them (goals, findings, what was done, problems, next steps) and keeps a factual record of requests and tool outcomes beside it; deterministic keeps only that record. If summarizing fails, the record is used.

*Default: model · Values: one of model, deterministic · Changed in: Settings, Model details*

### REQUEST_TIMEOUT_MS

How long one model call may wait for the first part of its reply, in milliseconds. Once the reply is coming in, a pause of more than 90 seconds (or this, if shorter) ends it. A shell command's timeout is set per call instead.

*Default: 300000 · Values: a whole number from 1000 to 900000*

### REQUEST_RETRIES

Retries of a model call after a transient failure. The SDK's own retries are off, so this is the one budget, and Orion never replays a reply after showing its text or reasoning. Moving off a provider whose usage limit is used up does not count.

*Default: 3 · Values: a whole number from 0 to 8*

## Desktop app

### MAX_WORKING_CHATS

How many requests your bots can work on at once in the desktop app. Changes apply to the next message.

*Default: 4 · Values: a whole number of at least 1 (above 16 counts as 16) · Changed in: Settings, Bots and tasks*

### KEEP_AWAKE

1 keeps the computer from idle sleep while a bot or a scheduled task is running. The display may still turn off and lock. 0 turns it off at once. ORION_KEEP_AWAKE in the environment overrides it.

*Default: 1 · Values: 1 or 0 · Overridden by the environment variable ORION_KEEP_AWAKE · Changed in: Settings, General*

### NOTIFY_CHATS

1 flashes the taskbar and shows a notification when a bot finishes or needs your approval or answer while Orion is in the background. The notification includes a title and status. It omits message text. Select it to return to the request.

*Default: 1 · Values: 1 or 0 · Changed in: Settings, General*

### ON_CLOSE

What closing the window does while tasks are running. Choose ask (the question has "Don't ask again", which saves the answer here), background (they finish without a window) or stop (they stop and Orion quits). Restart to update always keeps them working.

*Default: ask · Values: one of ask, background, stop · Changed in: Settings, General*

## Scheduled tasks and bots

### SCHEDULER_ENABLED

0 pauses every scheduled task and bot, in every Orion process.

*Default: 1 · Values: 1 or 0 · Changed in: Settings, Bots and tasks*

## Learning

### LEARNING

How Orion learns from finished tasks: auto applies what it learned and notifies you with Undo, suggest queues it for review on the Skills page (memories on the Memory page), off turns learning off, including a bot's learning from its messages. See [Skills and subagents](skills-and-subagents.md).

*Default: auto · Values: one of auto, suggest, off · Changed in: Settings, Learning details*

### LEARNING_DAILY_LIMIT

Learning reviews per day.

*Default: 20 · Values: a whole number from 0 to 500*

### LEARNING_SCHEDULED

1 also reviews scheduled runs; such a run waits up to 5 minutes for its review.

*Default: 0 · Values: 1 or 0 (also true/false, yes/no, on/off)*

### LEARNING_MIN_TOOL_CALLS

Tool calls that make a task worth reviewing.

*Default: 5 · Values: a whole number from 1 to 100*

### LEARNING_NUDGE_EVERY

Turns without a memory_save before the model is reminded it can save one; 0 never reminds.

*Default: 8 · Values: a whole number from 0 to 1000*

### LEARNING_CURATE_WEEKLY

1 runs the curator (as /skills curate) once a week in the background.

*Default: 0 · Values: 1 or 0 (also true/false, yes/no, on/off)*

## Web search

### SEARCH_PROVIDER

Where web_search gets results: duckduckgo needs no key, brave and tavily need SEARCH_API_KEY, searxng needs SEARCH_URL.

*Default: duckduckgo · Values: one of duckduckgo, brave, tavily, searxng · Changed in: Settings, Web search*

### SEARCH_API_KEY

The key for brave or tavily. It is kept like API_KEY (see Saved API keys above), is read only by Orion's own processes, and goes only to the provider it was entered for (SEARCH_KEY_PROVIDER).

*Default: none · Values: text · Changed in: Settings, Web search*

### SEARCH_KEY_PROVIDER

The provider SEARCH_API_KEY was entered for. Settings saves it with the key, and web_search refuses instead of sending the key to another provider. Unset, the key counts as the key of the provider in SEARCH_PROVIDER.

*Default: none · Values: one of duckduckgo, brave, tavily, searxng · Changed in: Settings, Web search (saved with the key)*

### SEARCH_URL

The address of your SearXNG instance, for SEARCH_PROVIDER=searxng.

*Default: none · Values: an http:// or https:// address · Changed in: Settings, Web search*

## Microsoft 365

### GRAPH_CLIENT_ID

Sign in with an application registered in your own tenant instead of the public client. It needs "Allow public client flows" and the redirect URI http://localhost.

*Default: Microsoft Graph Command Line Tools · Values: an application (client) ID · Overridden by the environment variable GRAPH_CLIENT_ID*

### GRAPH_CLOUD

The cloud a new Microsoft 365 sign-in starts with. See [Microsoft 365](microsoft-365.md).

*Default: Global · Values: Global, USGov or USGovDoD · Overridden by the environment variable GRAPH_CLOUD · Changed in: Settings, Accounts*

### GRAPH_TENANT

The tenant to sign in to, for guest accounts.

*Default: common (Global), organizations (USGov, USGovDoD) · Values: a tenant ID or verified domain · Overridden by the environment variable GRAPH_TENANT · Changed in: Settings, Accounts (More options)*

## Cost estimates

### PRICE_INPUT_PER_MTOK

Price per million input tokens, for the cost estimates in /usage and the desktop. Estimates only.

*Default: none · Values: a number from 0 to 10000 · Changed in: Settings, Model details*

### PRICE_CACHED_INPUT_PER_MTOK

Price per million cached input tokens.

*Default: none · Values: a number from 0 to 10000 · Changed in: Settings, Model details*

### PRICE_OUTPUT_PER_MTOK

Price per million output tokens.

*Default: none · Values: a number from 0 to 10000 · Changed in: Settings, Model details*

<!-- END GENERATED -->
