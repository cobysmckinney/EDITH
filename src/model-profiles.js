// Model profiles (#788): the one place that decides, per provider, how a
// request is laid out, how that provider caches, and what it accepts. The
// request builder (src/protocol.js) reads only the profile; it has no
// provider-specific branch of its own. Pure data and lookups: the desktop
// renderer (Settings, AI model) and the main process both import it.
//
// A profile is chosen by the provider's kind:
//   runtime-claude  the Claude Code sign-in runtime (src/model-runtimes/claude.js)
//   runtime-codex   the Codex sign-in runtime (src/model-runtimes/codex.js)
//   openai-api      the API of a cloud service Wingman knows (OpenAI, Azure
//                   OpenAI, OpenRouter, Anthropic, Google's Gemini API):
//                   system and developer messages work as documented
//   gateway         an address Wingman does not know (OpenAI- or
//                   Google-compatible), which may drop history or system
//                   messages
//   local           a model server on this computer or this network (Ollama,
//                   LM Studio, an Open WebUI on the LAN)
// detected from the preset or address (detectProfileId), unless the person
// chose one for the provider in Settings, AI model (its `profile`), and by the
// model's family (modelFamily). The tool mode is the chat's own: the
// connection check (src/provider-check.js) chose it for the provider.
//
// Fields (only the ones their users need; later issues add theirs, #788):
//   layout[toolMode]   where the static client context goes:
//                      { role: "user" | "system" | "developer",
//                        at: "first" (merged into the first message, or its
//                            own leading message for system and developer)
//                          | "final" (in the final user message, with the
//                            current request repeated after it) }
//   cache              how the provider reuses an earlier request:
//                      "system-prompt" (a runtime caches only its system
//                      prompt), "prefix" (the provider reuses an identical
//                      prefix by itself), "local-prefix" (a local server
//                      keeps its cache only for an identical prefix), "none"
//   acceptsOutputCap   whether a max_tokens bound may be sent (the sign-in
//                      runtimes refuse one)
//   turnTail           how the turn context joins the final message: "text"
//                      (appended to its text) or "part" (its own part, marked
//                      TURN_TAIL, which a sign-in runtime sends after the
//                      history the next request repeats). "before-tools"
//                      keeps Gemini's native function responses on their own.
//   observationStubs   when a superseded observation (an older snapshot of
//                      a browser tab) is sent as a stub (#795,
//                      src/stale-observations.js): "with-rewrite" when the
//                      next round looks again or where Wingman rewrites the
//                      history anyway (a runtime that caches at
//                      breakpoints), "when-superseded" also from the next
//                      request while it is in the working set
//   imageDetail        the detail a tool's screenshot is sent at ("auto");
//                      an image the model asks for (view_image) and the
//                      user's attachments go at "high"
// Where the static context goes (#791): native requests to an API address
// send it as a system message, or a developer message for OpenAI's
// reasoning models at OpenAI's own address, where providers weigh instructions
// most; a provider found to refuse those (instructionRole "user": the
// connection check, or a refused request in this process) gets it as user
// text first, the 6.4 layout. The text bridge to an API address keeps each
// request self-contained (the context and the current request in the final
// user message), since a gateway may not show the model its history. The
// sign-in runtimes (#789) put it in a system message, which becomes the
// runtime's system prompt, so the runtime's cache serves it every round.
import { presetForUrl } from "./provider-presets.js";

export const PROFILE_IDS = Object.freeze(["runtime-claude", "runtime-codex", "openai-api", "gateway", "local", "envision"]);

const CONTEXT_ROLES = new Set(["user", "system", "developer"]);
const CONTEXT_AT = new Set(["first", "final"]);

const SYSTEM_FIRST = Object.freeze({ role: "system", at: "first" });
const DEVELOPER_FIRST = Object.freeze({ role: "developer", at: "first" });
// The 6.4 native layout: the instructions as user text, merged into the first message.
const USER_FIRST = Object.freeze({ role: "user", at: "first" });
const SELF_CONTAINED = Object.freeze({ role: "user", at: "final" });

// An API address (see above).
const API_LAYOUT = Object.freeze({ native: SYSTEM_FIRST, bridge: SELF_CONTAINED });

// A sign-in runtime: the static context as the runtime's system prompt
// (src/model-runtimes/common.js). Runtimes always use the text bridge.
const RUNTIME_LAYOUT = Object.freeze({ native: SYSTEM_FIRST, bridge: SYSTEM_FIRST });

const PROFILES = Object.freeze({
  "runtime-claude": Object.freeze({ label: "Claude Code", runtime: "claude", layout: RUNTIME_LAYOUT, cache: "system-prompt", acceptsOutputCap: false, turnTail: "part",
    observationStubs: "with-rewrite", imageDetail: "auto" }),
  "runtime-codex": Object.freeze({ label: "Codex", runtime: "codex", layout: RUNTIME_LAYOUT, cache: "system-prompt", acceptsOutputCap: false, turnTail: "part",
    observationStubs: "with-rewrite", imageDetail: "auto" }),
  "openai-api": Object.freeze({ label: "Cloud API", runtime: "api", layout: API_LAYOUT, cache: "prefix", acceptsOutputCap: true, turnTail: "text",
    observationStubs: "when-superseded", imageDetail: "auto" }),
  "envision": Object.freeze({ label: "Envision", runtime: "api", layout: API_LAYOUT, cache: "none", acceptsOutputCap: false, turnTail: "text",
    observationStubs: "when-superseded", imageDetail: "auto" }),
  "gateway": Object.freeze({ label: "API gateway", runtime: "api", layout: API_LAYOUT, cache: "none", acceptsOutputCap: true, turnTail: "text",
    observationStubs: "when-superseded", imageDetail: "auto" }),
  "local": Object.freeze({ label: "Local server", runtime: "api", layout: API_LAYOUT, cache: "local-prefix", acceptsOutputCap: true, turnTail: "text",
    observationStubs: "when-superseded", imageDetail: "auto" }),
});

// What each preset of the provider editor (src/provider-presets.js) is.
const PRESET_PROFILES = Object.freeze({
  openai: "openai-api", azure: "openai-api", "azure-government": "openai-api", openrouter: "openai-api", anthropic: "openai-api",
  google: "openai-api", envision: "envision", ollama: "local", lmstudio: "local",
});

// One line per profile for Settings, AI model.
export const PROFILE_DESCRIPTIONS = Object.freeze({
  "runtime-claude": "The Claude Code sign-in on this computer.",
  "runtime-codex": "The Codex sign-in on this computer.",
  "openai-api": "A cloud service's own API, such as OpenAI, Azure OpenAI, OpenRouter, Anthropic or Google Gemini.",
  "envision": "Text only. Wingman sends a self-contained request and receives one complete reply.",
  "gateway": "An address Wingman does not know, such as a company gateway. Wingman keeps each request self-contained.",
  "local": "A model server on this computer or your network, such as Ollama, LM Studio or Open WebUI.",
});

export function isProfileId(value) {
  return typeof value === "string" && PROFILE_IDS.includes(value);
}

// The profiles a provider of this kind may use: a sign-in runtime has its
// own; an API address may be any of the API profiles.
export function profileChoices(kind = "api") {
  if (kind === "claude") return ["runtime-claude"];
  if (kind === "codex") return ["runtime-codex"];
  return PROFILE_IDS.filter((id) => id !== "envision" && PROFILES[id].runtime === "api");
}

// Whether a host name is this computer or a private network address.
function isLocalHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "::1") return true;
  if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) return true;
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)?.slice(1).map(Number);
  if (!octets || octets.some((octet) => octet > 255)) return false;
  const [a, b] = octets;
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

// The profile a provider gets by itself: from its kind, then its preset,
// then its address.
//   endpoint: { kind, apiUrl } (a saved provider or the configured endpoint)
export function detectProfileId({ kind = "api", apiUrl = "", dialect } = {}) {
  if (kind === "claude") return "runtime-claude";
  if (kind === "codex") return "runtime-codex";
  if (dialect === "envision") return PRESET_PROFILES.envision;
  const preset = PRESET_PROFILES[presetForUrl(apiUrl)];
  if (preset) return preset;
  try { return isLocalHost(new URL(apiUrl).hostname) ? "local" : "gateway"; } catch { return "gateway"; }
}

// The model's family, from its ID: "openai-reasoning" for OpenAI's
// reasoning models (o1, o3, o4-mini, gpt-5...; with or without a vendor
// prefix such as openai/), whose instructions go in a developer message
// (#791); otherwise "default".
export function modelFamily(model = "") {
  const id = String(model ?? "").trim().toLowerCase().replace(/^openai\//, "");
  return /^(?:o\d(?:$|[-.])|gpt-5)/.test(id) ? "openai-reasoning" : "default";
}

// The profile a provider uses: the one chosen for it, when that suits its
// kind, else the detected one. { id, detected, chosen }.
export function effectiveProfileId({ kind = "api", apiUrl = "", profile = null, dialect } = {}) {
  const detected = detectProfileId({ kind, apiUrl, dialect });
  if (detected === "envision") return { id: detected, detected, chosen: null };
  const chosen = isProfileId(profile) && profileChoices(kind).includes(profile) ? profile : null;
  return { id: chosen ?? detected, detected, chosen };
}

function checkedLayout(layout, id, mode) {
  if (!CONTEXT_ROLES.has(layout?.role) || !CONTEXT_AT.has(layout?.at) || (layout.role !== "user" && layout.at !== "first")) {
    throw new Error(`Model profile ${id} has an invalid ${mode} layout.`);
  }
  return layout;
}

// The layout of an API address's system message: a developer message for
// OpenAI's reasoning models at OpenAI's own address (other services behind
// the same profile may not take that role), user text first for a provider
// that refuses either (#791).
function instructionLayout(layout, { id, family, apiUrl, instructionRole }) {
  if (layout.role !== "system" || PROFILES[id].runtime !== "api") return layout;
  if (instructionRole === "user") return USER_FIRST;
  return family === "openai-reasoning" && presetForUrl(apiUrl) === "openai" ? DEVELOPER_FIRST : layout;
}

// The profile one request is built with.
//   endpoint:  { kind, apiUrl, model, profile, instructionRole } (profile:
//              the one chosen in Settings, AI model, if any; instructionRole:
//              "user" for a provider that refuses system and developer
//              messages)
//   toolMode:  the chat's tool mode, "native" or "bridge"
//   promptCaching: PROMPT_CACHING, which adds cache_control markers
// Returns a frozen { id, label, detected, chosen, family, toolMode, layout,
// cache, cacheMarkers, acceptsOutputCap, turnTail, observationStubs,
// imageDetail }. With cache markers the provider caches at breakpoints too,
// so stale observations wait for a rewrite.
export function modelProfile(endpoint = {}, { toolMode = "bridge", promptCaching = false } = {}) {
  const { id, detected, chosen } = effectiveProfileId(endpoint);
  const mode = id !== "envision" && toolMode === "native" ? "native" : "bridge";
  if (id === "envision") promptCaching = false;
  const data = PROFILES[id];
  const family = modelFamily(endpoint.model);
  return Object.freeze({
    id, label: data.label, detected, chosen, family, toolMode: mode,
    layout: checkedLayout(instructionLayout(data.layout[mode], { id, family, apiUrl: endpoint.apiUrl, instructionRole: endpoint.instructionRole }), id, mode), cache: data.cache, cacheMarkers: promptCaching === true,
    acceptsOutputCap: data.acceptsOutputCap,
    turnTail: mode === "native" && endpoint.dialect === "google" ? "before-tools" : data.turnTail,
    observationStubs: promptCaching === true ? "with-rewrite" : data.observationStubs, imageDetail: data.imageDetail,
  });
}

// The profile for a request built without a provider (a probe, a test):
// the unknown-gateway profile in that tool mode.
export function defaultProfile(toolMode = "bridge", { promptCaching = false } = {}) {
  return modelProfile({ kind: "api", apiUrl: "" }, { toolMode, promptCaching });
}

// What Settings, AI model shows for a provider: the profile in use, whether it
// was chosen or detected, and the choices. No keys or addresses.
export function profileView(provider = {}) {
  const kind = provider.kind ?? "api";
  const { id, detected, chosen } = effectiveProfileId(provider);
  return {
    id, label: PROFILES[id].label, detected, detectedLabel: PROFILES[detected].label, chosen,
    description: PROFILE_DESCRIPTIONS[id],
    choices: (id === "envision" ? [id] : profileChoices(kind)).map((choice) => ({ id: choice, label: PROFILES[choice].label, description: PROFILE_DESCRIPTIONS[choice] })),
  };
}
