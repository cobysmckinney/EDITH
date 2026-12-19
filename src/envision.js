// Foundry Ontology v2 Logic query. Only this pinned operation receives
// the token saved for this query. The caller owns the deadline, routing and retry budget.
import crypto from "node:crypto";
import { API_DIALECTS, ENVISION_MESSAGE_BYTES, ENVISION_TOKEN_LIMIT, ENVISION_TIMEOUT_SECONDS, isEnvisionModelName } from "./provider-presets.js";
import { classifyRequestFailure } from "./request-failure.js";

const BODY_BYTES = 512 * 1024;
const RESPONSE_BYTES = 1024 * 1024;
const REPLY_BYTES = 256 * 1024;
const MAX_MESSAGES = 128;
const FORMAT = "agent-smith-chat/1";

// Pin the entire address, including its version, without shipping the
// deployment URL or ontology identifier. A pasted URL never selects a new
// destination for a bearer token.
const QUERY_SHA256 = "b1ea68cbecfa1fee57e1aadb9562ff7e61ef91a82964bf0872a4fb2f408729c5";
export function isEnvisionAddress(url) {
  return typeof url === "string" && url.startsWith("https://") && url.includes("?") && crypto.hash("sha256", url) === QUERY_SHA256;
}

// The request format for an address (API_DIALECTS): Envision's pinned query
// takes only the Envision dialect, and no other address takes it.
export function apiDialect(apiUrl, dialect = "openai") {
  if (dialect === "envision") {
    if (!isEnvisionAddress(apiUrl)) throw new Error("Enter the complete approved Envision query URL, including its version.");
  } else if (!API_DIALECTS.includes(dialect) || isEnvisionAddress(apiUrl)) {
    throw new Error("Choose the correct API service for this address.");
  }
  return dialect;
}

export function envisionTimeout(seconds = ENVISION_TIMEOUT_SECONDS) {
  if (!/^\d{1,3}$/.test(String(seconds)) || Number(seconds) < 1 || Number(seconds) > 300) {
    throw new Error("Enter an Envision timeout from 1 to 300 seconds.");
  }
  return Number(seconds);
}

// A well-formed name. Which names a provider offers is its catalog's
// (src/providers.js); the query itself rejects one it does not serve.
export function envisionModel(model) {
  if (!isEnvisionModelName(model)) {
    throw new Error("Enter an Envision model name: up to 64 letters and digits, with single spaces, periods, hyphens, underscores or parentheses.");
  }
  return model;
}

export function checkEnvisionToken(token) {
  if (typeof token !== "string" || token.length > ENVISION_TOKEN_LIMIT || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
    throw new Error("Enter one Foundry token without spaces or the Bearer prefix (up to 32,768 characters).");
  }
}

function plainText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content) || !content.length) throw new Error("Envision requires plain text messages.");
  return Array.from(content, (part) => {
    if (part?.type !== "text" || typeof part.text !== "string") {
      throw new Error("Envision accepts text only. Remove images or switch to a provider that accepts them.");
    }
    return part.text;
  }).join("\n");
}

// Roles and text only: tool calls travel as text through Orion's bridge.
function textHistory(messages) {
  if (!Array.isArray(messages) || !messages.length) throw new Error("Envision takes at least one message.");
  return Array.from(messages, (message) => {
    const role = message?.role;
    if (!["system", "user", "assistant", "tool"].includes(role) || message.tool_calls || message.function_call) {
      throw new Error("Envision requires text messages and the text bridge for tools.");
    }
    return { role, content: plainText(message.content) };
  });
}

const userMessageOf = (history) => JSON.stringify({ format: FORMAT, messages: history });
const bodyOf = (userMessage, modelChoice) => JSON.stringify({ parameters: { userMessage, modelChoice } });

// What one message adds to userMessage (inner) and to the request body
// (outer), where userMessage is a JSON string with its quotes and
// backslashes escaped again. UTF-8 bytes; a comma joins it to the previous.
function sized(message) {
  const json = JSON.stringify(message);
  return { message, inner: Buffer.byteLength(json), outer: Buffer.byteLength(JSON.stringify(json)) - 2 };
}

function measure(entries, base) {
  const commas = Math.max(0, entries.length - 1);
  return entries.reduce((total, entry) => ({ inner: total.inner + entry.inner, outer: total.outer + entry.outer }),
    { inner: base.inner + commas, outer: base.outer + commas });
}

// Bytes over the limits (0 when the entries fit), or Infinity for too many messages.
function excessBytes(entries, base) {
  if (entries.length > MAX_MESSAGES) return Infinity;
  const { inner, outer } = measure(entries, base);
  return Math.max(0, inner - ENVISION_MESSAGE_BYTES, outer - BODY_BYTES);
}

const omittedNote = (count) => sized({ role: "system",
  content: `${count} earlier message${count === 1 ? " was" : "s were"} left out to fit Envision's 256 KiB request limit.` });

// The text with whole characters cut from its middle and a marker in their
// place, at least `bytes` UTF-8 bytes shorter once encoded.
function shortenText(content, bytes) {
  const characters = Array.from(content);
  const remove = Math.min(characters.length, bytes + 160);
  const head = Math.ceil((characters.length - remove) / 2);
  return characters.slice(0, head).join("") +
    `\n[… ${remove.toLocaleString("en-US")} characters left out to fit Envision's 256 KiB request limit …]\n` +
    characters.slice(head + remove).join("");
}

// Fits the conversation within the query's limits: 128 messages, a 256 KiB
// userMessage and a 512 KiB body. Orion's request budget
// (src/context-window.js) keeps requests well inside them, so this is the
// last step before sending. Leading system messages and the final message
// stay. The oldest messages between them go first, so the kept turns start
// with a user message, and a note says how many went. Only if that is not
// enough is the middle of the longest message cut, the final one last.
function fitHistory(history, modelChoice) {
  const base = { inner: Buffer.byteLength(userMessageOf([])), outer: Buffer.byteLength(bodyOf(userMessageOf([]), modelChoice)) };
  const entries = history.map(sized);
  if (!excessBytes(entries, base)) return { history, dropped: 0, shortened: 0 };
  const firstTurn = entries.findIndex((entry) => entry.message.role !== "system");
  const lead = firstTurn < 0 ? entries.length - 1 : firstTurn;
  const head = entries.slice(0, lead);
  const tail = entries.slice(lead);
  let dropped = 0;
  const kept = () => [...head, ...(dropped ? [omittedNote(dropped)] : []), ...tail];
  while (tail.length > 1 && excessBytes(kept(), base)) {
    do { tail.shift(); dropped++; } while (tail.length > 1 && tail[0].message.role !== "user");
  }
  let shortened = 0;
  // Too many leading system messages cannot be fixed by shortening.
  for (let excess = excessBytes(kept(), base); excess && excess !== Infinity && shortened < 8; excess = excessBytes(kept(), base)) {
    const final = tail.at(-1);
    const earlier = [...head, ...tail.slice(0, -1)].filter((entry) => entry.message.content.length > excess + 1024);
    const target = earlier.length ? earlier.reduce((best, entry) => (entry.inner > best.inner ? entry : best)) : final;
    if (target.message.content.length <= 1024) break;
    const list = head.includes(target) ? head : tail;
    list[list.indexOf(target)] = sized({ ...target.message, content: shortenText(target.message.content, excess) });
    shortened++;
  }
  if (excessBytes(kept(), base)) throw new Error("This request cannot be shortened to fit Envision's 256 KiB limit. Use /new to clear the active message history.");
  return { history: kept().map((entry) => entry.message), dropped, shortened };
}

// The request as sent: { body, dropped, shortened, requestChars }. dropped
// and shortened count the messages fitHistory left out or cut; requestChars
// is the text the model reads, for the usage estimate.
export function envisionRequest(messages, modelChoice) {
  envisionModel(modelChoice);
  const { history, dropped, shortened } = fitHistory(textHistory(messages), modelChoice);
  const userMessage = userMessageOf(history);
  const body = bodyOf(userMessage, modelChoice);
  // The measured sizes add up exactly; this guards the arithmetic.
  if (Buffer.byteLength(userMessage) > ENVISION_MESSAGE_BYTES || Buffer.byteLength(body) > BODY_BYTES) {
    throw new Error("Envision's encoded request exceeds its size limit. Shorten the conversation.");
  }
  const requestChars = history.reduce((total, { content }) => total + content.length + MESSAGE_OVERHEAD_CHARS, 0);
  return { body, dropped, shortened, requestChars };
}

export function envisionBody(messages, modelChoice) {
  return envisionRequest(messages, modelChoice).body;
}

// Envision reports no token usage. Orion estimates it from the text at
// about four characters a token and marks it estimated, so it never
// calibrates the request budget (src/usage.js).
const CHARS_PER_TOKEN = 4;
const MESSAGE_OVERHEAD_CHARS = 16;
export function estimatedUsage(requestChars, replyText) {
  return { prompt_tokens: Math.max(1, Math.ceil(requestChars / CHARS_PER_TOKEN)),
    completion_tokens: Math.max(1, Math.ceil(replyText.length / CHARS_PER_TOKEN)), estimated: true };
}

// Never retain a Foundry error body, status text or arbitrary headers. They
// can include credentials, query inputs and internal identifiers.
export function envisionHttpError(status, retryAfter) {
  const reason = {
    400: "The query rejected its parameters. Check the selected model and request size.",
    401: "The bearer token was rejected. Enter a valid Envision token.",
    403: "Access denied. Check the token and permission to run the query.",
    404: "The ontology, query or pinned version was not found. Check your access.",
    429: "Too many requests. Try again later.",
  }[status] ?? "The query did not return HTTP 200.";
  const error = new Error("Envision (HTTP " + status + "): " + reason);
  error.status = status;
  error.failureKind = classifyRequestFailure(error).kind;
  // Keep only canonical delay values, never arbitrary text from headers.
  if (retryAfter && /^\d{1,12}(?:\.\d{1,6})?$/.test(retryAfter)) {
    error.headers = new Headers({ "retry-after": retryAfter });
  } else if (retryAfter && Number.isFinite(Date.parse(retryAfter))) {
    error.headers = new Headers({ "retry-after": new Date(retryAfter).toUTCString() });
  }
  return error;
}

function invalidReply() {
  return Object.assign(new Error("Envision must return a JSON object with one nonempty value string of at most 256 KiB."), { failureKind: "other" });
}

async function replyText(response) {
  if (!response.body) throw invalidReply();
  let size = 0;
  // Bound memory even when a server splits the body into tiny chunks.
  const bytes = Buffer.alloc(RESPONSE_BYTES);
  for await (const chunk of response.body) {
    if (size + chunk.byteLength > RESPONSE_BYTES) throw Object.assign(new Error("Envision response exceeds 1 MiB."), { failureKind: "other" });
    bytes.set(chunk, size);
    size += chunk.byteLength;
  }
  let value;
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
    // JSON.parse alone collapses duplicate keys. Match one string pair,
    // including escaped characters, and let the parser check JSON syntax.
    if (!/^\s*\{\s*"(?:[^"\\]|\\.)*"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}\s*$/.test(json)) throw invalidReply();
    const parsed = JSON.parse(json);
    if (!Object.hasOwn(parsed, "value")) throw invalidReply();
    value = parsed.value;
  } catch { throw invalidReply(); }
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > REPLY_BYTES) throw invalidReply();
  return value;
}

const TRANSIENT = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"]);

export async function executeEnvision(target, messages, signal) {
  if (apiDialect(target.apiUrl, target.dialect) !== "envision") throw new Error("Choose the Envision service.");
  checkEnvisionToken(target.apiKey);
  const { body, dropped, shortened, requestChars } = envisionRequest(messages, target.model);
  signal.throwIfAborted();
  try {
    const response = await fetch(target.apiUrl, {
      method: "POST", redirect: "error", credentials: "omit", signal, body,
      headers: { Authorization: "Bearer " + target.apiKey, "Content-Type": "application/json" },
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      throw envisionHttpError(response.status, response.headers.get("retry-after"));
    }
    const text = await replyText(response);
    signal.throwIfAborted();
    return { response, text, dropped, shortened, usage: estimatedUsage(requestChars, text) };
  } catch (error) {
    signal.throwIfAborted();
    if (error.failureKind) throw error;
    const code = error.cause?.code ?? error.code;
    const transient = TRANSIENT.has(code) || (!code && !error.cause && error instanceof TypeError);
    throw Object.assign(new Error("Envision connection failed. Check the network and certificate. Redirects are blocked."), {
      failureKind: "connection_error", transient,
    });
  }
}
