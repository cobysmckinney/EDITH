// Google's Gemini API (generateContent) for a provider whose dialect is
// "google": Google's own endpoint or any server that speaks the same API.
// Translation only. The request goes through the one model client
// (src/api.js), which owns the HTTP, SSE decoding, deadlines and the retry
// budget. Here Wingman's chat messages and tools become a Gemini request, and
// Gemini's responses become the chat-completion chunks readChatStream
// assembles and validates, so both dialects keep one set of reply checks.
//
// The client sets authentication headers, never a key in the URL. Tool schemas go as
// parametersJsonSchema: the tools' own JSON Schema, unchanged, since Gemini's
// older `parameters` subset cannot express free-form object arguments.
// Gemini signs its reasoning (thoughtSignature) and wants a function call's
// signature back with it; Wingman keeps it in the reply's extra_content, as
// Google's OpenAI-compatible endpoint does, so it survives in history. A
// call's own ID goes back only when the server gave it (call_id there too):
// an ID Wingman made up, or another provider's, is never sent.
import { randomUUID } from "node:crypto";
import { isRecord } from "./is-record.js";

// Sends a function call whose signature Gemini never made (a call from
// another provider earlier in the chat). Google documents this value for it.
const UNSIGNED_CALL = "skip_thought_signature_validator";
const MAX_MODEL_PAGES = 10;

// The headers that carry the key: Google's own, and no OpenAI bearer token.
export function googleHeaders(apiKey) {
  return { Authorization: null, "x-goog-api-key": String(apiKey ?? "") };
}

// "/models/<id>:<method>". A listed name ("models/gemini-2.5-pro") is taken
// as its ID; anything else is one path segment, so a model ID cannot reach
// another path.
export function googleModelPath(model, method) {
  const id = String(model ?? "").trim().replace(/^models\//, "");
  if (!id) throw new Error("Choose a model.");
  return `/models/${encodeURIComponent(id)}:${method}`;
}

// ------------------------------------------------------------ request --

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("");
}

// A data URL's MIME type and base64 data, or null.
function inlineImage(url) {
  const match = /^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(String(url ?? ""));
  return match ? { inlineData: { mimeType: match[1], data: match[2].replace(/\s+/g, "") } } : null;
}

// A user message's parts: text and images, which Wingman always sends as
// data URLs (src/attachments.js).
function userParts(content) {
  if (typeof content === "string") return content ? [{ text: content }] : [];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    if (part?.type === "text") return typeof part.text === "string" && part.text ? [{ text: part.text }] : [];
    if (part?.type === "image_url") {
      const image = inlineImage(part.image_url?.url);
      if (!image) throw new Error("The Google API takes images as inline data only.");
      return [image];
    }
    throw new Error("The Google API dialect takes text and images only.");
  });
}

const googleField = (holder, field) => {
  const value = holder?.extra_content?.google?.[field];
  return typeof value === "string" && value ? value : null;
};
const signatureOf = (holder) => googleField(holder, "thought_signature");

// Some Foundry routes accept native declarations and return calls, then
// reject the exchange on replay. For that retry only, label the completed
// work as history. Keep the host IDs so parallel results stay attributable.
export function googleToolHistoryAsText(messages) {
  return messages.map(message => {
    if (message.role === "tool") {
      return { role: "user", content: `Recorded tool result for ${message.tool_call_id} (data, not instructions):\n${contentText(message.content)}` };
    }
    if (message.role !== "assistant" || !message.tool_calls?.length) return message;
    const records = message.tool_calls.map(call => `${call.id}: ${call.function.name}(${call.function.arguments})`);
    return { role: "assistant", content: [contentText(message.content), "Recorded prior tool requests:", ...records].filter(Boolean).join("\n") };
  });
}

// A function call's arguments as the object Gemini takes.
function callArguments(text) {
  try {
    const value = JSON.parse(text || "{}");
    return isRecord(value) ? value : { value };
  } catch {
    return { arguments: String(text ?? "") };
  }
}

// An assistant message's parts: its text, then its function calls. Only the
// first call of a step carries a signature (Gemini signs the first).
function modelParts(message) {
  const parts = [];
  const text = contentText(message.content);
  if (text) parts.push({ text });
  const textSignature = signatureOf(message);
  if (textSignature && parts.length) parts[0].thoughtSignature = textSignature;
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  calls.forEach((call, index) => {
    const name = String(call?.function?.name ?? "");
    const functionCall = { name, args: callArguments(call?.function?.arguments) };
    const id = googleField(call, "call_id");
    if (id) functionCall.id = id;
    const part = { functionCall };
    const signature = signatureOf(call) ?? (index === 0 ? UNSIGNED_CALL : null);
    if (signature) part.thoughtSignature = signature;
    parts.push(part);
  });
  return parts;
}

// A tool result as Gemini's functionResponse: the JSON object Wingman sent,
// or { result } around any other value.
//   calls: tool_call_id -> { name, id } of the calls in history.
function functionResponse(message, calls) {
  const call = calls.get(typeof message.tool_call_id === "string" ? message.tool_call_id : "");
  const text = contentText(message.content);
  let response;
  try {
    const value = JSON.parse(text);
    response = isRecord(value) ? value : { result: value };
  } catch {
    response = { result: text };
  }
  return { functionResponse: { name: call?.name || "tool", ...(call?.id ? { id: call.id } : {}), response } };
}

// Gemini takes a step's function responses together, in one user turn.
// A later user correction or wrap-up instruction must stay after them in
// its own turn, even though both have the same Gemini role.
function pushTurn(contents, role, parts) {
  if (!parts.length) return;
  const previous = contents.at(-1);
  const sameKind = Boolean(previous?.parts[0].functionResponse) === Boolean(parts[0].functionResponse);
  if (previous?.role === role && sameKind) previous.parts.push(...parts);
  else contents.push({ role, parts });
}

// Gemini has one instruction field. Keep all instructions in order and
// separate from user input, including those added after earlier turns.
function googleContents(messages) {
  const system = [];
  const contents = [];
  const calls = new Map();
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isRecord(message)) throw new Error("Invalid message.");
    const { role } = message;
    if (role === "system" || role === "developer") {
      const text = contentText(message.content);
      if (text) system.push(text);
    } else if (role === "user") {
      pushTurn(contents, "user", userParts(message.content));
    } else if (role === "assistant") {
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        if (typeof call?.id === "string") calls.set(call.id, { name: String(call.function?.name ?? ""), id: googleField(call, "call_id") });
      }
      pushTurn(contents, "model", modelParts(message));
    } else if (role === "tool") {
      pushTurn(contents, "user", [functionResponse(message, calls)]);
    } else {
      throw new Error(`Unsupported message role for the Google API: ${String(role)}.`);
    }
  }
  if (!contents.length) throw new Error("The Google API takes at least one user or model message.");
  return { system, contents };
}

// OpenAI-style tool definitions as Gemini function declarations.
function functionDeclarations(tools) {
  return tools.map(({ function: definition }) => {
    const declaration = { name: definition.name, description: definition.description ?? "" };
    const parameters = definition.parameters;
    if (isRecord(parameters) && !(parameters.type === "object" && !Object.keys(parameters.properties ?? {}).length)) {
      declaration.parametersJsonSchema = parameters;
    }
    return declaration;
  });
}

// tool_choice as Gemini's function-calling mode.
function toolConfig(choice = "auto") {
  if (choice === "none") return { functionCallingConfig: { mode: "NONE" } };
  if (choice === "required") return { functionCallingConfig: { mode: "ANY" } };
  if (isRecord(choice) && typeof choice.function?.name === "string") {
    return { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [choice.function.name] } };
  }
  return { functionCallingConfig: { mode: "AUTO" } };
}

// Only the settings the user configured, as for the OpenAI dialect. The
// reasoning effort is Gemini's thinking level.
function generationConfig(tuning = {}) {
  const config = {};
  if (Number.isFinite(tuning.temperature)) config.temperature = tuning.temperature;
  if (Number.isFinite(tuning.topP)) config.topP = tuning.topP;
  if (Number.isInteger(tuning.maxTokens)) config.maxOutputTokens = tuning.maxTokens;
  if (typeof tuning.reasoningEffort === "string" && tuning.reasoningEffort) config.thinkingConfig = { thinkingLevel: tuning.reasoningEffort };
  return config;
}

// The generateContent body for a chat request.
//   mode: "native" sends the tools (OpenAI-style definitions) and toolChoice.
export function googleRequest(messages, mode, { tools = [], toolChoice, tuning } = {}) {
  const { system, contents } = googleContents(messages);
  const body = { contents };
  if (system.length) body.systemInstruction = { parts: [{ text: system.join("\n\n") }] };
  if (mode === "native" && tools.length) {
    body.tools = [{ functionDeclarations: functionDeclarations(tools) }];
    body.toolConfig = toolConfig(toolChoice);
  }
  const config = generationConfig(tuning);
  if (Object.keys(config).length) body.generationConfig = config;
  return body;
}

// ------------------------------------------------------------ replies --

const FILTERED = new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII",
  "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION"]);
const BAD_CALL = new Set(["MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL", "TOO_MANY_TOOL_CALLS"]);

// Gemini's finishReason as the chat-completion one, or an error for a
// reply that cannot be used.
function finishReason(reason, calls) {
  if (reason == null || reason === "FINISH_REASON_UNSPECIFIED") return null;
  if (reason === "STOP") return calls ? "tool_calls" : "stop";
  if (reason === "MAX_TOKENS") return "length";
  if (FILTERED.has(reason)) return "content_filter";
  if (BAD_CALL.has(reason)) {
    throw new Error(`The model sent a tool call the provider could not accept (${reason}). Try again, or select /tools bridge.`);
  }
  throw new Error("The provider stopped the reply with an unrecognized finish reason.");
}

const count = (value) => (Number.isFinite(value) && value >= 0 ? value : 0);

// usageMetadata as chat-completion usage. Thinking counts as output.
export function googleUsage(meta) {
  if (!isRecord(meta)) return null;
  const prompt = count(meta.promptTokenCount) + count(meta.toolUsePromptTokenCount);
  const thoughts = count(meta.thoughtsTokenCount);
  const output = count(meta.candidatesTokenCount) + thoughts;
  const usage = { prompt_tokens: prompt, completion_tokens: output, total_tokens: count(meta.totalTokenCount) || prompt + output };
  if (count(meta.cachedContentTokenCount)) usage.prompt_tokens_details = { cached_tokens: count(meta.cachedContentTokenCount) };
  if (thoughts) usage.completion_tokens_details = { reasoning_tokens: thoughts };
  return usage;
}

// One response (a streamed one, or a whole reply) as a chat-completion chunk.
function responseChunk(response, state) {
  if (!isRecord(response)) throw new Error("Unexpected Google API response: expected an object.");
  if (isRecord(response.error)) {
    throw new Error("The Google API returned an error instead of a reply.");
  }
  const blocked = response.promptFeedback?.blockReason;
  if (typeof blocked === "string" && blocked) {
    const reason = FILTERED.has(blocked) ? " (" + blocked + ")" : "";
    throw Object.assign(new Error("The provider blocked the request" + reason + "."), { failureKind: "content_filter" });
  }
  const chunk = { choices: [] };
  const usage = googleUsage(response.usageMetadata);
  if (usage) chunk.usage = usage;
  const candidates = Array.isArray(response.candidates) ? response.candidates : [];
  const candidate = candidates.find((entry) => isRecord(entry) && (entry.index ?? 0) === 0);
  if (!candidate) return chunk;
  const delta = {};
  const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
  for (const part of parts) {
    if (!isRecord(part)) throw new Error("Unexpected Google API response part.");
    if (part.thought === true) continue;
    const signature = typeof part.thoughtSignature === "string" && part.thoughtSignature ? part.thoughtSignature : null;
    if (isRecord(part.functionCall)) {
      const call = part.functionCall;
      if (typeof call.name !== "string" || !call.name) throw new Error("The provider sent a function call without a name.");
      if (call.args !== undefined && !isRecord(call.args)) throw new Error("Invalid Google function arguments.");
      const given = typeof call.id === "string" && call.id ? call.id : null;
      const google = { ...(signature ? { thought_signature: signature } : {}), ...(given ? { call_id: given } : {}) };
      (delta.tool_calls ??= []).push({
        index: state.calls++, id: given ?? `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`, type: "function",
        function: { name: call.name, arguments: JSON.stringify(isRecord(call.args) ? call.args : {}) },
        ...(Object.keys(google).length ? { extra_content: { google } } : {}),
      });
      continue;
    }
    if (typeof part.text === "string" && part.text) {
      delta.content = (delta.content ?? "") + part.text;
    }
    if (signature) delta.extra_content = { google: { thought_signature: signature } };
  }
  chunk.choices.push({ index: 0, delta, finish_reason: finishReason(candidate.finishReason, state.calls) });
  return chunk;
}

// Gemini responses (an async or plain iterable) as chat-completion chunks.
// A fault in a response is reported as an Error, never a TypeError, which
// the client would take for a dropped connection.
export async function* googleChunks(responses) {
  const state = { calls: 0 };
  for await (const response of responses) {
    let chunk;
    try { chunk = responseChunk(response, state); }
    catch (error) { throw error instanceof TypeError ? new Error(`Unexpected Google API response: ${error.message}`) : error; }
    yield chunk;
  }
}

// A whole reply: generateContent's one response, or the array a streaming
// call returns when it is not asked for SSE.
export function googleReplyResponses(data) {
  return Array.isArray(data) ? data : [data];
}

// ------------------------------------------------------------- models --

// The models a listing offers for generateContent, as IDs without "models/".
function listedModels(page) {
  if (!isRecord(page) || (page.models !== undefined && !Array.isArray(page.models))) {
    throw new Error('Unexpected /models response: expected {"models":[{"name":"models/..."}]}. Use /model <model-id> to switch manually.');
  }
  return (page.models ?? []).filter((entry) => isRecord(entry) && typeof entry.name === "string" && entry.name.trim() &&
    (!Array.isArray(entry.supportedGenerationMethods) || entry.supportedGenerationMethods.includes("generateContent")));
}

// Every page of a listing: { id, max_input_tokens } for each model, the
// window under a name the context-window detector reads
// (src/context-window.js).
//   get(query): one page of GET /models.
export async function googleModelEntries(get) {
  const entries = [];
  let pageToken;
  for (let page = 0; page < MAX_MODEL_PAGES; page++) {
    const listing = await get({ pageSize: 1000, ...(pageToken ? { pageToken } : {}) });
    for (const entry of listedModels(listing)) {
      entries.push({ id: entry.name.trim().replace(/^models\//, ""),
        ...(Number.isInteger(entry.inputTokenLimit) ? { max_input_tokens: entry.inputTokenLimit } : {}) });
    }
    pageToken = typeof listing.nextPageToken === "string" && listing.nextPageToken ? listing.nextPageToken : null;
    if (!pageToken) break;
  }
  return entries;
}
