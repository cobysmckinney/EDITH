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
const { envisionBody, checkEnvisionToken, envisionTimeout } = await import("../src/envision.js");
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
  const result = await executeLlmCall(history, (text) => seen.push(text), null, { endpoint, retries: 0, mode: "native",
    tools: [{}], tuning: { temperature: 1, topP: 1, reasoningEffort: "high", maxTokens: 42 }, onUsage: assert.fail });
  assert.equal(count, 1);
  assert.deepEqual(seen, ["complete"]);
  assert.deepEqual(result, { message: { role: "assistant", content: "complete" }, finishReason: "stop", text: "complete" });
});

test("request limits count UTF-8 bytes and double escaping, including exact boundaries", () => {
  const encode = (content) => envisionBody([{ role: "user", content }], endpoint.model);
  const limit = "é".repeat(128 * 1024);
  assert.doesNotThrow(() => encode(limit));
  assert.throws(() => encode(limit + "a"), /256 KiB/);
  const padding = 512 * 1024 - Buffer.byteLength(encode("")) - 4 * 120000;
  const escaped = '"'.repeat(120000) + "a".repeat(padding);
  assert.equal(Buffer.byteLength(encode(escaped)), 512 * 1024);
  assert.throws(() => encode(escaped + "a"), /512 KiB/);
  assert.doesNotThrow(() => envisionBody(Array(128).fill(messages[0]), endpoint.model));
  for (const list of [[], Array(129).fill(messages[0])]) assert.throws(() => envisionBody(list, endpoint.model), /128/);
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
  for (const fields of [{ model: "other" }, { dialect: undefined }, { dialect: "bogus" }, { apiUrl: "https://other.invalid" },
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
