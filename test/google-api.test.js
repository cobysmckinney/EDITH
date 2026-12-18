// Providers that speak Google's Gemini API. No provider traffic or personal
// settings: a fake Gemini server at the fetch boundary, behind the real SDK
// client, request path, connection check and provider store.
import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { GOOGLE_API_URL, OTHER_GOOGLE_PRESET, findPreset, presetForProvider, presetForUrl } from "../src/provider-presets.js";
import { checkFields, saveFields, checkPassed, missingForCheck } from "../src/desktop/renderer/first-run-view.js";

const home = mkdtempSync(join(tmpdir(), "wingman-google-"));
const env = { ...process.env };
process.env.HOME = process.env.USERPROFILE = home;
process.env.WINGMAN_HOME = join(home, "data");
for (const key of ["MODEL_RUNTIME", "API_DIALECT", "API_KEY", "API_URL", "MODEL", "TOOL_MODE"]) delete process.env[key];
const { executeLlmCall, fetchAvailableModels, fetchModelListing, buildGoogleRequest } = await import("../src/api.js");
const { googleRequest } = await import("../src/google-api.js");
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
    const request = { url: new URL(String(url)), method: init.method ?? "GET", headers, body: init.body ? JSON.parse(init.body) : null };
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
  assert.deepEqual(body.systemInstruction, { parts: [{ text: "Wingman instructions\n\nMore instructions" }] });
  assert.equal(body.tools, undefined, "the text bridge sends no tools");
  assert.deepEqual(body.contents.map((content) => content.role), ["user", "model", "user", "model", "user"]);
  assert.deepEqual(body.contents[0].parts, [{ text: "What is here?" }, { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }]);
  assert.deepEqual(body.contents[1].parts, [
    { text: "Looking.", thoughtSignature: "dGV4dA==" },
    { functionCall: { name: "list_files", args: { path: "." }, id: "fc-1" }, thoughtSignature: "c2ln" },
    { functionCall: { name: "read_file", args: { path: "a.txt" } } },
  ]);
  // One step's results travel together, then the later system note as user text.
  assert.deepEqual(body.contents[2].parts, [
    // Only an ID the server gave goes back; call_b's is Wingman's (or another provider's).
    { functionResponse: { name: "list_files", id: "fc-1", response: { files: ["a.txt"] } } },
    { functionResponse: { name: "read_file", response: { result: "plain" } } },
    { text: "A later note" },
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
  assert.equal(reasoning.join(""), "Planning");
  assert.equal(reply.finishReason, "tool_calls");
  assert.equal("reasoning_content" in reply.message, false, "a thought summary is shown, not stored");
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
  // The check lists the models, then a native call and its result get through.
  const requests = serve((request) => {
    if (request.url.pathname.endsWith("/models")) return json({ models: [{ name: "models/gemini-3-pro" }] });
    const last = request.body.contents.at(-1).parts[0];
    return last.functionResponse ? textReply("README.md and notes.txt")
      : sse([candidate([{ functionCall: { name: request.body.toolConfig.functionCallingConfig.allowedFunctionNames[0], args: { path: "." } } }], "STOP")]);
  });
  const result = await controller.check(checkFields(values, values.model));
  assert.equal(checkPassed(result), true, result.message);
  assert.deepEqual(result.models, ["gemini-3-pro"]);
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
