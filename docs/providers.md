# Providers and models

Orion uses the official `openai` JavaScript SDK for OpenAI and OpenAI-compatible endpoints (OpenRouter, Open WebUI, vLLM, a gateway at work), and for Google's Gemini API and servers compatible with it. It also supports the Envision Foundry query and local Codex or Claude Code sign-ins. Credentials stay in Orion's main process, outside the desktop window. The SDK handles HTTP and streaming; Orion checks each reply and its tool calls before running anything.

## Adding a provider

Several endpoints can be saved, each with its own name, API key, tool mode and recent models: Settings, AI model, Add a provider. Existing configurations (`API_URL`, `API_KEY`, `MODEL` in `~/.orion/config`) appear as one provider until another is added.

The service menu offers OpenAI, OpenRouter, Anthropic, Google Gemini, Palantir LLM Proxy, Ollama, LM Studio and **Other (OpenAI- or Google-compatible)**, which asks for the server's API format. Azure OpenAI and Envision are no longer offered for a new provider; a provider saved with one keeps it and can still be edited. Once the address and key are in, Orion lists the service's models on its own and offers them in a dropdown; **Enter a model ID** takes one the list leaves out, and a service that lists none (Palantir LLM Proxy, or a server without a model list) takes a typed ID. Choosing a model checks its tool calls.

Choose a service to fill in its address; first-run setup in the terminal takes the same names in place of a base URL:

| Service | Address | Key |
| --- | --- | --- |
| OpenAI (`openai`) | `https://api.openai.com/v1` | From platform.openai.com, API keys. |
| OpenRouter (`openrouter`) | `https://openrouter.ai/api/v1` | From openrouter.ai, Keys. |
| Azure OpenAI (`azure`) | `https://<resource>.openai.azure.com/openai/v1` | The resource's Keys and Endpoint page in the Azure portal. |
| Azure OpenAI (Government) (`azure-government`) | `https://<resource>.openai.azure.us/openai/v1` | The resource's Keys and Endpoint page in the Azure Government portal. |
| Anthropic (`anthropic`) | `https://api.anthropic.com/v1` | From the Claude Console (platform.claude.com), API keys. |
| Google Gemini (`google`) | `https://generativelanguage.googleapis.com/v1beta` | From Google AI Studio (aistudio.google.com), Get API key. |
| Palantir LLM Proxy (`palantir`) | Foundry HTTPS origin or full proxy base | Foundry token without the `Bearer` prefix. |
| Envision (Google) (`envision-google`) | `https://envision.af.mil/api/v2/llm/proxy/google/v1` | Foundry token without the `Bearer` prefix. |
| Envision (`envision`) | Approved Foundry query URL, supplied locally | Envision bearer token, without the `Bearer` prefix. |
| Ollama (`ollama`) | `http://localhost:11434/v1` | None. |
| LM Studio (`lmstudio`) | `http://localhost:1234/v1` | None. |
| Other, Google-compatible format (`google-other`) | The server's Gemini API base address, without `/models` | The server's key. |

- **Azure OpenAI** asks for the resource's name and builds the address of its v1 API from it. The model ID is the name of a deployment in that resource, not the model's own name. Choose the Government service for a resource in Azure Government (`openai.azure.us`).
- **Anthropic** is reached through its OpenAI-compatible endpoint, which takes native tool calls.
- **Ollama and LM Studio** run on this computer and need no key: leave it blank and Orion sends a placeholder. They start in the text bridge; when one is added with a model, Orion first checks whether native tool calls get through and uses native mode if they do (unless you chose a tool mode yourself).
- **Other**, OpenAI-compatible format, takes any address and key. For a server there that needs no key, enter any placeholder.
- **Google Gemini** and **Other** in the Google-compatible format speak Google's Gemini API instead of OpenAI's; see [Google Gemini API](#google-gemini-api).

## Google Gemini API

Choose **Google Gemini** under Service to use Google's own API with a key from Google AI Studio, or **Other** with the Google-compatible API format for any other server that speaks the same API (a company gateway or proxy in front of Gemini), with its base address, which usually ends in `/v1beta`. Orion sends the key in the `x-goog-api-key` header, never in the address, lists the models that offer `generateContent` (with their context windows) from `GET /models`, and streams replies from `streamGenerateContent`. Requests go through the same client as OpenAI's, with the same timeouts, retries and reply checks.

Native tool calls are on by default: Orion sends each tool's JSON Schema as `parametersJsonSchema`, and **Check connection** confirms that a tool call and its result get through. A server that does not take them is switched to the text bridge. Gemini's thought signatures are kept with each reply and sent back with its tool calls, as Gemini 3 models require. Orion ignores thought parts. With a model ID, Check connection verifies streamed text before testing tools. Leave the ID blank to request a model list. Images are sent inline. Temperature, top-p and the output cap apply as set; reasoning effort is sent as Gemini's thinking level, which Gemini 3 models take. Vertex AI, which signs in with Google Cloud credentials instead of a key, is not supported directly; reach it through a gateway that takes a key.

## Palantir LLM Proxy

In Settings → AI model, choose **Palantir LLM Proxy**. Enter your Foundry URL (for example, `https://foundry.example.com`), a Foundry token, and the full model RID. Orion appends `/api/v2/llm/proxy/google/v1` to an origin. You can also paste the complete base URL ending in `/api/v2/llm/proxy/google/v1`, `/api/v2/llm/proxy/openai/v1` or `/api/v2/llm/proxy/xai/v1`. Orion saves the Google protocol for the first route and Chat Completions for the other two. The model name never selects the protocol. See [Palantir's supported endpoints and usage requirements](https://www.palantir.com/docs/foundry/aip/llm-provider-compatible-apis).

**Envision (Google)** fills in the Google proxy and `ri.language-model-service..language-model.gemini-4-neon`. You can change the RID. Orion sends the token as a Bearer credential to the configured base and refuses redirects.

**Check connection** sends “Reply with OK.” directly to the RID. It then tests native tools with a simulated file listing. A successful text stream and a working tool exchange are reported separately. The preset starts in text bridge mode and the check selects native mode if the exchange succeeds. No model list is required.

### Release verification

Before claiming live support, install the signed release candidate on an authorized network. Add or reopen **Envision (Google)**, save it and restart Orion. Confirm the saved service and RID. Disable balancing, ensure the provider is enabled, select Neon and run **Check connection**. In a new chat send `Reply with OK.` and confirm a streamed answer from that provider with no fallback. In native mode, ask Orion to list an empty test folder containing one uniquely named fixture file and report its name. Verify the tool ran and the answer used the actual result. Record only the build and verdicts. Never capture the token or conversation in a report.

## Envision

Choose **Envision** under Service. Paste the complete HTTPS query URL including its version. Orion verifies its SHA-256 fingerprint before sending the token. Paste the token, select **GPT-5.6 Sol** or **Gemini 4 Argon**, then use **Check connection**. The check sends “Reply with OK” once and validates the response.

### Models

The query has no model listing, and the token is never sent anywhere but the verified query address, so Orion does not ask Foundry which models exist. Every Envision provider offers the two built-in models. To use another model the query serves, type its exact name under **Model** in the provider editor and choose **Add model**: Orion sends “Reply with OK” with that name and adds it only if the query answers. Saving checks again any added name that was not checked in the last 15 minutes. A name is up to 64 letters and digits, with single spaces, periods, hyphens, underscores or parentheses between them; up to 16 can be added per provider. **Remove** takes an added name out of the provider and the model picker. The picker and `/models` list a provider's built-in and added models, and the picker shows each Envision provider's limits.

**Test capabilities** in the provider editor sends up to three fixed prompts. It tests whether the model follows a system instruction over a conflicting user request, then asks for a text bridge call and supplies a fictional file listing. It never reads your files or runs the requested tool. One probe cannot establish consistent instruction priority, so Orion always keeps the bridge instructions with the current request.

The query timeout defaults to 90 seconds. Set it to 1–300 seconds per provider. A shorter global request timeout still applies to chats. Envision returns one complete text reply and reports no token usage. It accepts no images, sampling settings, reasoning effort or output cap. If a request includes an image, remove it or switch providers.

### Request size

Orion sends a single HTTPS POST to the verified query address. It sends the conversation as `agent-smith-chat/1` JSON in `userMessage` and the selected name in `modelChoice`. The query refuses a `userMessage` over 256 KiB, counted in UTF-8 bytes after JSON encoding and including Orion's instructions and tool results. Escaped quotes and line breaks count twice, and accented or non-Latin characters two to four times.

So that long chats keep working, an Envision chat's request budget is 196,608 characters (three quarters of 256 KiB) whatever the model's context window, unless a smaller window is saved for the model. Orion compacts the conversation to that budget the way it does for any provider, and `/context` shows it. If a request is still too large when it is sent (for example, text that is mostly non-Latin characters), Orion leaves out the oldest messages between its instructions and the latest message, with a note to the model saying how many. If that is not enough, it cuts the middle of the longest message. The chat's activity says what was left out; the saved conversation is unchanged. A request also stays within 128 messages and a 512 KiB body.

### Usage

Envision reports no token counts, so Orion estimates them at about four characters a token, from the text it sent and the reply. Estimates appear with a `~` beside a reply and are counted in Settings, Usage, which says how many requests in the period were estimated. They count toward the PRICE_* cost estimates, but never calibrate the request budget.

A 401 means the token was rejected. For a 403, check access to the query. A 404 can mean the ontology, query or pinned version is unavailable. A 400 means Foundry rejected the request parameters. Orion discards error bodies and never follows redirects. Only transient network failures, 429 and 5xx responses can trigger a retry.

## Provider profiles

Each provider has a model profile, which decides how Orion lays out its requests: **Cloud API** (OpenAI, Azure OpenAI, OpenRouter, Anthropic, Google Gemini), **Envision** (fixed text bridge), **API gateway** (an address Orion does not know; each request is kept self-contained), **Local server** (this computer or your network, such as Ollama, LM Studio or an Open WebUI on the LAN), and the **Claude Code** and **Codex** sign-ins. Orion detects it from the service and address, and the provider list shows it. If it is wrong, for example for an Open WebUI server reached by a domain name, choose another under Model profile when editing the provider.

Switching provider in a chat's model picker or in Settings writes its endpoint, key, model and tool mode to `~/.orion/config`, so the terminal and scheduled runs use the same choice. A gateway that needs the text bridge keeps it when you switch back to it.

A saved key is only sent to the address it was saved for. Editing a provider with the key left blank keeps the key while the address (scheme, host, port and path) stays the same; any other address asks for its key again. `/settings` and first-run setup in the terminal follow the same rule.

Providers are kept in `~/.orion/providers.json`. If that file cannot be read (a hand edit that broke the JSON), Orion says so and leaves it alone until it is fixed or removed, and nothing can be saved meanwhile; it is never replaced with the provider from `~/.orion/config`. Entries Orion cannot read (a mistyped one, or one saved by a newer version) are not shown and stay in the file.

## Choosing a model per chat

Each desktop chat has its own provider and model, chosen in that chat's model picker and kept across restarts. Switching needs only that chat to be idle; other chats keep theirs and may keep working. The latest choice is also the default for new chats, the terminal and scheduled runs. `/model` and `/tools` in a chat change that chat's model and its provider's tool mode.

When Orion cannot detect a model's context window, it assumes 32,000 tokens and says so in the activity log; in the desktop the model picker shows a mark with "Set context window", and Settings, AI model lists the model under Context window. `/context window <tokens>` (or that field) saves it for that model on its provider; `CONTEXT_TOKENS` sets one for every model. See [Context and recovery](context-and-recovery.md).

## Codex and Claude Code sign-ins

In Settings, AI model, Add a provider, choose Codex or Claude Code under Connection. No API endpoint or key is needed. Save the provider, use Browse to discover models, then pick a model in the chat's picker.

- **Codex**: install the official Codex CLI on this computer and run `codex login` with ChatGPT. Orion starts `codex app-server` over local stdio and asks it for the account and models. API-key-only Codex logins are not accepted for this connection. Codex keeps and refreshes its own tokens.
- **Claude Code**: install Claude Code yourself (see https://code.claude.com/docs/en/setup) and run `claude` once to sign in. Orion does not include Claude Code: it starts your own install through the official Claude Agent SDK, with your sign-in. What is available, and the usage limits, depend on the signed-in account. Settings, AI model says when Claude Code is not installed, and links to how to install it.

Orion looks for Claude Code where its installers put it: `~/.local/bin` (the native installer; `%USERPROFILE%\.local\bin\claude.exe` on Windows, even when that folder is not on PATH), the folders on PATH, WinGet's links folder and npm's global folder on Windows, and Homebrew's folders on macOS. Only full paths are searched, never the current folder. If Orion cannot find the program, set `ORION_CODEX_PATH` or `ORION_CLAUDE_PATH` to its full path (not a shell command; on Windows `ORION_CLAUDE_PATH` names `claude.exe`). On Windows Orion also resolves the standard npm Codex shim to its JavaScript entry point. In `~/.orion/config` (terminal and scheduled runs), `MODEL_RUNTIME=codex` or `MODEL_RUNTIME=claude` with `MODEL=<model-id>` selects them; first-run setup offers all three.

Orion keeps its own conversation, skills, approvals and tools with these runtimes. They use Orion's checked text bridge; their own tools, inherited MCP servers and hooks are turned off. Each model call starts a fresh runtime session with Orion's bounded history and real image attachments, which adds startup time and does not resume the vendor's own threads. Stop and request timeouts end the runtime Orion started; an incomplete reply is not run. Orion adds no retry loop around them. Temperature, top-p and max-token overrides must be cleared for these providers; reasoning effort is passed on where supported. Never paste subscription tokens into Orion's API-key field.

Protocol references: https://developers.openai.com/codex/app-server/ and https://code.claude.com/docs/en/agent-sdk/overview.

## Load balancing

Load balancing (Settings, AI model) spreads the chosen model across saved API providers that list it and share the same API dialect and tool mode. Envision balances between Envision providers only. It waits for the blocking reply before trying another token, without sending a parallel copy. Each request goes to the provider expected to answer soonest: the fewest requests in flight (across all chats), weighted by how quickly it usually starts answering. A request's later tool rounds stay on the provider that answered.

Rate-limit headers (OpenAI, Anthropic, OpenRouter) rest a provider before it returns 429, until its window resets. A failure rests it briefly (a 429 about 20 s or its retry-after, a server error 30 s), and a rejected key or unknown model for 10 minutes. A request the provider rejects as malformed (HTTP 400, 422) does not rest it, and saving a provider with a new key or endpoint, or re-enabling it, ends its rest.

When an OpenAI-compatible provider has not started answering within about three times its usual time (4 to 15 s), a second free provider is asked too and the first to start wins; the other request is cancelled (the provider may still bill its prompt). When every provider is resting, a request waits only until the first is free and says why (rate limited, server error, connection error). It never waits for a provider that rests because of its key, model or usage limit: when only those are left, one is asked at once and its error is shown.

## Usage limits and paused tasks

A provider's usage limit (a daily credit or token quota, out of credit, HTTP 402, or a 429 that says so; Codex and Claude Code report their plan limits) is told apart from a short rate limit. A short rate limit (a per-minute one, or a 429 that says no more than "limit reached") is only retried.

A provider whose limit is used up is switched off until it resets: the time it gives ("Quota resets in 1h 38m", a reset time, a retry-after header). When it gives none, a daily, weekly or monthly cap keeps it off until the start of the next day, and anything else (out of credit, a quota that names no period) for an hour, after which Orion asks it again. Orion never retries on it before then. The request moves at once to another saved provider that serves the same model (balancing on or off), which does not use up `REQUEST_RETRIES`; if there is none, messages fail at once with the time it comes back. The picker and Settings show "off until"; Re-enable turns it back on early, and saving it with a new key or endpoint clears it.

When every provider for the model is out and one resets within 12 hours, the task pauses instead of failing: the reply shows Paused and when Orion will continue, and a minute after the reset it continues the same task by itself (as `/continue`, so recorded actions and unknown outcomes carry over and nothing that ran is replayed). Sending a message, any command, `/stop` or `/new` cancels the automatic continuation; there are at most three per task. Unattended scheduled runs never pause.

## Spending fewer tokens

Each model round re-sends the conversation, so long tasks spend most of their tokens on material they already read. `OLD_RESULT_CHARS` (default 3000) sends earlier tasks' tool results shortened; within the current task only the latest rounds of results are sent whole, and the saved history is never shortened. Delegating bulky reading to a researcher subagent keeps it out of the conversation altogether (see [Skills and subagents](skills-and-subagents.md#subagents)).

`/usage` shows the tokens of the last request, the conversation, today and the last 7 and 30 days, with the cached share, and cost estimates when the `PRICE_*` keys are set. Daily totals are kept in `~/.orion/usage.json`.
