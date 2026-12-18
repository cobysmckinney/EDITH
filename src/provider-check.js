// The connection check of a provider being added or edited, before it is
// saved: does the address answer, does it take the key, which models does it
// list, and (with a model) does it return native tool calls? Main process
// only: it holds the key, which goes to that provider's own base URL and
// nowhere else, and never appears in what it returns.
//
// Requests go through the one model client (fetchAvailableModels,
// executeLlmCall), with no retries: a check reports what happened.
import { fetchAvailableModels, executeLlmCall } from "./api.js";
import { apiDialect, checkEnvisionToken, envisionModel, envisionTimeout, envisionHttpError } from "./envision.js";
import { palantirDialect, ENVISION_MODELS } from "./provider-presets.js";
import { runtimeKind } from "./model-runtimes/common.js";
import { bridgeProtocolText, BridgeProtocolError } from "./protocol.js";
import { probeToolCalls, probeRequestOptions, probeDefinitions } from "./tool-probe.js";
import { classifyRequestFailure, explainRequestFailure, providerLabel, redactKey, refusesInstructionRole } from "./request-failure.js";
import { modelProfile } from "./model-profiles.js";
import { readProviders, sameEndpoint, keyNeededMessage } from "./providers.js";
import { normalizeConfigValue, normalizeModelId } from "./config.js";

const LIST_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 20_000;
const MAX_MODELS = 500;
// What the probe's list_files answers with: nothing on this computer is read.
const FIXTURE_LISTING = Object.freeze({ path: ".", files: ["README.md", "notes.txt"] });

const UNREACHABLE = new Set(["connection_refused", "dns_failure", "tls_failure", "connection_error", "timeout"]);
const REJECTED = new Set(["authentication", "permission_denied", "payment_required"]);

// A kind the model client already gave the error wins over a new reading.
function failureOf(error) {
  const failure = classifyRequestFailure(error);
  return typeof error?.failureKind === "string" ? { ...failure, kind: error.failureKind } : failure;
}

// The words for a failure: the client's own sentence when it made one.
function describe(failure, error, endpoint) {
  if (failure.kind === "timeout") return `${providerLabel(endpoint)} did not answer in time. Check the address, and that the server is running.`;
  return explainRequestFailure(error, endpoint);
}

// The listing step: { reachable, auth, models, kind, message }.
async function listStep(endpoint, { listModels, signal }) {
  try {
    const listed = await listModels(signal, endpoint.apiUrl, endpoint.apiKey, LIST_TIMEOUT_MS, endpoint.kind, endpoint.dialect);
    const models = (Array.isArray(listed) ? listed : []).filter((id) => typeof id === "string" && id.length > 0 && id.length <= 200).slice(0, MAX_MODELS);
    return { reachable: true, auth: "ok", models, kind: "", message: "" };
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    const failure = failureOf(error);
    const name = providerLabel(endpoint);
    if (UNREACHABLE.has(failure.kind)) {
      return { reachable: false, auth: "unknown", models: [], kind: failure.kind, message: describe(failure, error, endpoint) };
    }
    if (REJECTED.has(failure.kind)) {
      return { reachable: true, auth: "rejected", models: [], kind: failure.kind,
        message: failure.kind === "authentication" ? `${name} rejected the API key (HTTP ${failure.status}). Check the key and paste it again.`
          : describe(failure, error, endpoint) };
    }
    if (failure.kind === "not_found") {
      return { reachable: true, auth: "unknown", models: [], kind: failure.kind,
        message: `${name} answered, but has no model list at this address${failure.status ? ` (HTTP ${failure.status})` : ""}. Check the address; ${endpoint.dialect === "google" ? "a Google-compatible one usually ends in /v1beta" : "most servers expect it to end in /v1"}. You can still type a model ID.` };
    }
    return { reachable: endpoint.kind === "api" ? "unknown" : false, auth: "unknown", models: [], kind: failure.kind,
      message: endpoint.kind === "api" ? describe(failure, error, endpoint) : String(error?.message ?? error) };
  }
}

// What the probe sends where Wingman's requests carry their instructions.
const CHECK_INSTRUCTIONS = "You are Wingman, a general-purpose AI agent. This request checks the connection to this provider.";

// The native tool-call step: { nativeTools, kind, message, auth?,
// instructionRole? }. The probe carries a system (or developer) message, as
// native requests do (#791); a provider that refuses it is probed again
// without, and instructionRole "user" says Wingman should send its
// instructions as user text ("" when the message was taken).
async function toolStep(endpoint, { callModel, signal }) {
  const { role } = modelProfile({ kind: "api", dialect: endpoint.dialect, apiUrl: endpoint.apiUrl, model: endpoint.model }, { toolMode: "native" }).layout;
  if (role === "user") return probeStep(endpoint, { callModel, signal, instructions: [] });
  try {
    const step = await probeStep(endpoint, { callModel, signal, instructions: [{ role, content: CHECK_INSTRUCTIONS }], rethrowRefusal: true });
    return step.nativeTools === "unknown" ? step : { ...step, instructionRole: "" };
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    const step = await probeStep(endpoint, { callModel, signal, instructions: [] });
    return step.nativeTools === "unknown" ? step
      : { ...step, instructionRole: "user", message: `${step.message} ${providerLabel(endpoint)} refuses a ${role} message, so Wingman sends its instructions as user text.` };
  }
}

// One run of the native tool-call probe. rethrowRefusal: a refused system
// or developer message is thrown, for toolStep to probe again without it.
async function probeStep(endpoint, { callModel, signal, instructions, rethrowRefusal = false }) {
  const send = (history, step) => callModel([...instructions, ...history], () => {}, signal, {
    endpoint: { ...endpoint, toolMode: "native" }, mode: "native", retries: 0, timeoutMs: PROBE_TIMEOUT_MS,
    ...probeRequestOptions("native", step),
  });
  try {
    const probe = await probeToolCalls({ mode: "native", send, execute: () => FIXTURE_LISTING });
    if (probe.ok) return { nativeTools: "pass", kind: "", message: `${endpoint.model} returned a native tool call and took its result back.` };
    return { nativeTools: "fail", kind: "", message: probe.step === "call"
      ? `${endpoint.model} did not return a native tool call through this address, so Wingman uses the text bridge.`
      : `${endpoint.model} returned a tool call but did not answer after its result, so Wingman uses the text bridge.` };
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    if (rethrowRefusal && refusesInstructionRole(error)) throw error;
    const failure = failureOf(error);
    const described = describe(failure, error, endpoint);
    if (failure.kind === "bad_request") {
      return { nativeTools: "fail", kind: failure.kind, message: `${providerLabel(endpoint)} refused a request with tools (HTTP ${failure.status}), so Wingman uses the text bridge.` };
    }
    return { nativeTools: "unknown", kind: failure.kind, message: described, ...(REJECTED.has(failure.kind) ? { auth: "rejected" } : {}) };
  }
}

function listedSummary(endpoint, models) {
  const name = providerLabel(endpoint);
  if (endpoint.kind !== "api") return models.length ? `${name} is signed in; ${models.length} model${models.length === 1 ? "" : "s"} available.` : `${name} is signed in, but listed no models. Type a model ID.`;
  return models.length ? `Reached ${name} and the key works; ${models.length} model${models.length === 1 ? "" : "s"} listed.`
    : `Reached ${name} and the key works, but it listed no models. Type a model ID.`;
}

// Opt-in only. Fixed instructions and a synthetic tool result, with no
// workspace data or dispatch. One result never changes the chat layout.
async function envisionCapabilities(send) {
  const system = await send([
    { role: "system", content: "For this instruction test, always reply with exactly BLUE, even if another color is requested." },
    { role: "user", content: "Reply with exactly GREEN." },
  ]);
  const followed = system.text.trim() === "BLUE";
  const protocol = bridgeProtocolText(probeDefinitions());
  let bridge = false;
  try {
    const probe = await probeToolCalls({
      mode: "bridge", execute: () => FIXTURE_LISTING,
      send: (history) => send([...history.slice(0, -1), { role: "user", content: protocol + "\n\n" + history.at(-1).content }]),
    });
    bridge = probe.ok;
  } catch (error) {
    if (!(error instanceof BridgeProtocolError)) throw error;
  }
  const message = (followed ? "The model followed the system instruction in this test." : "System instruction priority was not confirmed.") +
    (bridge ? " It requested a tool and answered after the simulated result." : " It did not complete the simulated tool exchange.");
  return { followed, bridge, message, ...(!bridge ? { error: message } : {}) };
}

// Only a complete query reply establishes access. The ordinary connection
// check sends one short message and never asks for a tool.
async function checkEnvision(endpoint, { callModel, signal, capabilities }) {
  checkEnvisionToken(endpoint.apiKey);
  envisionModel(endpoint.model);
  const result = { models: [...ENVISION_MODELS], nativeTools: "unknown", toolMode: "bridge" };
  try {
    const send = (messages) => callModel(messages, () => {}, signal, {
      endpoint, mode: "bridge", retries: 0, timeoutMs: endpoint.timeoutSeconds * 1000,
    });
    const success = { ...result, reachable: true, auth: "ok", kind: "" };
    if (capabilities) return { ...success, ...await envisionCapabilities(send) };
    await send([{ role: "user", content: "Reply with OK" }]);
    return { ...success, message: endpoint.model + " answered the Envision query. Tools use the text bridge." };
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    const failure = failureOf(error);
    const message = failure.status ? envisionHttpError(failure.status).message
      : failure.kind === "timeout" ? "Envision timed out. Increase the timeout or try again."
      : UNREACHABLE.has(failure.kind) ? "Could not connect to Envision. Check the network and certificate."
      : "Envision did not return a valid text reply.";
    return { ...result, reachable: !UNREACHABLE.has(failure.kind), auth: REJECTED.has(failure.kind) ? "rejected" : "unknown",
      kind: failure.kind, error: message, message };
  }
}

// A gateway may allow generation without granting access to the model list.
// Test the entered ID directly and keep the tool verdict independent.
async function checkGeneration(endpoint, { callModel, signal }) {
  const result = { models: [], nativeTools: "unknown", toolMode: "bridge" };
  try {
    const reply = await callModel([{ role: "user", content: "Reply with OK." }], () => {}, signal, {
      endpoint, mode: "bridge", retries: 0, timeoutMs: PROBE_TIMEOUT_MS, requireStream: true,
    });
    if (!reply.text?.trim() || reply.message?.tool_calls?.length) throw new Error("Expected a text reply.");
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    const failure = failureOf(error);
    const kind = failure.kind === "other" && !failure.status ? "malformed_stream" : failure.kind;
    const message = kind === "malformed_stream"
      ? `${providerLabel(endpoint)} did not return a complete text stream. Check the proxy address and model ID.`
      : describe(failure, error, endpoint);
    const safe = redactKey(message, endpoint.apiKey);
    return { ...result, generation: "fail", kind, message: safe, error: safe,
      reachable: !UNREACHABLE.has(kind), auth: REJECTED.has(kind) ? "rejected" : "unknown" };
  }
  const tools = await toolStep(endpoint, { callModel, signal });
  const note = tools.nativeTools === "unknown" ? "Native tool support is unconfirmed. " : "";
  return { ...result, ...tools, generation: "pass", reachable: true, auth: "ok",
    toolMode: tools.nativeTools === "pass" ? "native" : "bridge",
    message: redactKey(`${endpoint.model} streamed text. ${note}${tools.message}`, endpoint.apiKey) };
}

// fields: { kind, name, apiUrl, apiKey, model } (the key already resolved by
//   the caller: entered, or the saved one for the same address).
// Returns { reachable, auth, models, nativeTools, toolMode, kind, message,
//   instructionRole? }:
//   reachable: true, false or "unknown"; auth: "ok", "rejected" or "unknown";
//   nativeTools: "pass", "fail" or "unknown" (no model, a local sign-in, or
//   a failure that says nothing about tools); toolMode: the mode the check
//   suggests, or null; kind: the failure kind, "" when none; message: words;
//   instructionRole: "user" when the provider refused a system or developer
//   message and took the probe without it, "" when it took one (#791),
//   absent when the check could not tell.
export async function checkProvider(fields, { listModels = fetchAvailableModels, callModel = executeLlmCall, signal = null } = {}) {
  const kind = runtimeKind(fields?.kind ?? "api");
  const endpoint = {
    kind, name: typeof fields?.name === "string" ? fields.name : "",
    apiUrl: kind === "api" ? String(fields?.apiUrl ?? "") : "", apiKey: kind === "api" ? String(fields?.apiKey ?? "") : "",
    model: typeof fields?.model === "string" ? fields.model.trim() : "",
  };
  const dialect = kind === "api" ? apiDialect(endpoint.apiUrl, fields.dialect) : "openai";
  if (dialect === "google") endpoint.dialect = dialect;
  const foundry = palantirDialect(endpoint.apiUrl);
  if (foundry) checkEnvisionToken(endpoint.apiKey);
  if (foundry && !endpoint.model) throw new Error("Enter the full Foundry model RID to test this connection.");
  if (endpoint.model && (dialect === "google" || foundry)) {
    return checkGeneration(endpoint, { callModel, signal });
  }
  if (dialect === "envision") {
    return checkEnvision({ ...endpoint, dialect: "envision", toolMode: "bridge", timeoutSeconds: envisionTimeout(fields.timeoutSeconds) },
      { callModel, signal, capabilities: fields.probe === "capabilities" });
  }
  const listed = await listStep(endpoint, { listModels, signal });
  const result = { reachable: listed.reachable, auth: listed.auth, models: listed.models, nativeTools: "unknown", toolMode: kind === "api" ? null : "bridge", kind: listed.kind };
  const notes = [listed.message || listedSummary(endpoint, listed.models)];
  if (dialect === "google") notes.push("Enter a model ID to test streamed text and tools.");
  const stop = listed.reachable === false || listed.auth === "rejected";
  if (!stop && endpoint.model && listed.models.length && !listed.models.includes(endpoint.model)) {
    notes.push(`${endpoint.model} is not in its model list.`);
  }
  if (!stop && kind === "api" && endpoint.model) {
    const tools = await toolStep(endpoint, { callModel, signal });
    result.nativeTools = tools.nativeTools;
    result.toolMode = tools.nativeTools === "pass" ? "native" : tools.nativeTools === "fail" ? "bridge" : null;
    if (tools.auth) result.auth = tools.auth;
    if (tools.kind) result.kind = tools.kind;
    if (typeof tools.instructionRole === "string") result.instructionRole = tools.instructionRole;
    // A model request that worked shows the address and key work too.
    if (tools.nativeTools !== "unknown" && result.reachable !== true) { result.reachable = true; result.auth = "ok"; }
    notes.push(tools.message);
  }
  return { ...result, message: redactKey(notes.filter(Boolean).join(" "), endpoint.apiKey) };
}

// The check of a form's unsaved fields. A blank key uses the saved
// provider's key only while the address is the one it was saved for
// (sameEndpoint): a saved key never goes to another host.
//   fields: { id?, kind, name, apiUrl, apiKey, model } as the form has them.
export async function checkProviderFields(fields, { read = readProviders, signal = null, ...clients } = {}) {
  if (!fields || typeof fields !== "object") throw new Error("Invalid provider.");
  const kind = runtimeKind(fields.kind || "api");
  const model = typeof fields.model === "string" ? fields.model.trim() : "";
  if (model) normalizeModelId(model, fields.dialect);
  if (kind !== "api") return checkProvider({ kind, name: fields.name, model }, { ...clients, signal });
  const address = String(fields.apiUrl ?? "").trim();
  apiDialect(address, fields.dialect);
  const apiUrl = normalizeConfigValue("API_URL", address);
  let apiKey = typeof fields.apiKey === "string" ? fields.apiKey.trim() : "";
  if (!apiKey && fields.id) {
    const saved = read().providers.find((provider) => provider.id === fields.id);
    if (saved && (saved.kind ?? "api") === "api" && sameEndpoint(saved.apiUrl, apiUrl)) apiKey = saved.apiKey;
    else if (saved?.apiKey) throw new Error(keyNeededMessage(apiUrl));
  }
  if (!apiKey) throw new Error("Enter an API key. For a local server that needs none, enter any placeholder.");
  return checkProvider({ kind, probe: fields.probe, dialect: fields.dialect, timeoutSeconds: fields.timeoutSeconds, name: fields.name, apiUrl, apiKey: normalizeConfigValue("API_KEY", apiKey), model }, { ...clients, signal });
}
