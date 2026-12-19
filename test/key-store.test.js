// Saved API keys in the protected store (#814): src/key-store.js with the
// operating system backends of src/key-backends.js, as the config file,
// providers.json, exports, debug packs and the Microsoft 365 sign-in use
// them. The keys here are made-up fixtures and are never printed.
//
// Most tests use an in-memory backend; one Windows test runs real DPAPI.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "./helpers/fixture-home.js";

const fixture = mkdtempSync(join(tmpdir(), "edith-key-store-"));
const originalEnv = { ...process.env };
const home = join(fixture, "home");
mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home;
delete process.env.API_KEY;

const { CONFIG_DIR, CONFIG_PATH, PROVIDERS_PATH } = await import("../src/constants.js");
const keys = await import("../src/key-store.js");
const backends = await import("../src/key-backends.js");
const { readSavedConfig, saveConfig, loadConfig } = await import("../src/config.js");
const providers = await import("../src/providers.js");
const { exportData, importData, importPreviewForDesktop } = await import("../src/data-transfer.js");
const { safeConfig, buildDebugPack } = await import("../src/debug.js");
const { createTokenStore } = await import("../src/graph/token-store.js");
const { isPrivateConfigFile } = await import("../src/paths.js");
const { classifyCommand } = await import("../src/command-safety.js");

const KEYS = join(CONFIG_DIR, "keys");
const windows = process.platform === "win32";

// A backend that keeps secrets in memory and counts what it is asked.
function memoryBackend({ failPut = false, failGet = false } = {}) {
  const secrets = new Map();
  const calls = { put: 0, get: 0, remove: 0 };
  return {
    secrets, calls, kind: "memory", description: "in a test store",
    put(items) { calls.put++; if (failPut) throw new Error("store refused"); for (const { name, value } of items) secrets.set(name, value); },
    get(names) { calls.get++; if (failGet) throw new Error("store unreadable"); return new Map(names.filter((name) => secrets.has(name)).map((name) => [name, secrets.get(name)])); },
    remove(names) { calls.remove++; for (const name of names) secrets.delete(name); },
  };
}

const configText = () => readFileSync(CONFIG_PATH, "utf8");
const providersFile = () => JSON.parse(readFileSync(PROVIDERS_PATH, "utf8"));
const writeProvidersFile = (list, active = list[0]?.id) => writeFileSync(PROVIDERS_PATH, `${JSON.stringify({ version: 1, active, providers: list }, null, 2)}\n`);
const provider = (extra = {}) => ({ id: "p-11111111", kind: "api", name: "Gateway", apiUrl: "https://gateway.example/v1", apiKey: "sk-provider-fixture", toolMode: "bridge", models: ["model-a"], ...extra });

function useStore(options = {}) {
  const backend = memoryBackend(options);
  keys.configureKeyStoreForTests({ backend, keepPlainCopies: options.keepPlainCopies ?? true });
  return backend;
}

beforeEach(() => {
  removeTree(CONFIG_DIR);
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, "API_URL=https://gateway.example/v1\nAPI_KEY=sk-config-fixture\nMODEL=model-a\nSEARCH_PROVIDER=brave\nSEARCH_API_KEY=search-fixture\n");
  keys.resetKeyStoreForTests();
});
after(() => {
  keys.resetKeyStoreForTests();
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  removeTree(fixture);
});

test("under the test runner there is no store unless a test gives one, and keys stay in the files", () => {
  assert.equal(keys.keyStore().active, false);
  assert.equal(readSavedConfig().API_KEY, "sk-config-fixture");
  saveConfig({ API_KEY: "sk-typed" });
  assert.match(configText(), /^API_KEY=sk-typed$/m);
  assert.equal(existsSync(KEYS), false);
  assert.equal(keys.keySavedNote(), "saved in plain text on disk");
});

test("the first read moves config keys into the store; while copies are kept the file still has them for an older Orion", () => {
  const backend = useStore();
  const config = readSavedConfig();
  assert.equal(config.API_KEY, "sk-config-fixture");
  assert.equal(config.SEARCH_API_KEY, "search-fixture");
  assert.equal(backend.secrets.get("config:API_KEY"), "sk-config-fixture");
  assert.equal(backend.secrets.get("config:SEARCH_API_KEY"), "search-fixture");
  // 6.4 reads only the file: it still finds a working key there.
  assert.match(configText(), /^API_KEY=sk-config-fixture$/m);
  assert.match(configText(), /^SEARCH_API_KEY=search-fixture$/m);
  // The index names the keys and their address, never a key.
  const index = readFileSync(join(KEYS, "index.json"), "utf8");
  assert.doesNotMatch(index, /sk-config-fixture|search-fixture/);
  assert.equal(JSON.parse(index).entries["config:API_KEY"].binding, "https://gateway.example/v1");
  // Nothing more to move: later reads do not touch the store.
  const puts = backend.calls.put;
  readSavedConfig(); readSavedConfig();
  assert.equal(backend.calls.put, puts);
  assert.equal(backend.calls.get, 0);
  assert.match(keys.keySavedNote(), /in a test store, with a plain-text copy for older versions/);
});

test("without copies, a migrated key leaves the file and is read back from the store", () => {
  const backend = useStore({ keepPlainCopies: false });
  assert.equal(readSavedConfig().API_KEY, "sk-config-fixture");
  assert.doesNotMatch(configText(), /API_KEY/);
  assert.match(configText(), /^MODEL=model-a$/m, "other settings stay");
  keys.clearKeyStoreCaches();
  const config = readSavedConfig();
  assert.equal(config.API_KEY, "sk-config-fixture");
  assert.equal(config.SEARCH_API_KEY, "search-fixture");
  assert.ok(backend.calls.get > 0);
  // A key saved through Orion goes only to the store.
  saveConfig({ API_KEY: "sk-new-config" });
  assert.doesNotMatch(configText(), /sk-new-config/);
  assert.equal(readSavedConfig().API_KEY, "sk-new-config");
  // Clearing it deletes it from the store too.
  saveConfig({ SEARCH_API_KEY: "" });
  assert.equal(readSavedConfig().SEARCH_API_KEY, undefined);
  assert.equal(backend.secrets.has("config:SEARCH_API_KEY"), false);
});

test("a migrated config key is used only for the address it was saved for", () => {
  useStore({ keepPlainCopies: false });
  readSavedConfig();
  saveConfig({ API_URL: "https://gateway.example/v1/" });
  assert.equal(readSavedConfig().API_KEY, "sk-config-fixture", "the same address, written another way");
  saveConfig({ API_URL: "https://elsewhere.example/v1" });
  assert.equal(readSavedConfig().API_KEY, undefined, "another address needs its own key");
  saveConfig({ API_URL: "https://gateway.example/v1" });
  assert.equal(readSavedConfig().API_KEY, "sk-config-fixture");
});

test("a key changed in the file by an older Orion wins, and a copy it removed means the key was deleted", () => {
  const backend = useStore();
  readSavedConfig();
  writeFileSync(CONFIG_PATH, configText().replace("sk-config-fixture", "sk-changed-by-6.4"));
  assert.equal(readSavedConfig().API_KEY, "sk-changed-by-6.4");
  assert.equal(backend.secrets.get("config:API_KEY"), "sk-changed-by-6.4");
  writeFileSync(CONFIG_PATH, configText().replace(/^SEARCH_API_KEY=.*\n/m, ""));
  assert.equal(readSavedConfig().SEARCH_API_KEY, undefined, "not brought back from the store");
  assert.equal(backend.secrets.has("config:SEARCH_API_KEY"), false);
});

test("a store that fails leaves keys in the file and does not break reading or saving", () => {
  const backend = useStore({ failPut: true, keepPlainCopies: false });
  assert.equal(readSavedConfig().API_KEY, "sk-config-fixture");
  assert.match(configText(), /^API_KEY=sk-config-fixture$/m);
  saveConfig({ API_KEY: "sk-typed" });
  assert.match(configText(), /^API_KEY=sk-typed$/m);
  assert.equal(backend.secrets.size, 0);
});

test("a key deleted while the store fails stays deleted", () => {
  const backend = useStore({ keepPlainCopies: false });
  readSavedConfig();
  const broken = { ...backend, put() { throw new Error("store refused"); }, remove() { throw new Error("store refused"); } };
  keys.configureKeyStoreForTests({ backend: broken, keepPlainCopies: false });
  saveConfig({ API_KEY: "sk-during-failure", SEARCH_API_KEY: "" });
  assert.match(configText(), /^API_KEY=sk-during-failure$/m, "the new key waits in the file");
  keys.configureKeyStoreForTests({ backend, keepPlainCopies: false });
  assert.equal(readSavedConfig().SEARCH_API_KEY, undefined);
  assert.equal(readSavedConfig().API_KEY, "sk-during-failure");
  assert.equal(backend.secrets.get("config:API_KEY"), "sk-during-failure");
});

test("an environment key keeps working and is never saved", async () => {
  const backend = useStore({ keepPlainCopies: false });
  writeFileSync(CONFIG_PATH, "API_URL=https://gateway.example/v1\nMODEL=model-a\n");
  process.env.API_KEY = "sk-environment-fixture";
  try {
    const config = await loadConfig({ ask: async () => { throw new Error("nothing should be asked"); }, message() {}, activity() {} });
    assert.equal(config.API_KEY, "sk-environment-fixture");
  } finally { delete process.env.API_KEY; }
  assert.equal(backend.secrets.size, 0);
  assert.doesNotMatch(configText(), /sk-environment-fixture/);
});

test("provider keys move to the store on first read; the file keeps a copy while copies are kept", () => {
  const backend = useStore();
  writeProvidersFile([provider()]);
  const state = providers.readProviders();
  assert.equal(state.providers[0].apiKey, "sk-provider-fixture");
  assert.equal(backend.secrets.get("provider:p-11111111"), "sk-provider-fixture");
  assert.equal(providersFile().providers[0].apiKey, "sk-provider-fixture");
  // The view for a window never carries a key.
  const view = JSON.stringify(providers.providersView(state));
  assert.doesNotMatch(view, /sk-provider-fixture|sk-config-fixture/);
  assert.equal(providers.providersView(state).providers[0].keyConfigured, true);
});

test("without copies, provider keys leave providers.json and only reach their own address", () => {
  const backend = useStore({ keepPlainCopies: false });
  writeProvidersFile([provider(), provider({ id: "p-22222222", name: "Other", apiUrl: "https://other.example/v1", apiKey: "sk-other-fixture" })]);
  assert.equal(providers.readProviders().providers[1].apiKey, "sk-other-fixture");
  assert.deepEqual(providersFile().providers.map((entry) => entry.apiKey), ["", ""]);
  assert.doesNotMatch(readFileSync(PROVIDERS_PATH, "utf8"), /sk-provider-fixture|sk-other-fixture/);
  keys.clearKeyStoreCaches();
  assert.deepEqual(providers.readProviders().providers.map((entry) => entry.apiKey), ["sk-provider-fixture", "sk-other-fixture"]);
  // The routes a balanced request uses carry each provider's own key.
  // A hand edit that points a provider elsewhere does not take its key along.
  const edited = providersFile();
  edited.providers[1].apiUrl = "https://attacker.example/v1";
  writeFileSync(PROVIDERS_PATH, JSON.stringify(edited));
  assert.equal(providers.readProviders().providers[1].apiKey, "");
  // A new key typed in Settings replaces the stored one.
  providers.saveProvider({ id: "p-11111111", kind: "api", name: "Gateway", apiUrl: "https://gateway.example/v1", apiKey: "sk-replaced", toolMode: "bridge", model: "model-a" });
  assert.equal(backend.secrets.get("provider:p-11111111"), "sk-replaced");
  assert.equal(providersFile().providers[0].apiKey, "");
  // A deleted provider's key is deleted.
  providers.saveProvider({ id: "p-22222222", kind: "api", name: "Other", apiUrl: "https://other.example/v1", apiKey: "sk-other-again", toolMode: "bridge", model: "model-a" });
  providers.deleteProvider("p-22222222");
  assert.equal(backend.secrets.has("provider:p-22222222"), false);
});

test("providers imported with the same id keep separate keys, edits and selections", () => {
  useStore({ keepPlainCopies: false });
  const other = provider({ name: "Other", apiUrl: "https://other.example/v1", apiKey: "sk-other-fixture" });
  const third = provider({ id: "p-11111111-2", name: "Third", apiUrl: "https://third.example/v1", apiKey: "sk-third-fixture" });
  writeProvidersFile([provider(), other, third]);
  const first = providers.readProviders();
  const ids = first.providers.map((entry) => entry.id);
  assert.equal(new Set(ids).size, 3);
  assert.equal(ids[0], provider().id);
  assert.equal(ids[2], third.id);
  assert.equal(first.active, ids[0]);
  assert.deepEqual(first.providers.map((entry) => entry.apiKey), [provider().apiKey, other.apiKey, third.apiKey]);
  keys.clearKeyStoreCaches();
  assert.deepEqual(providers.readProviders().providers.map((entry) => entry.id), ids);
  providers.saveProvider({ id: ids[1], name: "Renamed", apiUrl: other.apiUrl });
  assert.deepEqual(providers.readProviders().providers.map((entry) => entry.name), ["Gateway", "Renamed", "Third"]);
  providers.deleteProvider(ids[1]);
  assert.deepEqual(providers.readProviders().providers.map((entry) => entry.apiKey), [provider().apiKey, third.apiKey]);
});

test("a store that cannot be read just now never loses a provider's key on the next write", () => {
  const backend = useStore({ keepPlainCopies: false });
  writeProvidersFile([provider()]);
  providers.readProviders();
  keys.configureKeyStoreForTests({ backend: { ...backend, get() { throw new Error("locked"); } }, keepPlainCopies: false });
  assert.equal(providers.readProviders().providers[0].apiKey, "", "no key now: Settings asks for it");
  providers.setProviderCatalog("p-11111111", ["model-a", "model-b"]);
  keys.configureKeyStoreForTests({ backend, keepPlainCopies: false });
  assert.equal(providers.readProviders().providers[0].apiKey, "sk-provider-fixture");
});

test("an older Orion after a migration without copies finds no key and asks for it again", () => {
  useStore({ keepPlainCopies: false });
  writeProvidersFile([provider()]);
  readSavedConfig(); providers.readProviders();
  // What 6.4 reads: the plain files only. It gets no key, never a broken one.
  assert.doesNotMatch(configText(), /API_KEY/);
  const entry = providersFile().providers[0];
  assert.equal(entry.apiKey, "");
  keys.configureKeyStoreForTests({ backend: null });
  assert.equal(readSavedConfig().API_KEY, undefined);
  assert.equal(providers.readProviders().providers[0].apiKey, "");
});

test("including keys in an export leaves the source keyring and settings alone", () => {
  const backend = useStore({ keepPlainCopies: false });
  writeProvidersFile([provider()]);
  const before = configText();
  const file = providersFile();
  exportData(join(fixture, "export-no-migration"), { home, withKeys: true });
  assert.deepEqual(backend.calls, { put: 0, get: 0, remove: 0 });
  assert.equal(existsSync(KEYS), false);
  assert.equal(configText(), before);
  assert.deepEqual(providersFile(), file);
});

test("an export reports unavailable protected keys without listing their names or losing the settings", () => {
  useStore({ keepPlainCopies: false });
  writeProvidersFile([provider()]);
  readSavedConfig(); providers.readProviders();
  useStore({ keepPlainCopies: false, failGet: true });
  const { folder, manifest } = exportData(join(fixture, "export-locked"), { home, withKeys: true });
  const warning = manifest.not_moved.find((line) => /protected API keys could not be read/i.test(line));
  assert.ok(warning);
  assert.doesNotMatch(JSON.stringify(manifest), /fixture|API_KEY|Gateway|p-11111111/);
  assert.ok(manifest.categories.some((entry) => entry.id === "providers"));
  assert.ok(manifest.categories.some((entry) => entry.id === "config"));
  const target = join(fixture, "import-locked");
  assert.ok(importPreviewForDesktop(folder, { home: target }).notMoved.includes(warning));
  assert.ok(importData(folder, { home: target }).redo.includes(warning));
});

test("the keyring fills only the matching address when exported provider ids repeat", () => {
  useStore({ keepPlainCopies: false });
  writeProvidersFile([provider()]);
  providers.readProviders();
  writeProvidersFile([provider({ apiKey: "" }), provider({ apiKey: "", apiUrl: "https://other.example/v1" })]);
  const { folder } = exportData(join(fixture, "export-repeated"), { home, withKeys: true });
  const saved = JSON.parse(readFileSync(join(folder, "edith-data", "providers.json"), "utf8"));
  assert.equal(saved.providers[0].apiKey, "sk-provider-fixture");
  assert.equal(saved.providers[1].apiKey, "");
});

test("an export resolves copied provider ids the same way as Settings, even at the same address", () => {
  useStore({ keepPlainCopies: false });
  const first = provider();
  const second = provider({ id: first.id + "-3", apiKey: "second-fixture" });
  const reserved = provider({ id: first.id + "-2", apiKey: "reserved-fixture" });
  writeProvidersFile([first, second, reserved]);
  providers.readProviders();
  // An imported or hand-edited file repeats an id. A second copy has no key.
  const blank = provider({ apiKey: "" });
  writeProvidersFile([blank, { ...blank, name: "Duplicate", extra: true }, blank, { ...reserved, apiKey: "" }]);
  const before = providersFile();
  const shown = providers.readProviders().providers;
  assert.deepEqual(shown.map(p => p.apiKey), [first.apiKey, second.apiKey, "", reserved.apiKey]);
  const { folder } = exportData(join(fixture, "export-copied-ids"), { home, withKeys: true });
  const saved = JSON.parse(readFileSync(join(folder, "edith-data", "providers.json"), "utf8"));
  assert.deepEqual(saved.providers.map(p => p.apiKey), shown.map(p => p.apiKey));
  assert.equal(saved.providers[1].extra, true);
  assert.deepEqual(providersFile(), before);
});

test("an unrecognized provider cannot borrow a recognized provider's key on export", () => {
  useStore({ keepPlainCopies: false });
  writeProvidersFile([provider()]);
  providers.readProviders();
  writeProvidersFile([provider({ apiKey: "", toolMode: "future-mode" }), provider({ apiKey: "" })]);
  const { folder } = exportData(join(fixture, "export-unknown-copy"), { home, withKeys: true });
  const saved = JSON.parse(readFileSync(join(folder, "edith-data", "providers.json"), "utf8"));
  assert.equal(saved.providers[0].toolMode, "future-mode");
  assert.deepEqual(saved.providers.map(p => p.apiKey), ["", provider().apiKey]);
});

test("an export carries keys from the store only when asked, in plain text", () => {
  useStore({ keepPlainCopies: false });
  writeProvidersFile([provider()]);
  readSavedConfig(); providers.readProviders();
  const plain = exportData(join(fixture, "export-plain"), { home, version: "27.1.0" });
  const exportedConfig = readFileSync(join(plain.folder, "edith-data", "config"), "utf8");
  assert.doesNotMatch(exportedConfig + readFileSync(join(plain.folder, "edith-data", "providers.json"), "utf8"), /fixture/);
  const withKeys = exportData(join(fixture, "export-keys"), { home, withKeys: true, version: "27.1.0" });
  assert.equal(withKeys.manifest.keys_included, true);
  assert.match(readFileSync(join(withKeys.folder, "edith-data", "config"), "utf8"), /^API_KEY=sk-config-fixture$/m);
  assert.match(readFileSync(join(withKeys.folder, "edith-data", "config"), "utf8"), /^SEARCH_API_KEY=search-fixture$/m);
  assert.equal(JSON.parse(readFileSync(join(withKeys.folder, "edith-data", "providers.json"), "utf8")).providers[0].apiKey, "sk-provider-fixture");
  assert.equal(existsSync(join(withKeys.folder, "edith-data", "keys")), false, "the encrypted store itself never moves");
});

test("debug packs say a stored key is saved without carrying it or the store", () => {
  useStore({ keepPlainCopies: false });
  writeProvidersFile([provider()]);
  readSavedConfig(); providers.readProviders();
  assert.equal(safeConfig(configText(), {}, keys.storedKeyNames()).api_key_present, true);
  assert.equal(safeConfig(configText(), {}, keys.storedKeyNames()).search_api_key_present, true);
  const pack = JSON.stringify(buildDebugPack());
  assert.doesNotMatch(pack, /fixture|gateway\.example/);
  assert.equal(JSON.parse(pack).settings.api_key_present, true);
});

test("the keys folder is private to the model's file tools and flagged for its commands", () => {
  useStore();
  readSavedConfig();
  for (const name of readdirSync(KEYS)) assert.equal(isPrivateConfigFile(join(KEYS, name)), true, name);
  const { findings } = classifyCommand("secret-tool lookup service Wingman account config:API_KEY", { shell: "bash", cwd: fixture, workspace: fixture });
  assert.ok(findings.some((finding) => finding.category === "credentials"));
});

// --- backends -------------------------------------------------------------

test("DPAPI: keys cross to PowerShell on stdin, never on its command line", () => {
  const runs = [];
  const run = (script, input) => { runs.push({ script, input }); return { code: 0, stdout: "edith-stored", stderr: "" }; };
  const backend = backends.dpapiBackend({ directory: join(fixture, "dpapi"), run });
  backend.put([{ name: "config:API_KEY", value: "sk-dpapi-fixture" }]);
  assert.equal(runs.length, 1);
  assert.doesNotMatch(runs[0].script, /sk-dpapi-fixture|c2stZHBhcGktZml4dHVyZQ/);
  const request = JSON.parse(runs[0].input);
  assert.equal(request.items[0].path, join(fixture, "dpapi", "config-API_KEY.bin"));
  assert.equal(Buffer.from(request.items[0].data, "base64").toString("utf8"), "sk-dpapi-fixture");
  assert.match(runs[0].script, /Protect\(\$plain, \$entropy, \[Security\.Cryptography\.DataProtectionScope\]::CurrentUser\)/);
  assert.match(runs[0].script, /Protect-StorePath \$request\.directory \$true/);
  // A failure names no key.
  const failing = backends.dpapiBackend({ directory: join(fixture, "dpapi"), run: () => ({ code: 1, stdout: "", stderr: "bad sk-dpapi-fixture" }) });
  assert.throws(() => failing.put([{ name: "config:API_KEY", value: "sk-dpapi-fixture" }]), (error) => !error.message.includes("sk-dpapi-fixture"));
  assert.throws(() => backends.dpapiFile(fixture, "../escape"), /Invalid saved key name/);
});

test("Keychain: written through security's interactive mode on stdin, in parts for long values", () => {
  const calls = [];
  const items = new Map();
  const run = (command, args, options) => {
    calls.push({ command, args, input: options.input });
    if (args[0] === "-i") {
      for (const line of options.input.trim().split("\n")) {
        const [, account, value] = / -a (\S+) -w (\S+)$/.exec(line);
        items.set(account, value);
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "find-generic-password") {
      const account = args[args.indexOf("-a") + 1];
      return items.has(account) ? { status: 0, stdout: `${items.get(account)}\n`, stderr: "" } : { status: 44, stdout: "", stderr: "not found" };
    }
    if (args[0] === "delete-generic-password") { items.delete(args[args.indexOf("-a") + 1]); return { status: 0, stdout: "", stderr: "" }; }
    throw new Error(`unexpected ${args[0]}`);
  };
  const backend = backends.keychainBackend({ run });
  const long = `refresh-${"x".repeat(4000)}`;
  backend.put([{ name: "config:API_KEY", value: "sk-keychain-fixture" }, { name: "graph:signin", value: long }]);
  for (const call of calls) assert.equal(call.args.some((arg) => arg.includes("sk-keychain") || arg.includes("refresh-")), false);
  assert.equal(calls[0].command, "/usr/bin/security");
  assert.ok(calls[0].input.split("\n").every((line) => line.length < 1700), "each command line stays short");
  assert.equal(backend.get(["config:API_KEY"]).get("config:API_KEY"), "sk-keychain-fixture");
  assert.equal(backend.get(["graph:signin"]).get("graph:signin"), long);
  assert.equal(backend.get(["provider:p-1"]).has("provider:p-1"), false);
  backend.remove(["graph:signin"]);
  assert.equal(items.size, 1);
});

test("Secret Service: secret-tool reads the key from stdin and is found only at a fixed path", () => {
  const calls = [];
  const stored = new Map();
  const run = (command, args, options) => {
    calls.push({ command, args, input: options.input });
    const account = args[args.indexOf("account") + 1];
    if (args[0] === "store") { stored.set(account, options.input); return { status: 0, stdout: "", stderr: "" }; }
    if (args[0] === "lookup") return stored.has(account) ? { status: 0, stdout: stored.get(account), stderr: "" } : { status: 1, stdout: "", stderr: "" };
    if (args[0] === "clear") { stored.delete(account); return { status: 0, stdout: "", stderr: "" }; }
    throw new Error("unexpected");
  };
  const backend = backends.secretServiceBackend({ command: "/usr/bin/secret-tool", run });
  backend.put([{ name: "config:SEARCH_API_KEY", value: "search-keyring-fixture" }]);
  assert.equal(calls[0].args.includes("search-keyring-fixture"), false);
  assert.deepEqual(calls[0].args.slice(-4), ["service", "Wingman", "account", "config:SEARCH_API_KEY"]);
  assert.equal(backend.get(["config:SEARCH_API_KEY"]).get("config:SEARCH_API_KEY"), "search-keyring-fixture");
  const locked = backends.secretServiceBackend({ command: "/usr/bin/secret-tool", run: () => ({ status: 1, stdout: "", stderr: "Cannot autolaunch D-Bus" }) });
  assert.throws(() => locked.get(["config:API_KEY"]), /keyring could not be read/);
  assert.equal(backends.systemSecretBackend({ platform: "linux", exists: () => false }), null);
  assert.equal(backends.systemSecretBackend({ platform: "linux", exists: (path) => path === "/usr/local/bin/secret-tool" }).kind, "secret-service");
  assert.equal(backends.systemSecretBackend({ platform: "darwin", exists: () => true }).kind, "keychain");
  assert.equal(backends.systemSecretBackend({ platform: "freebsd" }), null);
});

test("Windows: a key sealed with DPAPI reads back exactly, and the file does not hold it", { skip: !windows && "DPAPI is Windows only" }, () => {
  const directory = join(fixture, "real-dpapi");
  const backend = backends.dpapiBackend({ directory });
  backend.put([{ name: "config:API_KEY", value: "sk-real-dpapi-fixture-ä€" }, { name: "provider:p-1", value: "sk-second" }]);
  const sealed = readFileSync(join(directory, "config-API_KEY.bin"));
  assert.equal(sealed.includes("sk-real-dpapi"), false);
  const found = backend.get(["config:API_KEY", "provider:p-1", "provider:p-missing"]);
  assert.equal(found.get("config:API_KEY"), "sk-real-dpapi-fixture-ä€");
  assert.equal(found.get("provider:p-1"), "sk-second");
  assert.equal(found.has("provider:p-missing"), false);
  backend.remove(["provider:p-1"]);
  assert.equal(existsSync(join(directory, "provider-p-1.bin")), false);
});

// --- the Microsoft 365 sign-in outside Windows --------------------------------

test("macOS and Linux keep the Microsoft 365 sign-in in the keyring across restarts", async () => {
  const backend = memoryBackend();
  const directory = join(fixture, "graph-keyring");
  const store = createTokenStore({ directory, platform: "linux", backend });
  assert.equal(store.persistent, true);
  assert.match(store.description, /in a test store/);
  assert.equal(store.version(), 0);
  const record = { cloud: "Global", tenant: "common", client_id: "c", scope: "s", refresh_token: "refresh-keyring-fixture",
    account: { username: "ada@contoso.example", name: "Ada" }, permissions: ["Mail.Read"], signed_in_at: "2026-12-11T00:00:00.000Z" };
  await store.save(record);
  assert.ok(store.version() > 0);
  for (const name of readdirSync(directory)) assert.doesNotMatch(readFileSync(join(directory, name), "utf8"), /refresh-keyring-fixture/, name);
  const restarted = createTokenStore({ directory, platform: "linux", backend });
  assert.deepEqual(await restarted.load(), record);
  assert.equal(restarted.readAccount().username, "ada@contoso.example");
  const controller = new AbortController();
  const pending = store.save({ ...record, tenant: "different" }, { signal: controller.signal });
  controller.abort(new Error("cancelled while waiting for the lock"));
  await assert.rejects(pending, /cancelled/);
  assert.deepEqual(await restarted.load(), record);
  const over = store.version();
  assert.equal(await restarted.clear(), true);
  assert.equal(await store.save(record, { over }), null, "a late refresh cannot undo sign-out");
  assert.equal(store.readAccount(), null);
  assert.equal(backend.secrets.size, 0);
  assert.equal(await restarted.load(), null);
  // Without a keyring the sign-in stays in memory, as before.
  assert.equal(createTokenStore({ directory, platform: "linux", backend: null }).persistent, false);
  // A keyring that refuses: the sign-in is not saved, and the error says so.
  const refusing = createTokenStore({ directory, platform: "darwin", backend: memoryBackend({ failPut: true }) });
  await assert.rejects(refusing.save(record), /could not be saved: store refused/);
});
