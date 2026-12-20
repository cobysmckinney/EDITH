import { checkEnvisionToken, isEnvisionAddress, apiDialect, executeEnvision, envisionTimeout } from "./envision.js";
import { googleHeaders, googleModelPath, googleRequest, googleChunks, googleReplyResponses, googleModelEntries, googleToolHistoryAsText } from "./google-api.js";
import { palantirDialect, ENVISION_MODELS, GOOGLE_API_URL } from "./provider-presets.js";
import { isRecord } from "./is-record.js";
import { localReply, localModels } from "./model-runtimes/index.js";
import { runtimeKind, TURN_TAIL } from "./model-runtimes/common.js";
import {
  MAX_RESPONSE_CHARS, MAX_TOOL_CALLS, CHAT_TIMEOUT_MS, STREAM_GAP_TIMEOUT_MS, SILENCE_NOTICE_MS,
  RETRY_BASE_DELAY_MS, RETRY_MAX_DELAY_MS, MAX_RETRY_AFTER_MS, DEFAULT_REQUEST_RETRIES,
} from "./constants.js";
import { TOOL_DEFINITIONS, providerToolDefinitions } from "./tool-definitions.js";
import { normalizeToolMode, normalizeModelId, saveConfig, isOpenAiEndpoint } from "./config.js";
import { isUsageLimitError } from "./usage-limits.js";
import { requestSignal } from "./request-signal.js";
import { abortableSleep } from "./abortable-sleep.js";
import { classifyRequestFailure, describeRequestFailure, redactKey } from "./request-failure.js";

// The official SDK is loaded on first use. Its several hundred modules take a
// few hundred milliseconds to load, which the desktop app would otherwise
// spend before it can open its window; it loads them once the window shows.
let OpenAI = null;
let sdkLoading = null;
export function loadModelSdk() {
  sdkLoading ??= import("openai").then((sdk) => { OpenAI = sdk.default; }, (error) => { sdkLoading = null; throw error; });
  return sdkLoading;
}
// An error can only be one of the SDK's once the SDK has loaded.
const isSdkError = (error, name) => OpenAI !== null && error instanceof OpenAI[name];

// A long reply that keeps streaming must not be cut off by a fixed timeout.
// The idle timer restarts on every streamed chunk; the overall cap still
// bounds a stream that trickles forever. User cancellation passes through.
// Until the reply's first output (touch(true)) the idle limit is idleMs, so
// a reasoning model may think first; after it, a pause may last gapMs at
// most (#777). onSilence(ms) is told each time noticeMs more pass with
// nothing from the provider, and onSilence(null) when it is heard from again.
export const OVERALL_TIMEOUT_FACTOR = 4;
export function streamDeadline(signal, idleMs, totalMs = idleMs * OVERALL_TIMEOUT_FACTOR, { gapMs = idleMs, noticeMs = SILENCE_NOTICE_MS, onSilence = null } = {}) {
  const controller = new AbortController();
  let idleTimer = null;
  let noticeTimer = null;
  let started = false;
  let silentMs = 0;
  const expire = (message) => { clearTimeout(noticeTimer); controller.abort(new DOMException(message, "TimeoutError")); };
  function notice() {
    silentMs += noticeMs;
    try { onSilence(silentMs); } catch { /* a status line must not end the reply */ }
    noticeTimer = setTimeout(notice, noticeMs);
    noticeTimer.unref?.();
  }
  function touch(output = false) {
    if (controller.signal.aborted) return;
    if (output) started = true;
    const limit = started ? Math.min(gapMs, idleMs) : idleMs;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => expire(`The model sent nothing for ${Math.round(limit / 1000)} seconds.`), limit);
    idleTimer.unref?.();
    if (!onSilence || !(noticeMs > 0)) return;
    clearTimeout(noticeTimer);
    if (silentMs) {
      silentMs = 0;
      try { onSilence(null); } catch { /* as above */ }
    }
    noticeTimer = setTimeout(notice, noticeMs);
    noticeTimer.unref?.();
  }
  const totalTimer = setTimeout(() => expire(`The model reply exceeded ${Math.round(totalMs / 1000)} seconds.`), totalMs);
  totalTimer.unref?.();
  touch();
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    touch,
    // Ends this attempt only (a hedged request that lost the race).
    cancel() { clearTimeout(noticeTimer); controller.abort(new DOMException("Another provider answered first.", "AbortError")); },
    get cancelled() { return controller.signal.aborted && controller.signal.reason?.name === "AbortError"; },
    dispose() { clearTimeout(idleTimer); clearTimeout(totalTimer); clearTimeout(noticeTimer); },
  };
}

// Whether a streamed chunk carries some of the reply: text, reasoning or a
// tool call. A chunk with only the role, or an empty keep-alive, does not.
function carriesOutput(chunk) {
  const delta = Array.isArray(chunk?.choices) ? chunk.choices.find((item) => item && (item.index ?? 0) === 0)?.delta : null;
  if (!isRecord(delta)) return false;
  if (["content", "refusal", "reasoning_content", "reasoning"].some((field) => typeof delta[field] === "string" && delta[field] !== "")) return true;
  return Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0;
}

// A transport failure while the stream is read (a connection reset after
// the headers) surfaces as the fetch error itself. It is reported as the
// SDK's connection error, so it is retried like one that came before the
// headers, while nothing has been shown yet. Cancellation, timeouts and the
// provider's own error events pass through unchanged.
async function* touchEach(chunks, touch) {
  try {
    for await (const chunk of chunks) {
      touch(carriesOutput(chunk));
      yield chunk;
    }
  } catch (error) {
    throw isStreamTransportError(error) ? new OpenAI.APIConnectionError({ cause: error }) : error;
  }
}

// fetch reports a dropped body as a TypeError ("terminated"); a socket error
// carries a code (ECONNRESET, UND_ERR_SOCKET).
function isStreamTransportError(error) {
  if (OpenAI === null || error instanceof OpenAI.APIError || ["AbortError", "TimeoutError"].includes(error?.name)) return false;
  return error instanceof TypeError || typeof error?.code === "string";
}

// Only transient failures warrant sending the same request again.
export function isRetryableStatus(status) {
  return status === 408 || status === 409 || status === 425 || status === 429 ||
    (status >= 500 && status <= 599);
}

export function parseRetryAfter(header, now = Date.now()) {
  if (!header) return null;
  const text = String(header).trim();
  if (!text) return null;

  const seconds = Number(text);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS);
  }

  const timestamp = Date.parse(text);
  if (Number.isFinite(timestamp)) {
    return Math.min(Math.max(0, timestamp - now), MAX_RETRY_AFTER_MS);
  }
  return null;
}

// Exponential backoff with jitter, so several Orion instances retrying at once
// do not synchronize on the same delay.
export function retryDelay(attempt, retryAfterMs = null) {
  if (retryAfterMs !== null) return retryAfterMs;
  const base = Math.min(RETRY_BASE_DELAY_MS * 2 ** attempt, RETRY_MAX_DELAY_MS);
  return Math.round(base * (0.5 + Math.random() * 0.5));
}

export function detectResponseFormat(header) {
  const types = header.split(",")
    .map((value) => value.split(";")[0].trim().toLowerCase())
    .filter(Boolean);
  if (!types.length || types.includes("text/event-stream")) return "sse";
  if (types.some((type) => type === "application/json" ||
      /^application\/[a-z0-9.+_-]+\+json$/.test(type))) return "json";
  return "unsupported";
}

export function getApiErrorMessage(data, fallback) {
  if (typeof data?.error?.message === "string") return data.error.message;
  if (typeof data?.error === "string") return data.error;
  if (typeof data?.message === "string") return data.message;
  return fallback;
}

export function mergeMetadata(previous, update) {
  if (!isRecord(update)) return structuredClone(update);
  const result = Object.assign(Object.create(null), isRecord(previous) ? previous : {});
  for (const [key, value] of Object.entries(update)) {
    result[key] = isRecord(value) ? mergeMetadata(result[key], value) : structuredClone(value);
  }
  return result;
}

// Streamed reasoning_details (OpenRouter) arrive as fragments of numbered
// blocks. Fragments of one block are joined, so the complete blocks can be
// sent back unchanged while the model works through its tool calls.
const JOINED_DETAIL_FIELDS = new Set(["text", "summary", "data", "signature"]);
export function mergeReasoningDetails(previous, update) {
  const blocks = Array.isArray(previous) ? previous.map((block) => ({ ...block })) : [];
  for (const fragment of Array.isArray(update) ? update : []) {
    if (!isRecord(fragment)) continue;
    const block = Number.isInteger(fragment.index) ? blocks.find((entry) => entry.index === fragment.index) : undefined;
    if (!block) { blocks.push(structuredClone(fragment)); continue; }
    for (const [key, value] of Object.entries(fragment)) {
      block[key] = JOINED_DETAIL_FIELDS.has(key) && typeof value === "string" && typeof block[key] === "string"
        ? block[key] + value : structuredClone(value);
    }
  }
  return blocks;
}

export function checkFinishReason(reason) {
  if (reason == null || reason === "stop" || reason === "tool_calls") return;
  if (reason === "length") {
    throw new Error("The model reached its output limit; the reply is incomplete.");
  }
  if (reason === "content_filter") {
    throw Object.assign(new Error("The provider stopped the reply with a content filter."), { failureKind: "content_filter" });
  }
  throw new Error(`Unsupported finish_reason: ${JSON.stringify(reason)}.`);
}

export function finishReply(message, finishReason) {
  checkFinishReason(finishReason);
  if (!isRecord(message) || !["assistant", "model"].includes(message.role)) {
    throw new Error("API response is missing an assistant message.");
  }
  if (message.function_call) {
    throw new Error("Received legacy function_call data. Orion expects tool_calls or /tools bridge.");
  }
  for (const field of ["content", "refusal"]) {
    if (message[field] != null && typeof message[field] !== "string") {
      throw new Error(`Unexpected assistant ${field}: expected text.`);
    }
  }
  const calls = message.tool_calls ?? [];
  if (!Array.isArray(calls) || calls.length > MAX_TOOL_CALLS) {
    throw new Error(`Invalid tool_calls array (maximum ${MAX_TOOL_CALLS} calls per reply).`);
  }
  if (calls.length && !["tool_calls", "stop"].includes(finishReason)) {
    throw new Error("Tool reply has no explicit completion reason. Nothing executed.");
  }
  if (finishReason === "tool_calls" && !calls.length) {
    throw new Error("The endpoint reported tool_calls but provided no calls.");
  }
  if (calls.length && message.refusal) {
    throw new Error("The reply contained both a refusal and tool calls. Nothing executed.");
  }
  const text = (message.content || "") + (message.refusal || "");
  if (!text.trim() && !calls.length) throw new Error("The API returned no assistant text or tool calls.");
  if (JSON.stringify(message).length > MAX_RESPONSE_CHARS) {
    throw new Error("Reply exceeds Orion's response size limit.");
  }
  const saved = { role: "assistant", content: message.content ?? null };
  for (const field of ["refusal", "tool_calls", "extra_content", "reasoning_content", "reasoning_details"]) {
    if (message[field] != null) saved[field] = structuredClone(message[field]);
  }
  return { message: saved, text, finishReason };
}

export async function readChatStream(chunks, onText = () => {}, onReasoning = () => {}, onUsage = () => {}) {
  const message = { role: "assistant", content: "" };
  const calls = new Map();
  let finishReason = null;
  let totalSize = 0;
  let usage = null;

  // The SDK decodes SSE; Orion validates/assembles its agent message format.
  for await (const chunk of chunks) {
    if (chunk?.error || chunk?.type === "error") {
      throw new Error(`API stream error: ${getApiErrorMessage(chunk, "Unknown error")}`);
    }
    if (isRecord(chunk?.usage)) {
      usage = mergeMetadata(usage ?? {}, chunk.usage);
      onUsage(usage);
    }
    if (!Array.isArray(chunk?.choices)) {
      throw new Error("Unexpected API stream event: expected a choices array.");
    }
    const choice = chunk.choices.find((item) => item && (item.index ?? 0) === 0);
    if (!choice) continue;
    const delta = choice.delta ?? {};
    if (!isRecord(delta)) throw new Error("Invalid assistant delta.");
    if (delta.function_call) throw new Error("Legacy function_call streaming is not supported.");
    totalSize += JSON.stringify(delta).length;
    if (totalSize > MAX_RESPONSE_CHARS * 2) throw new Error("API stream exceeds Orion's size limit.");

    for (const field of ["content", "refusal", "reasoning_content"]) {
      const text = delta[field];
      if (text == null || text === "") continue;
      if (typeof text !== "string") throw new Error(`Unexpected ${field} delta: expected text.`);
      if (finishReason !== null) throw new Error("The API sent text after finishing the reply.");
      message[field] = (message[field] || "") + text;
      if (field === "reasoning_content") onReasoning(text);
      else onText(text);
    }
    // OpenRouter streams readable reasoning as `reasoning`; it is shown, not
    // stored, since reasoning_details carries it back to the provider.
    if (typeof delta.reasoning === "string" && delta.reasoning && delta.reasoning_content == null) onReasoning(delta.reasoning);
    if (delta.extra_content != null) message.extra_content = mergeMetadata(message.extra_content, delta.extra_content);
    if (delta.reasoning_details != null) message.reasoning_details = mergeReasoningDetails(message.reasoning_details, delta.reasoning_details);
    if (delta.tool_calls != null && !Array.isArray(delta.tool_calls)) {
      throw new Error("Invalid streamed tool_calls: expected an array.");
    }
    for (const part of delta.tool_calls || []) {
      if (finishReason !== null) throw new Error("The API sent tool data after finishing the reply.");
      if (!isRecord(part) || !Number.isInteger(part.index) || part.index < 0 || part.index >= MAX_TOOL_CALLS) {
        throw new Error("Invalid streamed tool-call index.");
      }
      let call = calls.get(part.index);
      if (!call) {
        call = { id: "", type: "function", function: { name: "", arguments: "" } };
        calls.set(part.index, call);
      }
      if (part.type != null && part.type !== "function") throw new Error("Unsupported tool-call type.");
      if (part.id != null) {
        if (typeof part.id !== "string") throw new Error("Invalid tool-call ID.");
        if (part.id !== call.id) call.id += part.id;
      }
      if (part.function != null) {
        if (!isRecord(part.function)) throw new Error("Invalid function delta.");
        for (const field of ["name", "arguments"]) {
          const value = part.function[field];
          if (value == null) continue;
          if (typeof value !== "string") throw new Error(`Invalid function ${field} delta.`);
          if (field === "arguments" || value !== call.function[field]) call.function[field] += value;
        }
      }
      if (part.extra_content != null) {
        call.extra_content = mergeMetadata(call.extra_content, part.extra_content);
      }
    }
    if (choice.finish_reason != null) {
      checkFinishReason(choice.finish_reason);
      if (finishReason !== null && finishReason !== choice.finish_reason) {
        throw new Error("Conflicting completion reasons in the API stream.");
      }
      finishReason = choice.finish_reason;
    }
  }
  if (!["stop", "tool_calls"].includes(finishReason)) {
    throw new Error("API stream ended before the reply was complete.");
  }
  if (calls.size) {
    const indices = [...calls.keys()].sort((a, b) => a - b);
    if (indices.some((index, position) => index !== position)) {
      throw new Error("API stream is missing a tool-call index.");
    }
    message.tool_calls = indices.map((index) => calls.get(index));
  }
  return { ...finishReply(message, finishReason), usage };
}

// Fields that are only added to the request when the user configured them, so a
// gateway that rejects unknown keys is unaffected by the tuning feature.
function applyTuning(request, tuning = {}) {
  if (Number.isFinite(tuning.temperature)) request.temperature = tuning.temperature;
  if (Number.isFinite(tuning.topP)) request.top_p = tuning.topP;
  if (Number.isInteger(tuning.maxTokens)) request.max_tokens = tuning.maxTokens;
  if (tuning.reasoningEffort) request.reasoning_effort = tuning.reasoningEffort;
  return request;
}

// With several providers, these failures belong to one provider (its key,
// credit, permissions or model list), so the next provider may still answer.
// A malformed request (400, 422) would fail everywhere and is not moved.
export function isProviderSpecificStatus(status) {
  return status === 401 || status === 402 || status === 403 || status === 404;
}

// The endpoints one request may use: the configured endpoint, or the
// balanced routes in the order the balancer chose (options.routes/balancer).
// One route is used too: the active provider is switched off and another
// provider serves the model in its place.
function requestTargets(options) {
  const routes = Array.isArray(options.routes) ? options.routes : [];
  if (routes.length && options.balancer) return options.balancer.order(routes, options.affinity);
  if (options.endpoint) return [options.endpoint];
  return [{ dialect: process.env.API_DIALECT, apiUrl: process.env.API_URL, apiKey: process.env.API_KEY, model: process.env.MODEL }];
}

// A usage limit is reported (options.onUsageLimit switches the provider off)
// and marked, so the caller can explain it.
// target: the endpoint that answered (null: the process-wide local runtime).
function usageLimitReached(error, target, options) {
  options.onUsageLimit?.(target ?? null, error);
  return Object.assign(error, { usageLimit: true });
}

// How the live status line names a provider: its name, or its host.
function providerLabel(target) {
  if (target?.name) return String(target.name);
  try { return new URL(target?.apiUrl || OPENAI_API_URL).host; } catch { return "the provider"; }
}

// What the last fit before an Envision request (src/envision.js) left out.
function envisionFitNotice(dropped, shortened) {
  const parts = [];
  if (dropped) parts.push(`left out ${dropped} earlier message${dropped === 1 ? "" : "s"}`);
  if (shortened) parts.push(`shortened ${shortened} long message${shortened === 1 ? "" : "s"}`);
  return `To stay within Envision's 256 KiB request limit, Orion ${parts.join(" and ")} in this request. The saved conversation is unchanged.`;
}

function isRetryableNetworkError(error) {
  return error.transient === true || (isSdkError(error, "APIConnectionError") && !isSdkError(error, "APIConnectionTimeoutError"));
}

// Where a request goes when no endpoint is configured.
const OPENAI_API_URL = "https://api.openai.com/v1";

// The one model client, for either dialect it carries: OpenAI's, or Google's
// Gemini API (src/google-api.js), with endpoint-specific authentication.
function createClient(apiUrl, apiKey, timeoutMs, dialect = "openai") {
  const google = dialect === "google";
  const foundry = palantirDialect(apiUrl);
  if (foundry) checkEnvisionToken(apiKey);
  return new OpenAI({
    baseURL: apiUrl || (google ? GOOGLE_API_URL : OPENAI_API_URL),
    apiKey,
    // Foundry uses the SDK's Bearer header. Never follow redirects with either credential.
    ...(google || foundry ? { fetchOptions: { redirect: "error", credentials: "omit" } } : {}),
    ...(google && !foundry ? { defaultHeaders: googleHeaders(apiKey) } : {}),
    // Do not inherit unrelated SDK environment settings when switching endpoints.
    organization: null,
    project: null,
    timeout: timeoutMs,
    // One retry budget, owned by Orion so it can report backoff and never replay
    // a response after text/reasoning has reached the user.
    maxRetries: 0,
    logLevel: "off",
    fetch: globalThis.fetch,
  });
}

// A failed request in words (src/request-failure.js): which provider, what
// happened and what to do. failureKind and statedLimit travel with it; the
// provider's own text stays only in the cause.
//   target: { name, apiUrl, model } of the endpoint that failed.
//   usageLimit: the provider reported its usage limit (src/usage-limits.js).
function apiError(error, mode, target = {}, { usageLimit = false } = {}) {
  const foundry = palantirDialect(target.apiUrl);
  if (!isSdkError(error, "APIError")) {
    if (foundry && error instanceof SyntaxError) {
      return Object.assign(new Error("Foundry returned malformed response data."), { failureKind: "malformed_stream" });
    }
    if (foundry && error.message?.includes(target.apiKey)) return new Error("Foundry returned an invalid reply.");
    return error;
  }
  const failure = usageLimit ? { ...classifyRequestFailure(error), kind: "usage_limit" } : classifyRequestFailure(error);
  let hint = "";
  if (mode === "native" && [400, 422, 501].includes(error.status) && failure.kind !== "context_overflow") {
    hint = foundry === "google"
      ? " Try /tools bridge and continue, or choose another model."
      : " Check that the gateway forwards tools/tool_choice and tool-role messages. For gateways that hide provider tools, select /tools bridge.";
  }
  const named = { name: target.name, apiUrl: target.apiUrl || OPENAI_API_URL, model: target.model };
  // Foundry errors can echo the bearer token. Omit the raw response and
  // cause, including when the SDK would truncate a long credential.
  const description = foundry === "google" && failure.kind === "bad_request"
    ? `${providerLabel(named)} refused the request (HTTP ${error.status}).`
    : describeRequestFailure(failure, foundry ? {} : error, named);
  const result = new Error(`${redactKey(description, target.apiKey)}${hint}`, foundry ? {} : { cause: error });
  result.status = error.status;
  result.failureKind = failure.kind;
  if (failure.limit) result.statedLimit = failure.limit;
  // Which endpoint failed (never its key): a stated limit is saved for it.
  result.endpoint = { id: target.id ?? null, name: target.name ?? "", apiUrl: named.apiUrl, model: target.model ?? "" };
  return result;
}

function readJsonReply(data, onText, onReasoning, onUsage) {
  if (data?.error) throw new Error(`API Error: ${getApiErrorMessage(data, "Unknown error")}`);
  const choice = data?.choices?.find(entry => entry && (entry.index ?? 0) === 0);
  const reply = finishReply(choice?.message, choice?.finish_reason);
  if (isRecord(data?.usage)) onUsage(data.usage);
  const reasoning = reply.message.reasoning_content ?? choice?.message?.reasoning;
  if (typeof reasoning === "string" && reasoning) onReasoning(reasoning);
  if (reply.text) onText(reply.text);
  return { ...reply, usage: data?.usage ?? null };
}

// Whether to ask for token counts at the end of the stream. A saved
// STREAM_USAGE decides; without one (tuning.streamUsageAuto) only an OpenAI
// endpoint is asked, judged by the endpoint this request goes to: a chat's
// own provider or a balanced route, not the default endpoint.
function wantsStreamUsage(tuning, apiUrl) {
  if (!tuning?.streamUsageAuto) return tuning?.streamUsage === true;
  return isOpenAiEndpoint(apiUrl || OPENAI_API_URL);
}

// The messages without the turn-tail mark (src/protocol.js), which only a
// sign-in runtime reads and removes: a request built for a runtime that has
// gone to an API provider in its place carries no key an API does not know
// (#991). Messages without the mark are passed as they are.
function withoutRuntimeMarks(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((message) => Array.isArray(message?.content) && message.content.some((part) => part?.[TURN_TAIL])
    ? { ...message, content: message.content.map((part) => {
      if (!part?.[TURN_TAIL]) return part;
      const { [TURN_TAIL]: _mark, ...plain } = part;
      return plain;
    }) }
    : message);
}

// The generateContent body for a Google-dialect request: the same messages,
// tools and tuning as buildCompletionRequest, in Gemini's format.
export function buildGoogleRequest(messages, mode, options = {}) {
  return googleRequest(withoutRuntimeMarks(messages), mode, {
    tools: mode === "native" ? providerToolDefinitions(options.tools ?? TOOL_DEFINITIONS) : [],
    toolChoice: options.toolChoice, tuning: options.tuning,
  });
}

// options.apiUrl: the endpoint the request is sent to.
export function buildCompletionRequest(messages, mode, options = {}) {
  const request = { model: options.model ?? process.env.MODEL, messages: withoutRuntimeMarks(messages), stream: true };
  if (wantsStreamUsage(options.tuning, options.apiUrl)) request.stream_options = { include_usage: true };
  if (mode === "native") {
    request.tools = providerToolDefinitions(options.tools ?? TOOL_DEFINITIONS);
    request.tool_choice = options.toolChoice ?? "auto";
  }
  return applyTuning(request, options.tuning);
}

// Ends an opened response that is no longer needed.
function closeResponse(handle) {
  handle.deadline.cancel();
  handle.stream?.controller.abort();
  if (!handle.response.bodyUsed) handle.response.body?.cancel().catch(() => {});
  handle.deadline.dispose();
  handle.release();
}

// The first attempt that opens a response; the others are cancelled (and
// closed if they open later). Rejects with the first attempt's error when
// every attempt fails.
function firstAnswer(attempts) {
  return new Promise((resolve, reject) => {
    let winner = null;
    const failures = new Array(attempts.length);
    attempts.forEach(({ promise }, index) => promise.then((handle) => {
      if (winner) return closeResponse(handle);
      winner = handle;
      for (const other of attempts) if (other.promise !== promise) other.cancel();
      resolve(handle);
    }, (error) => {
      failures[index] = error;
      if (!winner && failures.filter(Boolean).length === attempts.length) reject(failures[0]);
    }));
  });
}

// The next provider to ask: an untried one that is free, else any free one,
// else the resting one that frees up first (waitMs until then, and why it
// rests). A provider resting because of its key, model or usage limit is not
// waited for, since waiting does not change its answer: when only such
// providers are left, one is asked at once and its error is reported.
function pickTarget(targets, tried, balancer) {
  const free = (target) => !balancer || balancer.isAvailable(target);
  const fresh = targets.find((target) => !tried.has(target) && free(target));
  if (fresh) return { target: fresh, waitMs: 0, fresh: true };
  const ready = targets.find(free);
  if (ready) return { target: ready, waitMs: 0, fresh: false };
  const soonest = [...targets].sort((a, b) => balancer.availableIn(a) - balancer.availableIn(b));
  const clearing = soonest.find((target) => balancer.restCause(target) !== "provider");
  if (!clearing) return { target: soonest.find((target) => !tried.has(target)) ?? soonest[0], waitMs: 0, fresh: false };
  return { target: clearing, waitMs: Math.min(balancer.availableIn(clearing), MAX_RETRY_AFTER_MS), fresh: false, cause: balancer.restCause(clearing) };
}

const REST_CAUSES = { rateLimit: "rate limited", server: "server error", network: "connection error" };

function retryReason(error, failed, next, balanced) {
  const status = error.status ? `HTTP ${error.status}` : "";
  const reason = error.usageLimit ? (status ? `Usage limit (${status})` : "Usage limit") : status || "Connection error";
  if (!balanced) return reason;
  const action = next.target === failed ? "retrying" : next.waitMs ? "every provider is busy, waiting for" : "trying";
  return `${reason} from ${failed.name}; ${action} ${next.target.name}`;
}

// How a failure counts for the balancer's rest period; null when it says
// nothing about the provider (a request it rejects as malformed, an error
// raised before anything was sent), so the provider is not rested for it.
function failureKind(error) {
  if (error.usageLimit || isProviderSpecificStatus(error.status)) return "provider";
  if (error.status === 429) return "rateLimit";
  if (error.status) return isRetryableStatus(error.status) ? "server" : null;
  return error.transient || isSdkError(error, "APIConnectionError") || error.name === "TimeoutError" ? "network" : null;
}

export async function executeLlmCall(messages, onText = () => {}, signal, options = {}) {
  const onReasoning = typeof options.onReasoning === "function" ? options.onReasoning : () => {};
  const onUsage = typeof options.onUsage === "function" ? options.onUsage : () => {};
  const onRetry = typeof options.onRetry === "function" ? options.onRetry : () => {};
  const onNotice = typeof options.onNotice === "function" ? options.onNotice : () => {};
  // { provider, seconds } after SILENCE_NOTICE_MS and every such span with
  // nothing from the provider; null once it is heard from again.
  const onSilence = typeof options.onSilence === "function" ? options.onSilence : null;
  // options.endpoint: a chat's own provider; otherwise the configured default.
  const endpoint = options.endpoint ?? null;
  const mode = normalizeToolMode(options.mode ?? endpoint?.toolMode ?? process.env.TOOL_MODE ?? "bridge");
  const timeoutMs = options.timeoutMs ?? CHAT_TIMEOUT_MS;
  const kind = runtimeKind(endpoint?.kind ?? (process.env.MODEL_RUNTIME || 'api'));
  const routed = Boolean(options.balancer) && Array.isArray(options.routes) && options.routes.length > 0;
  if (kind !== 'api' && !routed) {
    const deadline = streamDeadline(signal, timeoutMs);
    const touching = (sink) => (text) => { deadline.touch(); sink(text); };
    try {
      const result = await localReply(kind, messages, touching(onText), deadline.signal,
        { ...options, mode, model: endpoint?.model ?? options.model, onReasoning: touching(onReasoning) });
      const reply = finishReply({ role: 'assistant', content: result.text }, 'stop');
      if (result.usage) onUsage(result.usage);
      return { ...reply, usage: result.usage };
    } catch (error) {
      throw !deadline.signal.aborted && isUsageLimitError(error) ? usageLimitReached(error, endpoint, options) : error;
    } finally { deadline.dispose(); }
  }
  const maxRetries = Number.isInteger(options.retries) && options.retries >= 0
    ? options.retries
    : DEFAULT_REQUEST_RETRIES;

  // Retries only happen before any text reaches the transcript, so a retried
  // request can never append a second copy of an answer that already streamed.
  let emitted = false;
  const textSink = (text) => {
    emitted = true;
    onText(text);
  };
  const reasoningSink = (text) => {
    emitted = true;
    onReasoning(text);
  };

  // Balanced requests go to the provider expected to answer soonest and move
  // to another on a failure, within the same retry budget.
  const targets = requestTargets(options);
  const dialect = apiDialect(targets[0].apiUrl, targets[0].dialect);
  if (targets.some((target) => apiDialect(target.apiUrl, target.dialect) !== dialect)) throw new Error("Cannot mix API dialects.");
  const envision = dialect === "envision";
  const google = dialect === "google";
  if (!envision) await loadModelSdk();
  // Keep target credentials off errors that may leave the model client.
  const failedTargets = new WeakMap();
  const balancer = routed ? options.balancer : null;
  const balanced = targets.length > 1;
  // A short Retry-After can run out before the next provider replies.
  // Remember every quota failure for this request, including a hedge's.
  const exhausted = new Set();
  function recordFailure(error, target) {
    if (!emitted && isUsageLimitError(error)) {
      exhausted.add(target);
      usageLimitReached(error, target, options);
      // Other chats may already have picked their routes. Keep the normal
      // provider rest even when the gateway also sent a short Retry-After.
      balancer?.failed(target, { kind: "provider" });
      return;
    }
    const kind = failureKind(error);
    if (kind) balancer?.failed(target, { kind, retryAfterMs: parseRetryAfter(error.headers?.get?.("retry-after")), headers: error.headers });
  }
  const clients = new Map();
  const clientFor = (target) => {
    if (!clients.has(target)) clients.set(target, createClient(target.apiUrl, target.apiKey, timeoutMs, dialect));
    return clients.get(target);
  };
  let historyRetryTarget = null;
  // Opens the streamed reply: chat completions, or Gemini's
  // streamGenerateContent through the same client (SSE, errors, no retries).
  const request = (target, signal) => google
    ? clientFor(target).post(googleModelPath(target.model, "streamGenerateContent"), {
      body: buildGoogleRequest(target === historyRetryTarget ? googleToolHistoryAsText(messages) : messages, mode, options),
      query: { alt: "sse" }, stream: true,
      signal, headers: { Accept: "text/event-stream, application/json" },
    })
    : clientFor(target).chat.completions.create(
      buildCompletionRequest(messages, mode, { ...options, model: target.model, apiUrl: target.apiUrl }),
      { signal, headers: { Accept: "text/event-stream, application/json" } },
    );

  // Sends the request to one provider; resolves once its response starts.
  // A failure is recorded for the balancer here, so a hedged attempt that
  // fails counts too.
  function open(target) {
    const silence = onSilence && ((ms) => onSilence(ms === null ? null : { provider: providerLabel(target), seconds: Math.round(ms / 1000) }));
    const limit = envision ? Math.min(timeoutMs, envisionTimeout(target.timeoutSeconds) * 1000) : timeoutMs;
    const deadline = streamDeadline(signal, limit, undefined, { gapMs: STREAM_GAP_TIMEOUT_MS, onSilence: silence });
    const release = balancer?.begin(target) ?? (() => {});
    const started = Date.now();
    const promise = (async () => {
      try {
        if (envision) {
          const { response, text, dropped, shortened, usage } = await executeEnvision(target, messages, deadline.signal);
          if (dropped || shortened) onNotice(envisionFitNotice(dropped, shortened));
          onUsage(usage);
          const reply = { ...finishReply({ role: "assistant", content: text }, "stop"), usage };
          deadline.touch(true);
          balancer?.responded(target, Date.now() - started, response.headers);
          return { target, reply, response, deadline, release };
        }
        const { data: stream, response } = await request(target, deadline.signal).withResponse();
        balancer?.responded(target, Date.now() - started, response.headers);
        return { target, stream, response, deadline, release };
      } catch (error) {
        deadline.dispose();
        release();
        if (deadline.cancelled || signal?.aborted) throw deadline.signal.reason;
        const failure = deadline.signal.aborted ? deadline.signal.reason : error;
        recordFailure(failure, target);
        failedTargets.set(failure, target);
        throw failure;
      }
    })();
    return { promise, cancel: () => deadline.cancel() };
  }

  // Asks `target`; when another provider is free and the first has not
  // started answering within its hedge delay, asks that one too and keeps
  // whichever starts first.
  async function openHedged(target, tried) {
    const first = open(target);
    // Never duplicate a blocking query or a route-specific history retry.
    if (envision || target === historyRetryTarget) return first.promise;
    const alternate = balanced && balancer ? targets.find((other) => other !== target && !tried.has(other) && balancer.isAvailable(other)) : null;
    if (!alternate) return first.promise;
    let timer;
    const slow = new Promise((resolve) => { timer = setTimeout(resolve, balancer.hedgeDelay(target), "slow"); timer.unref?.(); });
    const early = await Promise.race([first.promise.then(() => "answered", () => "failed"), slow]);
    clearTimeout(timer);
    if (early !== "slow" || signal?.aborted) return first.promise;
    tried.add(alternate);
    onNotice(`${target.name} is slow to answer; also asking ${alternate.name}`);
    return firstAnswer([first, open(alternate)]);
  }

  const tried = new Set();
  let { target, waitMs, cause } = pickTarget(targets, tried, balancer);
  if (waitMs > 0) {
    onRetry({ attempt: 0, maxRetries, delay: waitMs, reason: `Every provider for this model is resting; waiting for ${target.name} (${REST_CAUSES[cause] ?? "recent error"})` });
    await abortableSleep(waitMs, signal);
  }
  // Retries spent. Moving off a provider whose usage limit is used up is not
  // a retry: each provider is tried at most once that way, so it is bounded
  // by the routes, and a pool of providers is not cut short by the budget.
  let attempt = 0;
  for (;;) {
    tried.add(target);
    let handle;
    try {
      handle = await openHedged(target, tried);
      const { response, stream, deadline } = handle;
      const contentType = response.headers.get("content-type") || "";
      const format = detectResponseFormat(contentType);
      if (options.requireStream && format !== "sse") {
        throw new Error("Expected a server-sent event stream.");
      }
      // Some compatible gateways return JSON even when stream:true is sent.
      // withResponse exposes the same response without a second model request.
      // A Google reply becomes chat-completion chunks first, so both dialects
      // pass the same checks.
      const reply = handle.reply ?? (format === "json"
        ? google
          ? await readChatStream(googleChunks(googleReplyResponses(await response.json())), textSink, reasoningSink, onUsage)
          : readJsonReply(await response.json(), textSink, reasoningSink, onUsage)
        : format === "sse"
          ? await readChatStream(touchEach(google ? googleChunks(stream) : stream, deadline.touch), textSink, reasoningSink, onUsage)
          : null);
      deadline.signal.throwIfAborted();
      if (handle.reply) textSink(reply.text);
      if (!reply) throw new Error(`Expected an SSE or JSON response, received ${contentType}.`);
      if (!routed) return reply;
      balancer.succeeded(handle.target, options.affinity);
      return { ...reply, provider: handle.target.name };
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (handle?.deadline.signal.aborted && !handle.deadline.cancelled) throw handle.deadline.signal.reason;
      if (error.name === "TimeoutError") throw error;
      const failed = failedTargets.get(error) ?? handle?.target ?? target;
      // The SDK wraps SSE error events without an HTTP status. Gemini
      // includes the equivalent status in the error object.
      if (google && handle && isSdkError(error, "APIError") && !error.status && Number.isInteger(error.error?.code)) {
        error.status = error.error.code;
      }
      // A gateway can also send a quota error in the stream after an HTTP 200.
      if (handle) recordFailure(error, failed);
      // A usage limit will not clear soon: never retried on the same provider.
      const limited = !emitted && error.usageLimit === true;
      // Change the history representation once, on the rejecting route only.
      const retryHistory = google && mode === "native" && !limited && !historyRetryTarget && error.status === 422 &&
        palantirDialect(failed.apiUrl) === "google" && classifyRequestFailure(error).kind === "bad_request" &&
        messages.some(message => message.role === "tool");
      const transientStatus = envision ? error.status === 429 || (error.status >= 500 && error.status <= 599) : isRetryableStatus(error.status);
      const retryable = !limited && (retryHistory || transientStatus || isRetryableNetworkError(error));
      const choices = targets.filter((other) => !exhausted.has(other));
      const untried = choices.filter((other) => !tried.has(other));
      const movable = !envision && balanced && (limited || isProviderSpecificStatus(error.status)) && untried.length > 0;
      if ((!retryable && !movable) || emitted || (attempt >= maxRetries && !(limited && movable))) {
        throw limited ? Object.assign(apiError(error, mode, failed, { usageLimit: true }), { usageLimit: true }) : apiError(error, mode, failed);
      }
      // Only a move to a new provider is free of the retry budget.
      const next = retryHistory ? { target: failed, waitMs: 0 } : pickTarget(limited ? untried : choices, tried, balancer);
      if (!limited) attempt++;
      if (retryHistory) historyRetryTarget = failed;
      const reason = retryHistory ? "HTTP 422. Retrying with prior tool calls and results as text"
        : retryReason(error, failed, next, balanced);
      // A retry on the same provider follows its Retry-After or our backoff.
      // The balancer's longer rest governs other requests.
      const delay = !retryHistory && next.target === failed
        ? retryDelay(attempt - 1, parseRetryAfter(error.headers?.get?.("retry-after")))
        : next.waitMs;
      onRetry({ attempt: Math.max(attempt, 1), maxRetries, delay, reason });
      await abortableSleep(delay, signal);
      target = next.target;
      continue;
    } finally {
      if (handle) {
        handle.stream?.controller.abort();
        // Cancelling an aborted body rejects with AbortError, which must not
        // replace the error that ended the request.
        if (!handle.response.bodyUsed) await handle.response.body?.cancel().catch(() => {});
        handle.deadline.dispose();
        handle.release();
      }
    }
  }
}

// Anthropic lists at most 20 models by default. Its model catalog uses
// versioned requests, with the same Bearer authentication as the SDK.
// Do not pass these options to proxies or other compatible services.
function listSdkModels(client, signal) {
  if (/^https:\/\/api\.anthropic\.com\/v1\/?$/i.test(client.baseURL)) {
    return client.models.list({ signal, query: { limit: 1000 }, headers: { "anthropic-version": "2026-10-21" },
      fetchOptions: { redirect: "error", credentials: "omit" } });
  }
  return client.models.list({ signal });
}

// kind defaults to the configured runtime; explicit endpoint arguments
// (setup, provider tests) pass kind 'api' or the runtime being set up.
export async function fetchAvailableModels(signal, apiUrl = process.env.API_URL, apiKey = process.env.API_KEY, timeoutMs = 15000,
  kind = process.env.MODEL_RUNTIME || 'api', dialect = apiUrl === process.env.API_URL ? process.env.API_DIALECT : undefined) {
  kind = runtimeKind(kind);
  if (kind !== 'api') return localModels(kind, requestSignal(signal, timeoutMs));
  const transport = apiDialect(apiUrl, dialect);
  if (transport === "envision") {
    signal?.throwIfAborted();
    return [...ENVISION_MODELS];
  }
  // Foundry exposes generation by RID, without a provider model list.
  if (palantirDialect(apiUrl)) { signal?.throwIfAborted(); return []; }
  const combinedSignal = requestSignal(signal, timeoutMs);
  try {
    await loadModelSdk();
    const client = createClient(apiUrl, apiKey, timeoutMs, transport);
    if (transport === "google") {
      return [...new Set((await googleModels(client, combinedSignal)).map((entry) => entry.id))].sort();
    }
    const page = await listSdkModels(client, combinedSignal);
    if (!Array.isArray(page.data) || page.data.some(entry => typeof entry?.id !== "string" || !entry.id.trim())) {
      throw new Error('Unexpected /models response: expected {"data":[{"id":"..."}]}. Use /model <model-id> to switch manually.');
    }
    return [...new Set(page.data.map(entry => entry.id))].sort();
  } catch (error) {
    const reason = combinedSignal.aborted ? combinedSignal.reason : error;
    if (reason.name === "TimeoutError" || isSdkError(error, "APIConnectionTimeoutError")) {
      throw Object.assign(new Error("Model listing timed out. You can still use /model <model-id>."), { failureKind: "timeout" });
    }
    if (combinedSignal.aborted) throw reason;
    if ([404, 405, 501].includes(error.status)) {
      throw Object.assign(new Error(`Model listing is unavailable (HTTP ${error.status}). Use /model <model-id> to switch manually.`), { status: error.status, failureKind: "not_found" });
    }
    throw error;
  }
}

// The raw entries of an endpoint's model listing, with whatever fields it adds
// (context windows: src/context-window.js). Short timeout: this only refines
// the request budget and must not hold up a request for long.
//   dialect: the endpoint's API dialect (a Google listing gives each model's
//   window as max_input_tokens).
export async function fetchModelListing(apiUrl, apiKey, signal, timeoutMs = 5000, dialect = "openai") {
  if (isEnvisionAddress(apiUrl) || palantirDialect(apiUrl)) { signal?.throwIfAborted(); return []; }
  await loadModelSdk();
  const client = createClient(apiUrl, apiKey, timeoutMs, dialect);
  if (dialect === "google") return googleModels(client, requestSignal(signal, timeoutMs));
  const page = await listSdkModels(client, requestSignal(signal, timeoutMs));
  return Array.isArray(page.data) ? page.data : [];
}

// A Google-dialect endpoint's models, every page of GET /models.
function googleModels(client, signal) {
  return googleModelEntries((query) => client.get("/models", { query, signal }));
}

export function changeModel(modelId) {
  const model = normalizeModelId(modelId.trim(), process.env.API_DIALECT);
  if (process.env.API_DIALECT !== "envision" && (!model || /[\s\x00-\x1f\x7f]/.test(model))) {
    throw new Error("Usage: /model <model-id> (no spaces or control characters).");
  }

  // Save only the model: re-saving API_KEY/API_URL would persist values that
  // came from the environment.
  saveConfig({ MODEL: model });

  process.env.MODEL = model;
  return model;
}
