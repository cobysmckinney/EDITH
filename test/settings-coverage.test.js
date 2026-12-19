// Settings grouped by task and Advanced (#756): every setting
// in src/settings-registry.js that the desktop changes is on the tab its
// changedIn names, so the regroup lost none, and the keyboard and the old tab
// ids still reach every tab.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { markup } from "./fixtures/renderer-components.js";
import { SETTINGS } from "../src/settings-registry.js";
import { FIRST_RUN_MODES, modeSettings } from "../src/desktop/renderer/first-run-view.js";
import { SETTINGS_TABS, settingsTab, settingsPointer, tabAfterKey, findSettings } from "../src/desktop/renderer/settings-tabs.js";

const { SettingsPanel } = await import("../src/desktop/renderer/SettingsPanel.jsx");
const settings = await window.orion.getSettings();
const noop = () => {};

const render = (tab, values = settings, props = {}) => markup(SettingsPanel, {
  values, loads: { config: { data: values }, appearance: {}, zoom: {} }, target: { tab },
  onTab: noop, onSave: noop, onError: noop, providers: null, update: {}, preferences: {}, onPreferences: noop, ...props,
});
const shown = (html) => new Set([...html.matchAll(/data-setting="([^"]+)"/g)].flatMap((match) => match[1].split(" ")));

// The tab a changedIn names: "Settings, Model details" (and anything after a
// parenthesis or semicolon) is the Model details tab.
function tabNamed(changedIn) {
  const label = /^Settings, ([^(;]+?)\s*(?:\(|;|$)/.exec(changedIn)?.[1];
  return label ? SETTINGS_TABS.find((entry) => entry[1] === label)?.[0] : undefined;
}

// Each tab's settings, rendered: Web search once for a provider with a key
// and once for SearXNG, which shows its address instead.
const onTabs = new Map(SETTINGS_TABS.map(([id]) => [id, shown(render(id))]));
for (const provider of ["brave", "searxng"]) for (const key of shown(render("web", { ...settings, searchProvider: provider }))) onTabs.get("web").add(key);

test("every setting the desktop changes names a tab that exists", () => {
  const named = SETTINGS.filter((setting) => setting.changedIn?.startsWith("Settings, "));
  assert.ok(named.length >= 20, `found ${named.length}`);
  for (const setting of named) assert.ok(tabNamed(setting.changedIn), `${setting.key}: ${setting.changedIn}`);
});

test("every Settings field is on the tab its changedIn names, and on no other", () => {
  const fields = SETTINGS.filter((setting) => setting.field);
  assert.ok(fields.length >= 18, `found ${fields.length}`);
  for (const setting of fields) {
    const tab = tabNamed(setting.changedIn);
    assert.ok(tab, `${setting.key} names no tab: ${setting.changedIn}`);
    const where = [...onTabs].filter(([, keys]) => keys.has(setting.key)).map(([id]) => id);
    assert.deepEqual(where, [tab], `${setting.key} (${setting.changedIn})`);
  }
  // Nothing on the page names a key the registry does not have.
  const known = new Set(SETTINGS.map((setting) => setting.key));
  for (const [id, keys] of onTabs) for (const key of keys) assert.ok(known.has(key), `${id}: ${key}`);
});

// Settings changed through a form of their own: the provider form (AI model)
// and the Microsoft 365 sign-in (Accounts) load what they show, so their
// rows are checked in the source that the tab renders.
test("the provider and account settings are in the forms their tabs show", () => {
  const panel = readFileSync(new URL("../src/desktop/renderer/SettingsPanel.jsx", import.meta.url), "utf8");
  const providers = readFileSync(new URL("../src/desktop/renderer/ProvidersSettings.jsx", import.meta.url), "utf8");
  const accounts = readFileSync(new URL("../src/desktop/renderer/ConnectionsSettings.jsx", import.meta.url), "utf8");
  assert.match(panel, /id === 'models' && <ProvidersSettings/);
  assert.match(panel, /id === 'connections' && <ConnectionsSettings/);
  const formOf = { API_DIALECT: /presetConnection\(preset, values\.apiUrl\)/, MODEL_RUNTIME: /kind === 'codex'|values\.kind/, API_URL: /values\.apiUrl/, API_KEY: /apiKey/, TOOL_MODE: /values\.toolMode/ };
  for (const setting of SETTINGS.filter((entry) => !entry.field && entry.changedIn?.startsWith("Settings, "))) {
    const tab = tabNamed(setting.changedIn);
    if (tab === "models") assert.match(providers, formOf[setting.key] ?? /^$/, setting.key);
    else if (tab === "connections") assert.match(accounts, new RegExp(`setting="${setting.key}"`), setting.key);
    else if (tab === "web") assert.equal(setting.key, "SEARCH_KEY_PROVIDER", "saved with the search key");
    else assert.fail(`${setting.key}: no check for ${tab}`);
  }
});

test("Default approval mode offers the setup modes and selects the saved choice", () => {
  for (const { id } of FIRST_RUN_MODES) {
    const html = render("safety", { ...settings, ...modeSettings(id) });
    const choices = /<select id="new-chat-mode" aria-label="Default approval mode">(.*?)<\/select>/.exec(html)?.[1] ?? "";
    const options = [...choices.matchAll(/<option value="(\w+)"( selected="")?>([^<]+)<\/option>/g)];
    assert.deepEqual(options.map(([, key, selected, label]) => [key, label, Boolean(selected)]),
      FIRST_RUN_MODES.map(mode => [mode.id, mode.label, mode.id === id]));
  }
});

test("the renamed rows say what they do", () => {
  const bots = render("bots");
  assert.match(bots, /Follow folder instructions/);
  assert.match(bots, /Save progress automatically/);
  assert.match(bots, /You can still message your bots/);
  assert.doesNotMatch(bots, /Use AGENTS\.md|Session recovery/);
  const accounts = readFileSync(new URL("../src/desktop/renderer/ConnectionsSettings.jsx", import.meta.url), "utf8");
  assert.match(accounts, /label="Organization \(tenant\)"/);
  assert.doesNotMatch(accounts, /label="Tenant"/);
});

test("six everyday sections plus Advanced, available in both the rail and compact menu", () => {
  const html = render("general");
  const plain = /<div role="tablist"[^>]*aria-label="Settings">(.*?)<\/div>/.exec(html)?.[1] ?? "";
  const advanced = /<div role="tablist"[^>]*aria-label="Advanced settings">(.*?)<\/div>/.exec(html)?.[1] ?? "";
  const labels = (part) => [...part.matchAll(/id="settings-tab-([^"]+)"/g)].map((match) => settingsTab(match[1])[1]);
  assert.deepEqual(labels(plain), ["General", "Bots and tasks", "Asking and safety", "AI model", "Accounts", "Updates"]);
  assert.deepEqual(labels(advanced), ["Model details", "Subagents", "Web search", "Rules", "Tools and folders", "Usage", "Learning details"]);
  assert.match(html, /<details><summary>Advanced/);
  const menu = /<select class="settings-compact"[^>]*>(.*?)<\/select>/.exec(html)?.[1] ?? "";
  assert.deepEqual([...menu.matchAll(/<option value="([^"]+)"/g)].map(m => m[1]), SETTINGS_TABS.map(([id]) => id));
  // Only the chosen tab takes Tab; the arrows move between the rest.
  assert.equal([...html.matchAll(/role="tab"[^>]*tabindex="0"/g)].length, 1);
  assert.match(html, /id="settings-tab-general"[^>]*aria-selected="true"/);
});

test("the arrow keys, Home and End move along both groups and wrap", () => {
  assert.equal(tabAfterKey("general", "ArrowDown"), "bots");
  assert.equal(tabAfterKey("bots", "ArrowDown"), "safety");
  assert.equal(tabAfterKey("updates", "ArrowDown"), "model-details", "from the last plain tab into Advanced");
  assert.equal(tabAfterKey("model-details", "ArrowUp"), "updates");
  assert.equal(tabAfterKey("learning", "ArrowRight"), "general", "wraps");
  assert.equal(tabAfterKey("general", "ArrowLeft"), "learning");
  assert.equal(tabAfterKey("usage", "Home"), "general");
  assert.equal(tabAfterKey("general", "End"), "learning");
  assert.equal(tabAfterKey("general", "Enter"), null);
});

test("a settings search favors direct matches and includes folded sections and configuration keys", () => {
  assert.deepEqual(findSettings("  "), []);
  assert.deepEqual(findSettings("unavailable-key"), []);
  for (const [query, tab, anchor] of [
    ["model", "models", "providers"], ["API key", "models", "providers"], ["Web Search", "web", ""],
    ["Usage", "usage", ""], ["folder instructions", "bots", "instructions"], ["pause all", "bots", "scheduling"],
    ["max_working_chats", "bots", "MAX_WORKING_CHATS"], ["backup", "system", "transfer"], ["text SIZE", "general", "text-size"],
    ["Microsoft", "connections", ""], ["KEY SEARCH", "web", ""], ["dictation", "general", "dictation"],
    ["dark mode", "general", "appearance"], ["launch at login", "general", "start-at-sign-in"],
    ["change avatar color", "bots", "current-bot"], ["profile picture", "bots", "current-bot"],
    ["save progress automatically", "bots", "RECOVERY_ENABLED"], ["stop when I pause", "general", "dictation"],
    ["What's new", "updates", "release-notes"], ["what’s new", "updates", "release-notes"],
    ["voice typing", "general", "dictation"], ["sign out of Outlook", "connections", ""],
    ["turn off all scheduled tasks", "bots", "scheduling"], ["include API keys", "system", "transfer"],
    ["Apearance", "general", "appearance"], ["notificatoins", "general", "NOTIFY_CHATS"],
    ["idle work", "bots", "auto-done-days"], ["mark done", "bots", "model-done"],
    ["reduced motion", "general", "animate-bots"], ["keep awake", "general", "KEEP_AWAKE"],
    ["show usage and cost", "bots", "show-usage"], ["stay awake", "general", "KEEP_AWAKE"],
    ["usage and cost", "model-details", "prices"], ["API URL", "models", "providers"],
  ]) assert.deepEqual(findSettings(query)[0]?.slice(0, 2), [tab, anchor], query);
  for (const [id, label] of SETTINGS_TABS) {
    assert.ok(findSettings(label).some(([dest]) => dest === id), label);
  }
});

test("the active bot is clearly separate from settings for all bots", () => {
  const bot = { id: 'research', name: 'Research <notes>' };
  const markup = render("bots", settings, { bot, onManageBot: noop });
  const current = markup.match(/<section class="settings-bot"[^]*?<\/section>/)?.[0];
  assert.match(current, /Selected bot[\s\S]*Research &lt;notes&gt;/);
  for (const label of ["Profile", "Tasks", "Computer"]) assert.ok(current.includes(label), label);
  assert.doesNotMatch(current, /data-setting/);
  assert.match(markup, /All bots[\s\S]+SCHEDULER_ENABLED/);
  assert.doesNotMatch(render("general"), /SCHEDULER_ENABLED|MAX_WORKING_CHATS/);
});

test("a search for a conditional setting explains an unavailable control at the destination", () => {
  const search = (tab, anchor, props = {}) => render(tab, settings, { target: { tab, anchor }, ...props });
  assert.match(search("general", "dictation"), /id="settings-dictation-title"/);
  assert.doesNotMatch(render("models"), /settings-context-window/);
  assert.match(search("models", "context-window"), /No models need a window size/);
  const updateStatus = { current: { version: "6.1.1" }, channel: "stable", blocker: "Use your source checkout." };
  const release = search("updates", "release-notes", { update: { view: updateStatus } });
  assert.match(release, /id="settings-release-notes-title"/);
  assert.match(release, /id="settings-update-details-title"[\s\S]*Use your source checkout/);
  assert.doesNotMatch(release, /Orion checks every few hours/);
});

// Links in approvals, notices and docs name a tab by an id kept from before
// the regroup; each opens the place that now holds what it pointed to.
test("every old tab id still opens the right place", () => {
  const old = { general: "General", models: "AI model", subagents: "Subagents", connections: "Accounts", web: "Web search",
    permissions: "Rules", system: "Tools and folders", updates: "Updates", usage: "Usage" };
  for (const [id, label] of Object.entries(old)) {
    assert.equal(settingsPointer(id), `Settings, ${label}`);
    assert.match(render(id), new RegExp(`<h2 class="settings-panel-title">${label}</h2>`), id);
  }
  // An id no tab has opens General rather than nothing.
  assert.match(render("storage"), /<h2 class="settings-panel-title">General<\/h2>/);
});

test("failed settings reads replace loading text and offer separate retries only where needed", () => {
  const error = "Unavailable <img src=x>";
  const loads = { config: { error }, appearance: { error }, zoom: { error } };
  const general = render("general", null, { loads });
  assert.doesNotMatch(general, /Loading settings|<img src=x>/);
  for (const label of ["settings", "your preferences", "text size"]) assert.ok(general.includes(`Retry loading ${label}`));
  assert.match(general, /id="animate-bots"/);
  const bots = render("bots", null, { loads });
  assert.match(bots, /Retry loading settings/);
  assert.doesNotMatch(bots, /Retry loading text size/);
  assert.doesNotMatch(render("usage", null, { loads }), /Retry loading settings/);
});

test("a problem in the settings file is listed above every tab", () => {
  const warnings = ["CONTEXT_TOKENS=lots is not a number; using the default.", "Unknown key CONFRIM_TOOLS; did you mean CONFIRM_TOOLS?"];
  for (const [id] of SETTINGS_TABS) {
    const html = render(id, settings, { configWarnings: warnings });
    assert.match(html, /id="settings-config-warnings"[^>]*role="status"/, id);
    assert.match(html, /2 problems in your settings file/);
    assert.match(html, /CONTEXT_TOKENS=lots is not a number/);
  }
  assert.match(render("general", settings, { configWarnings: [warnings[0]] }), /A problem in your settings file/);
  assert.doesNotMatch(render("general"), /settings-config-warnings/);
  // Model text in a warning is text, never markup.
  assert.doesNotMatch(render("general", settings, { configWarnings: ["<img src=x>"] }), /<img src=x>/);
});
