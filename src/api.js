import OpenAI from "openai";
import { localReply, localModels } from "./model-runtimes/index.js";
import { runtimeKind } from "./model-runtimes/common.js";
import {
  MAX_RESPONSE_CHARS, MAX_TOOL_CALLS, CHAT_TIMEOUT_MS,
  RETRY_BASE_DELAY_MS, RETRY_MAX_DELAY_MS, MAX_RETRY_AFTER_MS, DEFAULT_REQUEST_RETRIES,
} from "./constants.js";
import { TOOL_DEFINITIONS, providerToolDefinitions } from "./tool-definitions.js";
import { normalizeToolMode, normalizeConfigValue, saveConfig } from "./config.js";
import { isUsageLimitError } from "./usage-limits.js";

export function requestSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

// A long reply that keeps streaming must not be cut off by a fixed timeout.
// The idle timer restarts on every streamed chunk; the overall cap still
// bounds a stream that trickles forever. User cancellation passes through.
export const OVERALL_TIMEOUT_FACTOR = 4;
export function streamDeadline(signal, idleMs, totalMs = idleMs * OVERALL_TIMEOUT_FACTOR) {
  const controller = new AbortController();
  const expire = (message) => controller.abort(new DOMException(message, "TimeoutError"));
  let idleTimer = null;
  function touch() {
    if (controller.signal.aborted) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => expire(`The model sent nothing for ${Math.round(idleMs / 1000)} seconds.`), idleMs);
    idleTimer.unref?.();
  }
  const totalTimer = setTimeout(() => expire(`The model reply exceeded ${Math.round(totalMs / 1000)} seconds.`), totalMs);
  totalTimer.unref?.();
  touch();
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    touch,
    dispose() { clearTimeout(idleTimer); clearTimeout(totalTimer); },
  };
}

async function* touchEach(chunks, touch) {
  for await (const chunk of chunks) {
    touch();
    yield chunk;
  }
}

// Only genuinely transient failures are retried: rate limits, lock timeouts,
// and server-side errors. Anything else (400, 401, 404, 422) is a request the
// provider will keep rejecting, so it is reported immediately.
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

// Exponential backoff with jitter, so several EDITH instances retrying at once
// do not synchronize on the same delay.
export function retryDelay(attempt, retryAfterMs = null) {
  if (retryAfterMs !== null) return retryAfterMs;
  const base = Math.min(RETRY_BASE_DELAY_MS * 2 ** attempt, RETRY_MAX_DELAY_MS);
  return Math.round(base * (0.5 + Math.random() * 0.5));
}

function abortableDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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

export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
    throw new Error("The provider stopped the reply with a content filter.");
  }
  throw new Error(`Unsupported finish_reason: ${JSON.stringify(reason)}.`);
}

export function finishReply(message, finishReason) {
  checkFinishReason(finishReason);
  if (!isRecord(message) || !["assistant", "model"].includes(message.role)) {
    throw new Error("API response is missing an assistant message.");
  }
  if (message.function_call) {
    throw new Error("Received legacy function_call data. EDITH expects tool_calls or /tools bridge.");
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
    throw new Error("Reply exceeds EDITH's response size limit.");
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

  // The SDK decodes SSE; EDITH validates/assembles its agent message format.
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
    if (totalSize > MAX_RESPONSE_CHARS * 2) throw new Error("API stream exceeds EDITH's size limit.");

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
  return [{ apiUrl: process.env.API_URL, apiKey: process.env.API_KEY, model: process.env.MODEL }];
}

// A usage limit is reported (options.onUsageLimit switches the provider off)
// and marked, so the caller can explain it.
function usageLimitReached(error, target, options) {
  options.onUsageLimit?.(target?.id ? target : null, error);
  return Object.assign(error, { usageLimit: true });
}

function isRetryableNetworkError(error) {
  return error instanceof OpenAI.APIConnectionError &&
    !(error instanceof OpenAI.APIConnectionTimeoutError);
}

function createClient(apiUrl, apiKey, timeoutMs) {
  return new OpenAI({
    baseURL: apiUrl || "https://api.openai.com/v1",
    apiKey,
    // Do not inherit unrelated SDK environment settings when switching endpoints.
    organization: null,
    project: null,
    timeout: timeoutMs,
    // One retry budget, owned by EDITH so it can report backoff and never replay
    // a response after text/reasoning has reached the user.
    maxRetries: 0,
    logLevel: "off",
    fetch: globalThis.fetch,
  });
}

function apiError(error, mode) {
  if (!(error instanceof OpenAI.APIError)) return error;
  const hint = mode === "native" && [400, 422, 501].includes(error.status)
    ? " Check that the gateway forwards tools/tool_choice and tool-role messages. For gateways that hide provider tools, select /tools bridge."
    : "";
  const result = new Error(`API Error: ${error.message}${hint}`, { cause: error });
  result.status = error.status;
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

export function buildCompletionRequest(messages, mode, options = {}) {
  const request = { model: options.model ?? process.env.MODEL, messages, stream: true };
  if (options.tuning?.streamUsage) request.stream_options = { include_usage: true };
  if (mode === "native") {
    request.tools = providerToolDefinitions(options.tools ?? TOOL_DEFINITIONS);
    request.tool_choice = options.toolChoice ?? "auto";
  }
  return applyTuning(request, options.tuning);
}

export async function executeLlmCall(messages, onText = () => {}, signal, options = {}) {
  const onReasoning = typeof options.onReasoning === "function" ? options.onReasoning : () => {};
  const onUsage = typeof options.onUsage === "function" ? options.onUsage : () => {};
  const onRetry = typeof options.onRetry === "function" ? options.onRetry : () => {};
  const mode = normalizeToolMode(options.mode ?? process.env.TOOL_MODE ?? "bridge");
  const timeoutMs = options.timeoutMs ?? CHAT_TIMEOUT_MS;
  const kind = runtimeKind(process.env.MODEL_RUNTIME || 'api');
  const routed = Boolean(options.balancer) && Array.isArray(options.routes) && options.routes.length > 0;
  if (kind !== 'api' && !routed) {
    const deadline = streamDeadline(signal, timeoutMs);
    const touching = (sink) => (text) => { deadline.touch(); sink(text); };
    try {
      const result = await localReply(kind, messages, touching(onText), deadline.signal,
        { ...options, mode, onReasoning: touching(onReasoning) });
      const reply = finishReply({ role: 'assistant', content: result.text }, 'stop');
      if (result.usage) onUsage(result.usage);
      return { ...reply, usage: result.usage };
    } catch (error) {
      throw !deadline.signal.aborted && isUsageLimitError(error) ? usageLimitReached(error, null, options) : error;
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

  // Balanced requests move to the next provider on a failure, within the same
  // retry budget; only a provider already tried this request waits a backoff.
  const targets = requestTargets(options);
  const balanced = targets.length > 1;
  const clients = new Map();
  const clientFor = (target) => {
    if (!clients.has(target)) clients.set(target, createClient(target.apiUrl, target.apiKey, timeoutMs));
    return clients.get(target);
  };
  let targetIndex = 0;
  for (let attempt = 0; ; attempt++) {
    const target = targets[targetIndex % targets.length];
    const deadline = streamDeadline(signal, timeoutMs);
    const combinedSignal = deadline.signal;
    let retryReason, retryAfterMs = null;
    try {
      const { data: stream, response } = await clientFor(target).chat.completions.create(
        buildCompletionRequest(messages, mode, { ...options, model: target.model }),
        { signal: combinedSignal, headers: { Accept: "text/event-stream, application/json" } },
      ).withResponse();
      try {
        const contentType = response.headers.get("content-type") || "";
        const format = detectResponseFormat(contentType);
        // Some compatible gateways return JSON even when stream:true is sent.
        // withResponse exposes the same response without a second model request.
        const reply = format === "json"
          ? readJsonReply(await response.json(), textSink, reasoningSink, onUsage)
          : format === "sse"
            ? await readChatStream(touchEach(stream, deadline.touch), textSink, reasoningSink, onUsage)
            : null;
        combinedSignal.throwIfAborted();
        if (!reply) throw new Error(`Expected an SSE or JSON response, received ${contentType}.`);
        if (!routed) return reply;
        options.balancer.succeeded(target, options.affinity);
        return { ...reply, provider: target.name };
      } finally {
        stream.controller.abort();
        if (!response.bodyUsed) await response.body?.cancel();
      }
    } catch (error) {
      if (combinedSignal.aborted) throw combinedSignal.reason;
      // A usage limit will not clear soon: never retried on the same provider.
      const limited = !emitted && isUsageLimitError(error);
      if (limited) usageLimitReached(error, target, options);
      const retryable = !limited && (isRetryableStatus(error.status) || isRetryableNetworkError(error));
      const movable = balanced && (limited || isProviderSpecificStatus(error.status)) && targetIndex + 1 < targets.length;
      if ((!retryable && !movable) || emitted || attempt >= maxRetries) {
        throw limited ? Object.assign(apiError(error, mode), { usageLimit: true }) : apiError(error, mode);
      }
      retryReason = limited ? `Usage limit (HTTP ${error.status})` : error.status ? `HTTP ${error.status}` : "Connection error";
      retryAfterMs = parseRetryAfter(error.headers?.get("retry-after"));
      if (balanced) {
        options.balancer.failed(target, retryAfterMs);
        targetIndex++;
        retryReason += ` from ${target.name}; trying ${targets[targetIndex % targets.length].name}`;
      }
    } finally {
      deadline.dispose();
    }
    // A provider not yet tried this request is asked at once.
    const delay = balanced && targetIndex < targets.length ? 0 : retryDelay(attempt, retryAfterMs);
    onRetry({ attempt: attempt + 1, maxRetries, delay, reason: retryReason });
    await abortableDelay(delay, signal);
  }
}

// kind defaults to the configured runtime; explicit endpoint arguments
// (setup, provider tests) pass kind 'api' or the runtime being set up.
export async function fetchAvailableModels(signal, apiUrl = process.env.API_URL, apiKey = process.env.API_KEY, timeoutMs = 15000,
  kind = process.env.MODEL_RUNTIME || 'api') {
  kind = runtimeKind(kind);
  if (kind !== 'api') return localModels(kind, requestSignal(signal, timeoutMs));
  const combinedSignal = requestSignal(signal, timeoutMs);
  try {
    const client = createClient(apiUrl, apiKey, timeoutMs);
    const page = await client.models.list({ signal: combinedSignal });
    if (!Array.isArray(page.data) || page.data.some(entry => typeof entry?.id !== "string" || !entry.id.trim())) {
      throw new Error('Unexpected /models response: expected {"data":[{"id":"..."}]}. Use /model <model-id> to switch manually.');
    }
    return [...new Set(page.data.map(entry => entry.id))].sort();
  } catch (error) {
    const reason = combinedSignal.aborted ? combinedSignal.reason : error;
    if (reason.name === "TimeoutError" || error instanceof OpenAI.APIConnectionTimeoutError) {
      throw new Error("Model listing timed out. You can still use /model <model-id>.");
    }
    if (combinedSignal.aborted) throw reason;
    if ([404, 405, 501].includes(error.status)) {
      throw new Error(`Model listing is unavailable (HTTP ${error.status}). Use /model <model-id> to switch manually.`);
    }
    throw error;
  }
}

export function changeModel(modelId) {
  const model = normalizeConfigValue("MODEL", modelId.trim());
  if (!model || /[\s\x00-\x1f\x7f]/.test(model)) {
    throw new Error("Usage: /model <model-id> (no spaces or control characters).");
  }

  // Save only the model: re-saving API_KEY/API_URL would persist values that
  // came from the environment.
  saveConfig({ MODEL: model });

  process.env.MODEL = model;
  return model;
}
