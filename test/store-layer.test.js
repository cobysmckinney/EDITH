// The store layer (src/core/store.js, #773): every store in ~/.edith handles
// a damaged file one way (set aside, restored from its last good copy,
// reported by name only), two processes changing one store lose no change,
// and the desktop's main process never waits on another process's lock with
// its event loop held up.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fixtureHome, removeTree } from "./helpers/fixture-home.js";
import { basename, dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const { root: fixture, home } = fixtureHome("store-layer");

const SRC = join(import.meta.dirname, "..", "src");
const source = (name) => pathToFileURL(join(SRC, name)).href;
const { CONFIG_DIR, CONFIG_PATH, PROVIDERS_PATH, APPROVALS_PATH, SUBAGENTS_DIR } = await import("../src/constants.js");
const { defineStore, storeIncidents, KEPT_UNREADABLE } = await import("../src/core/store.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { readSavedConfig } = await import("../src/config.js");
const { readProviders } = await import("../src/providers.js");
const { readApprovalRules } = await import("../src/approvals.js");
const { createBookmarkStore, BOOKMARKS_PATH } = await import("../src/browser/bookmarks.js");
const { readHosts, readFacts, HOSTS_PATH, factsPath } = await import("../src/hosts.js");
const { readScriptMeta, scriptFiles } = await import("../src/scripts.js");
const { readSubagentSettings, subagentSettingsPath } = await import("../src/subagents/settings.js");
const health = await import("../src/health.js");
const { loadRecord, recordDir } = await import("../src/change-records.js");
const { createTokenStore, GRAPH_DIR } = await import("../src/graph/token-store.js");
const { SCHEDULE_PATH, MEMORY_DIR, SKILLS_DIR, BOTS_DIR, USAGE_PATH, SESSION_DIR } = await import("../src/constants.js");
const { readJobs } = await import("../src/schedule.js");
const { readMemory } = await import("../src/memory.js");
const { readSkillFile } = await import("../src/learning/skill-store.js");
const { readNotebook } = await import("../src/bots.js");
const { readUsageLedger } = await import("../src/usage.js");
const sessions = await import("../src/sessions.js");
const { LEARNING_DIR } = await import("../src/learning/skill-store.js");
const { listSuggestions, lastCurated } = await import("../src/learning/state.js");
const { rememberLearnedMemory } = await import("../src/learning/memory-undo.js");
mkdirSync(CONFIG_DIR, { recursive: true });

const setAsideCopies = (file) => {
  try { return readdirSync(dirname(file)).filter((name) => name.startsWith(`${basename(file)}.unreadable-`)).sort(); }
  catch { return []; }
};
const clearCopies = (file) => {
  rmSync(`${file}.bak`, { force: true });
  for (const name of setAsideCopies(file)) rmSync(join(dirname(file), name), { force: true });
};

// --- The policy ---------------------------------------------------------------

test("a damaged config-class file is set aside and its last good copy put back", () => {
  const file = join(fixture, "policy", "list.json");
  const store = defineStore({ name: "list", path: file, empty: () => ({ items: [] }) });
  assert.deepEqual(store.read(), { items: [] }, "a missing file is empty");
  assert.equal(store.check().intact, false);
  store.update((value) => ({ ...value, items: [...value.items, "one"] }));
  assert.equal(readFileSync(`${file}.bak`, "utf8"), readFileSync(file, "utf8"), "every write keeps a copy");

  writeFileSync(file, '{ "items": ["one", ');
  const { value, incident, intact } = store.check();
  assert.equal(intact, false, "the value came from the backup");
  assert.deepEqual(value, { items: ["one"] });
  assert.deepEqual({ store: incident.store, outcome: incident.outcome }, { store: "list", outcome: "restored" });
  assert.equal(readFileSync(join(dirname(file), incident.kept), "utf8"), '{ "items": ["one", ', "the damaged file is kept as it was");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { items: ["one"] }, "the good copy is back in place");
  assert.equal(store.check().incident, null, "the next read finds nothing wrong");
  assert.equal(store.check().intact, true);

  // Without a good copy: set aside and read as empty; the next write starts over.
  rmSync(`${file}.bak`);
  writeFileSync(file, "garbage");
  assert.deepEqual(store.read(), { items: [] });
  assert.equal(existsSync(file), false, "nothing is written in its place by a read");
  assert.equal(storeIncidents().at(-1).outcome, "set_aside");
  store.update((value) => ({ ...value, items: ["two"] }));
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { items: ["two"] });

  // A missing file is never brought back from its copy: it may have been removed on purpose.
  rmSync(file);
  assert.deepEqual(store.read(), { items: [] });
  assert.equal(existsSync(file), false);
});

test("the copy follows a file written by something else, even one with an older time", async () => {
  const { utimesSync } = await import("node:fs");
  const file = join(fixture, "policy", "imported.json");
  const store = defineStore({ name: "imported", path: file });
  store.replace({ from: "this computer" });
  // An import copies a file in and keeps its own (older) time.
  writeFileSync(file, JSON.stringify({ from: "the export", more: true }));
  utimesSync(file, new Date(2020, 0, 1), new Date(2020, 0, 1));
  store.read();
  assert.deepEqual(JSON.parse(readFileSync(`${file}.bak`, "utf8")), { from: "the export", more: true });
});

test("a same-size edit with an older timestamp becomes the last good copy", async () => {
  const { utimesSync } = await import("node:fs");
  const file = join(fixture, "policy", "same-size.json");
  const store = defineStore({ name: "same-size", path: file });
  store.replace({ mode: "auto" });
  const edited = readFileSync(file, "utf8").replace("auto", "plan");
  writeFileSync(file, edited);
  utimesSync(file, 1_600_000_000, 1_600_000_000);
  assert.equal(store.read().mode, "plan");
  writeFileSync(file, "{");
  assert.equal(store.read().mode, "plan", "repair must not silently restore an older setting");
});

test("reading a changed file can refresh its backup after a writer died", () => {
  const file = join(fixture, "policy", "abandoned-refresh.json");
  const store = defineStore({ name: "abandoned-refresh", path: file });
  store.replace({ n: 1 });
  writeFileSync(`${file}.lock`, JSON.stringify({ pid: 1, started: 0, token: "old" }));
  writeFileSync(file, '{"n":2}');
  assert.equal(store.read().n, 2);
  assert.equal(JSON.parse(readFileSync(`${file}.bak`, "utf8")).n, 2);
});

test("reading a good file leaves its backup alone while another writer holds the lock", () => {
  const file = join(fixture, "policy", "copy-during-save.json");
  const store = defineStore({ name: "copy-during-save", path: file });
  store.replace({ n: 1 });
  writeFileSync(`${file}.lock`, ""); // a writer has just created its lock
  writeFileSync(file, '{"n":999}');
  try {
    assert.equal(store.read().n, 999);
    assert.equal(JSON.parse(readFileSync(`${file}.bak`, "utf8")).n, 1);
  } finally { rmSync(`${file}.lock`); }
  assert.equal(store.read().n, 999);
  assert.equal(JSON.parse(readFileSync(`${file}.bak`, "utf8")).n, 999);
});

for (const method of ["replace", "replaceAsync"]) {
  test(`${method} keeps a damaged file even when no one has read it yet`, async () => {
    const file = join(fixture, "policy", `${method}.json`);
    const store = defineStore({ name: "whole-list", path: file });
    store.replace({ n: 1 });
    writeFileSync(file, '{"some":"unfinished');
    await store[method]({ n: 2 });
    assert.equal(store.read().n, 2);
    const copies = setAsideCopies(file);
    assert.equal(copies.length, 1);
    assert.equal(readFileSync(join(dirname(file), copies[0]), "utf8"), '{"some":"unfinished');
    assert.equal(storeIncidents().at(-1).store, "whole-list");
  });
}

test("only the newest damaged copies are kept, and remove() takes them all", () => {
  const file = join(fixture, "policy", "pruned.json");
  const store = defineStore({ name: "pruned", path: file });
  for (let count = 0; count < KEPT_UNREADABLE + 2; count++) {
    writeFileSync(file, `damaged ${count}`);
    store.read();
  }
  const kept = setAsideCopies(file);
  assert.equal(kept.length, KEPT_UNREADABLE);
  assert.equal(readFileSync(join(dirname(file), kept.at(-1)), "utf8"), `damaged ${KEPT_UNREADABLE + 1}`, "the newest is kept");
  store.replace({ fresh: true });
  assert.equal(store.remove(), true);
  assert.deepEqual(readdirSync(dirname(file)).filter((name) => name.startsWith("pruned.json")), []);
});

// Within one millisecond the copies are numbered: a later one never takes
// the name of one pruned meanwhile, and "-10" is newer than "-2" (#1023).
test("copies set aside within one millisecond keep the newest, however many there are", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-14T00:00:00.123Z") });
  const file = join(fixture, "same-millisecond", "pruned.json");
  mkdirSync(dirname(file), { recursive: true });
  const store = defineStore({ name: "pruned", path: file });
  const total = KEPT_UNREADABLE + 9;
  for (let count = 0; count < total; count++) {
    writeFileSync(file, `damaged ${count}`);
    store.read();
  }
  const kept = store.keptCopies().map(({ name }) => readFileSync(join(dirname(file), name), "utf8"));
  assert.deepEqual(kept, Array.from({ length: KEPT_UNREADABLE }, (_, index) => `damaged ${total - KEPT_UNREADABLE + index}`), "the newest, oldest first");
});

test("record and session stores set a damaged file aside without keeping copies", () => {
  const record = join(fixture, "policy", "record.json");
  const recordStore = defineStore({ name: "record", path: record, kind: "record", empty: () => null });
  recordStore.replace({ at: 1 });
  assert.equal(existsSync(`${record}.bak`), false, "a record keeps no copy");
  writeFileSync(record, "");
  assert.equal(recordStore.read(), null);
  assert.equal(setAsideCopies(record).length, 1);

  const session = join(fixture, "policy", "sessions", "s-1.json");
  const sessionStore = defineStore({ name: "session", path: session, kind: "session", empty: () => null });
  mkdirSync(dirname(session), { recursive: true });
  writeFileSync(session, '{"messages": [');
  assert.equal(sessionStore.read(), null);
  assert.equal(readFileSync(join(dirname(session), "unreadable", "s-1.json"), "utf8"), '{"messages": [', "moved to unreadable/");
});

test("an incident is reported with the store's name only", () => {
  const file = join(fixture, "policy", "secret.json");
  const store = defineStore({ name: "secret", path: file });
  writeFileSync(file, '{ "apiKey": "sk-FAKE-never-reported", ');
  store.read();
  const event = diagnosticEvents().filter((entry) => entry.event === "store_unreadable").at(-1);
  assert.deepEqual(Object.keys(event).filter((key) => !["at", "elapsed_ms", "event"].includes(key)).sort(), ["outcome", "store"]);
  assert.equal(event.store, "secret");
  assert.doesNotMatch(JSON.stringify(diagnosticEvents()), /sk-FAKE|secret\.json/);
});

test("update() saves nothing when change returns undefined or throws", () => {
  const file = join(fixture, "policy", "unchanged.json");
  const store = defineStore({ name: "unchanged", path: file });
  store.replace({ n: 1 });
  assert.equal(store.update(() => undefined), undefined);
  assert.throws(() => store.update(() => { throw new Error("refused"); }), /refused/);
  assert.deepEqual(store.read(), { n: 1 });
  assert.deepEqual(readdirSync(dirname(file)).filter((name) => name.endsWith(".lock") || name.endsWith(".tmp")), []);
});

// --- Every migrated store, from a damaged file ----------------------------------

// Each store: its file, a good file's text, and how it is read. Records are
// read as empty once set aside; config-class stores come back from .bak.
const tokenStore = createTokenStore({ directory: GRAPH_DIR, platform: "win32" });
const STORES = [
  // An empty config file is no settings (src/config.js), never damage: the
  // empty case below is a test of its own.
  { name: "config", file: CONFIG_PATH, good: "MODEL=model-a\nTOOL_MODE=bridge\nMAX_TOOL_ROUNDS=12\n", read: () => readSavedConfig(), emptyIsValid: true,
    truncate: (text) => text.slice(0, text.indexOf("TOOL_MODE") + 7) },
  { name: "providers", file: PROVIDERS_PATH, read: () => readProviders(PROVIDERS_PATH, {}),
    good: JSON.stringify({ version: 1, active: "p-1", providers: [{ id: "p-1", name: "One", apiUrl: "https://one.example/v1", apiKey: "sk-FAKE" }] }) },
  { name: "approvals", file: APPROVALS_PATH, read: () => readApprovalRules().rules,
    good: JSON.stringify({ rules: [{ tool: "read_file", decision: "allow" }] }) },
  { name: "bookmarks", file: BOOKMARKS_PATH, read: () => createBookmarkStore().list(),
    good: JSON.stringify({ version: 1, nextId: 2, bookmarks: [{ id: "b1", url: "https://a.example/", title: "A", note: "", by: "user", savedAt: "2026-01-01T00:00:00.000Z" }] }) },
  { name: "hosts", file: HOSTS_PATH, read: () => readHosts(),
    good: JSON.stringify({ hosts: [{ name: "web01", address: "web01.example", transport: "ssh", os: "linux", auth: "key", tags: [] }] }) },
  { name: "host facts", file: factsPath("web01"), read: () => readFacts("web01"),
    good: JSON.stringify({ host: "web01", observed_at: null, facts: {}, notes: [{ note: "Patched on Fridays", provenance: "user-explicit" }], history: [] }) },
  { name: "script metadata", file: scriptFiles("Get-Report").meta, read: () => readScriptMeta("Get-Report"),
    good: JSON.stringify({ name: "Get-Report", description: "A report", version: 3, runs: 2 }) },
  { name: "subagent settings", file: subagentSettingsPath(SUBAGENTS_DIR), read: () => readSubagentSettings().settings,
    good: JSON.stringify({ enabled: false, profiles: {} }) },
  { name: "health checks", file: join(health.HEALTH_DIR, "checks.json"), read: () => health.readCustomChecks(),
    good: JSON.stringify({ checks: [{ name: "disk", command: "Get-PSDrive C" }] }) },
  { name: "health baseline", file: health.BASELINE_PATH, read: () => health.readBaseline(),
    good: JSON.stringify({ created_at: "2026-01-01T00:00:00.000Z", checks: { disk: { status: "ok" } } }) },
  { name: "change record", file: join(recordDir("CHG-20260101-001"), "change.json"), read: () => loadRecord("CHG-20260101-001"),
    good: JSON.stringify({ id: "CHG-20260101-001", title: "Set a value", status: "applied", history: [] }) },
  { name: "Microsoft 365 account summary", file: join(GRAPH_DIR, "account.json"), record: true, read: () => tokenStore.readAccount(),
    good: JSON.stringify({ username: "user@example.com", name: "User", cloud: "Global", tenant: "common", permissions: [], signed_in_at: "" }),
    setup: () => { mkdirSync(GRAPH_DIR, { recursive: true }); writeFileSync(join(GRAPH_DIR, "token.bin"), "sealed"); } },
  // #778: the schedule, memory, skills, bots and the usage ledger.
  { name: "schedule", file: SCHEDULE_PATH, read: () => readJobs(),
    good: JSON.stringify({ jobs: [{ id: "a1b2c3d4", name: "Report", schedule: "every 1h", prompt: "Report.", enabled: true }] }) },
  { name: "memory", file: join(MEMORY_DIR, "home-address.md"), read: () => readMemory("home-address"),
    good: "---\nname: home-address\ndescription: Where the user lives\ntype: user\nupdated: 2026-01-01T00:00:00.000Z\n---\n\nOak Street 1\n",
    // Cut inside the header: the end of a memory's text cannot be told from a cut.
    truncate: (text) => text.slice(0, text.indexOf("type:")) },
  // A skill's or a notebook's text cut short is still text (nothing marks its
  // end), so it is left as it is: shown, never wiped.
  { name: "skill", file: join(SKILLS_DIR, "weekly-notes.md"), read: () => readSkillFile("weekly-notes")?.raw ?? null, cutIsText: true,
    good: "---\norigin: learned\ndescription: Weekly notes\nversion: 1\n---\n# Weekly notes\n\n1. Collect the week's notes.\n" },
  { name: "bot notebook", file: join(BOTS_DIR, "a1b2c3d4.md"), read: () => readNotebook("a1b2c3d4"), cutIsText: true,
    good: "Report every Monday.\nSkip the newsletters.\n" },
  { name: "usage ledger", file: USAGE_PATH, record: true, emptyValue: { days: {}, hours: {} }, read: () => readUsageLedger(USAGE_PATH),
    good: JSON.stringify({ days: { "2026-01-01": { requests: 1, input: 5, output: 5 } }, hours: {} }) },
  // The learning loop's own files: the review queue, its daily state and the
  // memories it saved that can still be undone.
  { name: "learning suggestions", file: join(LEARNING_DIR, "suggestions.json"), read: () => listSuggestions(),
    good: JSON.stringify([{ id: "s-0123456789ab", createdAt: "2026-01-01T00:00:00.000Z", kind: "archive", name: "old-report" }]) },
  { name: "learning state", file: join(LEARNING_DIR, "state.json"), record: true, emptyValue: 0, read: () => lastCurated(),
    good: JSON.stringify({ day: "2026-01-01", reflections: 2, lastCurate: "2026-01-01T00:00:00.000Z" }) },
  // Only the learning loop reads the list, as it adds to it: a damaged list
  // is set aside and the new entry starts a list of its own.
  { name: "memory undo list", file: join(LEARNING_DIR, "memory-undo.json"), record: true, emptyValue: 1767225600000,
    read: () => rememberLearnedMemory({ name: "learned-fact", updated: "2026-01-01T00:00:00.000Z" }),
    good: JSON.stringify([{ name: "home-address", stamp: 1767225600000 }]) },
];

const DAMAGE = {
  truncated: (text, store) => (store.truncate ? store.truncate(text) : text.slice(0, Math.floor(text.length / 2))),
  empty: () => "",
  garbage: () => "\u0000\u0000\u0007 not this store's file ÿ",
};

for (const store of STORES) {
  for (const [kind, damage] of Object.entries(DAMAGE)) {
    if (kind === "empty" && store.emptyIsValid) continue;
    test(`${store.name}: a ${kind} file does not throw, is set aside and is not wiped silently`, () => {
      store.setup?.();
      mkdirSync(dirname(store.file), { recursive: true });
      clearCopies(store.file);
      writeFileSync(store.file, store.good);
      const good = store.read();
      assert.ok(good && (!Array.isArray(good) || good.length), "the good file reads as something");
      if (!store.record) assert.ok(existsSync(`${store.file}.bak`), "the first good read keeps a copy");

      const damaged = damage(store.good, store);
      writeFileSync(store.file, damaged);
      const before = storeIncidents().at(-1);
      const value = store.read();
      if (kind === "truncated" && store.cutIsText) {
        assert.deepEqual(storeIncidents().at(-1), before, "text cut short is still text");
        assert.equal(readFileSync(store.file, "utf8"), damaged, "and is left where it is");
        clearCopies(store.file);
        return;
      }
      const copies = setAsideCopies(store.file);
      assert.equal(copies.length, 1);
      assert.equal(storeIncidents().at(-1).kept, copies[0], "reported, naming the copy");
      assert.equal(readFileSync(join(dirname(store.file), copies[0]), "utf8"), damaged, "kept byte for byte");
      if (store.record) assert.deepEqual(value, store.emptyValue ?? null, "a record is read as empty");
      else {
        assert.deepEqual(value, good, "read from the last good copy");
        assert.equal(readFileSync(store.file, "utf8"), store.good, "and put back in place");
      }
      clearCopies(store.file);
    });
  }
}

// Sessions are set aside, never copied (up to 8 MB each): a damaged one moves
// to sessions/unreadable, the others are still listed, and History counts it.
for (const [kind, damage] of Object.entries(DAMAGE)) {
  test(`sessions: a ${kind} conversation does not throw, moves to sessions/unreadable and is counted`, () => {
    removeTree(SESSION_DIR);
    const good = sessions.saveSession({ messages: [{ role: "user", content: "Plan the trip" }, { role: "assistant", content: "Done." }] });
    const other = sessions.saveSession({ messages: [{ role: "user", content: "Second" }, { role: "assistant", content: "Fine." }] });
    const text = readFileSync(other.file, "utf8");
    const damaged = damage(text, {});
    writeFileSync(other.file, damaged);
    assert.equal(sessions.unreadableSessions().count, 0);
    const listed = sessions.listSessions();
    assert.deepEqual(listed.map((entry) => entry.id), [good.id], "the readable conversation is still listed");
    assert.deepEqual([storeIncidents().at(-1).store, storeIncidents().at(-1).kept], ["session", basename(other.file)], "reported");
    assert.equal(existsSync(other.file), false);
    assert.equal(readFileSync(join(sessions.UNREADABLE_SESSIONS_DIR, basename(other.file)), "utf8"), damaged, "kept byte for byte");
    assert.deepEqual(sessions.unreadableSessions(), { count: 1, folder: sessions.unreadableSessions().folder });
    assert.match(sessions.unreadableSessions().folder, /sessions\/unreadable$/);
    assert.equal(sessions.historyStorage().unreadable.count, 1, "History counts it");
    assert.throws(() => sessions.loadSession(other.id));
  });
}

test("a session of another version is not damage: it stays where it is", () => {
  removeTree(SESSION_DIR);
  const saved = sessions.saveSession({ messages: [{ role: "user", content: "Hello" }, { role: "assistant", content: "Hi." }] });
  const newer = JSON.stringify({ ...JSON.parse(readFileSync(saved.file, "utf8")), version: 2 });
  writeFileSync(saved.file, newer);
  assert.deepEqual(sessions.listSessions(), []);
  assert.equal(readFileSync(saved.file, "utf8"), newer);
  assert.equal(sessions.unreadableSessions().count, 0);
});

test("an emptied config file is no settings: a key removed that way does not come back", () => {
  clearCopies(CONFIG_PATH);
  writeFileSync(CONFIG_PATH, "API_URL=https://one.example/v1\nAPI_KEY=sk-FAKE-removed\n");
  readSavedConfig();
  assert.ok(existsSync(`${CONFIG_PATH}.bak`));
  writeFileSync(CONFIG_PATH, "");
  assert.deepEqual({ ...readSavedConfig() }, {});
  assert.equal(readFileSync(CONFIG_PATH, "utf8"), "");
  assert.deepEqual(setAsideCopies(CONFIG_PATH), []);
  clearCopies(CONFIG_PATH);
});

// --- Two processes, one store ------------------------------------------------------

// Each child starts changing the store when the go file appears, so they overlap.
const CHILD = `
const { existsSync } = await import("node:fs");
const { defineStore } = await import(process.argv[1]);
console.log("ready");
while (!existsSync(process.argv[2] + ".go")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
const store = defineStore({ name: "race", path: process.argv[2], empty: () => ({ entries: [] }) });
for (let index = 0; index < Number(process.argv[4]); index++) {
  store.update((value) => ({ ...value, entries: [...value.entries, process.argv[3] + "-" + index] }));
}
`;

function runChild(args, { onLine } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", args.script, ...args.argv], {
      env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "", errors = "";
    child.stdout.on("data", (data) => { output += data; for (const line of String(data).split(/\r?\n/)) if (line) onLine?.(line); });
    child.stderr.on("data", (data) => { errors += data; });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve(output) : reject(new Error(`child exited ${code}: ${errors}`))));
  });
}

test("two processes updating one store at once lose no change", async () => {
  const file = join(fixture, "race", "shared.json");
  const each = 40, tags = ["a", "b", "c"];
  mkdirSync(dirname(file), { recursive: true });
  let ready = 0, go;
  const allReady = new Promise((resolve) => { go = resolve; });
  const children = tags.map((tag) => runChild({ script: CHILD, argv: [source("core/store.js"), file, tag, String(each)] },
    { onLine: (line) => line === "ready" && ++ready === tags.length && go() }));
  await allReady;
  writeFileSync(`${file}.go`, "");
  await Promise.all(children);
  const { entries } = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(entries.length, each * 3);
  for (const tag of tags) {
    assert.deepEqual(entries.filter((entry) => entry.startsWith(`${tag}-`)), Array.from({ length: each }, (_, index) => `${tag}-${index}`), "each process's changes, in order");
  }
});

// --- The main process does not wait with its event loop held up ------------------------

const HOLDER = `
const { withStoreLock } = await import(process.argv[1]);
withStoreLock(process.argv[2], () => {
  console.log("locked");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[3]));
});
`;

test("updateAsync waits for another process's lock without blocking the event loop", async () => {
  const file = join(fixture, "async", "settings.json");
  const store = defineStore({ name: "settings", path: file, empty: () => ({ n: 0 }) });
  store.replace({ n: 1 });
  const holdMs = 600;
  let locked;
  const isLocked = new Promise((resolve) => { locked = resolve; });
  const holder = runChild({ script: HOLDER, argv: [source("store-file.js"), file, String(holdMs)] }, { onLine: (line) => line === "locked" && locked() });
  await isLocked;
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 10);
  const started = Date.now();
  const saved = await store.updateAsync((value) => ({ n: value.n + 1 }));
  const waited = Date.now() - started;
  clearInterval(timer);
  await holder;
  assert.deepEqual(saved, { n: 2 });
  assert.ok(waited >= 100, `it waited for the other process (${waited} ms)`);
  assert.ok(ticks >= Math.floor(waited / 10 / 4), `the event loop kept running while it waited (${ticks} ticks in ${waited} ms)`);
});

// Holds a file's lock in another process for argv[3] ms; with argv[4], writes
// that text to the file before letting go (a change made meanwhile).
const HOLDER_WRITING = `
const { withStoreLock, replaceStoreFile } = await import(process.argv[1]);
withStoreLock(process.argv[2], () => {
  console.log("locked");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[3]));
  if (process.argv[4]) replaceStoreFile(process.argv[2], process.argv[4]);
});
`;

// Runs `write` while another process holds `file`'s lock; resolves what it
// returned and the event loop's ticks while it waited.
async function whileLocked(file, write, { holdMs = 400, text = "" } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  let locked;
  const isLocked = new Promise((resolve) => { locked = resolve; });
  const holder = runChild({ script: HOLDER_WRITING, argv: [source("store-file.js"), file, String(holdMs), ...(text ? [text] : [])] },
    { onLine: (line) => line === "locked" && locked() });
  await isLocked;
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 10);
  const started = Date.now();
  try {
    const result = await write();
    return { result, ticks, waited: Date.now() - started };
  } finally {
    clearInterval(timer);
    await holder;
  }
}

test("the desktop's schedule, bot, memory, provider and setting writes wait for another process's lock without holding up the window (#915)", async () => {
  const data = await import("../src/desktop/data.js");
  const botsData = await import("../src/desktop/bots-data.js");
  const providers = await import("../src/providers.js");
  const { saveConfigAsync } = await import("../src/config.js");
  // The desktop reads machine policy at startup. Do the same before timing
  // a lock wait: the first lookup on Windows starts two registry queries.
  data.schedulerView();
  const workspace = join(fixture, "workspace-915");
  mkdirSync(workspace, { recursive: true });
  const task = { name: "Tea reminder", schedule: "every 1h", prompt: "Remind me to drink tea." };
  const writes = [
    ["new task", SCHEDULE_PATH, () => data.createJobFromDesktop(task, workspace)],
    ["paused task", SCHEDULE_PATH, () => data.jobActionFromDesktop(data.scheduleView().jobs[0].id, "pause")],
    ["new bot", SCHEDULE_PATH, () => botsData.createBotFromDesktop({ name: "Desk", mission: "Tidy downloads.", schedule: null }, workspace)],
    ["paused bot", SCHEDULE_PATH, () => botsData.botActionFromDesktop(botsData.botsView().bots[0].id, "pause")],
    ["memory", join(MEMORY_DIR, "likes-tea.md"), () => data.saveMemoryFromDesktop({ name: "likes-tea", description: "Prefers tea", type: "preference", content: "Green tea." })],
    ["provider", PROVIDERS_PATH, () => providers.saveProviderAsync({ name: "Desk", apiUrl: "https://desk.example/v1", apiKey: "fixture-key" })],
    ["setting", CONFIG_PATH, () => saveConfigAsync({ ON_CLOSE: "background" })],
  ];
  for (const [what, file, write] of writes) {
    const { ticks, waited } = await whileLocked(file, write);
    assert.ok(waited >= 100, `${what}: it waited for the other process (${waited} ms)`);
    assert.ok(ticks >= Math.floor(waited / 10 / 4), `${what}: the event loop kept running while it waited (${ticks} ticks in ${waited} ms)`);
  }
  assert.equal(data.scheduleView().jobs[0].enabled, false);
  assert.equal(botsData.botsView().bots[0].enabled, false);
  assert.equal(readSavedConfig().ON_CLOSE, "background");
});

test("the Bots page's notebook edit, Undo and Restore, and the run-report marker wait for another process's lock without holding up the window", async () => {
  const botsData = await import("../src/desktop/bots-data.js");
  const bots = await import("../src/bots.js");
  const workspace = join(fixture, "workspace-notebook");
  mkdirSync(workspace, { recursive: true });
  const { bots: [bot] } = await botsData.createBotFromDesktop({ name: "Notes", mission: "Keep notes.", schedule: null }, workspace);
  bots.writeNotebook(bot.id, "First notes.", { by: "user" });
  const notebook = join(BOTS_DIR, `${bot.id}.md`);
  const writes = [
    ["notebook edit", notebook, () => botsData.botActionFromDesktop(bot.id, "notebook", "Second notes.")],
    ["Undo last change", notebook, () => botsData.botActionFromDesktop(bot.id, "restore-notebook")],
    ["Restore a version", notebook, () => botsData.botActionFromDesktop(bot.id, "restore-notebook-version", 2)],
    ["report marker", join(BOTS_DIR, `${bot.id}.reported`), () => botsData.botChatDirectory.reported(bot.id, "2026-03-01T08:00:00.000Z")],
  ];
  for (const [what, file, write] of writes) {
    const { ticks, waited } = await whileLocked(file, write);
    assert.ok(waited >= 100, `${what}: it waited for the other process (${waited} ms)`);
    assert.ok(ticks >= Math.floor(waited / 10 / 4), `${what}: the event loop kept running while it waited (${ticks} ticks in ${waited} ms)`);
  }
  assert.equal(bots.readNotebook(bot.id), "Second notes.", "version 2 is back");
  assert.deepEqual(bots.notebookHistory(bot.id).map((entry) => entry.by), ["restore", "undo", "user", "user"]);
  assert.equal(readFileSync(join(BOTS_DIR, `${bot.id}.reported`), "utf8"), "2026-03-01T08:00:00.000Z\n");
  // The marker only moves forward, also from the desktop.
  await botsData.botChatDirectory.reported(bot.id, "2026-02-01T08:00:00.000Z");
  assert.equal(readFileSync(join(BOTS_DIR, `${bot.id}.reported`), "utf8"), "2026-03-01T08:00:00.000Z\n");
});

test("a desktop removal cannot delete tasks added or promoted while waiting for the schedule lock", async () => {
  const { addJob, removeJob, updateJobs } = await import("../src/schedule.js");
  const { botFromScheduledTask, findBot, tasksOf, deleteBot } = await import("../src/bots.js");
  const { jobActionFromDesktop } = await import("../src/desktop/data.js");
  const { botActionFromDesktop } = await import("../src/desktop/bots-data.js");
  const fields = { name: "Report", prompt: "Prepare a report.", schedule: "every 2h", workspace: fixture };
  const { id } = addJob(fields);
  const before = readJobs();
  botFromScheduledTask(id);
  const extra = addJob({ ...fields, botId: id });
  const text = readFileSync(SCHEDULE_PATH, "utf8");
  // Each time, have the other process publish the finished bot and its
  // task while the window waits to remove what it saw a moment earlier.
  updateJobs(() => before);
  await assert.rejects(whileLocked(SCHEDULE_PATH, () => jobActionFromDesktop(id, "remove"), { text }), /now a bot/);
  assert.ok(findBot(id));
  removeJob(extra.id);
  const review = { tasks: 1, taskIds: [id], clearBrowser: false };
  await assert.rejects(whileLocked(SCHEDULE_PATH, () => botActionFromDesktop(id, "remove", review), { text }), /task list changed/);
  assert.deepEqual(tasksOf(id).map(task => task.id), [extra.id]);
  deleteBot(id);
});

test("deleting a bot waits for a last notebook, chat or report save before removing its files", async () => {
  const bots = await import("../src/bots.js");
  for (const [suffix, text] of [[".md", "Last notes."], [".chat.json", '{"exchanges":[]}'], [".reported", "2026-03-01T08:00:00.000Z"]]) {
    const { id } = bots.createBot({ name: "Leaving", mission: "Keep notes." });
    const file = join(BOTS_DIR, id + suffix);
    const { ticks } = await whileLocked(file, () => bots.deleteBotAsync(id), { text });
    assert.ok(!existsSync(file), `the last ${suffix} write did not outlive deletion`);
    assert.ok(ticks > 0, "the window kept running during deletion");
    await assert.rejects(bots.markRunsReportedAsync(id, "2026-03-01T08:00:00.000Z"), /No bot/);
    assert.ok(!readdirSync(BOTS_DIR).some((name) => name.startsWith(id)));
  }
});

test("Undo on a saved-memory notice waits for another process's lock without holding up the window", async () => {
  const data = await import("../src/desktop/data.js");
  const { saveMemory, readMemory: readSaved } = await import("../src/memory.js");
  const stamp = rememberLearnedMemory(saveMemory({ name: "learned-tea", description: "Prefers tea", type: "preference", content: "Green tea." }));
  const { result, ticks, waited } = await whileLocked(join(LEARNING_DIR, "memory-undo.json"), () => data.undoLearnedMemoryFromDesktop("learned-tea", stamp));
  assert.equal(result.action, "memory_deleted");
  assert.ok(waited >= 100, `it waited for the other process (${waited} ms)`);
  assert.ok(ticks >= Math.floor(waited / 10 / 4), `the event loop kept running while it waited (${ticks} ticks in ${waited} ms)`);
  assert.equal(readSaved("learned-tea"), null);
  assert.doesNotMatch(readFileSync(join(LEARNING_DIR, "memory-undo.json"), "utf8"), /learned-tea/);
});

test("saving subagent settings from the desktop keeps a change another process made meanwhile (#915)", async () => {
  const { saveSubagentsFromDesktop } = await import("../src/desktop/subagents-data.js");
  const file = subagentSettingsPath(SUBAGENTS_DIR);
  mkdirSync(SUBAGENTS_DIR, { recursive: true });
  writeFileSync(file, JSON.stringify({ enabled: true, profiles: {} }));
  // Another process saves an override for a subagent this one does not know
  // (a personal one it has not loaded) while the desktop's save waits.
  const meanwhile = JSON.stringify({ enabled: true, profiles: { "from-elsewhere": { enabled: false } } });
  const { ticks, waited } = await whileLocked(file, () => saveSubagentsFromDesktop({ enabled: false, profiles: {} }), { text: meanwhile });
  assert.ok(ticks >= Math.floor(waited / 10 / 4), `the event loop kept running while it waited (${ticks} ticks in ${waited} ms)`);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { enabled: false, profiles: { "from-elsewhere": { enabled: false } } });
});

// --- Lint: stores write through the layer -------------------------------------------------

// Modules that still call the writer directly, with the issue that moves
// them. Empty since #778: every store is on the layer.
const NOT_YET_MOVED = new Map([]);

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "dist" || entry.name === "node_modules" ? [] : sourceFiles(path);
    return /\.(?:m?js|jsx)$/.test(entry.name) ? [path] : [];
  });
}

test("nothing outside the store layer calls replaceStoreFile or replaceJsonStoreFile", () => {
  const callers = sourceFiles(SRC)
    .map((path) => relative(SRC, path).replace(/\\/g, "/"))
    .filter((name) => name !== "store-file.js" && name !== "core/store.js")
    .filter((name) => /\breplace(?:Json)?StoreFile\b/.test(readFileSync(join(SRC, name), "utf8")));
  assert.deepEqual(callers.filter((name) => !NOT_YET_MOVED.has(name)), [], "use defineStore (or writeWholeFile) from src/core/store.js");
  assert.deepEqual([...NOT_YET_MOVED.keys()].filter((name) => !callers.includes(name)), [], "a module that has moved comes off the list");
});

// writeWholeFile is for files written whole and never read back to be
// changed; a file that is read, changed and written back is a store. These
// modules use it, and what they write with it.
const WHOLE_FILE_WRITERS = new Map([
  ["bots.js", "a notebook version kept in history"],
  ["desktop/autostart.js", "the autostart entry"],
  ["desktop/background.js", "a background process's own record"],
  ["desktop/data.js", "the newest run the user has seen"],
  ["desktop/json-file.js", "the window's place, and the version whose tour was seen"],
  ["desktop/zoom.js", "the zoom level"],
  ["graph/token-store.js", "the sign-in's stamp"],
  ["learning/skill-store.js", "a skill version kept in history"],
  ["learning/session-index-store.js", "the search index, a cache rebuilt from the sessions"],
  ["scripts.js", "a script's text"],
  ["session-listing-store.js", "the History listing, a cache rebuilt from the sessions"],
]);

test("only files written whole go through writeWholeFile (or skill-store's atomicWrite)", () => {
  const callers = sourceFiles(SRC)
    .map((path) => relative(SRC, path).replace(/\\/g, "/"))
    .filter((name) => name !== "core/store.js")
    .filter((name) => /\bwriteWholeFile\(|\batomicWrite\(/.test(readFileSync(join(SRC, name), "utf8")));
  assert.deepEqual(callers.filter((name) => !WHOLE_FILE_WRITERS.has(name)), [], "a file read, changed and written back is a store: use defineStore");
  assert.deepEqual([...WHOLE_FILE_WRITERS.keys()].filter((name) => !callers.includes(name)), [], "a module that no longer writes whole files comes off the list");
});
