// Foundry Ontology v2 Logic query. Only this pinned operation can receive
// an Envision token. The caller owns the deadline, routing and retry budget.
import crypto from "node:crypto";
import { ENVISION_MODELS, ENVISION_TOKEN_LIMIT, ENVISION_TIMEOUT_SECONDS } from "./provider-presets.js";
import { classifyRequestFailure } from "./request-failure.js";

const TEXT_BYTES = 256 * 1024;
const BODY_BYTES = 512 * 1024;
const RESPONSE_BYTES = 1024 * 1024;

// Pin the entire address, including its version, without shipping the
// deployment URL or ontology identifier. A pasted URL never selects a new
// destination for a bearer token.
const QUERY_SHA256 = "b1ea68cbecfa1fee57e1aadb9562ff7e61ef91a82964bf0872a4fb2f408729c5";
export function isEnvisionAddress(url) {
  return typeof url === "string" && url.startsWith("https://") && url.includes("?") && crypto.hash("sha256", url) === QUERY_SHA256;
}

export function apiDialect(apiUrl, dialect = "openai") {
  if (dialect === "envision") {
    if (!isEnvisionAddress(apiUrl)) throw new Error("Enter the complete approved Envision query URL, including its version.");
  } else if (dialect !== "openai" || isEnvisionAddress(apiUrl)) {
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

export function envisionModel(model) {
  if (!ENVISION_MODELS.includes(model)) throw new Error("Choose GPT-5.6 Sol or Gemini 4 Argon for Envision.");
  return model;
}

export function checkEnvisionToken(token) {
  if (typeof token !== "string" || token.length > ENVISION_TOKEN_LIMIT || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
    throw new Error("Enter one Envision token without spaces or the Bearer prefix (up to 32,768 characters).");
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

export function envisionBody(messages, modelChoice) {
  envisionModel(modelChoice);
  if (!Array.isArray(messages) || !messages.length || messages.length > 128) {
    throw new Error("Envision takes 1 to 128 messages. Shorten the conversation.");
  }
  let bytes = 0;
  const history = Array.from(messages, (message) => {
    const role = message?.role;
    if (!["system", "user", "assistant", "tool"].includes(role) || message.tool_calls || message.function_call) {
      throw new Error("Envision requires text messages and the text bridge for tools.");
    }
    const content = plainText(message.content);
    bytes += Buffer.byteLength(content);
    if (bytes > TEXT_BYTES) throw new Error("Envision message text exceeds 256 KiB. Shorten the conversation.");
    return { role, content };
  });
  const userMessage = JSON.stringify({ format: "agent-smith-chat/1", messages: history });
  const body = JSON.stringify({ parameters: { userMessage, modelChoice } });
  if (Buffer.byteLength(body) > BODY_BYTES) throw new Error("Envision's encoded request exceeds 512 KiB. Shorten the conversation.");
  return body;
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
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > TEXT_BYTES) throw invalidReply();
  return value;
}

const TRANSIENT = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"]);

export async function executeEnvision(target, messages, signal) {
  if (apiDialect(target.apiUrl, target.dialect) !== "envision") throw new Error("Choose the Envision service.");
  checkEnvisionToken(target.apiKey);
  const body = envisionBody(messages, target.model);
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
    return { response, text };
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
