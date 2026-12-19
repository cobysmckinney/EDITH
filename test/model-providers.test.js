import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "./helpers/fixture-home.js";

const fixture = mkdtempSync(join(tmpdir(), "edith-connections-"));
const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;
const home = join(fixture, "home");
mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home;

const { CONFIG_DIR, CONFIG_PATH, PROVIDERS_PATH, } = await import("../src/constants.js");
const providers = await import("../src/providers.js");
mkdirSync(CONFIG_DIR, { recursive: true });

beforeEach(() => {
  writeFileSync(CONFIG_PATH, "API_URL=https://gateway.example/v1\nAPI_KEY=first-key\nMODEL=model-a\nTOOL_MODE=bridge\n");
  rmSync(PROVIDERS_PATH, { force: true });
  globalThis.fetch = originalFetch;
});
after(() => {
  globalThis.fetch = originalFetch;
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  removeTree(fixture);
});

test("the existing config appears as one provider without writing anything", () => {
  const view = providers.providersView(providers.readProviders(), "model-a");
  assert.equal(view.providers.length, 1);
  assert.equal(view.active, "default");
  assert.equal(view.providers[0].apiUrl, "https://gateway.example/v1");
  assert.equal(view.providers[0].toolMode, "bridge");
  assert.equal(view.providers[0].keyConfigured, true);
  assert.doesNotMatch(JSON.stringify(view), /first-key/, "views never include keys");
  assert.throws(() => statSync(PROVIDERS_PATH));
});

test("providers save privately, keep keys on update, and switch model and tool mode together", () => {
  const added = providers.saveProvider({ name: "OpenRouter", apiUrl: "https://openrouter.ai/api/v1/", apiKey: "second-key", toolMode: "native", model: "deepseek/x" });
  assert.equal(added.apiUrl, "https://openrouter.ai/api/v1");
  if (process.platform !== "win32") assert.equal(statSync(PROVIDERS_PATH).mode & 0o777, 0o600);
  providers.saveProvider({ id: added.id, name: "OpenRouter", apiUrl: added.apiUrl, apiKey: "", toolMode: "native" });
  assert.equal(providers.findProvider(added.id).apiKey, "second-key", "a blank key keeps the saved key");
  const active = providers.activateProvider(added.id, "deepseek/y");
  assert.equal(active.model, "deepseek/y");
  assert.deepEqual(providers.findProvider(added.id).models.slice(0, 2), ["deepseek/y", "deepseek/x"]);
  assert.equal(providers.readProviders().active, added.id);
  assert.throws(() => providers.deleteProvider(added.id), /Switch to another provider/);
  providers.updateActiveProvider({ toolMode: "bridge" });
  assert.equal(providers.findProvider(added.id).toolMode, "bridge");
  assert.throws(() => providers.saveProvider({ name: "Keyless", apiUrl: "http://localhost:11434/v1", toolMode: "native" }), /Enter an API key/);
  assert.doesNotMatch(JSON.stringify(providers.providersView()), /second-key|first-key/);
});

test("the agent applies a provider to the config and process for scheduled runs", async () => {
  const { createAgent } = await import("../src/agent.js");
  const ui = { viewMode: "splash", message: () => ({}), enterConversation() {}, reset() {}, confirmTool: async () => true };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash"]) ui[name] = () => {};
  const agent = createAgent(ui, { executeLlmCall: async () => { throw new Error("unused"); }, loadCustomTools: async () => [] });
  await agent.start();
  agent.useProvider({ name: "Local", apiUrl: "http://localhost:8080/v1", apiKey: "placeholder", model: "local-model", toolMode: "native" });
  const config = readFileSync(CONFIG_PATH, "utf8");
  assert.match(config, /API_URL=http:\/\/localhost:8080\/v1/);
  assert.match(config, /API_KEY=placeholder/);
  assert.match(config, /MODEL=local-model/);
  assert.equal(process.env.MODEL, "local-model");
  assert.equal(agent.toolMode, "native");
  await agent.quit();
});

test('local sign-in providers need no API key and cannot retain one after a type change', () => {
  const local = providers.saveProvider({ kind: 'codex', model: 'codex-model' });
  assert.equal(local.kind, 'codex'); assert.equal(local.apiKey, ''); assert.equal(local.toolMode, 'bridge');
  assert.equal(providers.findProvider(local.id).kind, 'codex');
  const existing = providers.saveProvider({ name: 'API', apiUrl: 'https://example.com/v1', apiKey: 'private-key', model: 'old' });
  const converted = providers.saveProvider({ id: existing.id, kind: 'claude', model: 'sonnet' });
  assert.equal(converted.apiKey, ''); assert.equal(converted.apiUrl, '');
  assert.deepEqual(converted.models, ['sonnet']);
  assert.doesNotMatch(JSON.stringify(providers.providersView()), /private-key/);
});

test('local runtime config starts without API credentials and switching back restores API behavior', async () => {
  const { createAgent } = await import('../src/agent.js');
  const { loadConfig } = await import('../src/config.js');
  const env = { ...process.env };
  try {
    delete process.env.API_KEY; delete process.env.API_URL; delete process.env.MODEL;
    process.env.MODEL_RUNTIME = 'codex';
    writeFileSync(CONFIG_PATH, 'MODEL_RUNTIME=codex\nMODEL=test-model\nTOOL_MODE=native\n');
    const ui = { viewMode: 'splash', message: () => ({}), enterConversation() {}, reset() {},
      ask() { throw new Error('Must not ask for API credentials'); }, confirmTool: async () => true };
    for (const name of ['setMeta', 'setState', 'focusInput', 'activity', 'follow', 'append', 'cancelModal', 'notice', 'close', 'showSplash']) ui[name] = () => {};
    const values = await loadConfig(ui);
    assert.equal(values.MODEL_RUNTIME, 'codex'); assert.equal(values.TOOL_MODE, 'bridge');
    const agent = createAgent(ui, { loadCustomTools: async () => [] });
    await agent.start(); assert.equal(agent.toolMode, 'bridge');
    agent.useProvider({ kind: 'claude', name: 'Claude', model: 'sonnet' });
    assert.equal(process.env.API_KEY, ''); assert.equal(process.env.MODEL_RUNTIME, 'claude');
    agent.useProvider({ kind: 'api', name: 'API', model: 'api-model', apiUrl: 'https://example.com/v1', apiKey: 'test-key', toolMode: 'native' });
    assert.equal(process.env.MODEL_RUNTIME, 'api'); assert.equal(agent.toolMode, 'native');
    agent.quit();
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  }
});

test("the view counts a provider's models once its catalog is listed, and not before (#749)", () => {
  const countOf = () => providers.providersView(providers.readProviders(), "model-a").providers[0].modelCount;
  assert.equal(countOf(), null, "a catalog never listed is unknown");
  providers.setProviderCatalog("default", ["model-a"]);
  assert.equal(countOf(), 1, "one listed model, the one in use");
  providers.setProviderCatalog("default", ["model-b"]);
  assert.equal(countOf(), 2, "the model in use counts beside a catalog that does not list it");
  providers.setProviderCatalog("default", ["model-a", "model-b", "model-c"]);
  assert.equal(countOf(), 3);
});

test("balancing settings and catalogs persist, and views show the serving providers without keys", async () => {
  const { requestPlan } = await import("../src/load-balancer.js");
  const env = { ...process.env };
  try {
    const second = providers.saveProvider({ name: "Two", apiUrl: "https://two.invalid/v1", apiKey: "two-key", toolMode: "bridge" });
    providers.setProviderCatalog(second.id, ["acme/model-a", "m9"]);
    providers.setBalancing(true);
    providers.saveProvider({ id: second.id, name: "Two renamed", apiUrl: "https://two.invalid/v1", apiKey: "", toolMode: "bridge" });
    const state = providers.readProviders();
    assert.equal(state.balance.enabled, true, "later writes keep the balancing setting");
    assert.deepEqual(providers.findProvider(second.id).catalog, ["acme/model-a", "m9"], "an unchanged endpoint keeps its catalog");
    Object.assign(process.env, { MODEL: "model-a", TOOL_MODE: "bridge", MODEL_RUNTIME: "api" });
    const view = providers.providersView(state, "model-a");
    assert.deepEqual(view.balance.providers.map((entry) => [entry.id, entry.model]), [["default", "model-a"], [second.id, "acme/model-a"]]);
    assert.equal(view.providers.find((entry) => entry.id === second.id).catalogSize, 2);
    assert.doesNotMatch(JSON.stringify(view), /first-key|two-key|"catalog"/);
    assert.equal(requestPlan(process.env).routes.length, 2);
    // A new endpoint needs its own key: the saved one stays with its address.
    providers.saveProvider({ id: second.id, name: "Two", apiUrl: "https://moved.invalid/v1", apiKey: "moved-key", toolMode: "bridge" });
    assert.deepEqual(providers.findProvider(second.id).catalog, [], "a new endpoint drops the old catalog");
    providers.setBalancing(false);
    assert.equal(requestPlan(process.env).routes.length, 0);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  }
});

test("a usage limit's switched-off state is saved, shown, kept across edits, cleared by a new key, and expires", () => {
  const saved = providers.saveProvider({ name: "Primary", apiUrl: "https://a.invalid/v1", apiKey: "a-key", toolMode: "bridge", model: "m1" });
  const read = () => providers.findProvider(saved.id);
  providers.disableProvider(saved.id, new Date(Date.now() + 3_600_000), "Usage limit reached");
  assert.equal(providers.isProviderDisabled(read()), true);
  assert.equal(providers.providersView(providers.readProviders(), "m1").providers.find((entry) => entry.id === saved.id).disabledReason, "Usage limit reached");
  providers.saveProvider({ id: saved.id, name: "Renamed", apiUrl: "https://a.invalid/v1", apiKey: "", toolMode: "bridge" });
  assert.equal(providers.isProviderDisabled(read()), true, "a rename keeps it off");
  providers.saveProvider({ id: saved.id, name: "Renamed", apiUrl: "https://a.invalid/v1", apiKey: "new-key", toolMode: "bridge" });
  assert.equal(providers.isProviderDisabled(read()), false, "a new key clears it");
  providers.disableProvider(saved.id, new Date(Date.now() + 3_600_000));
  providers.enableProvider(saved.id);
  assert.equal(read().disabledUntil, undefined);
  providers.disableProvider(saved.id, new Date(Date.now() - 1000));
  assert.equal(providers.isProviderDisabled(read()), false, "the next day it is on again");
});
