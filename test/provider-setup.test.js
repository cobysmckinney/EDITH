// Adding a provider and explaining its failures: service presets, the
// connection check (reachable, key, model list, native tool calls), failed
// requests in words, and the context window saved per provider and model.
// Every key here is a made-up fixture; no request leaves this process
// (fetch is stubbed, or the model client is injected).
import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig, modelEnv as FIXTURE_ENV } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";

const { workspace } = agentFixture("provider-setup");
const originalFetch = globalThis.fetch;

const { CONFIG_DIR, CONFIG_PATH, PROVIDERS_PATH } = await import("../src/constants.js");
const { executeLlmCall, finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
const { classifyRequestFailure, describeRequestFailure, statedContextLimit, redactKey, explainRequestFailure } = await import("../src/request-failure.js");
const { sanitizeDiagnostic } = await import("../src/diagnostics.js");
const { PROVIDER_PRESETS, DEFAULT_TOOL_MODE, PLACEHOLDER_KEY, findPreset, presetForUrl, OTHER_PRESET } = await import("../src/provider-presets.js");
const { checkProvider, checkProviderFields } = await import("../src/provider-check.js");
const { probeToolCalls } = await import("../src/tool-probe.js");
const providers = await import("../src/providers.js");
const { resolveContextBudget, describeContextBudget } = await import("../src/context-window.js");
const { interactiveSetup } = await import("../src/agent/setup.js");
const { createAgent } = await import("../src/agent.js");
const { isWarningActivity } = await import("../src/terminal-ui-shared.js");
mkdirSync(CONFIG_DIR, { recursive: true });

beforeEach(() => {
  writeFileSync(CONFIG_PATH, baseConfig);
  rmSync(PROVIDERS_PATH, { force: true });
  Object.assign(process.env, FIXTURE_ENV);
});
afterEach(() => { globalThis.fetch = originalFetch; });

const listingCall = (id = "probe-1") => finishReply({ role: "assistant", content: null,
  tool_calls: [{ id, type: "function", function: { name: "list_files", arguments: JSON.stringify({ path: "." }) } }] }, "tool_calls");
const httpError = (status, message) => Response.json({ error: { message } }, { status });
const connectionFailure = (code, message = `connect ${code}`) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(message), { code }) });

function mockUi() {
  return approvingUi({ viewMode: "conversation" });
}
const messages = (ui, role) => ui.events.filter(([name, label]) => name === "message" && label === role).map(([, , text]) => text);
// Detection stands still in these tests: windows come from providers.json.
const noDetection = { known: () => null, refresh: async () => false };
async function agentWith(api, { tools = [], ui = mockUi() } = {}) {
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => tools, contextWindows: noDetection });
  await agent.start();
  return { agent, ui };
}
function addProvider(fields) {
  return providers.saveProvider({ apiKey: "fixture-not-a-secret", toolMode: "native", ...fields });
}

// ------------------------------------------------------------- presets --

test("service presets name a base URL, a starting tool mode and where to get a key", () => {
  assert.deepEqual(PROVIDER_PRESETS.map((preset) => preset.id), ["openai", "openrouter", "azure", "azure-government", "anthropic", "google", "palantir", "envision-google", "envision", "ollama", "lmstudio", "google-other"]);
  for (const preset of PROVIDER_PRESETS) {
    if (preset.id === "envision" || preset.customAddress) assert.equal(preset.apiUrl, "");
    else assert.match(preset.apiUrl, preset.id === "google" ? /^https:\/\/[^/]+\/v1beta$/ : /^https?:\/\/[^/]+.*\/v1$/);
    assert.ok(["native", "bridge"].includes(preset.toolMode));
    assert.ok(preset.keyHint.length > 10);
  }
  assert.equal(findPreset("openrouter").apiUrl, "https://openrouter.ai/api/v1");
  assert.equal(findPreset("nope"), null);
  assert.equal(presetForUrl("https://OPENROUTER.ai/api/v1/"), "openrouter");
  assert.equal(presetForUrl("https://gateway.example/v1"), OTHER_PRESET);
  assert.equal(findPreset("ollama").keyless, true);
  assert.equal(DEFAULT_TOOL_MODE, "bridge");
  assert.equal(findPreset("anthropic").apiUrl, "https://api.anthropic.com/v1");
  assert.equal(presetForUrl("https://api.anthropic.com/v1/"), "anthropic");
});

// The menus offer eight choices; a saved provider keeps a service no longer offered.
test("the service menu offers the listed services and one Other choice for either format", async () => {
  const { OFFERED_PRESETS, serviceMenu, serviceMenuValue, isOtherService, otherService, listsModels, canQueryModels, OTHER_GOOGLE_PRESET, presetForProvider } = await import("../src/provider-presets.js");
  assert.deepEqual(serviceMenu().map((entry) => entry.name),
    ["OpenAI", "OpenRouter", "Anthropic", "Google Gemini", "Palantir LLM Proxy", "Ollama", "LM Studio", "Other (OpenAI- or Google-compatible)"]);
  assert.deepEqual(serviceMenu().map((entry) => entry.id), [...OFFERED_PRESETS, OTHER_PRESET]);
  // Editing a saved Azure or Envision provider lists its service; Other is never listed twice.
  assert.deepEqual(serviceMenu("azure").map((entry) => entry.id).slice(-2), ["azure", OTHER_PRESET]);
  assert.deepEqual(serviceMenu("envision").map((entry) => entry.id).slice(-2), ["envision", OTHER_PRESET]);
  assert.equal(serviceMenu(OTHER_GOOGLE_PRESET).length, OFFERED_PRESETS.length + 1);
  assert.equal(serviceMenu("nope").length, OFFERED_PRESETS.length + 1);
  assert.equal(presetForProvider({ apiUrl: "https://contoso-ai.openai.azure.com/openai/v1" }), "azure");
  // Both formats of Other are one menu choice.
  assert.equal(serviceMenuValue(OTHER_GOOGLE_PRESET), OTHER_PRESET);
  assert.equal(serviceMenuValue("google"), "google");
  assert.deepEqual([isOtherService(OTHER_PRESET), isOtherService(OTHER_GOOGLE_PRESET), isOtherService("google")], [true, true, false]);
  assert.deepEqual([otherService("google"), otherService("openai"), otherService(undefined)], [OTHER_GOOGLE_PRESET, OTHER_PRESET, OTHER_PRESET]);
  // Models are listed before one is chosen, except where there is no list to query.
  assert.deepEqual(["openai", "palantir", "envision-google", "envision", "ollama", OTHER_GOOGLE_PRESET].map((id) => listsModels(findPreset(id))), [true, false, false, false, true, true]);
  assert.equal(listsModels(null), true, "another OpenAI-compatible server");
  const openai = findPreset("openai");
  assert.equal(canQueryModels({ preset: openai, apiUrl: openai.apiUrl }), false, "no key yet");
  assert.equal(canQueryModels({ preset: openai, apiUrl: openai.apiUrl, apiKey: " k " }), true);
  assert.equal(canQueryModels({ preset: openai, apiUrl: openai.apiUrl, keySaved: true }), true, "the saved key for this address");
  assert.equal(canQueryModels({ preset: findPreset("lmstudio"), apiUrl: findPreset("lmstudio").apiUrl }), true, "no key needed");
  for (const apiUrl of ["", "https://", "https://x", "models.example/v1", "ftp://models.example/v1"]) {
    assert.equal(canQueryModels({ preset: null, apiUrl, apiKey: "k" }), false, apiUrl);
  }
  assert.equal(canQueryModels({ preset: null, apiUrl: "http://192.168.1.5:8000/v1", apiKey: "k" }), true);
});

// #812: Azure OpenAI, commercial and Government, reached by resource name.
test("Azure presets build the address from the resource name and recognise it again", async () => {
  const { hasResource, presetAddress, resourceOf } = await import("../src/provider-presets.js");
  const azure = findPreset("azure"), government = findPreset("azure-government");
  assert.equal(hasResource(azure), true);
  assert.equal(hasResource(findPreset("openai")), false);
  assert.equal(presetAddress(azure, "contoso-ai"), "https://contoso-ai.openai.azure.com/openai/v1");
  assert.equal(presetAddress(government, " Contoso-AI "), "https://contoso-ai.openai.azure.us/openai/v1");
  assert.equal(presetAddress(findPreset("openai"), "ignored"), "https://api.openai.com/v1");
  // Not a resource name: no address.
  for (const name of ["", "a", "-lead", "trail-", "has.dot", "has space", "x".repeat(65), "evil.com/x?"]) assert.equal(presetAddress(azure, name), "", name);
  assert.equal(presetAddress(azure, "x".repeat(64)).length > 0, true);
  // A saved address finds its preset and resource again, Government apart from commercial.
  assert.equal(presetForUrl("https://contoso-ai.openai.azure.us/openai/v1/"), "azure-government");
  assert.equal(presetForUrl("https://CONTOSO-AI.openai.azure.com/openai/v1"), "azure");
  assert.equal(resourceOf(government, "https://contoso-ai.openai.azure.us/openai/v1"), "contoso-ai");
  assert.equal(resourceOf(azure, "https://contoso-ai.openai.azure.us/openai/v1"), "");
  // Another path, host, port or scheme is not the preset.
  for (const url of ["https://contoso-ai.openai.azure.com/openai/deployments/gpt/v1", "https://a.b.openai.azure.com/openai/v1",
    "https://contoso-ai.openai.azure.com:8443/openai/v1", "http://contoso-ai.openai.azure.com/openai/v1", "https://openai.azure.com.evil.test/openai/v1",
    "https://contoso-ai.openai.azure.com/openai/v1?x=1", "not a url"]) {
    assert.equal(presetForUrl(url), OTHER_PRESET, url);
  }
  // The form and terminal setup both use the resource name.
  const form = readFileSync(new URL("../src/desktop/renderer/ProvidersSettings.jsx", import.meta.url), "utf8");
  assert.match(form, /hasResource\(preset\) && <div className="wide"><Field label="Resource name"/);
  assert.match(form, /presetAddress\(findPreset\(previous\.service\), resource\)/);
  assert.match(readFileSync(new URL("../src/agent/setup.js", import.meta.url), "utf8"), /hasResource\(preset\) \? await askResourceAddress\(ui, preset\)/);
});

// #812: a local server being added starts in native mode when the check passes.
test("adding a local server runs the tool check first unless a check or the person already chose", async () => {
  const { needsToolCheck } = await import("../src/provider-presets.js");
  const ollama = findPreset("ollama");
  assert.equal(ollama.toolMode, "bridge", "until a check passes");
  assert.equal(needsToolCheck({ preset: ollama, provider: null, model: " llama3 ", check: null, modeChosen: false }), true);
  // A check of this model already chose a mode; one of another model did not.
  assert.equal(needsToolCheck({ preset: ollama, provider: null, model: "llama3", check: { model: "llama3", toolMode: "native" } }), false);
  assert.equal(needsToolCheck({ preset: ollama, provider: null, model: "llama3", check: { model: "qwen3", toolMode: "native" } }), true);
  assert.equal(needsToolCheck({ preset: ollama, provider: null, model: "llama3", check: { model: "llama3", toolMode: null } }), true);
  // Not for: a chosen mode, no model, an edit, a cloud service, Other.
  assert.equal(needsToolCheck({ preset: ollama, provider: null, model: "llama3", modeChosen: true }), false);
  assert.equal(needsToolCheck({ preset: ollama, provider: null, model: " " }), false);
  assert.equal(needsToolCheck({ preset: ollama, provider: { id: "p1" }, model: "llama3" }), false);
  assert.equal(needsToolCheck({ preset: findPreset("openai"), provider: null, model: "gpt" }), false);
  assert.equal(needsToolCheck({ preset: null, provider: null, model: "gpt" }), false);

  // The form saves with the check's mode: native when it passes, the bridge when it fails.
  const form = readFileSync(new URL("../src/desktop/renderer/ProvidersSettings.jsx", import.meta.url), "utf8");
  assert.match(form, /needsToolCheck\(\{ preset, provider, model: values\.model, check, modeChosen \}\)\) \{\s*checked = await runCheck\(values\.model\.trim\(\)\);\s*toolMode = checked\?\.toolMode \?\? toolMode;/);
  // So does what it found about system messages (#791).
  assert.match(form, /if \(values\.kind === 'api' && typeof checked\?\.instructionRole === 'string'\) fields\.instructionRole = checked\.instructionRole;/);
  assert.match(form, /apiKey: keyToSend\(\)/);
  assert.match(form, /\.\.\.connectionFields\(values.model.trim\(\)\), toolMode/);
  // What that check (the form's api.checkProvider) answers for a local server.
  const checked = (nativeOk) => checkProviderFields({ kind: "api", apiUrl: ollama.apiUrl, apiKey: PLACEHOLDER_KEY, model: "llama3" }, {
    listModels: async () => ["llama3"],
    callModel: async (_history, _onText, _signal, options) => (!nativeOk ? final("I have no tools.") : options.toolChoice === "none" ? final("Listed.") : listingCall()),
  });
  assert.equal((await checked(true)).toolMode, "native");
  assert.equal((await checked(false)).toolMode, "bridge");
});

test("desktop and terminal agree on the tool mode when no check ran", () => {
  const saved = addProvider({ name: "Plain", apiUrl: "https://plain.invalid/v1", toolMode: undefined, model: "m" });
  assert.equal(saved.toolMode, DEFAULT_TOOL_MODE);
  const source = readFileSync(new URL("../src/desktop/renderer/ProvidersSettings.jsx", import.meta.url), "utf8");
  assert.match(source, /DEFAULT_TOOL_MODE/);
  assert.doesNotMatch(source, /toolMode: 'native', model: ''/);
});

// #672b: the form says "leave it blank" for a keyless local server, so a blank key must save.
test("a saved provider with a key can be edited to a keyless local server with the key left blank", async () => {
  const { formKey } = await import("../src/provider-presets.js");
  const saved = addProvider({ name: "Cloud", apiUrl: "https://api.openai.com/v1", apiKey: "sk-cloud", model: "m" });
  const view = { id: saved.id, apiUrl: saved.apiUrl, keyConfigured: true };
  const ollama = findPreset("ollama");
  // The address differs from the saved one: the saved key cannot be kept, so the placeholder is sent.
  const apiKey = formKey("", { preset: ollama, provider: view, apiUrl: ollama.apiUrl });
  assert.equal(apiKey, PLACEHOLDER_KEY);
  // Check connection sends the same fields, before anything is saved.
  const listed = [];
  await checkProviderFields({ id: saved.id, kind: "api", apiUrl: ollama.apiUrl, apiKey }, { listModels: async (_signal, _apiUrl, key) => { listed.push(key); return ["llama3"]; } });
  assert.deepEqual(listed, [PLACEHOLDER_KEY], "the saved cloud key is not sent to the local server");
  const edited = providers.saveProvider({ id: saved.id, name: "Ollama", apiUrl: ollama.apiUrl, apiKey, model: "llama3" });
  assert.deepEqual([edited.apiUrl, edited.apiKey], [ollama.apiUrl, PLACEHOLDER_KEY]);
  // Same address: blank keeps the saved key. A typed key always wins; a keyed service gets no placeholder.
  assert.equal(formKey("", { preset: ollama, provider: { ...view, apiUrl: "http://LOCALHOST:11434/v1/" }, apiUrl: ollama.apiUrl }), "");
  assert.equal(formKey(" typed ", { preset: ollama, provider: view, apiUrl: ollama.apiUrl }), "typed");
  assert.equal(formKey("", { preset: ollama, provider: null, apiUrl: ollama.apiUrl }), PLACEHOLDER_KEY);
  assert.equal(formKey("", { preset: findPreset("openrouter"), provider: view, apiUrl: "https://openrouter.ai/api/v1" }), "");
  assert.equal(formKey("", { preset: null, provider: view, apiUrl: "https://other.invalid/v1" }), "");
  assert.match(readFileSync(new URL("../src/desktop/renderer/ProvidersSettings.jsx", import.meta.url), "utf8"), /formKey\(values\.apiKey, \{ preset, provider, apiUrl: values\.apiUrl \}\)/);
});

// ---------------------------------------------------- failures in words --

test("request failures are classified from the status and the cause chain", () => {
  const kind = (error) => classifyRequestFailure(error).kind;
  assert.equal(kind({ status: 401, message: "401 Incorrect API key" }), "authentication");
  assert.equal(kind({ status: 403, message: "403 forbidden" }), "permission_denied");
  assert.equal(kind({ status: 402, message: "402 credit" }), "payment_required");
  assert.equal(kind({ status: 404, message: "404 The model `gpt-x` does not exist" }), "model_not_found");
  assert.equal(kind({ status: 404, message: "404 Not Found" }), "not_found");
  assert.equal(kind({ status: 429, message: "429 slow down" }), "rate_limit");
  assert.equal(kind({ status: 503, message: "503 unavailable" }), "server_error");
  assert.equal(kind({ status: 400, message: "400 tools are not supported" }), "bad_request");
  assert.equal(kind({ message: "Connection error.", cause: connectionFailure("ECONNREFUSED") }), "connection_refused");
  assert.equal(kind({ message: "Connection error.", cause: connectionFailure("ENOTFOUND") }), "dns_failure");
  assert.equal(kind({ message: "Connection error.", cause: connectionFailure("UNABLE_TO_VERIFY_LEAF_SIGNATURE") }), "tls_failure");
  assert.equal(kind({ message: "Connection error.", cause: connectionFailure("ECONNRESET") }), "connection_error");
  assert.equal(kind(new DOMException("The model sent nothing for 5 seconds.", "TimeoutError")), "timeout");
  const overflow = classifyRequestFailure({ status: 400, message: "400 This model's maximum context length is 16,384 tokens. However, your messages resulted in 20000 tokens.", code: "context_length_exceeded" });
  assert.deepEqual([overflow.kind, overflow.limit], ["context_overflow", 16_384]);
});

test("a stated context limit is read from each common server's wording", () => {
  assert.equal(statedContextLimit("This model's maximum context length is 8192 tokens."), 8192);
  assert.equal(statedContextLimit("request (9000 tokens) exceeds the available context size (8192 tokens), try increasing it"), 8192);
  assert.equal(statedContextLimit("the model is loaded with context length of only 4096 tokens"), 4096);
  assert.equal(statedContextLimit("prompt is too long: 210000 tokens > 200000 maximum"), 200_000);
  assert.equal(statedContextLimit("The input token count exceeds the maximum number of tokens allowed (1048576)."), 1_048_576);
  assert.equal(statedContextLimit("maximum context length is 12 tokens"), null, "implausible limits are ignored");
  assert.equal(statedContextLimit("something else"), null);
});

test("each common failure gets its own sentence naming the provider or host and one action", () => {
  const target = { name: "OpenRouter", apiUrl: "https://openrouter.ai/api/v1", model: "vendor/model" };
  const local = { name: "", apiUrl: "http://localhost:11434/v1", model: "llama" };
  const say = (error, where = target) => describeRequestFailure(classifyRequestFailure(error), error, where);
  const auth = say({ status: 401, message: "401 bad key" });
  const missing = say({ status: 404, message: "404 The model `vendor/model` does not exist" });
  const refused = say({ message: "Connection error.", cause: connectionFailure("ECONNREFUSED") }, local);
  const dns = say({ message: "Connection error.", cause: connectionFailure("ENOTFOUND") }, { name: "Gateway", apiUrl: "https://nowhere.invalid/v1" });
  assert.match(auth, /^OpenRouter rejected the API key \(HTTP 401\)\. Open Settings, AI model to update the key\.$/);
  assert.match(missing, /^OpenRouter does not serve the model "vendor\/model" \(HTTP 404\)\. Choose another model with the model picker\.$/);
  assert.match(refused, /^Nothing is answering at localhost:11434 \(connection refused\)\. Check that the server at localhost:11434 is running\.$/);
  assert.match(dns, /^The address nowhere\.invalid could not be found \(ENOTFOUND\)\. Check the address in Settings, AI model/);
  assert.equal(new Set([auth, missing, refused, dns]).size, 4);
  assert.match(say({ status: 404, message: "404 Not Found" }), /no chat endpoint at https:\/\/openrouter\.ai\/api\/v1.*end in \/v1/);
});

test("the model client reports a failed request in words, with its kind, and never the key", async () => {
  const endpoint = { id: "p-or", name: "OpenRouter", kind: "api", apiUrl: "https://openrouter.ai/api/v1", apiKey: "sk-fixture-secret-123", model: "vendor/model", toolMode: "bridge" };
  const call = () => executeLlmCall([{ role: "user", content: "hi" }], () => {}, undefined, { endpoint, retries: 0, timeoutMs: 2000 });
  globalThis.fetch = async () => httpError(401, "Incorrect API key provided: sk-fixture-secret-123");
  await assert.rejects(call(), (error) => error.failureKind === "authentication" && /^OpenRouter rejected the API key \(HTTP 401\)/.test(error.message) &&
    error.status === 401 && !error.message.includes("sk-fixture") && error.endpoint.id === "p-or" && !JSON.stringify(error.endpoint).includes("sk-fixture"));
  globalThis.fetch = async () => httpError(404, "The model `vendor/model` does not exist");
  await assert.rejects(call(), (error) => error.failureKind === "model_not_found" && /does not serve the model "vendor\/model"/.test(error.message));
  globalThis.fetch = async () => httpError(400, "Your key sk-fixture-secret-123 cannot use tools");
  await assert.rejects(call(), (error) => error.failureKind === "bad_request" && error.message.includes("[key]") && !error.message.includes("sk-fixture"));
  globalThis.fetch = async () => { throw connectionFailure("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:9"); };
  await assert.rejects(executeLlmCall([{ role: "user", content: "hi" }], () => {}, undefined,
    { endpoint: { ...endpoint, name: "", apiUrl: "http://127.0.0.1:9/v1" }, retries: 0, timeoutMs: 2000 }),
  (error) => error.failureKind === "connection_refused" && /Nothing is answering at 127\.0\.0\.1:9/.test(error.message));
  globalThis.fetch = async () => { throw connectionFailure("ENOTFOUND", "getaddrinfo ENOTFOUND nowhere.invalid"); };
  await assert.rejects(executeLlmCall([{ role: "user", content: "hi" }], () => {}, undefined,
    { endpoint: { ...endpoint, name: "", apiUrl: "https://nowhere.invalid/v1" }, retries: 0, timeoutMs: 2000 }),
  (error) => error.failureKind === "dns_failure" && /The address nowhere\.invalid could not be found/.test(error.message));
});

test("a diagnostic or incident record keeps the failure kind and none of the provider's text", () => {
  const error = Object.assign(new Error("OpenRouter rejected the API key (HTTP 401)."), { failureKind: "authentication", status: 401,
    cause: new Error("401 private provider body with a secret") });
  const entry = sanitizeDiagnostic("incident", { kind: "request_failed", phase: "turn", error });
  assert.equal(entry.failure, "authentication");
  assert.doesNotMatch(JSON.stringify(entry), /private|secret|OpenRouter/);
  assert.equal(redactKey("key sk-abc-123 here", "sk-abc-123"), "key [key] here");
  assert.equal(explainRequestFailure(error), error.message, "a sentence the client made is kept");
});

// ------------------------------------------------- the turn's error note --

test("a plain question that fails before any tool ran has no note about earlier edits", async () => {
  const { agent, ui } = await agentWith(async () => { throw new Error("OpenRouter rejected the API key (HTTP 401)."); });
  await agent.submit("What is the capital of France?");
  const [error] = messages(ui, "ERROR");
  assert.match(error, /rejected the API key/);
  assert.doesNotMatch(error, /Earlier completed edits/);
});

test("a turn that failed after a tool ran still says earlier edits are not undone", async () => {
  let requests = 0;
  const tool = { name: "fixture_note", execute: async () => ({ ok: true }),
    definition: { type: "function", function: { name: "fixture_note", description: "Fixture operation", parameters: { type: "object", properties: {}, additionalProperties: false } } } };
  const { agent, ui } = await agentWith(async () => {
    if (++requests === 1) return finishReply({ role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "fixture_note", arguments: "{}" } }] }, "tool_calls");
    throw new Error("Nothing is answering at localhost:11434 (connection refused).");
  }, { tools: [tool] });
  await agent.submit("Write a note");
  assert.match(messages(ui, "ERROR")[0], /Earlier completed edits are not undone/);
});

test("an Orion chat on the Palantir Google proxy streams text and uses the result of a real read-only call", async () => {
  const preset = findPreset("envision-google");
  const provider = addProvider({ name: preset.name, dialect: preset.dialect, apiUrl: preset.apiUrl, model: preset.defaultModel });
  const marker = "foundry-" + crypto.randomUUID() + ".txt";
  writeFileSync(join(workspace, marker), "");
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) });
    const parts = requests.length === 1
      ? [{ functionCall: { name: "list_files", args: { path: "." }, id: "listing" }, thoughtSignature: "c2ln" }]
      : [{ text: "Fixture found." }];
    const data = { candidates: [{ content: { parts }, finishReason: "STOP" }] };
    return new Response("data: " + JSON.stringify(data) + "\n\n", { headers: { "content-type": "text/event-stream" } });
  };
  const { agent, ui } = await agentWith();
  try {
    agent.useChatModel({ providerId: provider.id, model: preset.defaultModel });
    await agent.submit("List the files here.");
    assert.deepEqual(messages(ui, "ERROR"), []);
    assert.equal(requests.length, 2);
    for (const request of requests) {
      assert.equal(request.url, preset.apiUrl + "/models/" + preset.defaultModel + ":streamGenerateContent?alt=sse");
    }
    const parts = requests[1].body.contents.flatMap(turn => turn.parts);
    assert.equal(parts.find(part => part.functionCall)?.thoughtSignature, "c2ln");
    const result = parts.find(part => part.functionResponse)?.functionResponse;
    assert.equal(result?.id, "listing");
    assert.ok(JSON.stringify(result.response).includes(marker));
    assert.ok(JSON.stringify(ui.events).includes("Fixture found."));
    assert.ok(!JSON.stringify(ui.events).includes(provider.apiKey));
  } finally {
    await agent.quit();
    rmSync(join(workspace, marker), { force: true });
  }
});

// ------------------------------------------------------ the tool probe --

test("the tool probe passes when the call comes back and its result is answered in text", async () => {
  for (const mode of ["native", "bridge"]) {
    const steps = [];
    const send = async (history, step) => {
      steps.push([step, history.length]);
      if (step === "call") return mode === "native" ? listingCall() : final('edith: list_files({"path":"."})');
      return final("Two entries.");
    };
    const probe = await probeToolCalls({ mode, send, execute: () => ({ path: ".", files: ["a"] }) });
    assert.equal(probe.ok, true, mode);
    assert.deepEqual(steps, [["call", 1], ["result", mode === "native" ? 3 : 4]], mode);
  }
  const declined = await probeToolCalls({ mode: "native", send: async () => final("I cannot."), execute: () => assert.fail("nothing runs") });
  assert.deepEqual([declined.ok, declined.step], [false, "call"]);
  const silent = await probeToolCalls({ mode: "native", send: async (_history, step) => (step === "call" ? listingCall() : listingCall("again")), execute: () => ({ files: [] }) });
  assert.deepEqual([silent.ok, silent.step], [false, "result"]);
});

// ------------------------------------------------- the connection check --

test("the connection check lists models and preselects native tool mode when a tool call gets through", async () => {
  const sent = [];
  const callModel = async (history, _onText, _signal, options) => {
    sent.push(options);
    return options.toolChoice === "none" ? final("Listed.") : listingCall();
  };
  const result = await checkProvider({ kind: "api", name: "OpenRouter", apiUrl: "https://openrouter.ai/api/v1", apiKey: "sk-fixture", model: "vendor/model" },
    { listModels: async () => ["vendor/model", "vendor/other"], callModel });
  assert.deepEqual({ reachable: result.reachable, auth: result.auth, models: result.models, nativeTools: result.nativeTools, toolMode: result.toolMode, kind: result.kind },
    { reachable: true, auth: "ok", models: ["vendor/model", "vendor/other"], nativeTools: "pass", toolMode: "native", kind: "" });
  assert.match(result.message, /Reached OpenRouter and the key works; 2 models listed\. vendor\/model returned a native tool call/);
  assert.equal(sent.length, 2);
  for (const options of sent) assert.deepEqual([options.mode, options.retries, options.endpoint.apiUrl], ["native", 0, "https://openrouter.ai/api/v1"]);
  assert.deepEqual(sent[0].toolChoice, { type: "function", function: { name: "list_files" } });
});

test("the connection check reports a rejected key and an unreachable address in words, before any model request", async () => {
  const callModel = async () => assert.fail("no model request after a failed listing");
  const rejected = await checkProvider({ kind: "api", name: "OpenAI", apiUrl: "https://api.openai.com/v1", apiKey: "sk-wrong", model: "gpt" },
    { listModels: async () => { throw Object.assign(new Error("401 Incorrect API key provided: sk-wrong"), { status: 401 }); }, callModel });
  assert.deepEqual([rejected.reachable, rejected.auth, rejected.nativeTools, rejected.toolMode], [true, "rejected", "unknown", null]);
  assert.match(rejected.message, /^OpenAI rejected the API key \(HTTP 401\)\. Check the key and paste it again\.$/);
  const unreachable = await checkProvider({ kind: "api", apiUrl: "http://localhost:1234/v1", apiKey: "x", model: "m" },
    { listModels: async () => { throw Object.assign(new Error("Connection error."), { cause: connectionFailure("ECONNREFUSED") }); }, callModel });
  assert.deepEqual([unreachable.reachable, unreachable.kind], [false, "connection_refused"]);
  assert.match(unreachable.message, /Nothing is answering at localhost:1234/);
  const lost = await checkProvider({ kind: "api", apiUrl: "https://nowhere.invalid/v1", apiKey: "x" },
    { listModels: async () => { throw Object.assign(new Error("Connection error."), { cause: connectionFailure("ENOTFOUND") }); }, callModel });
  assert.match(lost.message, /could not be found/);
  const noList = await checkProvider({ kind: "api", name: "Gateway", apiUrl: "https://gateway.invalid", apiKey: "x" },
    { listModels: async () => { throw Object.assign(new Error("Model listing is unavailable (HTTP 404)."), { status: 404, failureKind: "not_found" }); }, callModel });
  assert.match(noList.message, /no model list at this address \(HTTP 404\).*end in \/v1/);
});

test("the connection check sends a system message; a provider that refuses it is checked again without and gets the instructions as user text (#791)", async () => {
  const listModels = async () => ["m"];
  const roles = [];
  const refusing = async (history, _onText, _signal, options) => {
    roles.push(history[0].role);
    if (history[0].role === "system") {
      throw Object.assign(new Error("Gateway refused the request (HTTP 400)."), { status: 400, failureKind: "bad_request",
        cause: new Error("400 Unsupported value: 'messages[0].role' does not support 'system' with this model.") });
    }
    return options.toolChoice === "none" ? final("Listed.") : listingCall();
  };
  const refused = await checkProvider({ kind: "api", name: "Gateway", apiUrl: "https://gw.invalid/v1", apiKey: "x", model: "m" }, { listModels, callModel: refusing });
  assert.deepEqual([refused.nativeTools, refused.toolMode, refused.instructionRole], ["pass", "native", "user"]);
  assert.match(refused.message, /Gateway refuses a system message, so Orion sends its instructions as user text./);
  assert.deepEqual(roles, ["system", "user", "user"]);
  // One that takes it says so; OpenAI's reasoning models get a developer message.
  const seen = [];
  const taking = async (history, _onText, _signal, options) => { seen.push(history[0].role); return options.toolChoice === "none" ? final("Listed.") : listingCall(); };
  const took = await checkProvider({ kind: "api", apiUrl: "https://gw.invalid/v1", apiKey: "x", model: "m" }, { listModels, callModel: taking });
  assert.deepEqual([took.nativeTools, took.instructionRole], ["pass", ""]);
  assert.deepEqual(seen, ["system", "system"]);
  seen.length = 0;
  await checkProvider({ kind: "api", apiUrl: "https://api.openai.com/v1", apiKey: "x", model: "o3" }, { listModels: async () => ["o3"], callModel: taking });
  assert.deepEqual(seen, ["developer", "developer"]);
  // A check that could not tell says nothing about it.
  const offline = await checkProvider({ kind: "api", apiUrl: "https://gw.invalid/v1", apiKey: "x", model: "m" },
    { listModels, callModel: async () => { throw Object.assign(new Error("Connection error."), { cause: connectionFailure("ECONNRESET") }); } });
  assert.equal("instructionRole" in offline, false);
});

test("a gateway that drops tool calls, or refuses them, gets the text bridge", async () => {
  const listModels = async () => ["m"];
  const dropped = await checkProvider({ kind: "api", apiUrl: "https://gw.invalid/v1", apiKey: "x", model: "m" }, { listModels, callModel: async () => final("I have no tools.") });
  assert.deepEqual([dropped.nativeTools, dropped.toolMode], ["fail", "bridge"]);
  const refused = await checkProvider({ kind: "api", name: "Gateway", apiUrl: "https://gw.invalid/v1", apiKey: "x", model: "m" },
    { listModels, callModel: async () => { throw Object.assign(new Error("Gateway refused the request (HTTP 400): tools unsupported."), { status: 400, failureKind: "bad_request", cause: new Error("400") }); } });
  assert.deepEqual([refused.nativeTools, refused.toolMode], ["fail", "bridge"]);
  assert.match(refused.message, /refused a request with tools \(HTTP 400\), so Orion uses the text bridge/);
  const unlisted = await checkProvider({ kind: "api", apiUrl: "https://gw.invalid/v1", apiKey: "x", model: "missing" }, { listModels, callModel: async () => final("no") });
  assert.match(unlisted.message, /missing is not in its model list/);
});

test("the connection check sends the key only to the provider's own address, through the one model client", async () => {
  const requests = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url ?? input);
    const headers = new Headers(init.headers ?? input?.headers);
    requests.push({ url, authorization: headers.get("authorization") });
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "m1" }, { id: "m2" }] });
    const body = JSON.parse(init.body);
    const message = body.tool_choice === "none"
      ? { role: "assistant", content: "Listed two entries." }
      : { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "list_files", arguments: "{\"path\":\".\"}" } }] };
    return Response.json({ choices: [{ index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }] });
  };
  const result = await checkProvider({ kind: "api", name: "Fixture", apiUrl: "https://check.invalid/v1", apiKey: "sk-check-fixture", model: "m1" });
  assert.equal(result.nativeTools, "pass");
  assert.deepEqual(result.models, ["m1", "m2"]);
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.ok(request.url.startsWith("https://check.invalid/v1/"), request.url);
    assert.equal(request.authorization, "Bearer sk-check-fixture");
  }
  assert.doesNotMatch(JSON.stringify(result), /sk-check-fixture/);
});

test("a blank key in the check uses the saved key only for the address it was saved for", async () => {
  const saved = addProvider({ name: "Saved", apiUrl: "https://saved.invalid/v1", apiKey: "saved-key", model: "m" });
  const keys = [];
  const listModels = async (_signal, apiUrl, apiKey) => { keys.push([apiUrl, apiKey]); return ["m"]; };
  await checkProviderFields({ id: saved.id, kind: "api", apiUrl: "https://saved.invalid/v1/", apiKey: "" }, { listModels });
  assert.deepEqual(keys, [["https://saved.invalid/v1", "saved-key"]]);
  await assert.rejects(checkProviderFields({ id: saved.id, kind: "api", apiUrl: "https://other.invalid/v1", apiKey: "" }, { listModels }), /enter the API key for other\.invalid/);
  await assert.rejects(checkProviderFields({ kind: "api", apiUrl: "https://new.invalid/v1", apiKey: "" }, { listModels }), /Enter an API key/);
  assert.equal(keys.length, 1, "nothing was sent to another address");
  await assert.rejects(checkProviderFields({ kind: "api", apiUrl: "ftp://x.invalid", apiKey: "k" }, { listModels }), /http/);
});

// -------------------------------------------------------- first-run setup --

test("desktop first-run setup is the Settings form, not prompt cards", async () => {
  const asked = [];
  const ui = { setupInSettings: true, pickSetting: async () => { asked.push("choice"); return "api"; }, ask: async () => { asked.push("ask"); return "x"; } };
  await assert.rejects(interactiveSetup(ui), (error) => error.setupInSettings === true && /Settings, AI model/.test(error.message));
  assert.deepEqual(asked, []);
});

test("terminal setup takes a service name, and the connection check chooses the tool mode", async () => {
  for (const key of ["API_URL", "API_KEY", "MODEL", "TOOL_MODE", "MODEL_RUNTIME"]) delete process.env[key];
  process.env.MODEL = "vendor/model";
  writeFileSync(CONFIG_PATH, "");
  const events = [];
  const answers = ["openrouter", "sk-setup-fixture"];
  const ui = { pickSetting: async () => "api", ask: async () => answers.shift() ?? "", setState() {}, activity() {},
    message: (role, text) => events.push([role, text]) };
  const checked = [];
  const check = async (fields) => { checked.push(fields); return { toolMode: "native", message: "Reached OpenRouter and the key works; 1 model listed." }; };
  const config = await interactiveSetup(ui, { check });
  assert.deepEqual([config.API_URL, config.API_KEY, config.TOOL_MODE], ["https://openrouter.ai/api/v1", "sk-setup-fixture", "native"]);
  assert.deepEqual(checked, [{ kind: "api", dialect: "openai", apiUrl: "https://openrouter.ai/api/v1", apiKey: "sk-setup-fixture", model: "vendor/model" }]);
  assert.ok(events.some(([role, text]) => role === "SETUP" && /Reached OpenRouter/.test(text)));

  // A keyless local server takes Enter for its key; a failed check keeps the preset's mode.
  for (const key of ["API_URL", "API_KEY", "TOOL_MODE"]) delete process.env[key];
  writeFileSync(CONFIG_PATH, "");
  answers.push("ollama", "");
  const local = await interactiveSetup(ui, { check: async () => { throw new Error("check failed"); } });
  assert.deepEqual([local.API_URL, local.API_KEY, local.TOOL_MODE], ["http://localhost:11434/v1", "not-needed", "bridge"]);

  // A configured tool mode is kept: no check runs.
  writeFileSync(CONFIG_PATH, "TOOL_MODE=native\n");
  for (const key of ["API_URL", "API_KEY", "TOOL_MODE"]) delete process.env[key];
  answers.push("https://gateway.invalid/v1", "gw-key");
  const kept = await interactiveSetup(ui, { check: async () => assert.fail("no check with a configured tool mode") });
  assert.equal(kept.TOOL_MODE, "native");
});

test("terminal setup saves the Palantir route and accepts the editable Envision default", async () => {
  for (const [answers, dialect, model] of [
    [["palantir", "https://tenant.invalid", "fixture", "my-rid"], "google", "my-rid"],
    [["palantir", "https://tenant.invalid/api/v2/llm/proxy/openai/v1", "fixture", "rid"], "openai", "rid"],
    [["envision-google", "fixture", ""], "google", "ri.language-model-service..language-model.gemini-4-neon"],
  ]) {
    for (const key of ["API_URL", "API_DIALECT", "API_KEY", "MODEL", "TOOL_MODE", "MODEL_RUNTIME"]) delete process.env[key];
    writeFileSync(CONFIG_PATH, "");
    const ui = { pickSetting: async () => "api", ask: async () => answers.shift(), setState() {}, activity() {}, message() {} };
    const config = await interactiveSetup(ui, { check: async () => ({ toolMode: "bridge", message: "OK" }) });
    assert.equal(config.API_DIALECT, dialect);
    assert.equal(config.MODEL, model);
    assert.ok(config.API_URL.endsWith("/api/v2/llm/proxy/" + dialect + "/v1"));
    assert.equal(answers.length, 0);
  }
});

// ------------------------------------------- context window per model --

test("a provider keeps a context window per model; the form sets, keeps and clears it", () => {
  const first = addProvider({ name: "Local", apiUrl: "http://localhost:8080/v1", model: "qwen", contextTokens: "32,768" });
  assert.deepEqual(first.windows, { qwen: 32_768 });
  const edited = providers.saveProvider({ id: first.id, name: "Local", apiUrl: "http://localhost:8080/v1", model: "llama", contextTokens: "8192" });
  assert.deepEqual(edited.windows, { qwen: 32_768, llama: 8192 });
  const untouched = providers.saveProvider({ id: first.id, name: "Renamed", apiUrl: "http://localhost:8080/v1" });
  assert.deepEqual(untouched.windows, edited.windows, "an edit without the field keeps the windows");
  const cleared = providers.saveProvider({ id: first.id, apiUrl: "http://localhost:8080/v1", model: "llama", contextTokens: "" });
  assert.deepEqual(cleared.windows, { qwen: 32_768 });
  assert.throws(() => providers.saveProvider({ id: first.id, apiUrl: "http://localhost:8080/v1", model: "qwen", contextTokens: "lots" }), /context window in tokens/);
  const moved = providers.saveProvider({ id: first.id, apiUrl: "http://other.invalid/v1", apiKey: "new-key", model: "qwen" });
  assert.deepEqual(moved.windows, {}, "another server's windows do not carry over");
  providers.setProviderWindow(first.id, "qwen", 16_384);
  const view = providers.providersView();
  assert.deepEqual(view.providers.find((provider) => provider.id === first.id).windows, { qwen: 16_384 });
  assert.doesNotMatch(JSON.stringify(view), /new-key|fixture-not-a-secret/);
  providers.setProviderWindow(first.id, "qwen", null);
  assert.deepEqual(providers.readProviders().providers.find((provider) => provider.id === first.id).windows, {});
  assert.throws(() => providers.setProviderWindow(first.id, "qwen", 12), /between/);
});

test("at the limit of saved windows the newest are kept, and what is written is what is read (#651)", () => {
  const address = "https://gateway.invalid/v1";
  const gateway = addProvider({ name: "Gateway", apiUrl: address, model: "model-0" });
  for (let index = 0; index < 50; index++) providers.setProviderWindow(gateway.id, `model-${index}`, 8_000 + index);
  const saved = () => providers.readProviders().providers.find((provider) => provider.id === gateway.id);
  const inFile = () => JSON.parse(readFileSync(PROVIDERS_PATH, "utf8")).providers.find((provider) => provider.id === gateway.id).windows;
  assert.equal(Object.keys(saved().windows).length, 50);

  // /context window, or a limit the server stated in an overflow error.
  providers.setProviderWindow(gateway.id, "new-model", 200_000);
  assert.equal(providers.providerWindow(saved(), "new-model"), 200_000);
  assert.equal(providers.providerWindow(saved(), "model-0"), null, "the oldest made room");
  assert.deepEqual(inFile(), saved().windows);
  assert.equal(Object.keys(inFile()).length, 50);

  // Setting a model's window again makes it the newest.
  providers.setProviderWindow(gateway.id, "model-1", 9_999);
  providers.setProviderWindow(gateway.id, "newer-model", 100_000);
  assert.deepEqual(["model-1", "model-2", "newer-model"].map((model) => providers.providerWindow(saved(), model)), [9_999, null, 100_000]);

  // Settings, AI model: the form's window is saved too.
  const edited = providers.saveProvider({ id: gateway.id, name: "Gateway", apiUrl: address, model: "form-model", contextTokens: "64000" });
  assert.equal(edited.windows["form-model"], 64_000);
  assert.deepEqual([providers.providerWindow(saved(), "form-model"), providers.providerWindow(saved(), "model-3")], [64_000, null]);
  assert.equal(Object.keys(inFile()).length, 50);

  // A file an earlier version wrote past the limit: its last entries are the newest.
  const stored = JSON.parse(readFileSync(PROVIDERS_PATH, "utf8"));
  const entry = stored.providers.find((provider) => provider.id === gateway.id);
  entry.windows = { ...entry.windows, "written-last": 32_000 };
  writeFileSync(PROVIDERS_PATH, JSON.stringify(stored));
  assert.equal(providers.providerWindow(saved(), "written-last"), 32_000);
  assert.equal(Object.keys(saved().windows).length, 50);
});

test("the saved window is used for the request's endpoint before CONTEXT_TOKENS, and /context names it", () => {
  const a = addProvider({ name: "A", apiUrl: "https://a.invalid/v1", model: "model-a", contextTokens: "16384" });
  const b = addProvider({ name: "B", apiUrl: "https://b.invalid/v1", model: "model-b" });
  const state = providers.readProviders();
  assert.equal(providers.configuredWindow(state, [{ id: a.id, model: "model-a" }]), 16_384);
  assert.equal(providers.configuredWindow(state, [{ apiUrl: "https://a.invalid/v1/", model: "vendor/model-a" }]), 16_384, "by address and model name");
  assert.equal(providers.configuredWindow(state, [{ id: a.id, model: "model-a" }, { id: b.id, model: "model-b" }]), null, "a route without one is unknown");
  const budget = resolveContextBudget({ contextTokens: 200_000, maxTokens: null }, { configured: 16_384 });
  assert.deepEqual([budget.source, budget.tokens], ["model", 16_384]);
  assert.match(describeContextBudget(budget, "model-a"), /^Context window 16,384 tokens for model-a \(saved for this model in its provider\)/);
  assert.equal(resolveContextBudget({ contextTokens: 200_000 }, { configured: null }).source, "CONTEXT_TOKENS");
  assert.equal(resolveContextBudget({}, { configured: 16_384, runtime: "codex" }).source, "runtime");
  assert.match(describeContextBudget(resolveContextBudget({}, {}), "m"), /\/context window <tokens>/);
});

test("an endpoint from the environment, with no provider saved, has no saved window", () => {
  // The connection given only as API_URL/API_KEY/MODEL in the environment:
  // nothing is saved, so there is no active provider to compare with.
  const none = { providers: [], active: "", balance: { enabled: false } };
  assert.equal(providers.endpointProvider(none, { apiUrl: "https://a.invalid/v1" }), null);
  assert.equal(providers.configuredWindow(none, [{ apiUrl: "https://a.invalid/v1", model: "model-a" }]), null);
});

test("two chats on two models are budgeted for their own windows, without CONTEXT_TOKENS", async () => {
  const a = addProvider({ name: "A", apiUrl: "https://a.invalid/v1", model: "model-a", contextTokens: "16384" });
  const b = addProvider({ name: "B", apiUrl: "https://b.invalid/v1", model: "model-b", contextTokens: "65536" });
  const budgets = [];
  const api = async (_messages, _onText, _signal, options) => { budgets.push(options.tuning.contextBudget); return final("ok"); };
  const first = await agentWith(api);
  const second = await agentWith(api);
  first.agent.useChatModel({ providerId: a.id, model: "model-a" });
  second.agent.useChatModel({ providerId: b.id, model: "model-b" });
  await first.agent.submit("hello");
  await second.agent.submit("hello");
  assert.deepEqual(budgets.map((budget) => [budget.source, budget.tokens]), [["model", 16_384], ["model", 65_536]]);
  assert.doesNotMatch(readFileSync(CONFIG_PATH, "utf8"), /CONTEXT_TOKENS/);
});

test("an unknown window is never a chat message: the activity says how to set it, and the UI is told which model (#742)", async () => {
  const p = addProvider({ name: "Self-hosted", apiUrl: "https://selfhosted.invalid/v1", model: "unknown-window-model" });
  const ui = mockUi();
  ui.contextWindow = (value) => ui.events.push(["contextWindow", value]);
  const { agent } = await agentWith(async () => final("ok"), { ui });
  agent.useChatModel({ providerId: p.id, model: "unknown-window-model" });
  await agent.submit("one");
  await agent.submit("two");
  assert.deepEqual(messages(ui, "SYSTEM").filter((text) => /context window/i.test(text)), [], "no SYSTEM notice in the chat");
  const told = ui.events.filter(([name]) => name === "contextWindow").map(([, value]) => value);
  assert.equal(told.length, 2, "before each request");
  assert.deepEqual(told[0], { providerId: p.id, provider: "Self-hosted", model: "unknown-window-model", assumedTokens: 32_000 });
  const activity = ui.events.filter(([name]) => name === "activity").map(([, text]) => text);
  assert.ok(activity.some((text) => /^Context window unknown for unknown-window-model; assuming 32,000 tokens.*\/context window <tokens>.*Settings, AI model/.test(text)), activity.join("\n"));
  // The terminals show that line even with the activity log off.
  assert.equal(isWarningActivity(activity.find((text) => text.startsWith("Context window unknown"))), true);
  // Once a window is saved, the UI hears that it is known.
  await agent.submit("/context window 131072");
  await agent.submit("three");
  assert.equal(ui.events.filter(([name]) => name === "contextWindow").at(-1)[1], null);
});

test("/context window saves this chat's model window, and /context names it as the source", async () => {
  const p = addProvider({ name: "Box", apiUrl: "https://box.invalid/v1", model: "box-model" });
  const { agent, ui } = await agentWith(async () => final("ok"));
  agent.useChatModel({ providerId: p.id, model: "box-model" });
  await agent.submit("/context window 131072");
  assert.equal(providers.readProviders().providers.find((entry) => entry.id === p.id).windows["box-model"], 131_072);
  assert.match(messages(ui, "CONTEXT").at(-1), /^Saved for box-model on Box\. Context window 131,072 tokens for box-model \(saved for this model in its provider\)/);
  await agent.submit("/context");
  assert.match(messages(ui, "CONTEXT").at(-1), /saved for this model in its provider/);
  await agent.submit("/context window huge");
  assert.match(messages(ui, "CONTEXT").at(-1), /^Enter the window in tokens/);
  await agent.submit("/context window clear");
  assert.equal(providers.readProviders().providers.find((entry) => entry.id === p.id).windows["box-model"], undefined);
});

test("a server's stated context limit is saved for its model and explained, with nothing resent", async () => {
  const p = addProvider({ name: "Fixture", apiUrl: "https://fixture.invalid/v1", model: "fixture" });
  providers.activateProvider(p.id, "fixture");
  let requests = 0;
  globalThis.fetch = async () => { requests++; return httpError(400, "This model's maximum context length is 16384 tokens. However, your messages resulted in 40000 tokens."); };
  const { agent, ui } = await agentWith((messagesSent, onText, signal, options) => executeLlmCall(messagesSent, onText, signal, { ...options, retries: 2 }));
  await agent.submit("A long question");
  assert.equal(requests, 1, "an overflow is not retried");
  assert.match(messages(ui, "ERROR")[0], /^The server reports a 16,384-token limit for fixture; Orion now uses it\. Send the message again\./);
  assert.equal(providers.readProviders().providers.find((entry) => entry.id === p.id).windows.fixture, 16_384);
  const budgets = [];
  globalThis.fetch = originalFetch;
  const next = await agentWith(async (_messages, _onText, _signal, options) => { budgets.push(options.tuning.contextBudget); return final("ok"); });
  await next.agent.submit("again");
  assert.deepEqual([budgets[0].source, budgets[0].tokens], ["model", 16_384]);
});

test("the desktop's window setter saves and clears one model's window, and refuses a bad value (#742)", async () => {
  const p = addProvider({ name: "Async box", apiUrl: "https://async-box.invalid/v1", model: "async-model" });
  await providers.setProviderWindowAsync(p.id, "async-model", 65_536);
  assert.equal(providers.readProviders().providers.find((entry) => entry.id === p.id).windows["async-model"], 65_536);
  await assert.rejects(providers.setProviderWindowAsync(p.id, "async-model", 12), /A context window is between/);
  await providers.setProviderWindowAsync(p.id, "async-model", null);
  assert.equal(providers.readProviders().providers.find((entry) => entry.id === p.id).windows?.["async-model"], undefined);
});

test("editing a provider address clears an entered key before discovery can reach a different host", async () => {
  const { editConnection, canQueryModels } = await import("../src/provider-presets.js");
  const connection = { apiUrl: "https://one.example/v1", apiKey: "fixture", resource: "first" };
  for (const field of ["apiUrl", "resource"]) {
    const next = editConnection(connection, field, "https://tw");
    assert.equal(next.apiKey, "");
    assert.equal(canQueryModels({ preset: null, ...next }), false);
  }
  assert.equal(editConnection(connection, "model", "m").apiKey, "fixture");
  assert.equal(canQueryModels({ preset: null, ...connection, apiUrl: "https://someone:pass@server.example" }), false);
});
