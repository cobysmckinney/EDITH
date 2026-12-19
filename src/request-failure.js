// What went wrong with a model request, in words: the kind of failure, the
// provider (by name, or by host when it has none) and the one thing the user
// can do about it. Pure: it reads the SDK error's status, its code and the
// codes in its cause chain (ECONNREFUSED, ENOTFOUND, certificate errors), and
// the provider's reply only to recognise a context-window overflow and the
// limit it states, and a key Google refuses with HTTP 400. The provider's text is never part of the kind, which is
// all diagnostics and incident packs keep (src/diagnostics.js).
import { validWindowTokens } from "./context-window.js";

const TLS_CODES = /^(?:CERT_|UNABLE_TO_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT|ERR_TLS_|ERR_SSL_)/;
const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL"]);
const REFUSED_CODES = new Set(["ECONNREFUSED"]);
// Google's Gemini API answers a key it does not accept with 400, not 401.
const KEY_REJECTED_TEXT = /\bAPI_KEY_INVALID\b|\bAPI key not valid\b/i;
const OVERFLOW_TEXT = /context[_ ]length[_ ]exceeded|maximum context length|context (?:window|size|length)|prompt is too long|too many (?:input )?tokens|maximum number of tokens|exceeds? the (?:model's )?(?:available )?context/i;
// Where the common servers state their limit: OpenAI, vLLM and OpenRouter
// ("maximum context length is N tokens"), llama.cpp ("context size (N
// tokens)"), LM Studio ("context length of only N tokens"), Anthropic
// ("N tokens > M maximum") and Gemini ("maximum number of tokens allowed (N)").
const LIMIT_PATTERNS = [
  /maximum context length is\s*(\d[\d,]*)\s*tokens/i,
  /context size\s*\((\d[\d,]*)\s*tokens\)/i,
  /context length of (?:only )?(\d[\d,]*)\s*tokens/i,
  /\d[\d,]*\s*tokens\s*>\s*(\d[\d,]*)\s*maximum/i,
  /maximum number of tokens allowed\s*\((\d[\d,]*)\)/i,
];

// The error and its causes, nearest first (bounded: a cause chain can loop).
function causeChain(error) {
  const chain = [];
  for (let node = error; node && typeof node === "object" && chain.length < 6; node = node.cause) chain.push(node);
  return chain;
}

function errorCode(error) {
  for (const node of causeChain(error)) {
    if (typeof node.code === "string" && /^[A-Z][A-Z0-9_]{2,60}$/.test(node.code)) return node.code;
  }
  return "";
}

// The provider's own words, for recognising an overflow and its limit only.
function providerText(error) {
  const parts = [];
  for (const node of causeChain(error)) {
    if (typeof node.message === "string") parts.push(node.message);
    if (typeof node.code === "string") parts.push(node.code);
    if (node.error && typeof node.error === "object") {
      try { parts.push(JSON.stringify(node.error).slice(0, 4_000)); } catch { /* not serializable */ }
    }
  }
  return parts.join(" ");
}

// Whether a request was refused (400, 422) for its system or developer
// message (#791), in the provider's own words: "Unsupported value:
// 'messages[0].role' does not support 'system' with this model",
// "developer messages are not supported".
const INSTRUCTION_ROLE_TEXT = /\b(?:system|developer)\b[^]{0,80}\b(?:role|messages?)\b|\brole\b[^]{0,80}\b(?:system|developer)\b/i;
export function refusesInstructionRole(error) {
  const failure = classifyRequestFailure(error);
  return failure.kind === "bad_request" && INSTRUCTION_ROLE_TEXT.test(providerText(error.cause ?? error));
}

// The window a context-overflow reply states, in tokens, or null.
export function statedContextLimit(text) {
  for (const pattern of LIMIT_PATTERNS) {
    const match = pattern.exec(String(text ?? ""));
    if (!match) continue;
    const tokens = validWindowTokens(match[1]);
    if (tokens) return tokens;
  }
  return null;
}

// { kind, status, code, limit } for a failed request. kind is one of
// "authentication", "permission_denied", "payment_required",
// "model_not_found", "not_found", "context_overflow", "rate_limit",
// "server_error", "bad_request", "connection_refused", "dns_failure",
// "tls_failure", "connection_error", "timeout" or "other". The model client
// adds "usage_limit" for a provider out of quota (src/api.js).
export function classifyRequestFailure(error) {
  const status = Number.isInteger(error?.status) ? error.status : null;
  const code = errorCode(error);
  const text = providerText(error);
  const result = (kind, extra = {}) => ({ kind, status, code, limit: null, ...extra });
  if (error?.name === "TimeoutError" || /Timeout/.test(error?.constructor?.name ?? "")) return result("timeout");
  if (status === null) {
    if (REFUSED_CODES.has(code)) return result("connection_refused");
    if (DNS_CODES.has(code)) return result("dns_failure");
    if (TLS_CODES.test(code)) return result("tls_failure");
    if (code || /connection error|fetch failed|socket hang up|network/i.test(text)) return result("connection_error");
    return result("other");
  }
  if ([400, 413, 422].includes(status) && OVERFLOW_TEXT.test(text)) return result("context_overflow", { limit: statedContextLimit(text) });
  if (status === 401 || (status === 400 && KEY_REJECTED_TEXT.test(text))) return result("authentication");
  if (status === 402) return result("payment_required");
  if (status === 403) return result("permission_denied");
  if (status === 404) return result(/model/i.test(text) ? "model_not_found" : "not_found");
  if (status === 429) return result("rate_limit");
  if (status >= 500) return result("server_error");
  if (status === 400 || status === 422) return result("bad_request");
  return result("other");
}

// A provider that quotes the key back in its error text must not have it
// shown: every occurrence becomes "[key]".
export function redactKey(text, key) {
  const value = String(text ?? "");
  return typeof key === "string" && key.length >= 4 ? value.split(key).join("[key]") : value;
}

function hostOf(apiUrl) {
  try { return new URL(apiUrl).host; } catch { return ""; }
}

// "OpenRouter", or the host when the endpoint has no saved name.
export function providerLabel({ name = "", apiUrl = "" } = {}) {
  const clean = typeof name === "string" ? name.replace(/\s+/g, " ").trim().slice(0, 60) : "";
  return clean || hostOf(apiUrl) || "The provider";
}

// The provider's message for a request it refused, short and on one line.
function shortReason(error) {
  const message = typeof error?.message === "string" ? error.message.replace(/\s+/g, " ").trim() : "";
  const withoutStatus = message.replace(/^\d{3}\s+/, "");
  return withoutStatus.length > 300 ? `${withoutStatus.slice(0, 300)}…` : withoutStatus;
}

// The words for any failed request: Orion's own sentence when the error
// already has a kind (src/api.js), else one made from the SDK error.
export function explainRequestFailure(error, target = {}) {
  if (typeof error?.failureKind === "string") return String(error.message);
  return redactKey(describeRequestFailure(classifyRequestFailure(error), error, target), target.apiKey);
}

// One sentence: what happened, which provider, and the next step.
//   target: { name, apiUrl, model } of the endpoint the request went to.
export function describeRequestFailure(failure, error, target = {}) {
  const provider = providerLabel(target);
  const host = hostOf(target.apiUrl) || provider;
  const model = target.model ? `"${target.model}"` : "this model";
  const http = failure.status ? ` (HTTP ${failure.status})` : "";
  switch (failure.kind) {
    case "authentication":
      return `${provider} rejected the API key${http}. Open Settings, AI model to update the key.`;
    case "permission_denied":
      return `${provider} refused access${http}: the key may not be allowed to use ${model}. Check the key's permissions, or choose another model with the model picker.`;
    case "payment_required":
      return `${provider} reports a billing problem${http}. Check the account's credit, or choose another provider with the model picker.`;
    case "model_not_found":
      return `${provider} does not serve the model ${model}${http}. Choose another model with the model picker.`;
    case "not_found":
      return `${provider} has no chat endpoint at ${target.apiUrl || host}${http}. Check the address in Settings, AI model; most servers expect it to end in /v1.`;
    case "context_overflow":
      return `The request is larger than ${model}'s context window on ${provider}${failure.limit ? ` (${failure.limit.toLocaleString("en-US")} tokens)` : ""}. ` +
        "Check the model’s limit with /context. Use /context window <tokens> to correct it, or /new to clear the active message history.";
    case "usage_limit":
      return `${provider} reports that its usage limit is reached${http}: ${shortReason(error) || "no reason given"}. Choose another provider with the model picker.`;
    case "rate_limit":
      return `${provider} is rate limiting requests${http} and the retries did not get through. Wait a minute and send the message again, or choose another model.`;
    case "server_error":
      return `${provider} had a server error${http} and the retries did not get through. Try again shortly, or choose another model.`;
    case "bad_request":
      return `${provider} refused the request${http}: ${shortReason(error) || "no reason given"}.`;
    case "connection_refused":
      return `Nothing is answering at ${host} (connection refused). Check that the server at ${host} is running.`;
    case "dns_failure":
      return `The address ${host} could not be found (${failure.code || "DNS"}). Check the address in Settings, AI model and your network connection.`;
    case "tls_failure":
      return `The secure connection to ${host} failed: its certificate is not trusted (${failure.code}). Check the address, or install the certificate your network uses.`;
    case "connection_error":
      return `The connection to ${host} failed${failure.code ? ` (${failure.code})` : ""}. Check your network connection and send the message again.`;
    case "timeout":
      return `${provider} did not answer in time. Send the message again, or choose another model.`;
    default:
      return `${provider} could not complete the request${http}: ${shortReason(error) || "unknown error"}.`;
  }
}
