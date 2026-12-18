// Providers that speak Google's Gemini API. No provider traffic or personal
// settings: a fake Gemini server at the fetch boundary, behind the real SDK
// client, request path, connection check and provider store.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { presetModel, palantirAddress, GOOGLE_API_URL, OTHER_GOOGLE_PRESET, findPreset, presetForProvider, presetForUrl } from "../src/provider-presets.js";
import { checkFields, saveFields, checkPassed, missingForCheck } from "../src/desktop/renderer/first-run-view.js";

const home = mkdtempSync(join(tmpdir(), "wingman-google-"));
const env = { ...process.env };
process.env.HOME = process.env.USERPROFILE = home;
process.env.WINGMAN_HOME = join(home, "data");
for (const key of ["MODEL_RUNTIME", "API_DIALECT", "API_KEY", "API_URL", "MODEL", "TOOL_MODE"]) delete process.env[key];
const { executeLlmCall, fetchAvailableModels, fetchModelListing, buildGoogleRequest } = await import("../src/api.js");
const { checkProviderFields } = await import("../src/provider-check.js");
const { googleRequest } = await import("../src/google-api.js");
const { buildRequestMessages } = await import("../src/protocol.js");
const { apiDialect } = await import("../src/envision.js");
const { contextWindowsFromListing } = await import("../src/context-window.js");
const { classifyRequestFailure } = await import("../src/request-failure.js");
const { createProvidersController } = await import("../src/desktop/providers-controller.js");
const { loadConfig, saveConfig } = await import("../src/config.js");
const { requestPlan, planProfile, balancedLlmCall, createBalancer } = await import("../src/load-balancer.js");
const store = await import("../src/providers.js");
const fetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = fetch; });
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env);
  removeTreeSync(home);
});

const SERVER = "https://gemini-fixture.invalid/v1beta";
const KEY = "fixture-google-key";
const endpoint = { dialect: "google", apiUrl: SERVER, apiKey: KEY, model: "gemini-3-pro", toolMode: "native" };
const options = { endpoint, mode: "native", retries: 0, timeoutMs: 2000 };
const user = (content) => ({ role: "user", content });

// Gemini's streamed responses as SSE, split inside the framing; the SDK decodes it.
function sse(events) {
  const bytes = new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join(""));
  return new Response(new ReadableStream({ start(controller) {
    for (let offset = 0; offset < bytes.length; offset += 5) controller.enqueue(bytes.slice(offset, offset + 5));
    controller.close();
  } }), { headers: { "content-type": "text/event-stream" } });
}
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const candidate = (parts, finishReason) => ({ candidates: [{ index: 0, content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) }] });
const textReply = (text) => sse([candidate([{ text }], "STOP")]);

// The fake server: records each request and answers it with reply(request).
function serve(reply) {
  const requests = [];
  globalThis.fetch = async (url, init = {}) => {
    const headers = new Headers(init.headers);
    const request = { url: new URL(String(url)), method: init.method ?? "GET", redirect: init.redirect, headers, body: init.body ? JSON.parse(init.body) : null };
    requests.push(request);
    return reply(request, requests.length);
  };
  return requests;
}

// ------------------------------------------------------------ requests --

test("a chat becomes a Gemini request: system instruction, turns, images and function results", () => {
  const image = "data:image/png;base64,iVBORw0KGgo=";
  const body = googleRequest([
    { role: "system", content: "Wingman instructions" },
    { role: "developer", content: "More instructions" },
    user([{ type: "text", text: "What is here?" }, { type: "image_url", image_url: { url: image, detail: "high" } }]),
    { role: "assistant", content: "Looking.", extra_content: { google: { thought_signature: "dGV4dA==" } }, tool_calls: [
      { id: "fc-1", type: "function", function: { name: "list_files", arguments: '{"path":"."}' }, extra_content: { google: { thought_signature: "c2ln", call_id: "fc-1" } } },
      { id: "call_b", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } },
    ] },
    { role: "tool", tool_call_id: "fc-1", content: '{"files":["a.txt"]}' },
    { role: "tool", tool_call_id: "call_b", content: '"plain"' },
    { role: "system", content: "A later note" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_c", type: "function", function: { name: "list_files", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_c", content: "not json" },
  ], "bridge");
  assert.deepEqual(body.systemInstruction, { parts: [{ text: "Wingman instructions\n\nMore instructions\n\nA later note" }] });
  assert.equal(body.tools, undefined, "the text bridge sends no tools");
  assert.deepEqual(body.contents.map((content) => content.role), ["user", "model", "user", "model", "user"]);
  assert.deepEqual(body.contents[0].parts, [{ text: "What is here?" }, { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }]);
  assert.deepEqual(body.contents[1].parts, [
    { text: "Looking.", thoughtSignature: "dGV4dA==" },
    { functionCall: { name: "list_files", args: { path: "." }, id: "fc-1" }, thoughtSignature: "c2ln" },
    { functionCall: { name: "read_file", args: { path: "a.txt" } } },
  ]);
  // Results travel together. Later instructions retain their priority.
  assert.deepEqual(body.contents[2].parts, [
    // Only an ID the server gave goes back; call_b's is Wingman's (or another provider's).
    { functionResponse: { name: "list_files", id: "fc-1", response: { files: ["a.txt"] } } },
    { functionResponse: { name: "read_file", response: { result: "plain" } } },
  ]);
  // A call Gemini never signed (another provider's) is sent with the documented stand-in.
  assert.equal(body.contents[3].parts[0].thoughtSignature, "skip_thought_signature_validator");
  assert.deepEqual(body.contents[4].parts[0].functionResponse.response, { result: "not json" });
});

test("native mode sends each tool's JSON Schema, the tool choice and only configured tuning", () => {
  const tools = [
    { type: "function", function: { name: "list_files", description: "List", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } } },
    { type: "function", function: { name: "mark_done", description: "Done", parameters: { type: "object", properties: {}, additionalProperties: false } } },
  ];
  const body = buildGoogleRequest([user("hi")], "native", { tools, toolChoice: { type: "function", function: { name: "list_files" } },
    tuning: { temperature: 0.2, topP: 0.9, maxTokens: 500, reasoningEffort: "low" } });
  const [declaration, empty] = body.tools[0].functionDeclarations;
  assert.deepEqual(declaration.parametersJsonSchema, tools[0].function.parameters);
  assert.equal("parameters" in declaration, false);
  assert.deepEqual(empty, { name: "mark_done", description: "Done" }, "a tool without parameters declares none");
  assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["list_files"] } });
  assert.deepEqual(body.generationConfig, { temperature: 0.2, topP: 0.9, maxOutputTokens: 500, thinkingConfig: { thinkingLevel: "low" } });
  assert.deepEqual(buildGoogleRequest([user("hi")], "native", { tools, toolChoice: "none" }).toolConfig, { functionCallingConfig: { mode: "NONE" } });
  assert.equal(buildGoogleRequest([user("hi")], "native", { tools }).generationConfig, undefined);
  assert.throws(() => googleRequest([user([{ type: "image_url", image_url: { url: "https://example.com/a.png" } }])], "bridge"), /inline data/);
  assert.throws(() => googleRequest([{ role: "system", content: "only instructions" }], "bridge"), /at least one/);
});

// ------------------------------------------------------------- replies --

test("one streamed reply: key header, no bearer token, text, thoughts, a signed call and usage", async () => {
  const requests = serve(() => sse([
    candidate([{ text: "Planning", thought: true }]),
    candidate([{ text: "Café " }]),
    candidate([{ text: "ready" }]),
    { ...candidate([{ functionCall: { name: "list_files", args: { path: "." } }, thoughtSignature: "c2lnMQ==" }], "STOP"),
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 7, cachedContentTokenCount: 40, totalTokenCount: 127 } },
  ]));
  const texts = [], reasoning = [];
  const reply = await executeLlmCall([{ role: "system", content: "Be brief." }, user("hello")], (text) => texts.push(text), undefined,
    { ...options, onReasoning: (text) => reasoning.push(text) });
  const [request] = requests;
  assert.equal(request.url.origin + request.url.pathname, `${SERVER}/models/gemini-3-pro:streamGenerateContent`);
  assert.equal(request.url.searchParams.get("alt"), "sse");
  assert.equal(request.url.searchParams.has("key"), false, "the key never goes in the address");
  assert.equal(request.headers.get("x-goog-api-key"), KEY);
  assert.equal(request.headers.get("authorization"), null);
  assert.ok(request.body.tools[0].functionDeclarations.length > 10);
  assert.deepEqual(request.body.toolConfig, { functionCallingConfig: { mode: "AUTO" } });
  assert.equal(reply.text, "Café ready"); assert.equal(texts.join(""), "Café ready");
  assert.deepEqual(reasoning, []);
  assert.equal(reply.finishReason, "tool_calls");
  assert.equal("reasoning_content" in reply.message, false, "thoughts stay private");
  const [call] = reply.message.tool_calls;
  assert.equal(call.function.name, "list_files"); assert.equal(call.function.arguments, '{"path":"."}');
  assert.match(call.id, /^call_[0-9a-f]{24}$/);
  assert.deepEqual(call.extra_content, { google: { thought_signature: "c2lnMQ==" } });
  assert.deepEqual(JSON.parse(JSON.stringify(reply.usage)), { prompt_tokens: 100, completion_tokens: 27, total_tokens: 127,
    prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 7 } });

  // The saved reply goes back with its signature and the result's name, but not the ID Wingman made.
  serve(() => textReply("Done"));
  const history = [user("hello"), reply.message, { role: "tool", tool_call_id: call.id, content: '{"files":[]}' }];
  const second = googleRequest(history, "native");
  assert.equal(second.contents[1].parts.at(-1).thoughtSignature, "c2lnMQ==");
  assert.equal("id" in second.contents[1].parts.at(-1).functionCall, false);
  assert.deepEqual(second.contents[2].parts[0].functionResponse, { name: "list_files", response: { files: [] } });
  assert.equal((await executeLlmCall(history, () => {}, undefined, options)).text, "Done");
});

test("a server that answers with JSON instead of SSE is read the same way", async () => {
  serve(() => json([candidate([{ text: "Hello " }]), candidate([{ text: "there" }], "STOP")]));
  assert.equal((await executeLlmCall([user("hi")], () => {}, undefined, options)).text, "Hello there");
  serve(() => json(candidate([{ text: "Whole" }], "STOP")));
  assert.equal((await executeLlmCall([user("hi")], () => {}, undefined, options)).text, "Whole");
  // A call ID the server gives is the call's own, and is sent back.
  serve(() => json(candidate([{ functionCall: { id: "fc-9", name: "list_files", args: { path: "." } } }], "STOP")));
  const [call] = (await executeLlmCall([user("hi")], () => {}, undefined, options)).message.tool_calls;
  assert.equal(call.id, "fc-9");
  assert.deepEqual(call.extra_content, { google: { call_id: "fc-9" } });
  assert.equal(googleRequest([user("hi"), { role: "assistant", content: null, tool_calls: [call] }], "native").contents[1].parts[0].functionCall.id, "fc-9");
});

test("a reply that cannot be used is reported, and nothing in it runs", async () => {
  const cases = [
    [candidate([{ text: "half" }], "MAX_TOKENS"), /output limit/],
    [candidate([], "SAFETY"), /content filter/],
    [{ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } }, /blocked the request \(PROHIBITED_CONTENT\)/],
    [candidate([], "MALFORMED_FUNCTION_CALL"), /could not accept \(MALFORMED_FUNCTION_CALL\).*bridge/],
    [candidate([{ text: "cut" }]), /ended before the reply was complete/],
    [candidate([{ functionCall: { args: {} } }], "STOP"), /without a name/],
  ];
  for (const [event, expected] of cases) {
    serve(() => sse([event]));
    await assert.rejects(executeLlmCall([user("hi")], () => {}, undefined, options), expected);
  }
});

test("HTTP failures use the one retry budget; a refused key is an authentication failure", async () => {
  let requests = serve((_, count) => count === 1 ? json({ error: { code: 503, message: "overloaded", status: "UNAVAILABLE" } }, 503) : textReply("Recovered"));
  const retries = [];
  const reply = await executeLlmCall([user("hi")], () => {}, undefined, { ...options, retries: 1, onRetry: (retry) => { retries.push(retry); } });
  assert.equal(reply.text, "Recovered"); assert.equal(requests.length, 2); assert.equal(retries.length, 1);

  requests = serve(() => json({ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT",
    details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" }] } }, 400));
  const error = await executeLlmCall([user("hi")], () => {}, undefined, { ...options, retries: 3 }).catch((failure) => failure);
  assert.equal(requests.length, 1, "a refused key is not retried");
  assert.equal(error.failureKind, "authentication");
  assert.match(error.message, /rejected the API key/);
  assert.ok(!error.message.includes(KEY));
  assert.equal(classifyRequestFailure({ status: 400, message: "Invalid JSON payload received." }).kind, "bad_request");
});

// -------------------------------------------------------------- models --

test("models are listed from every page, only those that generate content, with their windows", async () => {
  const requests = serve((request) => request.url.searchParams.get("pageToken") === "next"
    ? json({ models: [{ name: "models/gemini-3-pro", inputTokenLimit: 1_048_576, supportedGenerationMethods: ["generateContent", "countTokens"] }] })
    : json({ models: [
      { name: "models/gemini-2.5-flash", inputTokenLimit: 1_048_576, supportedGenerationMethods: ["generateContent"] },
      { name: "models/text-embedding-004", inputTokenLimit: 2048, supportedGenerationMethods: ["embedContent"] },
      { name: "models/gateway-model" },
    ], nextPageToken: "next" }));
  assert.deepEqual(await fetchAvailableModels(undefined, SERVER, KEY, 2000, "api", "google"), ["gateway-model", "gemini-2.5-flash", "gemini-3-pro"]);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url.pathname, "/v1beta/models");
  assert.equal(requests[0].headers.get("x-goog-api-key"), KEY);
  assert.equal(requests[0].headers.get("authorization"), null);
  const windows = contextWindowsFromListing(await fetchModelListing(SERVER, KEY, undefined, 2000, "google"));
  assert.equal(windows.get("gemini-3-pro"), 1_048_576);
  assert.equal(windows.has("gateway-model"), false);
  serve(() => json({ data: [] }, 404));
  await assert.rejects(fetchAvailableModels(undefined, SERVER, KEY, 2000, "api", "google"), /unavailable \(HTTP 404\)/);
});

// ----------------------------------------------------------- providers --

test("presets: Google's own API and any Google-compatible address, never mixed up with OpenAI's", () => {
  assert.equal(findPreset("google").apiUrl, GOOGLE_API_URL);
  assert.equal(presetForProvider({ dialect: "google", apiUrl: `${GOOGLE_API_URL}/` }), "google");
  assert.equal(presetForProvider({ dialect: "google", apiUrl: SERVER }), OTHER_GOOGLE_PRESET);
  assert.equal(presetForProvider({ apiUrl: "https://api.openai.com/v1" }), "openai");
  assert.equal(presetForProvider({ apiUrl: SERVER }), "other");
  assert.equal(presetForUrl(""), "other", "a typed-address service matches no address");
  assert.equal(apiDialect(SERVER, "google"), "google");
  assert.throws(() => apiDialect(SERVER, "vertex"), /correct API service/);

  const values = { service: OTHER_GOOGLE_PRESET, apiUrl: "", apiKey: KEY, model: "" };
  assert.equal(missingForCheck(values), "Enter the server address.");
  const fields = checkFields({ ...values, apiUrl: SERVER }, "gemini-3-pro");
  assert.deepEqual(fields, { kind: "api", name: "", model: "gemini-3-pro", dialect: "google", apiUrl: SERVER, apiKey: KEY });
  assert.equal(saveFields({ ...values, apiUrl: SERVER }, { toolMode: "bridge" }).toolMode, "bridge");
  assert.equal(checkFields({ service: "google", apiKey: KEY }).apiUrl, GOOGLE_API_URL);
});

test("check, save, restart and route a Google provider", async () => {
  const controller = createProvidersController({ chats: { afterSettingsChange() {}, providersInUse: () => ({ ids: new Set() }) } });
  const values = { service: OTHER_GOOGLE_PRESET, apiUrl: SERVER, apiKey: KEY, model: "gemini-3-pro" };
  // The check generates text directly before the native call and result.
  const requests = serve((request) => {
    if (!request.body.tools) return textReply("OK");
    const last = request.body.contents.at(-1).parts[0];
    return last.functionResponse ? textReply("README.md and notes.txt")
      : sse([candidate([{ functionCall: { name: request.body.toolConfig.functionCallingConfig.allowedFunctionNames[0], args: { path: "." } } }], "STOP")]);
  });
  const result = await controller.check(checkFields(values, values.model));
  assert.equal(checkPassed(result), true, result.message);
  assert.deepEqual(result.models, []);
  assert.equal(result.generation, "pass");
  assert.equal(result.nativeTools, "pass", result.message);
  assert.equal(result.toolMode, "native");
  assert.ok(requests.every((request) => request.headers.get("x-goog-api-key") === KEY && !request.headers.has("authorization")));

  const view = await controller.save(saveFields(values, result));
  assert.ok(!JSON.stringify(view).includes(KEY));
  const saved = view.providers.at(-1);
  assert.equal(saved.dialect, "google");
  assert.equal(saved.toolMode, "native");
  assert.equal(saved.modelProfile.id, "gateway");

  // As the default: the config keeps the dialect, and the terminal and scheduled runs use it.
  const config = store.providerConfigValues(store.activateProvider(saved.id, values.model));
  assert.equal(config.API_DIALECT, "google");
  saveConfig(config);
  for (const key of Object.keys(config)) delete process.env[key];
  await loadConfig({});
  assert.equal(process.env.API_DIALECT, "google");
  assert.equal(process.env.TOOL_MODE, "native");
  serve(() => textReply("Default"));
  assert.equal((await balancedLlmCall([user("hi")], undefined, null, {})).text, "Default");

  // A chat's own selection carries the dialect, and the Google API is a Cloud API.
  const own = store.saveProvider({ name: "Gemini", dialect: "google", apiUrl: GOOGLE_API_URL, apiKey: KEY, toolMode: "native", model: values.model });
  const plan = requestPlan(process.env, store.readProviders, { providerId: own.id, model: values.model });
  assert.equal(plan.endpoint.dialect, "google");
  assert.equal(planProfile(plan, process.env).id, "openai-api");

  // Balancing spans providers of one dialect only.
  store.saveProvider({ name: "OpenAI gateway", apiUrl: "https://openai-gateway.invalid/v1", apiKey: KEY, toolMode: "native", model: values.model });
  store.setBalancing(true);
  const routes = requestPlan().routes;
  assert.deepEqual(routes.map((route) => route.id).sort(), [saved.id, own.id].sort());
  assert.ok(routes.every((route) => route.dialect === "google"));
  const balancedRequests = serve(() => textReply("Balanced"));
  assert.equal((await balancedLlmCall([user("hi")], undefined, null, { balancer: createBalancer() })).text, "Balanced");
  assert.ok(balancedRequests[0].url.pathname.endsWith(":streamGenerateContent"));
  store.setBalancing(false);
});

const neon = "ri.language-model-service..language-model.gemini-4-neon";
const proxy = "https://envision.af.mil/api/v2/llm/proxy/google/v1";
const foundry = { ...endpoint, model: neon, apiUrl: proxy, apiKey: "mock-" + crypto.randomUUID() };
const proxyOptions = { ...options, endpoint: foundry };
const ask = (settings = {}, signal, sink = () => {}) =>
  executeLlmCall([user("Reply with OK.")], sink, signal, { ...proxyOptions, ...settings });

test("Palantir bases resolve at setup, and the saved protocol selects the route even for identical RIDs", async () => {
  const values = { service: "palantir", apiUrl: "https://tenant.invalid/", apiKey: foundry.apiKey, model: neon };
  const saved = saveFields(values, null);
  assert.equal(saved.dialect, "google");
  assert.equal(saved.apiUrl, "https://tenant.invalid/api/v2/llm/proxy/google/v1");
  assert.equal(presetForProvider(saved), "palantir");
  for (const bad of ["http://tenant.invalid", "https://abc@tenant.invalid", "https://tenant.invalid/other", proxy + "?token=bad", proxy + "/models", proxy + "#anything"]) {
    assert.throws(() => palantirAddress(bad), /Foundry HTTPS/);
  }
  for (const provider of ["openai", "xai"]) {
    const apiUrl = "https://tenant.invalid/api/v2/llm/proxy/" + provider + "/v1";
    const fields = saveFields({ ...values, apiUrl }, null);
    assert.equal(fields.dialect, "openai");
    assert.equal(presetForProvider(fields), "palantir");
    const requests = serve(() => sse([{ choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] }]));
    assert.equal((await ask({ endpoint: fields })).text, "OK");
    assert.equal(requests[0].url.href, apiUrl + "/chat/completions");
    assert.equal(requests[0].headers.get("authorization"), "Bearer " + foundry.apiKey);
    assert.equal(requests[0].redirect, "error");
  }
  const old = store.saveProvider({ name: "Legacy", apiUrl: SERVER, apiKey: KEY, model: neon });
  const loaded = store.findProvider(old.id);
  assert.equal(loaded.dialect, undefined);
  const requests = serve(() => sse([{ choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] }]));
  await ask({ endpoint: { ...loaded, model: neon } });
  assert.equal(requests[0].url.href, SERVER + "/chat/completions");
});

test("Envision (Google) saves and reopens Neon, checks the exact streamed route and a signed tool exchange", async () => {
  const preset = findPreset("envision-google");
  const values = { service: preset.id, apiKey: foundry.apiKey, model: presetModel(preset) };
  assert.equal(values.model, neon);
  assert.equal(saveFields(values, null).toolMode, "bridge");
  const requests = serve((_, index) => {
    if (index === 1) return sse([candidate([{ thought: true, text: "hidden" }, { text: "O" }]), candidate([{ text: "K" }], "STOP")]);
    if (index === 2) return sse([candidate([{ functionCall: { id: "first", name: "list_files", args: { path: "." } }, thoughtSignature: "c2ln" }], "STOP")]);
    return textReply("README.md and notes.txt");
  });
  const controller = createProvidersController({ chats: { afterSettingsChange() {}, providersInUse: () => ({ ids: new Set() }) } });
  const result = await controller.check(checkFields(values, values.model));
  assert.equal(result.generation, "pass", result.message);
  assert.equal(result.nativeTools, "pass", result.message);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[0].body, { contents: [{ role: "user", parts: [{ text: "Reply with OK." }] }] });
  assert.ok(requests[1].body.systemInstruction);
  assert.equal(requests[1].body.tools[0].functionDeclarations[0].name, "list_files");
  assert.equal(requests[2].body.contents.at(-2).parts[0].thoughtSignature, "c2ln");
  assert.deepEqual(requests[2].body.contents.at(-1).parts[0].functionResponse,
    { id: "first", name: "list_files", response: { path: ".", files: ["README.md", "notes.txt"] } });
  const view = await controller.save(saveFields(values, result));
  const saved = store.findProvider(view.providers.at(-1).id);
  assert.equal(saved.dialect, "google");
  assert.equal(presetForProvider(saved), values.service);
  assert.equal(saved.models[0], neon);
  assert.ok(!JSON.stringify(view).includes(foundry.apiKey));
  const plan = requestPlan(process.env, store.readProviders, { providerId: saved.id, model: neon });
  await ask({ endpoint: { ...plan.endpoint, model: "models/" + neon } });
  assert.deepEqual(await fetchAvailableModels(null, proxy, foundry.apiKey, 5000, "api", "google"), []);
  assert.deepEqual(await fetchModelListing(proxy, foundry.apiKey, null, 5000, "google"), []);
  assert.equal(requests.length, 4);
  for (const request of requests) {
    assert.equal(request.method, "POST");
    assert.equal(request.url.href, proxy + "/models/" + neon + ":streamGenerateContent?alt=sse");
    assert.equal(request.headers.get("authorization"), "Bearer " + foundry.apiKey);
    assert.equal(request.headers.has("x-goog-api-key"), false);
    assert.equal(request.redirect, "error");
    assert.ok(!JSON.stringify(request.body).includes(foundry.apiKey));
  }
  await assert.rejects(checkProviderFields({ ...foundry, id: saved.id, apiKey: "", apiUrl: proxy.replace("envision.af.mil", "other.invalid") }), /key/i);
  assert.equal(requests.length, 4);
  // The environment cannot silently redirect a saved Foundry credential.
  const config = store.providerConfigValues({ ...saved, model: neon });
  const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  try {
    saveConfig(config);
    for (const key of Object.keys(config)) delete process.env[key];
    process.env.API_URL = SERVER;
    await assert.rejects(loadConfig({}), /configured address changed/);
    delete process.env.API_URL;
    await loadConfig({});
    assert.equal(process.env.API_DIALECT, "google");
    assert.equal(process.env.MODEL, neon);
    assert.equal(process.env.API_URL, proxy);
    assert.equal(process.env.API_KEY, foundry.apiKey);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("multiple Google calls keep separate IDs, arguments, signatures and results through the final answer", async () => {
  const parts = ["a", "b"].map((id) => ({ functionCall: { name: "list_files", id, args: { path: id } }, thoughtSignature: "sig-" + id }));
  const requests = serve((_, n) => n === 1 ? sse([candidate([parts[0]]), candidate([parts[1]], "STOP")]) : textReply("Both empty."));
  const first = await ask();
  const results = first.message.tool_calls.map(call => ({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ path: call.id, files: [] }) }));
  const history = [user("List both"), first.message, ...results];
  const profile = planProfile({ endpoint: foundry, model: neon }, {}, { toolMode: "native" });
  const messages = buildRequestMessages({ history, profile });
  const answer = await executeLlmCall(messages, () => {}, null, proxyOptions);
  assert.equal(answer.text, "Both empty.");
  assert.deepEqual(requests[1].body.contents[1].parts, parts);
  assert.deepEqual(requests[1].body.contents[2].parts, ["a", "b"].map(id => ({
    functionResponse: { id, name: "list_files", response: { path: id, files: [] } },
  })));
  assert.match(requests[1].body.contents[0].parts.map(part => part.text).join(""), /List both[\s\S]*WINGMAN TURN CONTEXT/);
  assert.equal(history[0].content, "List both");
  const corrected = buildRequestMessages({ history: [...history, user("Stop here.")], profile });
  const { contents } = googleRequest(corrected, "native");
  assert.deepEqual(contents[2], requests[1].body.contents[2]);
  assert.match(contents[3].parts[0].text, /Stop here\./);
});

function toolHistory() {
  const ids = ["a", "b"];
  return [
    user("List both"),
    { role: "assistant", content: "Checking.", tool_calls: ids.map(id => ({
      id, type: "function", function: { name: "list_files", arguments: JSON.stringify({ path: id }) },
      extra_content: { google: { thought_signature: "private-signature", call_id: id } },
    })) },
    ...ids.map(id => ({ role: "tool", tool_call_id: id, content: JSON.stringify({ files: [id + ".txt"] }) })),
  ];
}

test("Foundry Google 422 retries only the model request with labeled history and native tools", async () => {
  const history = [...toolHistory(), user("Continue")];
  const saved = structuredClone(history);
  const retries = [];
  const requests = serve(({ body }) => body.contents.some(c => c.parts.some(p => p.functionResponse))
    ? json({ error: { message: foundry.apiKey } }, 422)
    : sse([candidate([{ functionCall: { name: "read_file", args: { path: "a.txt" } }, thoughtSignature: "next" }], "STOP")]));
  const reply = await executeLlmCall(history, undefined, null, { ...proxyOptions, retries: 1, onRetry: r => retries.push(r) });
  assert.equal(requests.length, 2);
  assert.equal(retries.length, 1);
  assert.equal(retries[0].attempt, 1);
  assert.ok(!JSON.stringify(retries).includes(foundry.apiKey));
  const [first, retry] = requests.map(r => r.body);
  assert.deepEqual(retry.tools, first.tools);
  assert.deepEqual(retry.toolConfig, first.toolConfig);
  assert.ok(!JSON.stringify(retry).includes("private-signature"));
  assert.deepEqual(retry.contents.map(c => c.role), ["user", "model", "user"]);
  assert.match(retry.contents[1].parts[0].text, /Checking\.[\s\S]*a: list_files[\s\S]*b: list_files/);
  assert.match(retry.contents[2].parts[0].text, /for a [\s\S]*a\.txt/);
  assert.match(retry.contents[2].parts[1].text, /for b [\s\S]*b\.txt/);
  assert.equal(retry.contents[2].parts[2].text, "Continue");
  assert.equal(reply.message.tool_calls[0].function.name, "read_file");
  assert.deepEqual(history, saved);
});

test("Foundry Google history recovery is bounded and never exposes the refusal body", async () => {
  for (const [settings, history, count, reason] of [
    [{ retries: 3 }, toolHistory(), 2],
    [{ retries: 0 }, toolHistory(), 1],
    [{ retries: 3 }, [user("hello")], 1],
    [{ retries: 3, mode: "bridge" }, toolHistory(), 1],
    [{ retries: 3, endpoint }, toolHistory(), 1, "invalid request"],
    [{ retries: 3 }, toolHistory(), 1, "maximum context length exceeded"],
  ]) {
    const requests = serve(() => json({ error: { message: reason ?? foundry.apiKey } }, 422));
    await assert.rejects(executeLlmCall(history, undefined, null, { ...proxyOptions, ...settings }), error => {
      assert.equal(error.status, 422);
      assert.ok(!error.message.includes(foundry.apiKey));
      if (!settings.endpoint) {
        assert.doesNotMatch(error.message, /tool_choice|no reason given/);
        assert.equal(error.cause, undefined);
      }
      return true;
    });
    assert.equal(requests.length, count, reason);
  }
});

test("Google history recovery stops on cancellation or streamed output", async () => {
  const controller = new AbortController();
  const aborted = serve(() => json({}, 422));
  await assert.rejects(executeLlmCall(toolHistory(), undefined, controller.signal, {
    ...proxyOptions, retries: 2, onRetry: () => controller.abort(),
  }), { name: "AbortError" });
  assert.equal(aborted.length, 1);

  const streamed = serve(() => sse([candidate([{ text: "partial" }]), { error: { code: 422, message: foundry.apiKey } }]));
  const seen = [];
  await assert.rejects(executeLlmCall(toolHistory(), text => seen.push(text), null, { ...proxyOptions, retries: 2 }), { status: 422 });
  assert.deepEqual(seen, ["partial"]);
  assert.equal(streamed.length, 1);
});

test("only Google native moves the step context, and only across the current exchange", () => {
  const exchange = [
    { role: "assistant", content: null, tool_calls: [{ id: "call", type: "function", function: { name: "list_files", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call", content: "{}" },
  ];
  const history = [user("Earlier"), ...exchange, { role: "assistant", content: "Done" }, user("Again"), ...exchange];
  const build = (target, toolMode) => buildRequestMessages({ history, profile: planProfile({ endpoint: target }, {}, { toolMode }) });
  const { contents } = googleRequest(build(endpoint, "native"), "native");
  assert.equal(contents[0].parts.length, 1);
  assert.match(contents[0].parts[0].text, /Earlier$/);
  assert.match(contents[4].parts[0].text, /Again$/);
  assert.match(contents[4].parts[1].text, /^WINGMAN TURN CONTEXT/);
  assert.deepEqual(contents.at(-1).parts, [{ functionResponse: { name: "list_files", response: {} } }]);
  assert.match(build({ ...endpoint, dialect: "openai" }, "native").at(-1).content, /^WINGMAN TURN CONTEXT/);
  assert.match(build(endpoint, "bridge").at(-1).content, /WINGMAN TURN CONTEXT/);
});

test("generation errors are distinct, safe to report, and never pass on HTTP 200 alone", async (t) => {
  const logs = [];
  for (const method of ["log", "info", "warn", "error", "debug"]) {
    t.mock.method(console, method, (...args) => logs.push(args));
  }
  const message = "Bearer " + foundry.apiKey;
  const cases = [
    ...[[401, "authentication"], [403, "permission_denied"], [404, "not_found"], [429, "rate_limit"], [503, "server_error"]]
      .map(([status, kind]) => [() => json({ error: { message } }, status), kind]),
    [() => sse([{ error: { code: 403, message } }]), "permission_denied"],
    [() => sse([candidate([{ text: "partial" }])]), "malformed_stream"],
    [() => sse([candidate([{ text: "secret thought", thought: true }], "STOP")]), "malformed_stream"],
    [() => new Response("data: " + message + "\n\n", { headers: { "content-type": "text/event-stream" } }), "malformed_stream"],
    [() => json(candidate([{ text: "OK" }], "STOP")), "malformed_stream"],
    [() => sse([]), "malformed_stream"],
    [() => sse([candidate([], "SAFETY")]), "content_filter"],
    [() => sse([{ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } }]), "content_filter"],
  ];
  for (const [response, kind] of cases) {
    const requests = serve(response);
    const result = await checkProviderFields(foundry);
    assert.equal(checkPassed(result), false);
    assert.equal(result.kind, kind, result.message);
    assert.equal(result.generation, "fail");
    assert.equal(result.nativeTools, "unknown");
    assert.equal(requests.length, 1);
    assert.ok(!JSON.stringify(result).includes(foundry.apiKey));
  }
  assert.ok(!JSON.stringify(logs).includes(foundry.apiKey));
});

test("text generation can succeed without tool access", async () => {
  const requests = serve((_, n) => n === 1 ? textReply("OK") : json({ error: { message: "Tools unavailable" } }, 400));
  const result = await checkProviderFields(foundry);
  assert.equal(checkPassed(result), true, result.message);
  assert.equal(result.generation, "pass");
  assert.equal(result.nativeTools, "fail");
  assert.equal(result.toolMode, "bridge");
  assert.equal(requests.length, 2);
});

test("a stream error after visible output does not retry or disclose an echoed token", async () => {
  const requests = serve(() => sse([candidate([{ text: "first" }]), { error: { code: 503, message: foundry.apiKey } }]));
  const seen = [];
  await assert.rejects(ask({ retries: 2 }, null, text => seen.push(text)), error => {
    assert.equal(error.failureKind, "server_error");
    assert.ok(!error.message.includes(foundry.apiKey));
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.deepEqual(seen, ["first"]);
  assert.equal(requests.length, 1);
});

test("stopping and timing out a pending Foundry generation abort the SDK request", async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    let attempts = 0;
    globalThis.fetch = async (_, { signal }) => new Promise((resolve, reject) => {
      attempts++;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      if (cancel) controller.abort(new DOMException("Stopped", "AbortError"));
    });
    const guard = setTimeout(() => controller.abort(), 3000);
    try {
      await assert.rejects(ask({ timeoutMs: cancel ? 2000 : 60, retries: 1 }, controller.signal),
        { name: cancel ? "AbortError" : "TimeoutError" });
      assert.equal(attempts, 1);
    } finally { clearTimeout(guard); }
  }
});

test("cancelling after the first visible fragment stops the open SSE body", async () => {
  const controller = new AbortController();
  let attempts = 0;
  const events = [];
  globalThis.fetch = async (_, { signal }) => {
    attempts++;
    return new Response(new ReadableStream({
      start(stream) {
        signal.addEventListener("abort", () => stream.error(signal.reason), { once: true });
        const event = "data: " + JSON.stringify(candidate([{ text: "visible" }])) + "\n\n";
        for (const byte of new TextEncoder().encode(event)) stream.enqueue(Uint8Array.of(byte));
      },
    }), { headers: { "content-type": "text/event-stream" } });
  };
  const stop = new DOMException("Stopped during streaming", "AbortError");
  await assert.rejects(ask({ retries: 1 }, controller.signal, text => {
    events.push(text);
    controller.abort(stop);
  }), error => error === stop);
  assert.deepEqual(events, ["visible"]);
  assert.equal(attempts, 1);
});

test("failover rebuilds authentication for the next Google endpoint", async () => {
  const routes = [{ ...foundry, id: "proxy", name: "Foundry" }, { ...endpoint, model: neon, id: "public", name: "Public" }];
  const requests = serve((_, n) => n === 1 ? json({ error: { message: "no access" } }, 403) : textReply("OK"));
  const reply = await ask({ routes, balancer: createBalancer(), retries: 1 });
  assert.equal(requests.length, 2);
  assert.equal(reply.provider, "Public");
  assert.equal(requests[0].headers.get("authorization"), "Bearer " + foundry.apiKey);
  assert.equal(requests[1].headers.get("authorization"), null);
  assert.equal(requests[1].headers.get("x-goog-api-key"), KEY);
});

test("the 422 workaround stays on the rejecting route and shares the failover budget", async () => {
  const routes = [{ ...foundry, id: "proxy", name: "Foundry" }, { ...endpoint, model: neon, id: "public", name: "Public" }];
  for (const retries of [1, 2]) {
    const requests = serve((_, n) => n < 3 ? json({}, n === 1 ? 422 : 403) : textReply("OK"));
    const answer = executeLlmCall(toolHistory(), undefined, null, { ...proxyOptions, routes, balancer: createBalancer(), retries });
    if (retries === 1) await assert.rejects(answer, { status: 403 });
    else assert.equal((await answer).provider, "Public");
    assert.equal(requests.length, retries + 1);
    assert.equal(requests[1].url.href, requests[0].url.href);
    assert.ok(requests[1].body.contents[2].parts[0].text);
    if (retries === 2) assert.deepEqual(requests[2].body.contents, requests[0].body.contents);
  }
});

test("an Envision task keeps context and images before successive native tool exchanges and a 422 retry", async () => {
  const { createAgent } = await import("../src/agent.js");
  const { createHeadlessUI } = await import("../src/headless-ui.js");
  const saved = store.saveProvider({ ...foundry, name: "Task fixture" });
  const config = store.providerConfigValues({ ...saved, model: neon });
  saveConfig(config);
  for (const key of Object.keys(config)) delete process.env[key];
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  writeFileSync(join(home, "dot.png"), Buffer.from(png, "base64"));
  const requests = serve(({ body }, n) => {
    if (body.contents.some(({ parts }) => parts.some(p => p.functionResponse) && parts.some(p => !p.functionResponse))) {
      return json({ error: { message: "Mixed function responses" } }, 400);
    }
    if (n === 3) return json({ error: { message: foundry.apiKey } }, 422);
    if (n > 3) return textReply("Done.");
    const [name, path] = n === 1 ? ["list_files", "."] : ["view_image", "dot.png"];
    return sse([candidate([{ functionCall: { name, args: { path }, id: String(n) }, thoughtSignature: "sig-" + n }], "STOP")]);
  });
  const ui = createHeadlessUI();
  const agent = createAgent(ui, { processHooks: false });
  try {
    await agent.start();
    agent.setDirectory(home);
    await agent.submit("List the folder and open dot.png.");
    assert.equal(ui.finalReply, "Done.", ui.errors.join("\n"));
    assert.equal(requests.length, 4);
    assert.ok(requests.every(r => r.url.href.startsWith(proxy + "/models/" + neon + ":streamGenerateContent")));
    const { contents } = requests[2].body;
    assert.deepEqual(contents.map(c => c.role), ["user", "model", "user", "model", "user"]);
    assert.equal(contents[0].parts.filter(part => part.text?.startsWith("WINGMAN TURN CONTEXT")).length, 1);
    assert.ok(contents[0].parts.some(part => part.inlineData?.data === png));
    assert.deepEqual([contents[2], contents[4]].map(c => c.parts.map(p => p.functionResponse.id)), [["1"], ["2"]]);
    const retry = requests[3].body;
    assert.deepEqual(retry.contents[0], contents[0]);
    assert.deepEqual(retry.systemInstruction, requests[2].body.systemInstruction);
    assert.ok(retry.contents.slice(1).every(c => c.parts.every(p => typeof p.text === "string")));
    assert.deepEqual(agent.conversation.filter(m => m.role === "tool").map(m => m.tool_call_id), ["1", "2"]);
    assert.equal(agent.conversation.some(m => String(m.content).includes("WINGMAN TURN CONTEXT")), false);
  } finally {
    await agent.quit();
  }
});
