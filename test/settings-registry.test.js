// One settings registry (src/settings-registry.js): every ~/.edith/config key
// is defined once, readers take their defaults and ranges from it, a
// misspelt key is reported once with the likely intended key, and /config
// shows and changes settings.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const fixture = mkdtempSync(join(tmpdir(), "edith-settings-registry-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
delete process.env.EDITH_KEEP_AWAKE;

const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const registry = await import("../src/settings-registry.js");
const { readTunables, readSavedConfig, guidanceSharingEnabled, freshConfigWarnings } = await import("../src/config.js");
const { readLearningConfig } = await import("../src/learning/state.js");
const { normalizeMaxWorking } = await import("../src/desktop/chats.js");
const { desktopSettingsChanges, changesNeedIdleChats, desktopSettingsSnapshot, orderedSettingsWriter } = await import("../src/desktop/settings.js");
const { safeConfig } = await import("../src/debug.js");
const { configCommandText } = await import("../src/agent/config-command.js");
const { HELP_TEXT } = await import("../src/agent/command-catalog.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");

mkdirSync(CONFIG_DIR);
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
const config = (extra = "") => writeFileSync(CONFIG_PATH, baseConfig + extra);
beforeEach(() => config());
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

const root = fileURLToPath(new URL("../", import.meta.url));
function sourceFiles(directory) {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return name === "dist" || name === "renderer" ? [] : sourceFiles(path);
    return /\.(?:js|cjs|mjs)$/.test(name) ? [path] : [];
  });
}

test("every config key Orion reads or writes is in the registry, and every registry key is used", () => {
  const known = new Set(registry.SETTINGS.flatMap((entry) => [entry.key, ...(entry.aliases ?? [])]));
  const patterns = [
    /\b(?:config|saved|readSavedConfig\(\))\??\.([A-Z][A-Z0-9_]{2,})\b/g,
    /\b(?:readSetting|parseSetting|setting|configured)\(["']([A-Z][A-Z0-9_]{2,})["']/g,
    /saveConfig\(\{\s*([A-Z][A-Z0-9_]{2,}):/g,
  ];
  const used = new Set();
  for (const file of sourceFiles(join(root, "src"))) {
    if (file.endsWith("settings-registry.js")) continue;
    const text = readFileSync(file, "utf8");
    for (const pattern of patterns) {
      for (const [, key] of text.matchAll(pattern)) {
        assert.ok(known.has(key), `${relative(root, file)} reads ${key}, which the registry does not define`);
        used.add(key);
      }
    }
    for (const key of known) if (text.includes(`"${key}"`) || text.includes(`'${key}'`) || text.includes(`.${key}`)) used.add(key);
  }
  for (const entry of registry.SETTINGS) assert.ok(used.has(entry.key), `${entry.key} is defined but nothing reads it`);
});

test("defaults are those Orion always had", () => {
  const { tunables, warnings } = readTunables({});
  assert.deepEqual(warnings, []);
  assert.deepEqual({ ...tunables, confirmToolsSkip: [...tunables.confirmToolsSkip] }, {
    maxContextChars: 400_000, keepRecentMessages: 8, oldResultChars: 3_000, requestRetries: 3, requestTimeoutMs: 300_000,
    requestDeadlineMs: 1_800_000, temperature: null, topP: null, maxTokens: null, reasoningEffort: null, confirmTools: false,
    confirmToolsSkip: [], recoveryEnabled: true, promptCaching: false, streamUsage: false, contextTokens: null, compaction: "model",
    prices: { input: null, cachedInput: null, output: null }, schedulerEnabled: true, keepAwake: true, notifyChats: true,
    maxContextCharsExplicit: false, streamUsageAuto: true,
  });
  assert.deepEqual(readLearningConfig({}), { mode: "auto", dailyLimit: 20, scheduled: false, minToolCalls: 5, nudgeEvery: 8, curateWeekly: false });
  assert.equal(normalizeMaxWorking(undefined), 4);
  assert.equal(registry.parseSetting("MAX_TOOL_ROUNDS", ""), 200);
  assert.equal(guidanceSharingEnabled({}), true);
  assert.equal(registry.readSetting("ON_CLOSE", {}), "ask");
  assert.equal(registry.readSetting("SEARCH_PROVIDER", {}), "duckduckgo");
  assert.equal(registry.readSetting("ADMIN_IDLE_MINUTES", {}), 15);
});

test("a misspelt key gets one warning naming the likely intended key; an unrelated one says it is ignored", () => {
  const { warnings } = readTunables({ MAX_TOOL_ROUND: "500", KEEPAWAKE: "0", SOMETHING_ELSE_ENTIRELY: "1" });
  assert.deepEqual(warnings, [
    "MAX_TOOL_ROUND in ~/.edith/config is not an Orion setting; did you mean MAX_TOOL_ROUNDS? It is ignored.",
    "KEEPAWAKE in ~/.edith/config is not an Orion setting; did you mean KEEP_AWAKE? It is ignored.",
    "SOMETHING_ELSE_ENTIRELY in ~/.edith/config is not an Orion setting; it is ignored.",
  ]);
  // The old name of AGENTS_ENABLED is still a known key.
  assert.deepEqual(readTunables({ NOTES_ENABLED: "0" }).warnings, []);
  assert.equal(guidanceSharingEnabled({ NOTES_ENABLED: "0" }), false);
});

test("a bad value of any setting is reported and the default used, never thrown", () => {
  const bad = { MAX_TOOL_ROUNDS: "lots", AGENTS_ENABLED: "maybe", LEARNING_DAILY_LIMIT: "x", LEARNING_SCHEDULED: "perhaps", LEARNING: "always",
    MAX_WORKING_CHATS: "0", ADMIN_IDLE_MINUTES: "-3", ON_CLOSE: "later", SEARCH_PROVIDER: "google", KEEP_AWAKE: "yes", CONTEXT_TOKENS: "12" };
  const { warnings } = readTunables(bad);
  for (const key of Object.keys(bad)) assert.ok(warnings.some((warning) => warning.startsWith(`${key} `)), key);
  assert.equal(guidanceSharingEnabled(bad), true);
  assert.deepEqual(readLearningConfig(bad), { mode: "auto", dailyLimit: 20, scheduled: false, minToolCalls: 5, nudgeEvery: 8, curateWeekly: false });
  assert.equal(normalizeMaxWorking("0"), 4);
  assert.equal(registry.readSetting("ADMIN_IDLE_MINUTES", bad), 15);
  const roundWarnings = [];
  assert.equal(registry.parseSetting("MAX_TOOL_ROUNDS", "lots", { warnings: roundWarnings }), 200);
  assert.match(roundWarnings[0], /MAX_TOOL_ROUNDS must be a whole number/);
  // Values above a clamped maximum count as the maximum, as before.
  assert.equal(registry.parseSetting("MAX_TOOL_ROUNDS", "99999"), 2000);
  assert.equal(normalizeMaxWorking("40"), 16);
  assert.equal(registry.readSetting("ADMIN_IDLE_MINUTES", { ADMIN_IDLE_MINUTES: "99999" }), 1440);
  // Learning switches keep their spellings.
  assert.equal(readLearningConfig({ LEARNING_SCHEDULED: "yes", LEARNING_CURATE_WEEKLY: "ON" }).scheduled, true);
  assert.equal(readLearningConfig({ LEARNING_CURATE_WEEKLY: "ON" }).curateWeekly, true);
  assert.equal(readLearningConfig({ LEARNING_SCHEDULED: "off" }).scheduled, false);
  assert.equal(readLearningConfig({ LEARNING: "SUGGEST" }).mode, "suggest");
});

test("a problem is reported when it appears, not again on every read; fixed and broken again, it is reported again", () => {
  const shown = {};
  const first = readTunables({ KEEP_AWAKE: "x", MAX_TOOL_ROUND: "5" }).warnings;
  assert.equal(freshConfigWarnings(shown, first).length, 2);
  assert.deepEqual(freshConfigWarnings(shown, first), []);
  const more = readTunables({ KEEP_AWAKE: "x", MAX_TOOL_ROUND: "5", COMPACTION: "zip" }).warnings;
  assert.deepEqual(freshConfigWarnings(shown, more).map((warning) => warning.split(" ")[0]), ["COMPACTION"]);
  assert.deepEqual(freshConfigWarnings(shown, []), []);
  assert.equal(freshConfigWarnings(shown, first).length, 2);
});

test("a chat shows a config problem once, across requests", async () => {
  config("MAX_TOOL_ROUND=5\nMAX_TOOL_ROUNDS=lots\n");
  const events = [];
  const ui = { events, viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "reset"]) ui[name] = (...args) => { events.push([name, ...args]); };
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  const agent = createAgent(ui, { executeLlmCall: async () => finishReply({ role: "assistant", content: "ok" }, "stop"), loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("one");
  await agent.submit("two");
  const system = events.filter(([name, role]) => name === "message" && role === "SYSTEM").map(([, , text]) => text);
  assert.equal(system.filter((text) => /did you mean MAX_TOOL_ROUNDS/.test(text)).length, 1);
  assert.equal(system.filter((text) => /^MAX_TOOL_ROUNDS must be a whole number/.test(text)).length, 1);
  agent.quit();
});

test("/config lists what is set and where it comes from, explains one setting and never shows a secret", () => {
  const env = { EDITH_KEEP_AWAKE: "0" };
  const saved = { API_KEY: "super-secret", MAX_TOOL_ROUNDS: "500", MAX_TOOL_ROUND: "3", SEARCH_API_KEY: "search-secret" };
  const listing = configCommandText("", { config: saved, env });
  assert.match(listing, /MAX_TOOL_ROUNDS = 500 {2}\(config file\)/);
  assert.match(listing, /KEEP_AWAKE = 0 {2}\(environment EDITH_KEEP_AWAKE\)/);
  assert.match(listing, /did you mean MAX_TOOL_ROUNDS\?/);
  assert.doesNotMatch(listing, /REQUEST_RETRIES/, "defaults are not listed");
  const all = configCommandText("all", { config: saved, env });
  for (const entry of registry.SETTINGS) assert.match(all, new RegExp(`^ {2}${entry.key} = `, "m"));
  for (const text of [listing, all, configCommandText("API_KEY", { config: saved, env }), configCommandText("search_api_key", { config: saved, env })]) {
    assert.doesNotMatch(text, /super-secret|search-secret/);
  }
  const explained = configCommandText("max_working_chats", { config: {}, env: {} });
  assert.match(explained, /^MAX_WORKING_CHATS: Concurrent tasks/);
  assert.match(explained, /Value: 4 \(default\); default 4\./);
  assert.match(explained, /whole number of at least 1 \(above 16 counts as 16\)/);
  assert.match(explained, /Also in Settings\./);
  assert.match(configCommandText("MAX_TOOL_ROUND", { config: {}, env: {} }), /not an Orion setting; did you mean MAX_TOOL_ROUNDS\?/);
});

test("/config KEY value checks and saves through the config file; default removes it; secrets, the model and busy chats are refused", () => {
  const saves = [];
  assert.match(configCommandText("MAX_TOOL_ROUNDS 500", { onSaved: (entry) => saves.push(entry.key) }), /^MAX_TOOL_ROUNDS saved: 500\. Applies from the next request\.$/);
  assert.equal(readSavedConfig().MAX_TOOL_ROUNDS, "500");
  assert.deepEqual(saves, ["MAX_TOOL_ROUNDS"]);
  assert.match(readFileSync(CONFIG_PATH, "utf8"), /^API_KEY=fixture-not-a-secret$/m, "the rest of the file is kept");
  assert.match(configCommandText("keep_awake off"), /^KEEP_AWAKE saved: 0\./);
  assert.equal(readSavedConfig().KEEP_AWAKE, "0");
  assert.match(configCommandText("MAX_TOOL_ROUNDS 0"), /must be a whole number from 1 to 2000/);
  assert.match(configCommandText("COMPACTION zip"), /Choose how older messages are summarized/);
  assert.equal(readSavedConfig().MAX_TOOL_ROUNDS, "500", "a refused value is not saved");
  assert.match(configCommandText("MAX_TOOL_ROUNDS default"), /^MAX_TOOL_ROUNDS is back to its default: 200\./);
  assert.equal(readTunables().warnings.length, 0);
  assert.equal(registry.parseSetting("MAX_TOOL_ROUNDS", readSavedConfig().MAX_TOOL_ROUNDS), 200);
  writeFileSync(CONFIG_PATH, `${baseConfig}NOTES_ENABLED=0\n`);
  assert.match(configCommandText("AGENTS_ENABLED default"), /back to its default: 1/);
  assert.equal(guidanceSharingEnabled(), true, "the older name is cleared with it");
  assert.match(configCommandText("MODEL other"), /part of the model connection/);
  assert.match(configCommandText("SEARCH_API_KEY abc"), /secret/);
  assert.match(configCommandText("MAX_TOOL_ROUNDS 9", { busy: true }), /This chat is working/);
  assert.equal(readSavedConfig().MODEL, "fixture");
  assert.equal(readSavedConfig().SEARCH_API_KEY, undefined);
});

test("/config SEARCH_PROVIDER leaves a saved key with the provider it was used with (#640)", () => {
  config("SEARCH_PROVIDER=brave\nSEARCH_API_KEY=fixture-brave-key\n");
  assert.match(configCommandText("SEARCH_PROVIDER tavily"), /^SEARCH_PROVIDER saved: tavily\./);
  const saved = readSavedConfig();
  assert.deepEqual([saved.SEARCH_PROVIDER, saved.SEARCH_KEY_PROVIDER, saved.SEARCH_API_KEY], ["tavily", "brave", "fixture-brave-key"]);
  assert.equal(readTunables().warnings.length, 0, "the record is a known setting");
  assert.match(configCommandText("SEARCH_PROVIDER brave"), /saved: brave/);
  assert.equal(readSavedConfig().SEARCH_KEY_PROVIDER, "brave");
});

test("a busy config file cannot put earlier settings changes after newer ones", async () => {
  const saved = [];
  const lock = Promise.withResolvers();
  const write = orderedSettingsWriter(async value => {
    if (value === "first") await lock.promise;
    if (value === "invalid") throw new Error("Invalid edit");
    saved.push(value);
    return value;
  });
  const first = write("first");
  const invalid = assert.rejects(write("invalid"), /Invalid edit/);
  const last = write("last");
  await Promise.resolve();
  assert.deepEqual(saved, []);
  lock.resolve();
  assert.deepEqual(await Promise.all([first, invalid, last]), ["first", undefined, "last"]);
  assert.deepEqual(saved, ["first", "last"]);
});

test("desktop Settings checks its fields against the registry", () => {
  assert.throws(() => desktopSettingsChanges({ contextTokens: "12" }), /CONTEXT_TOKENS\) must be a whole number from 4000 to 2000000/);
  assert.throws(() => desktopSettingsChanges({ priceInput: "20000" }), /PRICE_INPUT_PER_MTOK\) must be a number from 0 to 10000/);
  assert.deepEqual(desktopSettingsChanges({ priceInput: " 2.5 ", contextTokens: "", maxWorkingChats: 16 }), { PRICE_INPUT_PER_MTOK: "2.5", CONTEXT_TOKENS: "", MAX_WORKING_CHATS: "16" });
  // Window settings are the registry's window scope.
  const windowKeys = registry.SETTINGS.filter((entry) => entry.scope === "window").map((entry) => entry.key);
  assert.deepEqual(windowKeys, ["MAX_WORKING_CHATS", "KEEP_AWAKE", "NOTIFY_CHATS", "ON_CLOSE"]);
  assert.equal(changesNeedIdleChats(Object.fromEntries(windowKeys.map((key) => [key, "1"]))), false);
});

test("debug packs keep the same settings as before, from the registry", () => {
  const text = registry.SETTINGS.map((entry) => `${entry.key}=${entry.type === "enum" ? entry.values[0] : entry.type === "number" ? "0.5" : "1"}`).join("\n");
  const keys = Object.keys(safeConfig(text)).filter((key) => /^[A-Z]/.test(key)).sort();
  assert.deepEqual(keys, ["AGENTS_ENABLED", "COMPACTION", "CONFIRM_TOOLS", "CONTEXT_TOKENS", "KEEP_AWAKE", "KEEP_RECENT_MESSAGES",
    "MAX_CONTEXT_CHARS", "MAX_TOKENS", "MAX_TOOL_ROUNDS", "MAX_WORKING_CHATS", "NOTIFY_CHATS", "OLD_RESULT_CHARS", "ON_CLOSE",
    "PROMPT_CACHING", "REASONING_EFFORT", "RECOVERY_ENABLED", "REQUEST_RETRIES", "REQUEST_TIMEOUT_MS", "SCHEDULER_ENABLED",
    "SEARCH_PROVIDER", "SHELL_IDLE_MINUTES", "STREAM_USAGE", "TEMPERATURE", "TOOL_MODE", "TOP_P"]);
});

test("/help's tuning section comes from the registry", () => {
  const section = HELP_TEXT.slice(HELP_TEXT.indexOf("CONFIG TUNING"), HELP_TEXT.indexOf("PROJECT GUIDANCE"));
  for (const entry of registry.SETTINGS.filter((setting) => setting.help)) assert.match(section, new RegExp(`^${entry.key}$`, "m"));
  assert.match(section, /above 2000 counts as 2000/);
  assert.match(section, /\/config lists every setting/);
});

// 15. The request deadline is configurable.
test("REQUEST_DEADLINE_MS is a validated tunable with a 30-minute default", () => {
  assert.equal(readTunables({}).tunables.requestDeadlineMs, 30 * 60 * 1000);
  assert.equal(readTunables({ REQUEST_DEADLINE_MS: "120000" }).tunables.requestDeadlineMs, 120_000);
  const invalid = readTunables({ REQUEST_DEADLINE_MS: "5" });
  assert.equal(invalid.tunables.requestDeadlineMs, 30 * 60 * 1000);
  assert(invalid.warnings.some((warning) => warning.includes("REQUEST_DEADLINE_MS")));
});

// Settings lists the settings file's problems (#756) instead of the chat.
test("the desktop Settings snapshot lists the settings file's problems", () => {
  const warnings = desktopSettingsSnapshot({ CONTEXT_TOKENS: "lots", CONFRIM_TOOLS: "1" }, {}, true).configWarnings;
  assert.ok(warnings.some((warning) => /CONTEXT_TOKENS/.test(warning)), warnings.join("\n"));
  assert.ok(warnings.some((warning) => /CONFRIM_TOOLS/.test(warning)), warnings.join("\n"));
  assert.deepEqual(desktopSettingsSnapshot({}, {}, true).configWarnings, []);
});
