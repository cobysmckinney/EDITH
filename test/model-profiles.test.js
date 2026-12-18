// Model profiles (#788): one place that decides layout, caching and caps
// per provider. One test per profile, detection from each preset, the
// choice saved with a provider, and the request layout each field gives.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "wingman-profiles-"));
const originalEnv = { ...process.env };
const home = join(fixture, "home");
mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home;

const { CONFIG_DIR, CONFIG_PATH, PROVIDERS_PATH } = await import("../src/constants.js");
const { PROFILE_IDS, detectProfileId, effectiveProfileId, modelFamily, modelProfile, defaultProfile, profileChoices, profileView } = await import("../src/model-profiles.js");
const { PROVIDER_PRESETS, presetAddress } = await import("../src/provider-presets.js");
const providers = await import("../src/providers.js");
const { planProfile, requestPlan } = await import("../src/load-balancer.js");
const { acceptsMaxTokens } = await import("../src/agent/output-cap.js");
const { buildRequestMessages, BRIDGE_REMINDER } = await import("../src/protocol.js");
const { runtimeInput } = await import("../src/model-runtimes/common.js");
mkdirSync(CONFIG_DIR, { recursive: true });

beforeEach(() => {
  writeFileSync(CONFIG_PATH, "API_URL=https://gateway.example/v1\nAPI_KEY=first-key\nMODEL=model-a\nTOOL_MODE=bridge\n");
  rmSync(PROVIDERS_PATH, { force: true });
});
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

// The API profiles (#791): Wingman's instructions as a system message in
// native mode; the text bridge keeps each request self-contained.
const API = { native: { role: "system", at: "first" }, bridge: { role: "user", at: "final" } };
// The 6.4 native layout, for a provider that refuses system messages.
const USER_FIRST = { role: "user", at: "first" };
// The sign-in runtimes' bridge layout (#789): the static context as the
// runtime's system prompt, the turn context as its own marked part.
const RUNTIME_BRIDGE = { role: "system", at: "first" };

// ------------------------------------------------------------ profiles --

test("runtime-claude: the Claude Code sign-in, cached by its system prompt, no output cap", () => {
  const profile = modelProfile({ kind: "claude", model: "sonnet" }, { toolMode: "bridge" });
  assert.equal(profile.id, "runtime-claude");
  assert.equal(profile.cache, "system-prompt");
  assert.equal(profile.acceptsOutputCap, false);
  assert.deepEqual(profile.layout, RUNTIME_BRIDGE);
  assert.equal(profile.turnTail, "part");
  assert.deepEqual(profileChoices("claude"), ["runtime-claude"]);
});

test("runtime-codex: the Codex sign-in, cached by its system prompt, no output cap", () => {
  const profile = modelProfile({ kind: "codex", model: "gpt-5-codex" }, { toolMode: "bridge" });
  assert.equal(profile.id, "runtime-codex");
  assert.equal(profile.cache, "system-prompt");
  assert.equal(profile.acceptsOutputCap, false);
  assert.deepEqual(profile.layout, RUNTIME_BRIDGE);
  assert.equal(profile.turnTail, "part");
  assert.equal(profile.family, "openai-reasoning");
});

test("openai-api: a known cloud API reuses an identical prefix and takes an output cap", () => {
  const profile = modelProfile({ kind: "api", apiUrl: "https://api.openai.com/v1", model: "gpt-4.1" }, { toolMode: "native" });
  assert.equal(profile.id, "openai-api");
  assert.equal(profile.cache, "prefix");
  assert.equal(profile.acceptsOutputCap, true);
  assert.deepEqual(profile.layout, API.native);
});

test("gateway: an unknown address, no caching assumed, today's self-contained bridge layout", () => {
  const profile = modelProfile({ kind: "api", apiUrl: "https://gateway.example/v1" }, { toolMode: "bridge" });
  assert.equal(profile.id, "gateway");
  assert.equal(profile.cache, "none");
  assert.equal(profile.acceptsOutputCap, true);
  assert.deepEqual(profile.layout, API.bridge);
});

test("local: a server on this computer or network keeps its cache for an identical prefix", () => {
  const profile = modelProfile({ kind: "api", apiUrl: "http://192.168.1.20:3000/api" }, { toolMode: "native" });
  assert.equal(profile.id, "local");
  assert.equal(profile.cache, "local-prefix");
  assert.equal(profile.acceptsOutputCap, true);
  assert.deepEqual(profile.layout, API.native);
});

test("API profiles: a system message natively and a self-contained bridge request; the runtimes: a system prompt (#789, #791)", () => {
  const endpoints = { "runtime-claude": { kind: "claude" }, "runtime-codex": { kind: "codex" }, "openai-api": { apiUrl: "https://api.openai.com/v1" },
    envision: { dialect: "envision" }, gateway: { apiUrl: "https://gateway.example/v1" }, local: { apiUrl: "http://localhost:11434/v1" } };
  assert.deepEqual(Object.keys(endpoints).sort(), [...PROFILE_IDS].sort());
  for (const [id, endpoint] of Object.entries(endpoints)) {
    for (const toolMode of ["native", "bridge"]) {
      const profile = modelProfile(endpoint, { toolMode });
      assert.equal(profile.id, id);
      assert.equal(profile.toolMode, id === "envision" ? "bridge" : toolMode);
      const runtime = id.startsWith("runtime-");
      assert.deepEqual(profile.layout, runtime ? RUNTIME_BRIDGE : API[profile.toolMode], `${id} ${toolMode}`);
      assert.equal(profile.turnTail, runtime ? "part" : "text");
      assert.ok(Object.isFrozen(profile));
    }
  }
});

test("OpenAI's reasoning models at OpenAI's own address get a developer message; elsewhere a system one (#791)", () => {
  const native = (endpoint) => modelProfile({ kind: "api", ...endpoint }, { toolMode: "native" }).layout;
  assert.deepEqual(native({ apiUrl: "https://api.openai.com/v1", model: "o3" }), { role: "developer", at: "first" });
  assert.deepEqual(native({ apiUrl: "https://api.openai.com/v1", model: "gpt-5-mini" }), { role: "developer", at: "first" });
  assert.deepEqual(native({ apiUrl: "https://api.openai.com/v1", model: "gpt-4.1" }), API.native);
  assert.deepEqual(native({ apiUrl: "https://openrouter.ai/api/v1", model: "openai/o3" }), API.native);
  assert.deepEqual(modelProfile({ kind: "api", apiUrl: "https://api.openai.com/v1", model: "o3" }, { toolMode: "bridge" }).layout, API.bridge);
});

test("a provider that refuses system messages gets the instructions as user text; a runtime is unaffected", () => {
  for (const endpoint of [{ apiUrl: "https://api.openai.com/v1", model: "o3" }, { apiUrl: "http://localhost:11434/v1", model: "llama3.1" },
    { apiUrl: "https://gateway.example/v1" }]) {
    assert.deepEqual(modelProfile({ kind: "api", ...endpoint, instructionRole: "user" }, { toolMode: "native" }).layout, USER_FIRST, endpoint.apiUrl);
    assert.deepEqual(modelProfile({ kind: "api", ...endpoint, instructionRole: "user" }, { toolMode: "bridge" }).layout, API.bridge, endpoint.apiUrl);
  }
  assert.deepEqual(modelProfile({ kind: "claude", instructionRole: "user" }, { toolMode: "bridge" }).layout, RUNTIME_BRIDGE);
  // From the provider's saved flag, or from a refusal in this process.
  const plan = { endpoint: { kind: "api", apiUrl: "http://localhost:11434/v1", toolMode: "native" }, model: "llama3.1",
    provider: { kind: "api", instructionRole: "user" } };
  assert.deepEqual(planProfile(plan, {}, {}).layout, USER_FIRST);
  const plain = { ...plan, provider: { kind: "api" } };
  assert.deepEqual(planProfile(plain, {}, {}).layout, API.native);
  assert.deepEqual(planProfile(plain, {}, { refusesInstructions: true }).layout, USER_FIRST);
});

// ----------------------------------------------------------- detection --

test("each preset of the provider editor is detected as its profile", () => {
  const expected = { openai: "openai-api", openrouter: "openai-api", azure: "openai-api", "azure-government": "openai-api", anthropic: "openai-api",
    google: "openai-api", palantir: "gateway", "envision-google": "gateway", envision: "envision", ollama: "local", lmstudio: "local", "google-other": "gateway" };
  assert.deepEqual(PROVIDER_PRESETS.map((preset) => preset.id).sort(), Object.keys(expected).sort(), "a new preset needs its profile here");
  for (const preset of PROVIDER_PRESETS) {
    const apiUrl = presetAddress(preset, "my-resource");
    assert.equal(detectProfileId({ kind: "api", apiUrl, dialect: preset.dialect }), expected[preset.id], preset.id);
  }
});

test("other addresses: this computer and private networks are local, the rest a gateway", () => {
  for (const apiUrl of ["http://localhost:8080/v1", "http://127.0.0.1:5000/v1", "http://[::1]:8000/v1", "http://10.0.0.5/v1",
    "http://172.20.1.1:3000/api", "http://192.168.0.10/v1", "http://llm.local:8000/v1", "http://[fd12:3456::1]:8000/v1"]) {
    assert.equal(detectProfileId({ apiUrl }), "local", apiUrl);
  }
  for (const apiUrl of ["https://chat.example.org/api", "http://172.32.0.1/v1", "https://8.8.8.8/v1", "not a url", ""]) {
    assert.equal(detectProfileId({ apiUrl }), "gateway", apiUrl);
  }
  assert.equal(detectProfileId({ kind: "claude", apiUrl: "http://localhost/v1" }), "runtime-claude", "the kind decides first");
});

test("model family: OpenAI's reasoning models, with or without a vendor prefix", () => {
  for (const model of ["o1", "o3-mini", "o4-mini", "gpt-5", "gpt-5.1-codex", "openai/o3", "OpenAI/GPT-5-mini"]) assert.equal(modelFamily(model), "openai-reasoning", model);
  for (const model of ["gpt-4.1", "gpt-4o", "claude-sonnet-4", "llama3.1:8b", "omni-moderation", "", undefined]) assert.equal(modelFamily(model), "default", String(model));
});

test("a chosen profile wins where it suits the kind; otherwise the detected one is used", () => {
  assert.deepEqual(effectiveProfileId({ apiUrl: "https://chat.example.org/api", profile: "local" }), { id: "local", detected: "gateway", chosen: "local" });
  assert.deepEqual(effectiveProfileId({ apiUrl: "https://chat.example.org/api", profile: "runtime-claude" }), { id: "gateway", detected: "gateway", chosen: null });
  assert.deepEqual(effectiveProfileId({ kind: "codex", profile: "local" }), { id: "runtime-codex", detected: "runtime-codex", chosen: null });
  assert.deepEqual(effectiveProfileId({ apiUrl: "https://chat.example.org/api", profile: "unknown" }), { id: "gateway", detected: "gateway", chosen: null });
});

test("without a provider, requests use the gateway profile in the given tool mode", () => {
  assert.equal(defaultProfile("native").id, "gateway");
  assert.equal(defaultProfile("native").toolMode, "native");
  assert.equal(defaultProfile("anything").toolMode, "bridge");
  assert.equal(defaultProfile("native", { promptCaching: true }).cacheMarkers, true);
  assert.equal(defaultProfile("native").cacheMarkers, false);
});

// ------------------------------------------------- saved with a provider --

test("a provider keeps the profile chosen for it; blank goes back to the detected one", () => {
  const saved = providers.saveProvider({ name: "Open WebUI", apiUrl: "https://chat.example.org/api", apiKey: "k", toolMode: "native", model: "qwen3", profile: "local" });
  assert.equal(saved.profile, "local");
  let view = providers.providersView(providers.readProviders(), "qwen3").providers.find((entry) => entry.id === saved.id);
  assert.equal(view.modelProfile.id, "local");
  assert.equal(view.modelProfile.chosen, "local");
  assert.equal(view.modelProfile.detected, "gateway");
  assert.deepEqual(view.modelProfile.choices.map((choice) => choice.id), ["openai-api", "gateway", "local"]);
  assert.doesNotMatch(JSON.stringify(view), /"k"/, "no key in the view");

  // Other edits keep it; the stored entry has only the id.
  providers.saveProvider({ id: saved.id, name: "Renamed", apiUrl: "https://chat.example.org/api", apiKey: "", toolMode: "native" });
  providers.updateActiveProvider({ toolMode: "bridge" }, undefined, saved.id);
  const stored = JSON.parse(readFileSync(PROVIDERS_PATH, "utf8")).providers.find((entry) => entry.id === saved.id);
  assert.equal(stored.profile, "local");

  providers.saveProvider({ id: saved.id, name: "Renamed", apiUrl: "https://chat.example.org/api", apiKey: "", profile: "" });
  view = providers.providersView(providers.readProviders()).providers.find((entry) => entry.id === saved.id);
  assert.equal(view.profile, undefined);
  assert.equal(view.modelProfile.id, "gateway");
  assert.equal(view.modelProfile.chosen, null);
});

test("a provider keeps what the connection check found about system messages while its address stays (#791)", () => {
  const saved = providers.saveProvider({ name: "Strict", apiUrl: "http://localhost:8080/v1", apiKey: "k", toolMode: "native", model: "m", instructionRole: "user" });
  assert.equal(saved.instructionRole, "user");
  // Other edits keep it; a check that found the system message taken clears it.
  providers.saveProvider({ id: saved.id, name: "Renamed", apiUrl: "http://localhost:8080/v1", apiKey: "", toolMode: "native" });
  providers.updateActiveProvider({ toolMode: "native" }, undefined, saved.id);
  let stored = JSON.parse(readFileSync(PROVIDERS_PATH, "utf8")).providers.find((entry) => entry.id === saved.id);
  assert.equal(stored.instructionRole, "user");
  providers.saveProvider({ id: saved.id, name: "Renamed", apiUrl: "http://localhost:8080/v1", apiKey: "", instructionRole: "" });
  stored = JSON.parse(readFileSync(PROVIDERS_PATH, "utf8")).providers.find((entry) => entry.id === saved.id);
  assert.equal("instructionRole" in stored, false);
  // A new address drops it: the finding belonged to the old one.
  providers.saveProvider({ id: saved.id, name: "Renamed", apiUrl: "http://localhost:8080/v1", apiKey: "", instructionRole: "user" });
  providers.saveProvider({ id: saved.id, name: "Moved", apiUrl: "http://localhost:9090/v1", apiKey: "k2" });
  stored = JSON.parse(readFileSync(PROVIDERS_PATH, "utf8")).providers.find((entry) => entry.id === saved.id);
  assert.equal("instructionRole" in stored, false);
  // Only "user" is kept; anything else is dropped when read.
  assert.equal(providers.saveProvider({ name: "Odd", apiUrl: "http://localhost:7070/v1", apiKey: "k", instructionRole: "system" }).instructionRole, undefined);
});

test("a profile that does not suit the provider is refused when saved and ignored when read", () => {
  assert.throws(() => providers.saveProvider({ name: "Gateway", apiUrl: "https://gateway.example/v1", apiKey: "k", profile: "runtime-claude" }), /model profile/);
  // A sign-in runtime has one profile: nothing is saved for it.
  const runtime = providers.saveProvider({ kind: "claude", model: "sonnet", profile: "runtime-claude" });
  assert.equal(runtime.profile, undefined);
  writeFileSync(PROVIDERS_PATH, JSON.stringify({ version: 1, active: "p1", providers: [
    { id: "p1", name: "A", apiUrl: "https://gateway.example/v1", apiKey: "k", toolMode: "bridge", models: ["m"], profile: "runtime-codex" },
    { id: "p2", name: "B", apiUrl: "https://other.example/v1", apiKey: "k", toolMode: "bridge", models: ["m"], profile: "a-later-profile" },
  ] }));
  const state = providers.readProviders();
  assert.deepEqual(state.providers.map((entry) => entry.profile), [undefined, undefined]);
});

test("profileView offers only API profiles to an API provider and none to choose for a runtime", () => {
  assert.deepEqual(profileView({ kind: "codex" }).choices.map((choice) => choice.id), ["runtime-codex"]);
  const view = profileView({ apiUrl: "http://localhost:1234/v1" });
  assert.equal(view.id, "local");
  assert.equal(view.chosen, null);
  assert.ok(view.description.length > 10);
});

// --------------------------------------------------- request's profile --

test("a request's profile comes from its provider, with the chosen profile and the chat's tool mode", () => {
  const saved = providers.saveProvider({ name: "Open WebUI", apiUrl: "https://chat.example.org/api", apiKey: "k", toolMode: "native", model: "qwen3", profile: "local" });
  const env = { API_URL: "https://gateway.example/v1", MODEL: "model-a", TOOL_MODE: "bridge" };
  const own = planProfile(requestPlan(env, providers.readProviders, { providerId: saved.id, model: "qwen3" }), env, { toolMode: "bridge", promptCaching: true });
  assert.equal(own.id, "local");
  assert.equal(own.toolMode, "bridge", "the chat's tool mode, not the provider's");
  assert.equal(own.cacheMarkers, true);
  const fallback = planProfile(requestPlan(env, providers.readProviders, null), env);
  assert.equal(fallback.id, "gateway");
  assert.equal(fallback.toolMode, "bridge");
  const runtime = planProfile(null, { MODEL_RUNTIME: "claude", MODEL: "sonnet" });
  assert.equal(runtime.id, "runtime-claude");
});

test("the output cap follows the profile: sent to API endpoints, never to a sign-in runtime", () => {
  assert.equal(acceptsMaxTokens(null, { env: { MODEL_RUNTIME: "api", API_URL: "https://gateway.example/v1" }, read: () => { throw new Error("none"); } }), true);
  assert.equal(acceptsMaxTokens(null, { env: { MODEL_RUNTIME: "codex" }, read: () => { throw new Error("none"); } }), false);
  const runtime = providers.saveProvider({ kind: "claude", model: "sonnet" });
  assert.equal(acceptsMaxTokens({ providerId: runtime.id, model: "sonnet" }, { env: { API_URL: "https://gateway.example/v1" } }), false);
});

// ------------------------------------------------------- the layout --

const history = [{ role: "user", content: "Read notes.txt" }];
const build = (profile) => buildRequestMessages({ history, profile, guidance: "", guidanceEnabled: false, skills: [], categories: {}, turnState: { now: new Date(0) } });
const text = (message) => typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("");

test("an API profile builds exactly what the tool mode alone built", () => {
  for (const mode of ["native", "bridge"]) {
    for (const promptCaching of [false, true]) {
      const legacy = buildRequestMessages({ history, mode, promptCaching, guidance: "", guidanceEnabled: false, skills: [], categories: {}, turnState: { now: new Date(0) } });
      for (const endpoint of [{ apiUrl: "https://api.openai.com/v1" }, { apiUrl: "http://localhost:11434/v1" }]) {
        assert.deepEqual(build(modelProfile(endpoint, { toolMode: mode, promptCaching })), legacy, `${JSON.stringify(endpoint)} ${mode} ${promptCaching}`);
      }
    }
  }
});

test("the layout field decides where the client context goes", () => {
  const native = build(defaultProfile("native"));
  assert.equal(native.length, 2);
  assert.equal(native[0].role, "system");
  assert.ok(text(native[0]).startsWith("WINGMAN LOCAL CLIENT CONTEXT"));
  // The 6.4 layout: merged into the first user message.
  const userFirst = build({ ...defaultProfile("native"), layout: USER_FIRST });
  assert.equal(userFirst.length, 1);
  assert.ok(text(userFirst[0]).startsWith("WINGMAN LOCAL CLIENT CONTEXT"));
  assert.match(text(userFirst[0]), /Read notes\.txt/);
  const bridge = build(defaultProfile("bridge"));
  assert.match(text(bridge.at(-1)), /CURRENT USER REQUEST[^]*Read notes\.txt$/);
  assert.ok(text(bridge.at(-1)).includes(BRIDGE_REMINDER));

  // A system or developer layout (#789, #791): its own leading message,
  // which a sign-in runtime lifts into its system prompt.
  for (const role of ["system", "developer"]) {
    const profile = { ...defaultProfile("bridge"), layout: { role, at: "first" } };
    const messages = build(profile);
    assert.equal(messages[0].role, role);
    assert.ok(text(messages[0]).startsWith("WINGMAN LOCAL CLIENT CONTEXT"));
    assert.equal(messages[1].role, "user");
    assert.doesNotMatch(text(messages[1]), /WINGMAN LOCAL CLIENT CONTEXT|CURRENT USER REQUEST/);
    assert.ok(runtimeInput(messages).instructions.startsWith("WINGMAN LOCAL CLIENT CONTEXT"));
    const marked = build({ ...profile, cacheMarkers: true });
    assert.deepEqual(marked[0].content[0].cache_control, { type: "ephemeral" });
  }
});

test("attached images go with the current request in either layout", () => {
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
  const withImage = (profile) => buildRequestMessages({ history, profile, guidance: "", guidanceEnabled: false, skills: [], categories: {},
    turnState: { now: new Date(0), currentImages: [image] } });
  for (const profile of [defaultProfile("native"), defaultProfile("bridge"), { ...defaultProfile("bridge"), layout: { role: "system", at: "first" } }]) {
    const parts = withImage(profile).flatMap((message) => Array.isArray(message.content) ? message.content : []);
    assert.equal(parts.filter((part) => part.type === "image_url").length, 1, `${profile.toolMode} ${profile.layout.at}`);
  }
});

// ------------------------------------------------- sign-in runtimes (#789) --

const RESULT = "WINGMAN HOST RESULT\nRequested operation: read_file\nArguments: {\"path\":\"notes.txt\"}\nResult: {\"content\":\"hello\"}";
const rounds = [
  [{ role: "user", content: "Read notes.txt" }],
  [{ role: "user", content: "Read notes.txt" }, { role: "assistant", content: "edith: read_file({\"path\":\"notes.txt\"})" }, { role: "user", content: RESULT }],
];
const runtimeRequest = (items, categories = {}, extra = {}) => buildRequestMessages({ history: items, profile: modelProfile({ kind: "claude" }, { toolMode: "bridge" }),
  guidance: "", guidanceEnabled: false, skills: [], categories, turnState: { now: new Date(0), ...extra } });

test("a sign-in runtime gets the static context as its system prompt, the same every round and in every approval mode", () => {
  const ask = { "Tool approval": "required", "Approval mode": "ASK MODE. Every call waits." };
  const auto = { "Tool approval": "autonomous (no host confirmation)", "Approval mode": "AUTO MODE. Changes run.", "Resumed history": "History was resumed." };
  const inputs = [runtimeRequest(rounds[0], ask), runtimeRequest(rounds[1], ask), runtimeRequest(rounds[1], auto)].map(runtimeInput);
  assert.ok(inputs[0].instructions.startsWith("WINGMAN LOCAL CLIENT CONTEXT"));
  for (const input of inputs) {
    assert.equal(input.instructions, inputs[0].instructions, "byte-identical across rounds and an approval-mode switch");
    assert.doesNotMatch(input.instructions, /\n(?:TOOL APPROVAL|APPROVAL MODE|RESUMED HISTORY)\n|WINGMAN TURN CONTEXT \(/);
  }
  // The approval mode and the resume notice are in the turn context, after the conversation.
  const tail = (input) => input.text.slice(input.text.indexOf("WINGMAN TURN CONTEXT"));
  assert.match(tail(inputs[1]), /TOOL APPROVAL\nrequired\. [^]*APPROVAL MODE\nASK MODE/);
  assert.match(tail(inputs[2]), /TOOL APPROVAL\nautonomous [^]*APPROVAL MODE\nAUTO MODE[^]*RESUMED HISTORY\nHistory was resumed\./);
  assert.ok(inputs[1].text.indexOf("WINGMAN HOST RESULT") < inputs[1].text.indexOf("WINGMAN TURN CONTEXT"));
  assert.ok(tail(inputs[1]).includes(BRIDGE_REMINDER));
});

test("a sign-in runtime's turn context is its own marked part, kept out of the history the next request repeats", () => {
  const first = runtimeRequest(rounds[0]);
  assert.equal(first[0].role, "system");
  const last = first.at(-1).content;
  assert.ok(Array.isArray(last) && last.at(-1).text.startsWith("WINGMAN TURN CONTEXT"));
  // In the next round the same message is history: its block reads the same,
  // and the previous request's cache mark is a block boundary of this one (#790).
  const [previous, next] = [runtimeInput(first), runtimeInput(runtimeRequest(rounds[1]))];
  const repeated = previous.blocks.slice(0, -1);
  assert.deepEqual(next.blocks.slice(0, repeated.length).map((block) => block.text), repeated.map((block) => block.text));
  assert.ok(repeated.at(-1).cache);
  // The host-result footer is in the tail, after the latest results, not in their block.
  assert.match(next.blocks.at(-2).text, /^### user\nWINGMAN HOST RESULT[^]*\n\n$/);
  assert.doesNotMatch(next.blocks.at(-2).text, /user-operated Wingman client/);
  assert.match(next.blocks.at(-1).text, /^This result was produced by the user-operated Wingman client[^]*\n\nWINGMAN TURN CONTEXT \(/);
  // An API profile still appends it to the last message's text.
  const gateway = buildRequestMessages({ history: rounds[0], profile: defaultProfile("bridge"), guidance: "", guidanceEnabled: false, skills: [], categories: {}, turnState: { now: new Date(0) } });
  assert.equal(typeof gateway.at(-1).content, "string");
});

test("runtime input numbers images in history order, before any in the turn context", () => {
  const image = (data) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${data}` } });
  const messages = runtimeRequest([{ role: "user", content: "Look at this" }], {}, { currentImages: [image("QQ==")] });
  // A screenshot sent with this step only joins the final message after the turn context.
  messages.at(-1).content.push(image("Qg=="));
  const input = runtimeInput(messages);
  assert.deepEqual(input.images, ["data:image/png;base64,QQ==", "data:image/png;base64,Qg=="]);
  assert.ok(input.text.indexOf("[Attached image 1]") < input.text.indexOf("WINGMAN TURN CONTEXT"));
  assert.ok(input.text.indexOf("[Attached image 2]") > input.text.indexOf("WINGMAN TURN CONTEXT"));
});

// #790: the footer that frames host results follows only the latest ones.
test("the host-result footer follows the latest results only", () => {
  const footer = /This result was produced by the user-operated Wingman client/g;
  const second = RESULT.replace("notes.txt", "other.txt");
  const items = [...rounds[1], { role: "assistant", content: "edith: read_file({\"path\":\"other.txt\"})" }, { role: "user", content: second }];
  for (const profile of [defaultProfile("bridge"), modelProfile({ kind: "claude" }, { toolMode: "bridge" })]) {
    const messages = buildRequestMessages({ history: items, profile, guidance: "", guidanceEnabled: false, skills: [], categories: {}, turnState: { now: new Date(0) } });
    const all = messages.map(text).join("\n");
    assert.equal(all.match(footer).length, 1, profile.id);
    assert.ok(all.indexOf("other.txt\"}\nResult") < all.search(footer), profile.id);
  }
  // Nothing after an ordinary user message.
  const plain = buildRequestMessages({ history: rounds[0], profile: defaultProfile("bridge"), guidance: "", guidanceEnabled: false, skills: [], categories: {}, turnState: { now: new Date(0) } });
  assert.equal(plain.map(text).join("\n").match(footer), null);
});
