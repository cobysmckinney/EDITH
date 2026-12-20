// How saved providers (~/.edith/providers.json) and the usage ledger
// (~/.edith/usage.json) are stored: writes that several Orion processes make
// at once, files that cannot be read, and where a saved API key may be sent.
// The keys in this file are made-up fixtures and are never printed.
import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fixtureHome, removeTree } from "./helpers/fixture-home.js";

const { root: fixture } = fixtureHome("provider-store");

const { CONFIG_DIR, CONFIG_PATH, PROVIDERS_PATH } = await import("../src/constants.js");
const providers = await import("../src/providers.js");
const usage = await import("../src/usage.js");
const { withStoreLock, withStoreLockAsync, replaceStoreFile } = await import("../src/store-file.js");
mkdirSync(CONFIG_DIR, { recursive: true });
const LEDGER_PATH = join(CONFIG_DIR, "usage-test.json");
const source = (name) => pathToFileURL(join(import.meta.dirname, "..", "src", name)).href;

beforeEach(() => {
  writeFileSync(CONFIG_PATH, "API_URL=https://gateway.example/v1\nAPI_KEY=first-key\nMODEL=model-a\nTOOL_MODE=bridge\n");
  for (const name of readdirSync(CONFIG_DIR)) if (name !== "config") removeTree(join(CONFIG_DIR, name));
});

const leftovers = () => readdirSync(CONFIG_DIR).filter((name) => name.endsWith(".tmp") || name.endsWith(".lock"));
const reply = { input: 10, output: 5, cached: 0, reasoning: 0 };

// Replaces fs.renameSync for the duration of `work`.
function withRename(replacement, work) {
  const real = fs.renameSync;
  const mocked = mock.method(fs, "renameSync", (...args) => replacement(real, ...args));
  syncBuiltinESMExports();
  try { return work(); } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
}
const busy = (code) => Object.assign(new Error(`fixture ${code}`), { code });

// Runs `count` Node processes that all start their work at the same moment.
async function runTogether(count, program) {
  const script = join(fixture, `together-${Date.now()}.mjs`);
  writeFileSync(script, `const start = Number(process.argv[2]); const worker = Number(process.argv[3]);\nwhile (Date.now() < start) {}\n${program}\n`);
  const start = Date.now() + 1500;
  const exits = await Promise.all(Array.from({ length: count }, (_, worker) => new Promise((resolve) => {
    const child = spawn(process.execPath, [script, String(start), String(worker)], { env: process.env, stdio: ["ignore", "ignore", "pipe"] });
    let errors = "";
    child.stderr.on("data", (chunk) => { errors += chunk; });
    child.on("close", (code) => resolve({ code, errors }));
  })));
  for (const { code, errors } of exits) assert.equal(code, 0, errors);
}

// --- Writes from several processes (#134) -----------------------------------

test("replies recorded by several processes at once are all in the ledger, with no temporary or lock file left", async () => {
  const processes = 3, each = 120;
  await runTogether(processes, `
    const { recordLedger } = await import(${JSON.stringify(source("usage.js"))});
    for (let index = 0; index < ${each}; index++) {
      recordLedger(${JSON.stringify(reply)}, 0.001, { model: "model-" + worker, path: ${JSON.stringify(LEDGER_PATH)}, date: new Date("2026-05-01T10:00:00Z") });
      // Replies arrive apart, however briefly: the processes take turns.
      await new Promise((resolve) => setTimeout(resolve, 1));
    }`);
  const totals = usage.usageReport("7d", { path: LEDGER_PATH, now: new Date("2026-05-01T12:00:00Z") }).totals;
  assert.equal(totals.requests, processes * each);
  assert.equal(totals.input, processes * each * reply.input);
  const report = usage.usageReport("24h", { path: LEDGER_PATH, now: new Date("2026-05-01T12:00:00Z") });
  assert.deepEqual(report.models.map((entry) => entry.tokens), Array(processes).fill(each * (reply.input + reply.output)));
  assert.deepEqual(leftovers(), []);
});

test("the ledger's timed flush keeps replies available to a final synchronous flush until it owns the lock", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  usage.recordLedger(reply, 0, { path: LEDGER_PATH });
  t.mock.timers.tick(2_000); // the timer has started the asynchronous lock wait
  assert.equal(fs.existsSync(LEDGER_PATH), false);
  usage.flushLedger(LEDGER_PATH); // as at exit, before another event-loop turn
  const saved = fs.existsSync(LEDGER_PATH);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(saved, true, "the synchronous flush must see the waiting reply");
  assert.equal(usage.usageReport("7d", { path: LEDGER_PATH }).totals.requests, 1, "the timer must not add the reply twice");
});

test("providers saved by several processes at once are all kept", async () => {
  const processes = 3, each = 4;
  await runTogether(processes, `
    const { saveProvider, setProviderCatalog } = await import(${JSON.stringify(source("providers.js"))});
    for (let index = 0; index < ${each}; index++) {
      const saved = saveProvider({ name: "w" + worker + "-" + index, apiUrl: "https://w" + worker + "-" + index + ".example/v1", apiKey: "fixture-key" });
      setProviderCatalog(saved.id, ["model-" + index]);
    }`);
  const state = providers.readProviders();
  // The provider from the config file becomes the first saved one.
  assert.equal(state.providers.length, processes * each + 1);
  assert.equal(state.providers.filter((entry) => entry.catalog.length === 1).length, processes * each);
  assert.deepEqual(leftovers(), []);
});

test("a ledger write retries a busy rename, and one that keeps failing breaks nothing and leaves no temporary file", () => {
  let failures = 2;
  withRename((real, ...args) => { if (failures-- > 0) throw busy("EBUSY"); return real(...args); },
    () => { usage.recordLedger(reply, 0, { path: LEDGER_PATH }); usage.flushLedger(LEDGER_PATH); });
  assert.equal(usage.usageReport("7d", { path: LEDGER_PATH }).totals.requests, 1);
  // Replies are written in batches; flushing inside makes the write happen while rename fails.
  withRename(() => { throw busy("EPERM"); }, () => { usage.recordLedger(reply, 0, { path: LEDGER_PATH }); usage.flushLedger(LEDGER_PATH); });
  assert.equal(usage.usageReport("7d", { path: LEDGER_PATH }).totals.requests, 1);
  assert.deepEqual(leftovers(), []);
});

test("a providers write that cannot be renamed into place reports it and leaves no temporary file holding keys", () => {
  providers.saveProvider({ name: "Kept", apiUrl: "https://kept.example/v1", apiKey: "kept-key" });
  const before = readFileSync(PROVIDERS_PATH, "utf8");
  assert.throws(() => withRename(() => { throw busy("EPERM"); },
    () => providers.saveProvider({ name: "Lost", apiUrl: "https://lost.example/v1", apiKey: "lost-key" })), /fixture EPERM/);
  assert.equal(readFileSync(PROVIDERS_PATH, "utf8"), before);
  assert.deepEqual(leftovers(), []);
  let failures = 1;
  withRename((real, ...args) => { if (failures-- > 0) throw busy("EBUSY"); return real(...args); },
    () => providers.saveProvider({ name: "Retried", apiUrl: "https://retried.example/v1", apiKey: "retried-key" }));
  assert.ok(providers.readProviders().providers.some((entry) => entry.name === "Retried"));
});

test("a second save in the same turn cannot take over an async writer's lock before it does its work", async () => {
  const target = join(CONFIG_DIR, "same-turn.json");
  const order = [];
  const first = withStoreLockAsync(target, () => {
    assert.ok(fs.existsSync(`${target}.lock`), "the file is still locked while the first save runs");
    order.push("first");
  });
  const second = withStoreLockAsync(target, () => {
    assert.ok(fs.existsSync(`${target}.lock`), "the second writer owns its lock too");
    order.push("second");
  });
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first", "second"]);
  assert.deepEqual(leftovers(), []);
});

for (const lock of [withStoreLock, withStoreLockAsync]) {
  test(`${lock.name} never releases a replacement writer's lock`, async () => {
    const target = join(CONFIG_DIR, "replaced-lock.json");
    const path = `${target}.lock`;
    const replacement = JSON.stringify({ pid: process.pid, started: Date.now(), token: "replacement" });
    try {
      await lock(target, () => {
        // A paused writer can resume after another process took over.
        rmSync(path);
        writeFileSync(path, replacement, { flag: "wx" });
      });
      assert.equal(readFileSync(path, "utf8"), replacement);
    } finally { rmSync(path, { force: true }); }
  });
}

test("a nested save cannot reclaim the lock of a writer that is still running", () => {
  const target = join(CONFIG_DIR, "nested-lock.json");
  withStoreLock(target, () => {
    const before = readFileSync(`${target}.lock`, "utf8");
    assert.throws(() => withStoreLock(target, () => {}, { waitMs: 0 }), { code: "ELOCKED" });
    assert.equal(readFileSync(`${target}.lock`, "utf8"), before);
  });
  assert.deepEqual(leftovers(), []);
});

test("the store lock is released after a failure, taken over from a process that exited, and respected while its holder runs", async () => {
  const target = join(CONFIG_DIR, "locked.json");
  assert.throws(() => withStoreLock(target, () => { throw new Error("fixture failure"); }), /fixture failure/);
  assert.equal(withStoreLock(target, () => "done"), "done");
  assert.deepEqual(leftovers(), []);

  // A process that has exited: its lock is taken over at once.
  const gone = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
  writeFileSync(`${target}.lock`, JSON.stringify({ pid: Number(gone.stdout), started: Date.now(), token: "gone" }));
  const started = Date.now();
  assert.equal(withStoreLock(target, () => "taken over", { waitMs: 5000 }), "taken over");
  assert.ok(Date.now() - started < 2000);

  // A running process: its lock is waited for, then reported.
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    writeFileSync(`${target}.lock`, JSON.stringify({ pid: holder.pid, started: Date.now(), token: "held" }));
    let ran = false;
    assert.throws(() => withStoreLock(target, () => { ran = true; }, { waitMs: 100 }), (error) => error.code === "ELOCKED" && /another Orion process/.test(error.message));
    assert.equal(ran, false);
    assert.ok(fs.existsSync(`${target}.lock`), "a live holder keeps its lock");
    // Accounting is never dropped for a lock, nor written without it (#778):
    // the reply waits for the next write.
    writeFileSync(`${LEDGER_PATH}.lock`, JSON.stringify({ pid: holder.pid, started: Date.now(), token: "held" }));
    usage.recordLedger(reply, 0, { path: LEDGER_PATH });
    assert.equal(usage.usageReport("7d", { path: LEDGER_PATH }).totals.requests, 0, "not written over the holder's change");
  } finally {
    holder.kill();
    await new Promise((resolve) => holder.once("close", resolve));
  }
  assert.equal(usage.usageReport("7d", { path: LEDGER_PATH }).totals.requests, 1, "written once the holder is gone");
});

test("replaceStoreFile writes private files and replaces the old content whole", () => {
  const target = join(CONFIG_DIR, "replaced.json");
  replaceStoreFile(target, "one\n");
  replaceStoreFile(target, "two\n");
  assert.equal(readFileSync(target, "utf8"), "two\n");
  if (process.platform !== "win32") assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(leftovers(), []);
});

test("replaceStoreFile flushes the new content to disk before it renames it into place (#506)", () => {
  const target = join(CONFIG_DIR, "flushed.json");
  const steps = [];
  const realFsync = fs.fsyncSync;
  const fsynced = mock.method(fs, "fsyncSync", (fd) => { steps.push("fsync"); return realFsync(fd); });
  syncBuiltinESMExports();
  try {
    withRename((real, ...args) => { steps.push("rename"); return real(...args); }, () => replaceStoreFile(target, "flushed\n"));
  } finally { fsynced.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(steps, ["fsync", "rename"]);
  assert.equal(readFileSync(target, "utf8"), "flushed\n");
});

test("replaceStoreFile retries a rename Windows briefly refuses and takes the file's mode", () => {
  const target = join(CONFIG_DIR, "shared", "entry.desktop");
  let refusals = 0;
  withRename((real, ...args) => {
    if (refusals++ < 2) throw busy("EBUSY");
    return real(...args);
  }, () => replaceStoreFile(target, "[Desktop Entry]\n", { mode: 0o644 }));
  assert.equal(readFileSync(target, "utf8"), "[Desktop Entry]\n");
  if (process.platform !== "win32") assert.equal(fs.statSync(target).mode & 0o777, 0o644 & ~process.umask());
  assert.deepEqual(leftovers(), []);
});

test("replaceJsonStoreFile leaves nothing behind when the rename fails", async () => {
  const { replaceJsonStoreFile } = await import("../src/store-file.js");
  const target = join(CONFIG_DIR, "state.json");
  replaceJsonStoreFile(target, { hosts: [{ name: "web01" }] });
  assert.equal(readFileSync(target, "utf8"), '{\n  "hosts": [\n    {\n      "name": "web01"\n    }\n  ]\n}\n');
  withRename(() => { throw busy("ENOSPC"); }, () => assert.throws(() => replaceJsonStoreFile(target, { hosts: [] }), /ENOSPC/));
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { hosts: [{ name: "web01" }] });
  assert.deepEqual(leftovers(), []);
});

// --- A providers.json that cannot be read (#79) ------------------------------

const everyChange = [
  () => providers.saveProvider({ name: "New", apiUrl: "https://new.example/v1", apiKey: "new-key" }),
  () => providers.updateActiveProvider({ model: "model-b" }),
  () => providers.activateProvider("default", "model-b"),
  () => providers.setProviderCatalog("default", ["model-a"]),
  () => providers.disableProvider("default", new Date(Date.now() + 60_000)),
  () => providers.enableProvider("default"),
  () => providers.setBalancing(true),
  () => providers.deleteProvider("p-2"),
];

const setAside = () => readdirSync(CONFIG_DIR).filter((name) => name.startsWith("providers.json.unreadable-"));

test("a providers.json that is not valid JSON is set aside whole and its last good copy put back (#79, #773)", async () => {
  const { diagnosticEvents } = await import("../src/diagnostics.js");
  const saved = providers.saveProvider({ name: "Two", apiUrl: "https://two.example/v1", apiKey: "sk-FAKE-two" });
  // A hand edit that left a stray comma.
  const damaged = `{ "version": 1, "active": "${saved.id}", "providers": [\n  { "id": "${saved.id}", "name": "Two", "apiUrl": "https://two.example/v1", "apiKey": "sk-FAKE-two" },\n] }\n`;
  writeFileSync(PROVIDERS_PATH, damaged);
  assert.deepEqual(providers.readProviders().providers.map((entry) => entry.id), ["default", saved.id], "read from the last good copy");
  assert.equal(readFileSync(PROVIDERS_PATH, "utf8"), readFileSync(`${PROVIDERS_PATH}.bak`, "utf8"), "the good copy is back in place");
  assert.equal(setAside().length, 1);
  assert.equal(readFileSync(join(CONFIG_DIR, setAside()[0]), "utf8"), damaged, "the damaged file is kept as it was");
  for (const change of everyChange) { try { change(); } catch (error) { assert.match(error.message, /no longer saved/); } }
  assert.equal(setAside().length, 1, "every change works on the restored file");
  const reported = diagnosticEvents().filter((event) => event.event === "store_unreadable");
  assert.deepEqual(reported.at(-1), { ...reported.at(-1), store: "providers", outcome: "restored" });
  assert.doesNotMatch(JSON.stringify(reported), /sk-FAKE|Two|two\.example/, "the report names the store only");
  assert.deepEqual(leftovers(), []);
});

test("a damaged providers.json without a good copy is set aside, never written over", () => {
  const damaged = `{ "providers": [ { "id": "p-2", "name": "Two", "apiKey": "sk-FAKE-two" ,`;
  writeFileSync(PROVIDERS_PATH, damaged);
  assert.deepEqual(providers.readProviders().providers.map((entry) => entry.id), ["default"], "the config file's provider");
  providers.setBalancing(true);
  assert.equal(readFileSync(join(CONFIG_DIR, setAside()[0]), "utf8"), damaged, "the providers and keys it held are kept");
});

test("a providers.json with an unexpected shape is set aside too, and one with a byte order mark is read", () => {
  for (const content of ["[]", "null", `"text"`, `{ "providers": { "id": "p-2" } }`, ""]) {
    writeFileSync(PROVIDERS_PATH, content);
    assert.deepEqual(providers.readProviders().providers.map((entry) => entry.id), ["default"], content);
    assert.equal(readFileSync(join(CONFIG_DIR, setAside().at(-1)), "utf8"), content);
    for (const name of setAside()) rmSync(join(CONFIG_DIR, name));
  }
  // Notepad saves a hand-edited file with a byte order mark.
  writeFileSync(PROVIDERS_PATH, `\uFEFF${JSON.stringify({ version: 1, active: "p-2", providers: [{ id: "p-2", name: "Two", apiUrl: "https://two.example/v1", apiKey: "two-key" }] })}`);
  assert.deepEqual(providers.readProviders().providers.map((entry) => entry.id), ["p-2"]);
  providers.setBalancing(true);
  assert.equal(providers.readProviders().balance.enabled, true);
});

test("without a providers.json the config file's provider is used, as before", () => {
  assert.deepEqual(providers.readProviders().providers.map((entry) => entry.id), ["default"]);
  rmSync(CONFIG_PATH);
  assert.deepEqual(providers.readProviders(), { providers: [], active: "", balance: { enabled: false } });
});

test("entries this version cannot read, and fields it does not know, survive every write", () => {
  const future = { id: "p-future", kind: "a-later-runtime", name: "Later", secret: "future-key" };
  const mistyped = { id: "p-typo", name: "Typo", apiUrl: "htps:/typo.example/v1", apiKey: "typo-key" };
  writeFileSync(PROVIDERS_PATH, JSON.stringify({ version: 1, active: "p-2", laterSetting: { kept: true },
    providers: [future, { id: "p-2", name: "Two", apiUrl: "https://two.example/v1", apiKey: "two-key" }, mistyped, "not an entry"] }));
  assert.deepEqual(providers.readProviders().providers.map((entry) => entry.id), ["p-2"], "only readable entries are shown");
  providers.updateActiveProvider({ model: "model-b" });
  const added = providers.saveProvider({ name: "Three", apiUrl: "https://three.example/v1", apiKey: "three-key" });
  providers.setBalancing(true);
  providers.deleteProvider(added.id);
  const saved = JSON.parse(readFileSync(PROVIDERS_PATH, "utf8"));
  assert.deepEqual(saved.providers.slice(1), [future, mistyped, "not an entry"]);
  assert.deepEqual(saved.providers[0].models, ["model-b"]);
  assert.deepEqual(saved.laterSetting, { kept: true });
  assert.equal(saved.balance.enabled, true);
  assert.doesNotMatch(JSON.stringify(providers.providersView()), /future-key|typo-key|two-key/, "views show neither keys nor unread entries");
});

test("a file whose entries are all unreadable shows the config file's provider and keeps the entries", () => {
  const mistyped = { id: "Not An Id", name: "Typo", apiUrl: "https://typo.example/v1", apiKey: "typo-key" };
  writeFileSync(PROVIDERS_PATH, JSON.stringify({ version: 1, providers: [mistyped] }));
  assert.deepEqual(providers.readProviders().providers.map((entry) => entry.id), ["default"]);
  providers.updateActiveProvider({ model: "model-b" });
  const saved = JSON.parse(readFileSync(PROVIDERS_PATH, "utf8"));
  assert.deepEqual(saved.providers.map((entry) => entry.id), ["default", "Not An Id"]);
  assert.deepEqual(saved.providers[1], mistyped);
});

test("providers past the limit of twenty stay in the file and appear when there is room", () => {
  const entries = Array.from({ length: 22 }, (_, index) => ({ id: `p-${index}`, name: `P${index}`, apiUrl: `https://p${index}.example/v1`, apiKey: "fixture-key" }));
  writeFileSync(PROVIDERS_PATH, JSON.stringify({ version: 1, active: "p-0", providers: entries }));
  assert.equal(providers.readProviders().providers.length, 20);
  providers.deleteProvider("p-5");
  assert.equal(JSON.parse(readFileSync(PROVIDERS_PATH, "utf8")).providers.length, 21);
  const shown = providers.readProviders().providers.map((entry) => entry.id);
  assert.equal(shown.length, 20);
  assert.ok(shown.includes("p-20") && !shown.includes("p-5"));
});

// --- A saved key goes only to the address it was saved for (#81) -------------

const SAVED_URL = "https://two.example/v1";
// Every way the address can move: scheme, host, port, and a path that
// reaches another service or account on the same host.
const OTHER_ADDRESSES = [
  "http://two.example/v1", "https://elsewhere.invalid/v1", "https://api.two.example/v1", "https://two.example.elsewhere.invalid/v1",
  "https://two.example./v1", "https://two.example:8443/v1", "https://two.example", "https://two.example/v1/other", "https://two.example/other/v1",
  "https://two.example/V1", "https://two.example/v%31",
];
const SAME_ADDRESS = ["https://two.example/v1", "https://two.example/v1/", "HTTPS://TWO.EXAMPLE/v1", "https://two.example:443/v1", "https://two.example/x/../v1"];

function saveTwo() {
  return providers.saveProvider({ name: "Two", apiUrl: SAVED_URL, apiKey: "two-key" });
}

test("sameEndpoint compares scheme, host, port and path, and ignores spelling that reaches the same address", () => {
  for (const address of SAME_ADDRESS) assert.equal(providers.sameEndpoint(SAVED_URL, address), true, address);
  for (const address of OTHER_ADDRESSES) assert.equal(providers.sameEndpoint(SAVED_URL, address), false, address);
  for (const address of ["", "not a url", undefined, null]) {
    assert.equal(providers.sameEndpoint(address, SAVED_URL), false);
    assert.equal(providers.sameEndpoint(SAVED_URL, address), false);
    assert.equal(providers.sameEndpoint(address, address), false, "an unknown address matches nothing");
  }
  assert.equal(providers.sameEndpoint("http://localhost:8080/v1", "http://127.0.0.1:8080/v1"), false);
});

test("editing a provider's address with the key left blank is refused, and the saved key stays with the old address", () => {
  const two = saveTwo();
  const before = readFileSync(PROVIDERS_PATH, "utf8");
  for (const apiUrl of OTHER_ADDRESSES) {
    assert.throws(() => providers.saveProvider({ id: two.id, name: "Two", apiUrl, apiKey: "" }),
      /The address changed, so enter the API key for .+\. A saved key is only sent to the address it was saved for\./, apiUrl);
    assert.throws(() => providers.saveProvider({ id: two.id, apiUrl }), /enter the API key/, `${apiUrl} without a key field`);
    assert.throws(() => providers.saveProvider({ id: two.id, apiUrl, apiKey: "   " }), /enter the API key/, `${apiUrl} with spaces for a key`);
  }
  // A user name in the address is refused as before, whatever host follows it.
  assert.throws(() => providers.saveProvider({ id: two.id, apiUrl: "https://two.example@elsewhere.invalid/v1" }), /Put authentication in API_KEY/);
  assert.equal(readFileSync(PROVIDERS_PATH, "utf8"), before, "nothing was saved");
  // What a model listing or request for this provider would use.
  const saved = providers.findProvider(two.id);
  assert.deepEqual([saved.apiUrl, saved.apiKey], [SAVED_URL, "two-key"]);
});

test("the same address spelled differently keeps the saved key, and other fields can change without it", () => {
  const two = saveTwo();
  for (const apiUrl of SAME_ADDRESS) {
    const saved = providers.saveProvider({ id: two.id, name: "Renamed", apiUrl, apiKey: "", toolMode: "native" });
    assert.equal(saved.apiKey, "two-key", apiUrl);
    assert.equal(saved.name, "Renamed");
  }
});

test("a new address is saved with the key entered for it, and the old key is gone", () => {
  const two = saveTwo();
  const moved = providers.saveProvider({ id: two.id, name: "Two", apiUrl: "https://elsewhere.invalid/v1", apiKey: "elsewhere-key" });
  assert.deepEqual([moved.apiUrl, moved.apiKey], ["https://elsewhere.invalid/v1", "elsewhere-key"]);
  assert.doesNotMatch(readFileSync(PROVIDERS_PATH, "utf8"), /two-key/);
  // Moving back needs the key again as well.
  assert.throws(() => providers.saveProvider({ id: two.id, apiUrl: SAVED_URL, apiKey: "" }), /enter the API key for two\.example/);
});

test("the provider that comes from the config file follows the same rule", () => {
  assert.throws(() => providers.saveProvider({ id: "default", apiUrl: "https://elsewhere.invalid/v1", apiKey: "" }), /enter the API key for elsewhere\.invalid/);
  assert.throws(() => fs.statSync(PROVIDERS_PATH), "nothing was written");
  assert.equal(providers.saveProvider({ id: "default", apiUrl: "https://gateway.example/v1/", apiKey: "" }).apiKey, "first-key");
});

// A terminal UI that answers questions from a list and records what was asked.
function terminalUi(choices, answers) {
  const ui = { events: [], asked: [], viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash"]) ui[name] = (...args) => { ui.events.push([name, ...args]); };
  ui.message = (...args) => { ui.events.push(["message", ...args]); return {}; };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  ui.confirmTool = async () => true;
  ui.pickSetting = async () => choices.shift() ?? "close";
  ui.ask = async (question, secret) => { ui.asked.push({ question, secret }); return answers.shift() ?? ""; };
  return ui;
}
const CONNECTION_KEYS = ["API_URL", "API_KEY", "MODEL", "TOOL_MODE", "MODEL_RUNTIME"];
function clearConnection() { for (const key of CONNECTION_KEYS) delete process.env[key]; }
const savedConfig = () => Object.fromEntries(readFileSync(CONFIG_PATH, "utf8").trim().split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2)));

async function settingsRun(choices, answers) {
  clearConnection();
  writeFileSync(CONFIG_PATH, "API_URL=https://gateway.example/v1\nAPI_KEY=first-key\nMODEL=model-a\nTOOL_MODE=bridge\nLEARNING=off\n");
  const { createAgent } = await import("../src/agent.js");
  const ui = terminalUi(choices, answers);
  const agent = createAgent(ui, { executeLlmCall: async () => { throw new Error("no request expected"); }, loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("/settings");
  return ui;
}

test("/settings: a new API address asks for its key and saves both together; no key leaves the address as it was", async (t) => {
  t.after(clearConnection);
  // No key for the new address: nothing changes.
  let ui = await settingsRun(["api_url"], ["https://elsewhere.invalid/v1", ""]);
  assert.equal(ui.asked.length, 2);
  assert.match(ui.asked[1].question, /API key for the new address/);
  assert.equal(ui.asked[1].secret, true, "the key is asked for masked");
  assert.deepEqual([savedConfig().API_URL, savedConfig().API_KEY], ["https://gateway.example/v1", "first-key"]);
  assert.deepEqual([process.env.API_URL, process.env.API_KEY], ["https://gateway.example/v1", "first-key"]);
  assert.ok(ui.events.some(([name, text]) => name === "activity" && text === "API endpoint unchanged"));

  // With its key: both are saved, and the old key is used nowhere.
  ui = await settingsRun(["api_url"], ["https://elsewhere.invalid/v1", "elsewhere-key"]);
  assert.deepEqual([savedConfig().API_URL, savedConfig().API_KEY], ["https://elsewhere.invalid/v1", "elsewhere-key"]);
  assert.deepEqual([process.env.API_URL, process.env.API_KEY], ["https://elsewhere.invalid/v1", "elsewhere-key"]);

  // The same address, spelled with a trailing slash: no key question.
  ui = await settingsRun(["api_url"], ["https://gateway.example/v1/"]);
  assert.equal(ui.asked.length, 1);
  assert.deepEqual([savedConfig().API_URL, savedConfig().API_KEY], ["https://gateway.example/v1", "first-key"]);

  // A path on the same host is another address too.
  ui = await settingsRun(["api_url"], ["https://gateway.example/other/v1", ""]);
  assert.equal(ui.asked.length, 2);
  assert.equal(savedConfig().API_URL, "https://gateway.example/v1");
});

test("first-run setup: a configured key is reused only for the configured address", async (t) => {
  t.after(clearConnection);
  const { interactiveSetup } = await import("../src/agent/setup.js");
  const setup = async (configText, answers, env = {}) => {
    clearConnection();
    // MODEL from the environment: setup lists no models, so nothing is requested.
    Object.assign(process.env, { MODEL: "model-a" }, env);
    writeFileSync(CONFIG_PATH, configText);
    // With nothing configured, setup first asks which runtime to use.
    const ui = terminalUi(["api"], answers);
    const config = await interactiveSetup(ui);
    return { ui, config };
  };
  // Setup runs again (no model saved) and the user types another address.
  let run = await setup("API_URL=https://gateway.example/v1\nAPI_KEY=first-key\n", ["https://elsewhere.invalid/v1", "elsewhere-key"]);
  assert.equal(run.ui.asked.length, 2);
  assert.equal(run.ui.asked[1].secret, true);
  assert.ok(run.ui.events.some(([name, label, text]) => name === "message" && label === "SETUP" && /needs its own API key/.test(text)));
  assert.deepEqual([run.config.API_URL, run.config.API_KEY], ["https://elsewhere.invalid/v1", "elsewhere-key"]);
  assert.deepEqual([savedConfig().API_URL, savedConfig().API_KEY], ["https://elsewhere.invalid/v1", "elsewhere-key"]);

  // The configured address (the default offered): the saved key is kept, unasked.
  run = await setup("API_URL=https://gateway.example/v1\nAPI_KEY=first-key\n", [""]);
  assert.equal(run.ui.asked.length, 1);
  assert.deepEqual([run.config.API_URL, run.config.API_KEY], ["https://gateway.example/v1", "first-key"]);

  // A key from the environment belongs to the environment's address.
  run = await setup("", ["https://elsewhere.invalid/v1", "elsewhere-key"], { API_URL: "https://gateway.example/v1", API_KEY: "environment-key" });
  assert.equal(run.config.API_KEY, "elsewhere-key");
  run = await setup("", [""], { API_URL: "https://gateway.example/v1", API_KEY: "environment-key" });
  assert.equal(run.config.API_KEY, "environment-key");
  assert.equal(savedConfig().API_KEY, undefined, "an environment key is still not written to disk");

  // No address configured yet: the key supplied for this setup is used.
  run = await setup("", ["https://elsewhere.invalid/v1"], { API_KEY: "environment-key" });
  assert.equal(run.ui.asked.length, 1);
  assert.equal(run.config.API_KEY, "environment-key");
});
