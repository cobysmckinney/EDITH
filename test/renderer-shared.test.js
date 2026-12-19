// Shared renderer pieces (#263): the Settings tabs a pointer may name, the
// remembered on/off flags, no user-facing text naming a tab that is gone, the
// search used by every list page, one outcome-tag map and one expandable row.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SETTINGS_TABS, settingsPointer } from "../src/desktop/renderer/settings-tabs.js";
import { readStoredFlag, readStoredText, writeStoredFlag } from "../src/desktop/renderer/stored-flag.js";
import { legacyStorageKey } from "../src/legacy-names.js";
import { filterByWords, searchWords, offeredFilter } from "../src/desktop/renderer/search-view.js";
import { filterChanges, statusesOf } from "../src/desktop/renderer/changes-view.js";
import { toneTagClass, outcomeTagClass, outcomeBadgeTone, RUNNING_TAG, PAUSED_TAG } from "../src/desktop/renderer/outcome-tags.js";
import { filterSkills } from "../src/desktop/renderer/learning-view.js";
import { healthTagClass, describeSchedule } from "../src/desktop/renderer/schedule-view.js";
import { botStatus, botListEntries, filterEntries } from "../src/desktop/renderer/bots-view.js";

const root = fileURLToPath(new URL("..", import.meta.url));

test("a Settings pointer names a tab by its id", () => {
  assert.deepEqual(SETTINGS_TABS.map(([id]) => id), ["general", "bots", "safety", "models", "connections", "updates",
    "model-details", "subagents", "web", "permissions", "system", "usage", "learning"]);
  // Everyday sections, followed by Advanced.
  assert.deepEqual(SETTINGS_TABS.filter((entry) => entry[3] === "plain").map(([, label]) => label),
    ["General", "Bots and tasks", "Asking and safety", "AI model", "Accounts", "Updates"]);
  assert.equal(settingsPointer("connections"), "Settings, Accounts");
  assert.equal(settingsPointer("permissions"), "Settings, Rules");
  assert.equal(settingsPointer("models"), "Settings, AI model");
  assert.equal(settingsPointer("system"), "Settings, Tools and folders");
  assert.equal(settingsPointer("updates"), "Settings, Updates");
  assert.throws(() => settingsPointer("providers"), /Unknown Settings tab/);
  // The panel shows the same list.
  const panel = readFileSync(join(root, "src/desktop/renderer/SettingsPanel.jsx"), "utf8");
  assert.match(panel, /import \{ SETTINGS_TABS, settingsTab, tabAfterKey, findSettings \} from '\.\/settings-tabs\.js';/);
});

test("remembered flags are '1' or '0', and survive storage that is missing or throws", () => {
  const saved = new Map();
  const storage = { getItem: (key) => (saved.has(key) ? saved.get(key) : null), setItem: (key, value) => saved.set(key, value) };
  assert.equal(readStoredFlag("orion.x", true, storage), true, "nothing saved: the fallback");
  writeStoredFlag("orion.x", false, storage);
  assert.equal(saved.get("orion.x"), "0");
  assert.equal(readStoredFlag("orion.x", true, storage), false);
  writeStoredFlag("orion.x", "yes", storage);
  assert.equal(readStoredFlag("orion.x", false, storage), true);
  assert.equal(readStoredFlag("orion.x", null, undefined), null);
  const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } };
  assert.equal(readStoredFlag("orion.x", false, broken), false);
  assert.doesNotThrow(() => writeStoredFlag("orion.x", true, broken));
});

test("preferences still work in memory when a browser denies access to localStorage itself", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("denied"); } });
  try {
    assert.equal(readStoredText("orion.botLooks", "fallback"), "fallback");
    assert.equal(readStoredFlag("orion.animateBots", true), true);
    assert.doesNotThrow(() => writeStoredFlag("orion.animateBots", false));
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  }
});

test("Orion preferences fall back through prior names and write only the new key", () => {
  const saved = new Map([["edith.sidebarCollapsed", "1"], ["edith.panel", "old"]]);
  const storage = { getItem: (key) => (saved.has(key) ? saved.get(key) : null), setItem: (key, value) => saved.set(key, value) };
  assert.equal(readStoredFlag("orion.sidebarCollapsed", false, storage), true, "the old value is read");
  writeStoredFlag("orion.sidebarCollapsed", false, storage);
  assert.equal(readStoredFlag("orion.sidebarCollapsed", true, storage), false, "the new value wins");
  assert.equal(saved.get("edith.sidebarCollapsed"), "1", "the old key is left as it was");
  assert.equal(readStoredText("orion.panel", null, storage), "old");
  assert.equal(readStoredText("orion.missing", "fallback", storage), "fallback");
  // An unprefixed setting has no earlier name.
  assert.equal(readStoredText("panel", "fallback", storage), "fallback");
  assert.equal(legacyStorageKey("orion.tabs"), "wingman.tabs");
  assert.equal(legacyStorageKey("wingman.tabs"), "edith.tabs");
  assert.equal(legacyStorageKey("other.tabs"), null);
});

// Every source file outside the built output.
function sources(folder) {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) return name === "dist" || name === "node_modules" ? [] : sources(path);
    return /\.(jsx?|cjs|mjs)$/.test(name) ? [path] : [];
  });
}

test("no user-facing text names a Settings tab that does not exist", () => {
  const labels = SETTINGS_TABS.map(([, label]) => label);
  const stale = /Settings, (Providers|Model providers|Context and cost|Scheduling|Scheduled tasks|Dictation|Storage and updates|Models|Connections|Permissions|System|Storage|Guidance)\b/;
  const found = [];
  for (const file of sources(join(root, "src"))) {
    readFileSync(file, "utf8").split(/\r?\n/).forEach((line, index) => {
      if (/^\s*(\/\/|\*)/.test(line)) return; // comments name the code's areas
      if (stale.test(line)) found.push(`${file.slice(root.length)}:${index + 1}`);
    });
  }
  assert.deepEqual(found, []);
  assert.ok(labels.includes("AI model") && labels.includes("General"));
});

test("pointers in the renderer are SettingsLinks to real tabs", () => {
  const folder = join(root, "src/desktop/renderer");
  const ids = new Set(SETTINGS_TABS.map(([id]) => id));
  let links = 0;
  for (const file of readdirSync(folder).filter((name) => name.endsWith(".jsx"))) {
    for (const match of readFileSync(join(folder, file), "utf8").matchAll(/<SettingsLink tab="([^"]+)"/g)) {
      links++;
      assert.ok(ids.has(match[1]), `${file}: ${match[1]}`);
    }
  }
  assert.ok(links >= 6, `found ${links}`);
});

test("a search keeps the items holding every word typed, in any case and order", () => {
  const items = [{ a: "Weekly inbox summary" }, { a: "Invoice export", b: "monthly" }, { a: 7 }];
  const fields = (item) => [item.a, item.b];
  assert.deepEqual(searchWords("  Inbox   WEEKLY "), ["inbox", "weekly"]);
  assert.deepEqual(searchWords(null), []);
  assert.equal(filterByWords(items, "", fields), items, "no words: everything, unchanged");
  assert.deepEqual(filterByWords(items, "weekly INBOX", fields), [items[0]]);
  assert.deepEqual(filterByWords(items, "monthly invoice", fields), [items[1]], "every field is searched");
  assert.deepEqual(filterByWords(items, "inbox monthly", fields), [], "every word must be found");
  assert.deepEqual(filterByWords(items, "7", fields), [], "only strings are searched");
  assert.deepEqual(filterByWords(null, "x", fields), []);
});

test("a filter whose value is no longer offered applies as All, and the pages use it (#403)", () => {
  assert.equal(offeredFilter("applying", ["attention", "applying"]), "applying");
  assert.equal(offeredFilter("applying", ["attention", "applied"]), "", "the change finished: its status left the list");
  assert.equal(offeredFilter("", ["a"]), "");
  assert.equal(offeredFilter("host-1", []), "", "a hidden select filters nothing");
  assert.equal(offeredFilter("x", null), "");
  // Filter by "Applying", the change finishes, the page refreshes: the list is not left empty.
  const before = [{ id: "CHG-20260101-001", status: "applying", host: "localhost" }];
  const after = [{ ...before[0], status: "applied" }];
  const status = offeredFilter("applying", ["attention", ...statusesOf(after)]);
  assert.deepEqual(filterChanges(after, { status }).map((change) => change.id), ["CHG-20260101-001"]);
  assert.equal(filterChanges(before, { status: offeredFilter("applying", ["attention", ...statusesOf(before)]) }).length, 1);
  for (const page of ["ChangesPage.jsx", "ScriptsPage.jsx"]) {
    const source = readFileSync(join(root, "src/desktop/renderer", page), "utf8");
    assert.ok(!/const \[(host|status|tag), set\w+\] = useState/.test(source), `${page} keeps no filter outside useOfferedFilter`);
    assert.match(source, /useOfferedFilter\(/);
  }
});

test("Skills and Bots search their own words", () => {
  const skills = [
    { name: "browser-research", description: "Research on the web", content: "1. Search\n2. Cite sources" },
    { name: "inbox-triage", description: "", example: "sort my unread mail", content: "1. Open the inbox" },
  ];
  assert.deepEqual(filterSkills(skills, "cite").map((skill) => skill.name), ["browser-research"]);
  assert.deepEqual(filterSkills(skills, "unread mail").map((skill) => skill.name), ["inbox-triage"]);
  assert.deepEqual(filterSkills(undefined, "x"), []);
  const jobs = [
    { id: "1", name: "Morning brief", prompt: "Summarize my unread email", schedule: "0 8 * * 1-5" },
    { id: "2", name: "Disk check", kind: "health", health: { checks: ["disk_space"], notify: "always" }, schedule: "every 1h", prompt: "" },
  ];
  const bots = [{ id: "a", name: "Supplier portal bot", mission: "Check new orders", schedule: null }, { id: "b", name: "Price watch", mission: "Report the price", schedule: "every 1h" }];
  // The Bots page searches bots and scheduled tasks as one list (#757).
  const entries = botListEntries(bots, jobs);
  const found = (query, describe = describeSchedule) => filterEntries(entries, query, describe).map((entry) => entry.id);
  assert.deepEqual(found("unread"), ["1"]);
  assert.deepEqual(found("weekdays"), ["1"], "the schedule as shown, in words");
  assert.deepEqual(found("disk_space"), ["2"], "a health check by its checks");
  assert.deepEqual(found("orders"), ["a"]);
  assert.deepEqual(found("on demand"), ["a"]);
  assert.deepEqual(found("hourly", (spec) => (spec === "every 1h" ? "Every hour, hourly" : spec)), ["b", "2"]);
  assert.deepEqual(found("scheduled task"), ["1"], "what each is: a health check is not a scheduled task by name");
  assert.deepEqual(found("learns from each run"), ["a", "b", "1"]);
});

test("every page tags an outcome from one map", () => {
  assert.equal(toneTagClass("good"), "tag tag-sage");
  assert.equal(toneTagClass("warn"), "tag tag-brass");
  assert.equal(toneTagClass("bad"), "tag tag-rose");
  assert.equal(toneTagClass("stopped"), "tag");
  assert.equal(toneTagClass("nonsense"), "tag");
  assert.equal(outcomeTagClass("Finished"), "tag tag-sage");
  assert.equal(outcomeTagClass("Partial"), "tag tag-brass");
  assert.equal(outcomeTagClass("Something new"), "tag tag-rose", "an unknown word is never shown as a success");
  assert.equal(RUNNING_TAG, "tag tag-brass");
  assert.equal(PAUSED_TAG, "tag");
  assert.equal(botStatus({ enabled: true, lastStatus: "running" }).className, RUNNING_TAG);
  const health = (summary) => ({ kind: "health", lastHealth: { summary } });
  assert.equal(healthTagClass(health({ ok: 3 })), "tag tag-sage");
  assert.equal(healthTagClass(health({ ok: 3, warn: 1 })), "tag tag-brass");
  assert.equal(healthTagClass(health({ ok: 3, error: 1 })), "tag tag-rose");
  assert.equal(healthTagClass({ kind: "prompt" }), "tag");
  assert.equal(outcomeBadgeTone("Finished"), "done");
  assert.equal(outcomeBadgeTone("Partial"), "warning");
  assert.equal(outcomeBadgeTone("Stopped"), "stopped");
  assert.equal(outcomeBadgeTone("Something new"), "error", "the chat badge follows the same tone");
  // No page keeps its own map from a tone to a tag colour or a badge style.
  const folder = join(root, "src/desktop/renderer");
  for (const file of readdirSync(folder).filter((name) => /\.jsx?$/.test(name) && name !== "outcome-tags.js")) {
    const text = readFileSync(join(folder, file), "utf8");
    assert.doesNotMatch(text, /\b(good|ok|fail|bad):\s*'tag\b/, file);
    assert.doesNotMatch(text, /\b(good|warn|bad):\s*'(done|warning|error)'/, file);
  }
});

test("list rows, search boxes, icon buttons and delete confirmations share their implementations", () => {
  const folder = join(root, "src/desktop/renderer");
  const pages = readdirSync(folder).filter((name) => name.endsWith(".jsx") && name !== "ui.jsx");
  const sources = new Map();
  for (const file of pages) {
    const text = readFileSync(join(folder, file), "utf8");
    assert.doesNotMatch(text, /className="row-head"|className="row-body"/, `${file}: a list row is an ExpandableRow`);
    assert.doesNotMatch(text, /type="search"/, `${file}: a search box is a SearchField`);
    assert.doesNotMatch(text, /delete-confirm/, `${file}: a delete asks through ConfirmButton`);
    if (file !== "Icons.jsx") assert.doesNotMatch(text, /<button\b[^>]*className="icon-button\b/, file);
    sources.set(file, text);
  }
  for (const page of ["ChangesPage", "MemoryPage", "ScheduleRow", "ScriptsPage", "SkillsPage"]) {
    assert.match(sources.get(`${page}.jsx`), /<ExpandableRow\b/, page);
  }
  for (const page of ["BotsPage", "BrowserPanel", "ChangesPage", "HelpPage", "HistoryPage", "MemoryPage", "ModelPicker", "ScriptsPage", "SkillsPage"]) {
    assert.match(sources.get(`${page}.jsx`), /<SearchField\b/, page);
  }
  assert.match(sources.get("BotsPage.jsx"), /<ScheduleRow\b/);
  assert.match(sources.get("HistoryPage.jsx"), /<ConfirmButton className="session-delete/);
});

// Lists the sandboxed preload and the renderer pages keep as their own copies
// (they cannot import the main process's modules); a change to one must reach
// the others (#577).
test("the renderer's memory types and id patterns match the ones main and the preload use", async () => {
  const { MEMORY_TYPES } = await import("../src/memory.js");
  const read = (path) => readFileSync(join(root, path), "utf8");
  const memoryPage = read("src/desktop/renderer/MemoryPage.jsx");
  const pageTypes = memoryPage.match(/export const MEMORY_TYPES = \[([\s\S]*?)\];/)?.[1] ?? "";
  assert.deepEqual([...pageTypes.matchAll(/\['([a-z]+)', '/g)].map((match) => match[1]), MEMORY_TYPES);

  const preload = read("src/desktop/preload.cjs");
  const preloadPattern = (name) => preload.match(new RegExp(`^const ${name} = /(.+)/;\\r?$`, "m"))?.[1];
  const { ARTIFACT_ID } = await import("../src/desktop/renderer/artifact-view.js");
  assert.equal(ARTIFACT_ID.source, preloadPattern("ARTIFACT_ID"));
  const changesView = read("src/desktop/renderer/changes-view.js");
  assert.equal(changesView.match(/^const CHANGE_ID = \/(.+)\/;\r?$/m)?.[1], preloadPattern("CHANGE_ID"));
  const learningView = read("src/desktop/renderer/learning-view.js");
  assert.equal(learningView.match(/^const EDITABLE_NAME = \/(.+)\/;\r?$/m)?.[1], preloadPattern("SCRIPT_NAME"));
  // An input's pattern attribute is anchored by the browser and escapes "-".
  const { SCRIPT_NAME_INPUT_PATTERN } = await import("../src/desktop/renderer/scripts-view.js");
  assert.equal(`^${SCRIPT_NAME_INPUT_PATTERN.replaceAll("\\-", "-")}$`, preloadPattern("SCRIPT_NAME"));
});
