// Context-window awareness: how many tokens the model in use can take, and the
// request budget in characters (the MAX_CONTEXT_CHARS equivalent) that
// follows from it. Sources, strongest first:
//   0. the window saved for the provider's model (src/providers.js windows);
//   1. CONTEXT_TOKENS, set by the user;
//   2. an explicit MAX_CONTEXT_CHARS (the older character budget);
//   3. the window the endpoint's model listing reports (OpenRouter
//      context_length, vLLM max_model_len, Open WebUI's num_ctx param, ...);
//   4. otherwise a conservative window. Self-hosted servers often run far
//      below a model's trained maximum and silently drop the start of an
//      oversized prompt, which is where Wingman's instructions are.
import { DEFAULT_MAX_CONTEXT_CHARS, MIN_CONTEXT_CHARS, MAX_CONTEXT_CHARS_LIMIT } from "./constants.js";
import { ENVISION_MESSAGE_BYTES } from "./provider-presets.js";

// The characters an Envision request may take, whatever the model's window:
// its query refuses a conversation over 256 KiB of UTF-8 JSON. Escaped
// quotes and line breaks and non-ASCII text take more bytes than characters,
// so a quarter is kept free; src/envision.js fits any request still over.
export const ENVISION_REQUEST_CHARS = Math.floor(ENVISION_MESSAGE_BYTES * 0.75);

export const UNKNOWN_WINDOW_TOKENS = 32_000;
// Characters per token when nothing was measured yet. Prose is about four,
// JSON and code less; a budget must not assume the optimistic end.
const ASSUMED_CHARS_PER_TOKEN = 3.5;
// A server that serves part of the prompt from its cache may report fewer
// prompt tokens than it read, which inflates the measured ratio.
const MAX_CHARS_PER_TOKEN = 4;
// The ratio budgets and token estimates use: the measured one (usage.js)
// up to that ceiling, or the assumed one.
export function charsPerTokenEstimate(measured) {
  return Math.min(measured ?? ASSUMED_CHARS_PER_TOKEN, MAX_CHARS_PER_TOKEN);
}
const OUTPUT_RESERVE_SHARE = 0.15;
const MAX_OUTPUT_RESERVE = 16_000;
// The range a context window can be, in tokens, wherever it comes from: a
// model listing, the user, or a server's overflow reply.
export const MIN_WINDOW_TOKENS = 1_024;
export const MAX_WINDOW_TOKENS = 10_000_000;

// A window in tokens (a number, or digits with , or _ separators), or null
// when it is not a whole number in that range.
export function validWindowTokens(value) {
  const number = typeof value === "string" && /^\s*\d[\d,_]*\s*$/.test(value) ? Number(value.replace(/[\s,_]/g, "")) : value;
  return Number.isInteger(number) && number >= MIN_WINDOW_TOKENS && number <= MAX_WINDOW_TOKENS ? number : null;
}

// Where listings put a model's window. A runtime setting (num_ctx) comes
// before a trained maximum, since it is what the server actually uses.
const WINDOW_FIELDS = [
  ["info", "params", "num_ctx"],
  ["params", "num_ctx"],
  ["parameters", "num_ctx"],
  ["context_length"],
  ["context_window"],
  ["max_model_len"],
  ["max_context_length"],
  ["max_input_tokens"],
  ["top_provider", "context_length"],
];

// The window one model-listing entry reports, or null.
export function modelContextWindow(entry) {
  if (!entry || typeof entry !== "object") return null;
  for (const path of WINDOW_FIELDS) {
    const value = validWindowTokens(path.reduce((node, key) => (node && typeof node === "object" ? node[key] : undefined), entry));
    if (value) return value;
  }
  return null;
}

// The name a model goes by without its vendor prefix, so "openai/gpt-5" on a
// gateway and "gpt-5" on the vendor's own endpoint count as the same model.
// (src/providers.js matches saved providers' models with it too.)
export function modelKey(model) {
  return String(model ?? "").trim().toLowerCase().split("/").pop();
}

// Model id -> window for the entries of a listing that report one.
export function contextWindowsFromListing(entries) {
  const windows = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const tokens = modelContextWindow(entry);
    if (tokens && typeof entry.id === "string") windows.set(entry.id, tokens);
  }
  return windows;
}

// Vendors' own APIs serve their current models with at least this window
// even where their listing does not say so. Self-hosted and other endpoints
// get the cautious UNKNOWN_WINDOW_TOKENS instead.
const CLOUD_WINDOW_TOKENS = 128_000;
const CLOUD_API_HOSTS = new Set(["api.openai.com", "api.anthropic.com", "generativelanguage.googleapis.com",
  "api.deepseek.com", "api.x.ai", "api.mistral.ai"]);

export function cloudProviderWindow(apiUrl) {
  try { return CLOUD_API_HOSTS.has(new URL(apiUrl || "https://api.openai.com/v1").hostname) ? CLOUD_WINDOW_TOKENS : null; }
  catch { return null; }
}

function lookupWindow(windows, model) {
  if (!windows || !model) return null;
  if (windows.has(model)) return windows.get(model);
  const key = modelKey(model);
  for (const [id, tokens] of windows) if (modelKey(id) === key) return tokens;
  return null;
}

// Request characters that fit a window: room is kept for the reply (MAX_TOKENS
// when set), and the measured characters-per-token ratio is used only up to a
// cautious ceiling.
export function windowBudgetChars(windowTokens, { charsPerToken = null, maxTokens = null } = {}) {
  const reserve = maxTokens
    ? Math.min(maxTokens, Math.floor(windowTokens / 2))
    : Math.min(Math.round(windowTokens * OUTPUT_RESERVE_SHARE), MAX_OUTPUT_RESERVE);
  const ratio = charsPerTokenEstimate(charsPerToken);
  const chars = Math.floor((windowTokens - reserve) * ratio);
  return Math.min(MAX_CONTEXT_CHARS_LIMIT, Math.max(MIN_CONTEXT_CHARS, chars));
}

// The budget for a request: { chars, tokens, source }. source is one of
// "model" (saved for this provider's model: Settings, /context window, or a
// limit the server stated), "CONTEXT_TOKENS", "MAX_CONTEXT_CHARS", "runtime"
// (a local model runtime, which keeps the character default), "detected"
// (the model listing), "provider" (a vendor's own API) or "unknown".
//   configured: the window saved for the request's endpoint(s), or null.
//   detected: { tokens, source } from the window detector, or null.
//   requestLimit: characters the endpoint takes per request whatever the
//     window (ENVISION_REQUEST_CHARS), or null. A larger budget, or an
//     unknown window, gives way to it as source "request-limit".
export function resolveContextBudget(tunables, { requestLimit = null, ...options } = {}) {
  const budget = windowBudget(tunables, options);
  if (!requestLimit || (budget.chars <= requestLimit && budget.source !== "unknown")) return budget;
  return { chars: requestLimit, tokens: null, source: "request-limit" };
}

function windowBudget(tunables, { configured = null, detected = null, charsPerToken = null, runtime = "api" } = {}) {
  const fromWindow = (tokens, source) => ({
    chars: windowBudgetChars(tokens, { charsPerToken, maxTokens: tunables.maxTokens }), tokens, source,
  });
  if (runtime === "api" && configured) return fromWindow(configured, "model");
  if (tunables.contextTokens) return fromWindow(tunables.contextTokens, "CONTEXT_TOKENS");
  if (tunables.maxContextCharsExplicit) return { chars: tunables.maxContextChars, tokens: null, source: "MAX_CONTEXT_CHARS" };
  if (runtime !== "api") return { chars: DEFAULT_MAX_CONTEXT_CHARS, tokens: null, source: "runtime" };
  if (detected?.tokens) return fromWindow(detected.tokens, detected.source);
  return fromWindow(UNKNOWN_WINDOW_TOKENS, "unknown");
}

export function describeContextBudget(budget, model = "") {
  const chars = `${budget.chars.toLocaleString("en-US")} characters per request`;
  const tokens = budget.tokens ? `${budget.tokens.toLocaleString("en-US")} tokens` : "";
  switch (budget.source) {
    case "model": return `Context window ${tokens}${model ? ` for ${model}` : ""} (saved for this model in its provider); ${chars}.`;
    case "CONTEXT_TOKENS": return `Context window ${tokens} (CONTEXT_TOKENS); ${chars}.`;
    case "MAX_CONTEXT_CHARS": return `Request budget ${chars} (MAX_CONTEXT_CHARS).`;
    case "runtime": return `Request budget ${chars} (local model runtime default).`;
    case "request-limit": return `Request budget ${chars}${model ? ` for ${model}` : ""} (Envision takes at most 256 KiB per request).`;
    case "detected": return `Context window ${tokens}${model ? ` for ${model}` : ""} (reported by the endpoint); ${chars}.`;
    case "provider": return `Context window ${tokens}${model ? ` for ${model}` : ""} (assumed for this provider's API); ${chars}.`;
    default: return `Context window unknown${model ? ` for ${model}` : ""}; assuming ${tokens} (${chars}). ` +
      "Set the model's window with /context window <tokens>, or in Settings, AI model, to use more.";
  }
}

// Detected windows per endpoint, shared by every chat of the process.
//   list(apiUrl, apiKey, signal): the endpoint's raw model listing entries.
//   known(endpoints): { tokens, source } with the smallest window of the
//     endpoints' models (listed, or assumed for a vendor's own API), or null
//     when any of them is unknown (a balanced request may go to any).
//   refresh(endpoints, signal): lists the endpoints not checked recently;
//     returns true when a known window changed. Failures are remembered for a
//     while so a listing that is down does not delay every request.
export function createWindowDetector({ list, now = Date.now, ttlMs = 30 * 60_000, failureTtlMs = 5 * 60_000 } = {}) {
  const listings = new Map(); // apiUrl -> { windows: Map | null, at }

  function fresh(entry) {
    return entry && now() - entry.at < (entry.windows ? ttlMs : failureTtlMs);
  }

  function endpointWindow(endpoint) {
    const listed = lookupWindow(listings.get(endpoint.apiUrl ?? "")?.windows, endpoint.model);
    if (listed) return { tokens: listed, source: "detected" };
    const assumed = cloudProviderWindow(endpoint.apiUrl);
    return assumed ? { tokens: assumed, source: "provider" } : null;
  }

  function known(endpoints) {
    if (!endpoints?.length) return null;
    let smallest = null;
    for (const endpoint of endpoints) {
      const window = endpointWindow(endpoint);
      if (!window) return null;
      if (!smallest || window.tokens < smallest.tokens) smallest = window;
    }
    return smallest;
  }

  async function refresh(endpoints, signal) {
    const before = known(endpoints)?.tokens ?? null;
    const pending = [...new Map((endpoints ?? []).map((endpoint) => [endpoint.apiUrl ?? "", endpoint])).values()]
      .filter((endpoint) => !fresh(listings.get(endpoint.apiUrl ?? "")));
    await Promise.all(pending.map(async (endpoint) => {
      let windows = null;
      try { windows = contextWindowsFromListing(await list(endpoint.apiUrl, endpoint.apiKey, signal, undefined, endpoint.dialect)); }
      catch (error) { if (signal?.aborted) throw signal.reason ?? error; }
      listings.set(endpoint.apiUrl ?? "", { windows, at: now() });
    }));
    return (known(endpoints)?.tokens ?? null) !== before;
  }

  return { known, refresh };
}
