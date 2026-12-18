// The services the provider editor offers by name, so a provider can be added
// by choosing one and pasting a key instead of typing a base URL. Pure data
// and lookups: the desktop renderer and the main process both import it.
//   apiUrl:    blank for an address the person supplies (customAddress, or
//              Envision's query), otherwise the base URL: OpenAI-compatible
//              (without /chat/completions), or for the Google dialect the
//              Gemini API's (without /models); {resource} in it stands for
//              the name of the user's own resource (Azure), which the form
//              asks for;
//   dialect:   the request format, when it is not OpenAI's (API_DIALECTS);
//   customAddress: the form asks for the address (any server of the dialect);
//   toolMode:  the tool mode to start with until a connection check says
//              otherwise (src/provider-check.js);
//   keyless:   a local server that takes no key (Wingman saves a placeholder);
//              its tool mode is checked when it is added (needsToolCheck);
//   keyHint:   where to get a key, in one line.

// The tool mode when nothing better is known (no preset, no check). The text
// bridge works through any gateway, including ones that drop tool calls;
// native function calling is chosen once a check shows it works.
export const DEFAULT_TOOL_MODE = "bridge";

// What a keyless local server is sent as its key: the SDK requires one.
export const PLACEHOLDER_KEY = "not-needed";

// The request formats a provider's API may speak (apiDialect, src/envision.js):
// OpenAI's chat completions, Google's Gemini API (src/google-api.js), and the
// Envision query. A provider saved without one is OpenAI-compatible.
export const API_DIALECTS = Object.freeze(["openai", "google", "envision"]);

// Google's own Gemini API. Any server that speaks the same API is added as
// "Other (Google-compatible)" with its own address.
export const GOOGLE_API_URL = "https://generativelanguage.googleapis.com/v1beta";
export const OTHER_GOOGLE_PRESET = "google-other";

// The Foundry Gemini proxy is separate from the pinned Logic query below.
// Authentication follows the target address, including on balanced requests.
const GOOGLE_PROXY_PATH = "/api/v2/llm/proxy/google/v1";
export const ENVISION_GOOGLE_URL = "https://envision.af.mil" + GOOGLE_PROXY_PATH;
export const PALANTIR_HINT = "Enter the Foundry HTTPS origin for Google, or a full proxy base ending in /api/v2/llm/proxy/google/v1, /openai/v1 or /xai/v1.";

// Recognize only the documented HTTPS proxy bases. The form saves a
// dialect explicitly. Execution always uses the saved dialect.
export function palantirDialect(address) {
  if (typeof address !== "string" || !/^https:\/\/[^/]/i.test(address) || /[\s?#\\]/.test(address)) return null;
  try {
    const url = new URL(address);
    if (url.username || url.password) return null;
    const path = url.pathname.replace(/\/+$/, "");
    if (path === GOOGLE_PROXY_PATH) return "google";
    if (/^\/api\/v2\/llm\/proxy\/(openai|xai)\/v1$/.test(path)) return "openai";
  } catch { /* not a URL */ }
  return null;
}

export function palantirAddress(address) {
  const base = String(address ?? "").trim().replace(/\/+$/, "");
  if (palantirDialect(base)) return base;
  if (palantirDialect(base + GOOGLE_PROXY_PATH)) return base + GOOGLE_PROXY_PATH;
  throw new Error(PALANTIR_HINT);
}

export function presetConnection(preset, address) {
  if (preset?.id === "palantir") {
    const apiUrl = palantirAddress(address);
    return { apiUrl, dialect: palantirDialect(apiUrl) };
  }
  return { apiUrl: address, ...(preset?.dialect ? { dialect: preset.dialect } : {}) };
}

// Envision's built-in models. A provider may add up to
// ENVISION_ADDED_MODELS more, each saved only after a query with it answered.
export const ENVISION_MODELS = Object.freeze(["GPT-5.6 Sol", "Gemini 4 Argon"]);
export const ENVISION_ADDED_MODELS = 16;
export const ENVISION_TOKEN_LIMIT = 32_768;
export const ENVISION_TIMEOUT_SECONDS = 90;
// The query refuses a userMessage (the whole conversation, JSON-encoded)
// larger than this, in UTF-8 bytes.
export const ENVISION_MESSAGE_BYTES = 256 * 1024;

// An Envision model name as the query's modelChoice takes it: letters and
// digits, with single spaces, periods, hyphens, underscores or parentheses
// between them, up to 64 characters. Built-in names have spaces, so this is
// the only model name Wingman accepts with one.
export function isEnvisionModelName(name) {
  return typeof name === "string" && name.length <= 64 && /^[A-Za-z0-9(](?:[A-Za-z0-9._()-]| (?! ))*$/.test(name) && !name.endsWith(" ");
}

export const PROVIDER_PRESETS = Object.freeze([
  Object.freeze({ id: "openai", name: "OpenAI", apiUrl: "https://api.openai.com/v1", toolMode: "native", keyless: false,
    keyHint: "Create a key at platform.openai.com, under API keys." }),
  Object.freeze({ id: "openrouter", name: "OpenRouter", apiUrl: "https://openrouter.ai/api/v1", toolMode: "native", keyless: false,
    keyHint: "Create a key at openrouter.ai, under Keys. One key reaches many vendors' models." }),
  // Azure OpenAI's v1 API, which the openai SDK reaches with a plain base URL.
  // The model ID is the name of a deployment in the resource.
  Object.freeze({ id: "azure", name: "Azure OpenAI", apiUrl: "https://{resource}.openai.azure.com/openai/v1", toolMode: "native", keyless: false,
    keyHint: "In the Azure portal, open the Azure OpenAI resource, Keys and Endpoint. The model ID is your deployment's name." }),
  Object.freeze({ id: "azure-government", name: "Azure OpenAI (Government)", apiUrl: "https://{resource}.openai.azure.us/openai/v1", toolMode: "native", keyless: false,
    keyHint: "In the Azure Government portal (portal.azure.us), open the Azure OpenAI resource, Keys and Endpoint. The model ID is your deployment's name." }),
  Object.freeze({ id: "anthropic", name: "Anthropic", apiUrl: "https://api.anthropic.com/v1", toolMode: "native", keyless: false,
    keyHint: "Create a key in the Claude Console (platform.claude.com), under API keys. Reached through its OpenAI-compatible endpoint." }),
  Object.freeze({ id: "google", name: "Google Gemini", apiUrl: GOOGLE_API_URL, dialect: "google", toolMode: "native", keyless: false,
    keyHint: "Create a key in Google AI Studio (aistudio.google.com), under Get API key. Reached through Google's own Gemini API." }),
  Object.freeze({ id: "palantir", name: "Palantir LLMs Proxy", apiUrl: "", customAddress: true, dialect: "google",
    toolMode: "bridge", keyless: false, keyHint: "Use a Foundry token without the Bearer prefix and the full model RID." }),
  Object.freeze({ id: "envision-google", name: "Envision (Google)", apiUrl: ENVISION_GOOGLE_URL, dialect: "google",
    defaultModel: "ri.language-model-service..language-model.gemini-4-neon", toolMode: "bridge", keyless: false,
    keyHint: "Paste your Foundry token without the Bearer prefix. Keep the Neon model RID or enter another RID." }),
  Object.freeze({ id: "envision", name: "Envision", apiUrl: "", dialect: "envision", models: ENVISION_MODELS,
    toolMode: "bridge", keyless: false, keyHint: "Enter your Envision query URL and bearer token. Leave out the Bearer prefix." }),
  Object.freeze({ id: "ollama", name: "Ollama", apiUrl: "http://localhost:11434/v1", toolMode: "bridge", keyless: true,
    keyHint: "Runs on this computer and needs no key. Start Ollama and pull a model first." }),
  Object.freeze({ id: "lmstudio", name: "LM Studio", apiUrl: "http://localhost:1234/v1", toolMode: "bridge", keyless: true,
    keyHint: "Runs on this computer and needs no key. Start LM Studio's local server and load a model first." }),
  Object.freeze({ id: OTHER_GOOGLE_PRESET, name: "Other (Google-compatible)", apiUrl: "", dialect: "google", customAddress: true, toolMode: "native", keyless: false,
    keyHint: "Any server that speaks Google's Gemini API (generateContent): its base address, without /models, and its key, sent as x-goog-api-key." }),
]);

// "Other (OpenAI-compatible)": the plain address and key fields.
export const OTHER_PRESET = "other";

export function findPreset(id) {
  return PROVIDER_PRESETS.find((preset) => preset.id === id) ?? null;
}

// A suggested ID remains editable. Only the Logic query has a fixed list.
export function presetModel(preset) {
  return preset?.defaultModel ?? preset?.models?.[0] ?? "";
}

// Whether two endpoint addresses reach the same place: scheme, host, port
// and path compare equal, whatever the spelling (letter case of the scheme
// and host, a default port, trailing slashes).
export function sameAddress(a, b) {
  try {
    const left = new URL(a), right = new URL(b);
    if (left.search || right.search) return a === b;
    return left.origin === right.origin && left.pathname.replace(/\/+$/, "") === right.pathname.replace(/\/+$/, "");
  } catch { return false; }
}

// The key a provider form sends for what was typed. Blank keeps the saved
// key, which Wingman only does while the address is the one it was saved for
// (src/providers.js); a keyless local server is sent the placeholder unless a
// saved key is kept.
//   provider: the saved provider being edited ({ apiUrl, keyConfigured }), or null.
export function formKey(entered, { preset, provider, apiUrl }) {
  const typed = entered.trim();
  if (typed) return typed;
  const keepsSaved = Boolean(provider?.keyConfigured) && sameAddress(provider.apiUrl, apiUrl);
  return preset?.keyless && !keepsSaved ? PLACEHOLDER_KEY : "";
}

// The preset a saved address belongs to, or OTHER_PRESET.
export function presetForUrl(apiUrl) {
  return PROVIDER_PRESETS.find((preset) => presetReaches(preset, apiUrl))?.id ?? OTHER_PRESET;
}

function presetReaches(preset, apiUrl) {
  return hasResource(preset) ? Boolean(resourceOf(preset, apiUrl)) : Boolean(preset.apiUrl) && sameAddress(preset.apiUrl, apiUrl);
}

// The editor's service for a saved API provider: the preset of its dialect
// that reaches its address, else that dialect's choice for any other server.
//   provider: { dialect, apiUrl } (no dialect: OpenAI-compatible).
export function presetForProvider({ dialect = "openai", apiUrl = "" } = {}) {
  if (dialect === "envision") return "envision";
  const preset = PROVIDER_PRESETS.find((entry) => (entry.dialect ?? "openai") === dialect && presetReaches(entry, apiUrl));
  if (preset) return preset.id;
  if (palantirDialect(apiUrl) === dialect) return "palantir";
  return dialect === "google" ? OTHER_GOOGLE_PRESET : OTHER_PRESET;
}

// ------------------------------------------------ resource addresses --
// An Azure resource's name is part of its host: {resource} in the preset's
// apiUrl. Names are 2 to 64 letters, digits and hyphens, starting and ending
// with a letter or digit; host names ignore case, so they are kept lower case.
const RESOURCE_SLOT = "{resource}";
const RESOURCE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])$/;

export function hasResource(preset) {
  return Boolean(preset?.apiUrl.includes(RESOURCE_SLOT));
}

// The address a preset reaches for a resource name; "" until the name is valid.
export function presetAddress(preset, resource = "") {
  if (!preset) return "";
  if (!hasResource(preset)) return preset.apiUrl;
  const name = String(resource).trim().toLowerCase();
  return RESOURCE_NAME.test(name) ? preset.apiUrl.replace(RESOURCE_SLOT, name) : "";
}

// The resource name in an address of a preset's form, or "".
export function resourceOf(preset, apiUrl) {
  if (!hasResource(preset)) return "";
  const [, hostSuffix, path] = /^https:\/\/\{resource\}(\.[^/]+)(\/.*)$/.exec(preset.apiUrl);
  try {
    const url = new URL(apiUrl);
    if (url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash) return "";
    if (!url.hostname.endsWith(hostSuffix) || url.pathname.replace(/\/+$/, "") !== path) return "";
    const name = url.hostname.slice(0, -hostSuffix.length);
    return RESOURCE_NAME.test(name) ? name : "";
  } catch { return ""; }
}

// ---------------------------------------------- starting tool mode --
// A local server's preset starts in the text bridge; when it is added, the
// connection check runs first and native mode is chosen if native tool calls
// get through (#812). Not when the person chose a mode, or a check of this
// model already set one.
//   check: the last check result, with the model it ran with ({ model, toolMode }).
export function needsToolCheck({ preset, provider, model, check, modeChosen }) {
  const id = typeof model === "string" ? model.trim() : "";
  return Boolean(preset?.keyless && !provider && id && !modeChosen && !(check?.model === id && check.toolMode));
}
