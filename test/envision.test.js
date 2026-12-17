// No provider traffic or personal settings. Exercise the real request path
// with a fake Foundry query at the fetch boundary.
import crypto from "node:crypto";
import test, { after, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { ENVISION_MODELS, findPreset } from "../src/provider-presets.js";
import { checkFields, saveFields, checkPassed } from "../src/desktop/renderer/first-run-view.js";

const home = mkdtempSync(join(tmpdir(), "wingman-envision-"));
const env = { ...process.env };
process.env.HOME = process.env.USERPROFILE = home;
process.env.WINGMAN_HOME = join(home, "data");
for (const key of ["MODEL_RUNTIME", "API_DIALECT", "API_KEY", "API_URL", "MODEL", "TOOL_MODE"]) delete process.env[key];
const { executeLlmCall, fetchAvailableModels, fetchModelListing } = await import("../src/api.js");
const { envisionBody, envisionRequest, checkEnvisionToken, envisionTimeout } = await import("../src/envision.js");
const { resolveContextBudget, describeContextBudget, ENVISION_REQUEST_CHARS } = await import("../src/context-window.js");
const { createUsageTracker, formatUsage, recordLedger, usageReport, flushLedger } = await import("../src/usage.js");
const { checkProviderFields } = await import("../src/provider-check.js");
const { createProvidersController } = await import("../src/desktop/providers-controller.js");
const { validSelection } = await import("../src/desktop/chats/chat-list-store.js");
const { loadConfig, saveConfig, normalizeConfigValue } = await import("../src/config.js");
const { balancedLlmCall, requestPlan, planProfile, createBalancer } = await import("../src/load-balancer.js");
const { probeToolCalls, probeDefinitions } = await import("../src/tool-probe.js");
const { buildRequestMessages } = await import("../src/protocol.js");
const store = await import("../src/providers.js");
const fetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = fetch; });
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env);
  removeTreeSync(home);
});

// The real endpoint is supplied locally. Substitute a fixture fingerprint
// only for this exact fake address and keep real hashing for every other URL.
const ENVISION_URL = "https://fixture.invalid/query/execute?version=2.3.0";
const hash = crypto.hash;
mock.method(crypto, "hash", (algorithm, input, ...args) => input === ENVISION_URL && algorithm === "sha256"
  ? "b1ea68cbecfa1fee57e1aadb9562ff7e61ef91a82964bf0872a4fb2f408729c5" : hash(algorithm, input, ...args));
const token = "fixture.token-abc_123~+/==";
const endpoint = { kind: "api", name: "Envision", dialect: "envision", apiUrl: ENVISION_URL, apiKey: token, model: ENVISION_MODELS[0], toolMode: "bridge" };
const messages = [{ role: "user", content: "Hello" }];
const answer = (value = "OK") => Response.json({ value });
const call = (options = {}, sink, signal) => executeLlmCall(messages, sink, signal, { endpoint, ...options });

test("fixed query, local model choices, exact wire format and one validated output", async () => {
  const preset = findPreset("envision");
  assert.equal(preset.apiUrl, "");
  assert.deepEqual(preset.models, ["GPT-5.6 Sol", "Gemini 4 Argon"]);
  let count = 0;
  const history = [{ role: "system", content: "instructions" }, ...messages, { role: "assistant", content: "Hi" },
    { role: "tool", content: [{ type: "text", text: "A" }, { type: "text", text: "B", cache_control: {} }], tool_call_id: "ignored" }];
  globalThis.fetch = async (url, options) => {
    count++;
    assert.equal(url, ENVISION_URL);
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    assert.deepEqual(options.headers, { Authorization: "Bearer " + token, "Content-Type": "application/json" });
    assert.deepEqual(JSON.parse(options.body), { parameters: { userMessage: JSON.stringify({
      format: "agent-smith-chat/1", messages: [...history.slice(0, 3), { role: "tool", content: "A\nB" }],
    }), modelChoice: endpoint.model } });
    return answer("complete");
  };
  assert.deepEqual(await fetchAvailableModels(null, ENVISION_URL, token, 500, "api", "envision"), ENVISION_MODELS);
  assert.deepEqual(await fetchModelListing(ENVISION_URL, token), []);
  assert.equal(count, 0);
  const seen = [];
  const usage = [];
  const result = await executeLlmCall(history, (text) => seen.push(text), null, { endpoint, retries: 0, mode: "native",
    tools: [{}], tuning: { temperature: 1, topP: 1, reasoningEffort: "high", maxTokens: 42 }, onUsage: (value) => usage.push(value), onNotice: assert.fail });
  assert.equal(count, 1);
  assert.deepEqual(seen, ["complete"]);
  // Envision reports no usage: the estimate is about four characters a token, marked as one.
  const estimate = { prompt_tokens: Math.ceil((12 + 5 + 2 + 3 + 4 * 16) / 4), completion_tokens: 2, estimated: true };
  assert.deepEqual(usage, [estimate]);
  assert.deepEqual(result, { message: { role: "assistant", content: "complete" }, finishReason: "stop", text: "complete", usage: estimate });
});

// userMessage as sent, and its size in UTF-8 bytes.
const sent = (body) => {
  const { userMessage } = JSON.parse(body).parameters;
  return { userMessage, bytes: Buffer.byteLength(userMessage), history: JSON.parse(userMessage).messages };
};
const KIB_256 = 256 * 1024;

test("userMessage stays within 256 KiB of UTF-8 JSON: exact boundary, escaping and multi-byte text", () => {
  const encode = (content) => envisionRequest([{ role: "user", content }], endpoint.model);
  const room = KIB_256 - sent(encode("").body).bytes;
  // Two-byte characters at exactly the limit go unchanged.
  const exact = "é".repeat(Math.floor(room / 2)) + "a".repeat(room % 2);
  const fitting = encode(exact);
  assert.equal(sent(fitting.body).bytes, KIB_256);
  assert.deepEqual([fitting.dropped, fitting.shortened], [0, 0]);
  assert.equal(sent(fitting.body).history[0].content, exact);
  // Escaped quotes and line breaks count as the two bytes they take.
  for (const over of [exact + "a", '"'.repeat(room / 2 + 1), "\n".repeat(room / 2 + 1), "𝛼".repeat(room / 4 + 1)]) {
    const request = encode(over);
    const { bytes, history } = sent(request.body);
    assert.ok(bytes <= KIB_256, `${bytes} bytes`);
    assert.equal(request.shortened, 1);
    assert.match(history[0].content, /characters left out to fit Envision's 256 KiB request limit/);
    assert.ok(Buffer.byteLength(request.body) <= 512 * 1024);
  }
  assert.equal(envisionBody([{ role: "user", content: "Hi" }], endpoint.model), encode("Hi").body);
});

test("an oversized conversation drops its oldest turns first and keeps instructions and the latest message", () => {
  const big = (label) => label + ":" + "x".repeat(70 * 1024);
  const history = [{ role: "system", content: "rules" }, { role: "user", content: big("u1") }, { role: "assistant", content: big("a1") },
    { role: "tool", content: big("t1") }, { role: "user", content: big("u2") }, { role: "assistant", content: "a2" }, { role: "user", content: "latest" }];
  const request = envisionRequest(history, endpoint.model);
  const { bytes, history: kept } = sent(request.body);
  assert.ok(bytes <= KIB_256);
  assert.equal(request.shortened, 0);
  assert.equal(request.dropped, 3);
  assert.deepEqual(kept.map(({ role }) => role), ["system", "system", "user", "assistant", "user"]);
  assert.equal(kept[0].content, "rules");
  assert.match(kept[1].content, /^3 earlier messages were left out/);
  assert.match(kept[2].content, /^u2:/);
  assert.equal(kept.at(-1).content, "latest");
  // Too many messages: the oldest go, never the instructions or the last.
  const many = [{ role: "system", content: "rules" }, ...Array(140).fill(messages[0]), { role: "user", content: "last" }];
  const trimmed = sent(envisionBody(many, endpoint.model)).history;
  assert.equal(trimmed.length, 128);
  assert.deepEqual([trimmed[0].content, trimmed.at(-1).content], ["rules", "last"]);
  assert.match(trimmed[1].content, /^15 earlier messages/);
  assert.doesNotThrow(() => envisionBody(Array(128).fill(messages[0]), endpoint.model));
  assert.throws(() => envisionBody([], endpoint.model), /at least one/);
  const encode = (content) => envisionBody([{ role: "user", content }], endpoint.model);
  for (const role of ["developer", "function", "unknown"]) assert.throws(() => envisionBody([{ role, content: "" }], endpoint.model));
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,fixture" } };
  for (const parts of [[image], [{ type: "text", text: "caption" }, image]]) assert.throws(() => encode(parts), /text only/);
  assert.throws(() => encode({ text: "bad" }), /plain text/);
  assert.throws(() => envisionBody(Array(2), endpoint.model), /text messages/);
});

test("bad token, model, URL, version or dialect cannot dispatch a request", async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return answer(); };
  for (const apiKey of ["", "Bearer abc", "foo bar", "abc\r\n", "a=b", "a".repeat(32769)]) await assert.rejects(call({ endpoint: { ...endpoint, apiKey } }), /token/);
  assert.doesNotThrow(() => checkEnvisionToken("a".repeat(32768)));
  for (const fields of [{ model: "two  spaces" }, { model: "line\nbreak" }, { model: " padded" }, { model: "x".repeat(65) }, { model: "" }, { dialect: undefined }, { dialect: "bogus" }, { apiUrl: "https://other.invalid" },
    { apiUrl: ENVISION_URL.replace("2.3.0", "2.3.1") }]) await assert.rejects(call({ endpoint: { ...endpoint, ...fields } }));
  assert.equal(calls, 0);
  assert.equal(envisionTimeout(), 90);
  assert.equal(envisionTimeout("300"), 300);
  for (const seconds of [0, 301, "1.5", "bad"]) assert.throws(() => envisionTimeout(seconds));
  assert.throws(() => normalizeConfigValue("API_URL", "https://example.org/v1?a=b"));
  assert.throws(() => normalizeConfigValue("MODEL", "another model"));
});

test("only a single nonblank JSON value within both byte limits can reach the sink", async () => {
  const limit = "𝛼".repeat(65536);
  globalThis.fetch = async () => answer(limit);
  assert.equal((await call()).text, limit);
  const seen = [];
  for (const body of ["null", "[]", "{}", "bad", '{"value":123}', '{"value":"  "}', '{"value":"OK","extra":1}',
    '{"value":"ok","value":"bad"}', JSON.stringify({ value: limit + "!" }), new Uint8Array([0xff]),
    " ".repeat(1024 * 1024) + '{"value":"a"}']) {
    let attempts = 0;
    globalThis.fetch = async () => { attempts++; return new Response(body); };
    await assert.rejects(call({ retries: 2 }, (text) => seen.push(text)), /Envision/);
    assert.equal(attempts, 1);
  }
  assert.deepEqual(seen, []);
});

test("the raw limit is inclusive and an oversized streaming body is cancelled early", async () => {
  const body = '{"value":"ok"}'.padEnd(1024 * 1024);
  globalThis.fetch = async () => new Response(body);
  assert.equal((await call()).text, "ok");
  let cancelled = false;
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from(body));
      controller.enqueue(Buffer.from(" "));
    },
    cancel() { cancelled = true; },
  }));
  await assert.rejects(call({ retries: 1 }, assert.fail), /1 MiB/);
  assert.equal(cancelled, true);
});

test("no retries or leaked secrets on permanent failures. Check distinguishes auth, query and request errors", async () => {
  const marker = "sensitive-long-token-like-string";
  for (const [status, kind] of [[201, "other"], [302, "other"], [400, "bad_request"], [401, "authentication"], [403, "permission_denied"],
    [404, "not_found"], [408, "other"], [409, "other"], [425, "other"]]) {
    let count = 0;
    globalThis.fetch = async () => { count++; return new Response(marker + token, { status, statusText: marker }); };
    await assert.rejects(call({ retries: 3 }), (error) => {
      assert.equal(error.status, status);
      assert.equal(error.failureKind, kind);
      for (const secret of [marker, token]) assert.ok(!(error.message + JSON.stringify(error)).includes(secret));
      return true;
    });
    const result = await checkProviderFields(endpoint, { listModels: assert.fail });
    assert.equal(result.kind, kind);
    assert.equal(checkPassed(result), false);
    assert.equal(result.auth, [401, 403].includes(status) ? "rejected" : "unknown");
    assert.ok(result.message.includes(String(status)));
    assert.equal(count, 2);
  }
});

test("optional capabilities check uses only fixed prompts and a simulated tool result", async () => {
  const controller = createProvidersController({ chats: {} });
  const history = [];
  const replies = ["BLUE", 'wingman: list_files({"path":"."})', "Done"];
  globalThis.fetch = async (_, { body }) => {
    history.push(JSON.parse(JSON.parse(body).parameters.userMessage).messages);
    return answer(replies.shift());
  };
  const { toolMode, ...fields } = endpoint;
  const result = await controller.check({ ...fields, probe: "capabilities" });
  assert.equal(result.followed, true);
  assert.equal(result.bridge, true);
  assert.deepEqual(history[0].map(({ role }) => role), ["system", "user"]);
  assert.equal(history.length, 3);
  assert.match(JSON.stringify(history[2]), /notes\.txt/);
  assert.ok(!JSON.stringify(history).includes(home));
  assert.equal(result.toolMode, toolMode);
  await assert.rejects(controller.save({ ...fields, probe: "capabilities" }), /Invalid provider/);
  globalThis.fetch = async () => answer("GREEN");
  const failed = await controller.check({ ...fields, probe: "capabilities" });
  assert.equal(failed.followed, false);
  assert.equal(failed.bridge, false);
  assert.equal(checkPassed(failed), false);
});

test("transient failures use the shared retry budget and Retry-After", async () => {
  const retry = [];
  globalThis.fetch = async () => {
    if (!retry.length) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    if (retry.length < 3) return new Response("", { status: retry.length === 1 ? 429 : 503, headers: { "Retry-After": "0" } });
    return answer();
  };
  assert.equal((await call({ retries: 3, onRetry: (event) => retry.push(event) })).text, "OK");
  assert.deepEqual(retry.map(({ reason }) => reason), ["Connection error", "HTTP 429", "HTTP 503"]);
  assert.deepEqual(retry.slice(1).map(({ delay }) => delay), [0, 0]);
});

test("cancellation and deadline stop a blocking query without replay", async () => {
  let count = 0;
  globalThis.fetch = (_, { signal }) => new Promise((resolve, reject) => {
    count++;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const controller = new AbortController();
  const pending = call({}, assert.fail, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  const keepAlive = setTimeout(() => {}, 2000);
  try { await assert.rejects(call({ timeoutMs: 15 }, assert.fail), { name: "TimeoutError" }); }
  finally { clearTimeout(keepAlive); }
  assert.equal(count, 2);
});

test("desktop setup, saved keys, restarts, selection, windows and compatible routes", async () => {
  const values = { service: "envision", apiUrl: ENVISION_URL, apiKey: "x".repeat(32768), model: ENVISION_MODELS[1] };
  const controller = createProvidersController({ chats: { afterSettingsChange() {}, providersInUse: () => ({ ids: new Set() }) } });
  let calls = 0;
  globalThis.fetch = async (_, { body }) => {
    calls++;
    const { parameters } = JSON.parse(body);
    assert.equal(parameters.modelChoice, values.model);
    if (calls === 1) assert.deepEqual(JSON.parse(parameters.userMessage).messages, [{ role: "user", content: "Reply with OK" }]);
    return answer();
  };
  const result = await controller.check(checkFields(values, values.model));
  assert.equal(checkPassed(result), true);
  assert.equal(result.toolMode, "bridge");
  const fields = { ...saveFields(values, result), timeoutSeconds: "177", contextTokens: "12000" };
  const view = await controller.save({ ...fields, toolMode: "native" });
  assert.ok(!JSON.stringify(view).includes(values.apiKey));
  const saved = view.providers[0];
  assert.equal(saved.toolMode, "bridge");
  assert.equal(saved.timeoutSeconds, 177);
  assert.deepEqual(await controller.models(saved.id), ENVISION_MODELS);
  assert.equal(calls, 1);
  const selection = { providerId: saved.id, model: values.model };
  assert.deepEqual(validSelection(selection), selection);
  assert.equal(store.providerWindow(store.findProvider(saved.id), values.model), 12000);
  assert.throws(() => store.activateProvider(saved.id, "other"));
  assert.throws(() => store.updateActiveProvider({ toolMode: "native" }));
  const active = store.activateProvider(saved.id, values.model);
  const config = store.providerConfigValues(active);
  saveConfig(config);
  for (const key of Object.keys(config)) delete process.env[key];
  await loadConfig({});
  assert.equal(process.env.API_DIALECT, "envision");
  assert.equal(process.env.TOOL_MODE, "bridge");
  assert.equal(process.env.MODEL, values.model);
  assert.deepEqual(await fetchAvailableModels(), ENVISION_MODELS);
  const plan = requestPlan(process.env, store.readProviders, selection);
  assert.equal(plan.endpoint.timeoutSeconds, 177);
  assert.equal(store.sameEndpoint(ENVISION_URL, ENVISION_URL + "&extra=1"), false);
  await assert.rejects(controller.check({ ...checkFields(values, values.model), apiKey: "", id: saved.id, apiUrl: ENVISION_URL + "&extra=1" }), /approved/);
  const profile = planProfile(plan, process.env, { promptCaching: true });
  assert.equal(profile.cache, "none");
  assert.equal(profile.cacheMarkers, false);
  assert.equal(profile.acceptsOutputCap, false);
  assert.deepEqual(profile.layout, { role: "user", at: "final" });
  for (const options of [{}, { selection }]) assert.equal((await balancedLlmCall(messages, undefined, null, options)).text, "OK");
  const other = store.saveProvider({ ...endpoint, model: values.model, name: "Second" });
  store.saveProvider({ name: "Gateway", apiUrl: "https://example.invalid/v1", apiKey: token, toolMode: "bridge", model: values.model });
  store.setBalancing(true);
  const routes = requestPlan().routes;
  assert.deepEqual(routes.map((route) => route.id), [saved.id, other.id]);
  assert.ok(routes.every((route) => route.dialect === "envision"));
  assert.equal((await balancedLlmCall(messages, undefined, null, { balancer: createBalancer() })).text, "OK");
  assert.equal(calls, 4);
  const elsewhere = { ...config, API_URL: "https://example.invalid/v1", API_DIALECT: "openai" };
  Object.assign(process.env, elsewhere);
  delete process.env.API_KEY;
  await assert.rejects(loadConfig({}), /address changed/);
  Object.assign(process.env, config);
});

test("Wingman's bridge accepts a complete call and sends the tool result as text", async () => {
  const profile = planProfile({ endpoint });
  let count = 0;
  globalThis.fetch = async (_, { body }) => {
    const { parameters } = JSON.parse(body);
    const history = JSON.parse(parameters.userMessage).messages;
    assert.ok(history.every(({ content }) => typeof content === "string"));
    if (++count === 1) return answer('wingman: list_files({"path":"."})');
    assert.match(parameters.userMessage, /fixture\.txt/);
    return answer("Done");
  };
  const probe = await probeToolCalls({ mode: "bridge", execute: () => ({ files: ["fixture.txt"] }),
    send: (history) => executeLlmCall(buildRequestMessages({ history, profile, toolDefinitions: probeDefinitions(), skills: [], guidanceEnabled: false }),
      undefined, null, { endpoint, retries: 0 }) });
  assert.equal(probe.ok, true);
  assert.equal(count, 2);
});

test("an added model is saved only after a query with it answers, and can be chosen and removed", async () => {
  const chats = { afterSettingsChange() {}, providersInUse: () => ({ ids: new Set() }), assertNoneWorking() {}, configured: true,
    settingsChat: () => ({ agent: { useProvider() {} } }) };
  const controller = createProvidersController({ chats });
  const asked = [];
  const refused = new Set(["Not Served"]);
  globalThis.fetch = async (_, { body }) => {
    const { modelChoice } = JSON.parse(body).parameters;
    asked.push(modelChoice);
    return refused.has(modelChoice) ? new Response("", { status: 400 }) : answer();
  };
  const { toolMode, ...fields } = endpoint;
  // A check that passed vouches for the name: saving sends no second query.
  assert.equal((await controller.check({ ...fields, model: "Claude 9 Nova" })).auth, "ok");
  let view = await controller.save({ ...fields, name: "Added", model: "Claude 9 Nova", envisionModels: "Claude 9 Nova" });
  assert.deepEqual(asked, ["Claude 9 Nova"]);
  let saved = view.providers.find((provider) => provider.name === "Added");
  assert.deepEqual(saved.addedModels, ["Claude 9 Nova"]);
  assert.deepEqual(saved.models, ["Claude 9 Nova", ...ENVISION_MODELS]);
  assert.deepEqual(await controller.models(saved.id), [...ENVISION_MODELS, "Claude 9 Nova"]);
  assert.equal(store.matchModel(store.findProvider(saved.id), "Claude 9 Nova"), "Claude 9 Nova");
  assert.deepEqual(validSelection({ providerId: saved.id, model: "Claude 9 Nova" }), { providerId: saved.id, model: "Claude 9 Nova" });
  assert.equal(store.activateProvider(saved.id, "Claude 9 Nova").model, "Claude 9 Nova");
  assert.equal(store.providerConfigValues(store.activateProvider(saved.id, "Claude 9 Nova")).MODEL, "Claude 9 Nova");
  // An unchecked name is checked on save; one the query refuses is not added.
  await assert.rejects(controller.save({ ...fields, id: saved.id, apiKey: "", envisionModels: "Claude 9 Nova\nNot Served" }), /Not Served was not added/);
  assert.deepEqual(asked, ["Claude 9 Nova", "Not Served"]);
  await controller.save({ ...fields, id: saved.id, apiKey: "", envisionModels: "Claude 9 Nova\nGemini 5 (preview)" });
  assert.deepEqual(asked, ["Claude 9 Nova", "Not Served", "Gemini 5 (preview)"]);
  assert.deepEqual(store.addedEnvisionModels(store.findProvider(saved.id)), ["Claude 9 Nova", "Gemini 5 (preview)"]);
  for (const names of ["two  spaces", "bad\tname", "x".repeat(65)]) await assert.rejects(controller.save({ ...fields, id: saved.id, apiKey: "", envisionModels: names }), /model name/);
  // Removing a name takes it out of the picker; a name not offered cannot be chosen.
  view = await controller.save({ ...fields, id: saved.id, apiKey: "", model: ENVISION_MODELS[0], envisionModels: "" });
  saved = view.providers.find((provider) => provider.id === saved.id);
  assert.deepEqual(saved.addedModels, []);
  assert.ok(!saved.models.includes("Claude 9 Nova"));
  assert.throws(() => store.activateProvider(saved.id, "Claude 9 Nova"), /does not offer/);
  await assert.rejects(controller.save({ ...fields, id: saved.id, apiKey: "", model: "Claude 9 Nova" }), /Add Claude 9 Nova/);
  assert.equal(asked.length, 3);
});

test("an Envision request budget never exceeds what fits in 256 KiB, whatever the window", () => {
  assert.equal(ENVISION_REQUEST_CHARS, 196_608);
  const tunables = { maxTokens: null };
  // An unknown window is taken as the request limit rather than 32,000 tokens.
  const unknown = resolveContextBudget(tunables, { requestLimit: ENVISION_REQUEST_CHARS });
  assert.deepEqual(unknown, { chars: ENVISION_REQUEST_CHARS, tokens: null, source: "request-limit" });
  assert.match(describeContextBudget(unknown, "GPT-5.6 Sol"), /196,608 characters per request for GPT-5\.6 Sol \(Envision takes at most 256 KiB per request\)/);
  // A large saved window gives way to it; a smaller one is kept.
  assert.equal(resolveContextBudget(tunables, { configured: 400_000, requestLimit: ENVISION_REQUEST_CHARS }).source, "request-limit");
  const small = resolveContextBudget(tunables, { configured: 20_000, requestLimit: ENVISION_REQUEST_CHARS });
  assert.equal(small.source, "model");
  assert.ok(small.chars < ENVISION_REQUEST_CHARS);
  // Other providers are unaffected.
  assert.equal(resolveContextBudget(tunables, { configured: 400_000 }).source, "model");
});

test("estimated usage is recorded and labelled but never calibrates the request budget", () => {
  const usage = createUsageTracker({ ledger: false });
  const recorded = usage.record({ prompt_tokens: 1000, completion_tokens: 50, estimated: true }, { requestChars: 4000, model: ENVISION_MODELS[0] });
  assert.equal(recorded.estimated, true);
  assert.equal(usage.charsPerToken, null);
  assert.equal(formatUsage(usage.session), "~1.1k tokens (estimated)");
  usage.record({ prompt_tokens: 1000, completion_tokens: 50 }, { requestChars: 4000 });
  assert.equal(usage.charsPerToken, 4);
  assert.equal(formatUsage(usage.session), "~2.1k tokens");
  const path = join(home, "usage-estimated.json");
  recordLedger({ input: 1000, output: 50, cached: 0, reasoning: 0, estimated: true }, null, { model: ENVISION_MODELS[0], path });
  recordLedger({ input: 10, output: 5, cached: 0, reasoning: 0, estimated: false }, null, { model: "gpt-x", path });
  flushLedger(path);
  const report = usageReport("24h", { path });
  assert.deepEqual([report.totals.requests, report.totals.estimated, report.totals.input], [2, 1, 1010]);
  assert.deepEqual(report.models.map(({ model }) => model), [ENVISION_MODELS[0], "gpt-x"]);
});

test("a request that still exceeds the limit after the budget is fitted and the chat is told", async () => {
  const notices = [];
  let size = 0;
  globalThis.fetch = async (_, { body }) => { size = sent(body).bytes; return answer(); };
  const history = [{ role: "system", content: "rules" }, { role: "user", content: "é".repeat(200_000) }, { role: "assistant", content: "ok" }, { role: "user", content: "next" }];
  const result = await call({ retries: 0, onNotice: (text) => notices.push(text) }, undefined, undefined);
  assert.equal(result.text, "OK");
  await executeLlmCall(history, undefined, null, { endpoint, retries: 0, onNotice: (text) => notices.push(text) });
  assert.ok(size <= KIB_256);
  assert.deepEqual(notices, ["To stay within Envision's 256 KiB request limit, Wingman left out 2 earlier messages in this request. The saved conversation is unchanged."]);
});
