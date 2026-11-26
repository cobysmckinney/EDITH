// How saved providers (~/.edith/providers.json) and the usage ledger
// (~/.edith/usage.json) are stored: writes that several EDITH processes make
// at once, files that cannot be read, and where a saved API key may be sent.
// The keys in this file are made-up fixtures and are never printed.
import test, { after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const fixture = mkdtempSync(join(tmpdir(), "edith-provider-store-"));
const originalEnv = { ...process.env };
const home = join(fixture, "home");
mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home;

const { CONFIG_DIR, CONFIG_PATH, PROVIDERS_PATH } = await import("../src/constants.js");
const providers = await import("../src/providers.js");
const usage = await import("../src/usage.js");
const { withStoreLock, replaceStoreFile } = await import("../src/store-file.js");
mkdirSync(CONFIG_DIR, { recursive: true });
const LEDGER_PATH = join(CONFIG_DIR, "usage-test.json");
const source = (name) => pathToFileURL(join(import.meta.dirname, "..", "src", name)).href;

beforeEach(() => {
  writeFileSync(CONFIG_PATH, "API_URL=https://gateway.example/v1\nAPI_KEY=first-key\nMODEL=model-a\nTOOL_MODE=bridge\n");
  for (const name of readdirSync(CONFIG_DIR)) if (name !== "config") rmSync(join(CONFIG_DIR, name), { recursive: true, force: true });
});
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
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
  const totals = usage.ledgerTotals(1, { path: LEDGER_PATH, now: new Date("2026-05-01T12:00:00Z") });
  assert.equal(totals.requests, processes * each);
  assert.equal(totals.input, processes * each * reply.input);
  const report = usage.usageReport("24h", { path: LEDGER_PATH, now: new Date("2026-05-01T12:00:00Z") });
  assert.deepEqual(report.models.map((entry) => entry.tokens), Array(processes).fill(each * (reply.input + reply.output)));
  assert.deepEqual(leftovers(), []);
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
    () => usage.recordLedger(reply, 0, { path: LEDGER_PATH }));
  assert.equal(usage.ledgerTotals(1, { path: LEDGER_PATH }).requests, 1);
  withRename(() => { throw busy("EPERM"); }, () => usage.recordLedger(reply, 0, { path: LEDGER_PATH }));
  assert.equal(usage.ledgerTotals(1, { path: LEDGER_PATH }).requests, 1);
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
    assert.throws(() => withStoreLock(target, () => { ran = true; }, { waitMs: 100 }), (error) => error.code === "ELOCKED" && /another EDITH process/.test(error.message));
    assert.equal(ran, false);
    assert.ok(fs.existsSync(`${target}.lock`), "a live holder keeps its lock");
    // The ledger is written anyway: accounting is never dropped for a lock.
    writeFileSync(`${LEDGER_PATH}.lock`, JSON.stringify({ pid: holder.pid, started: Date.now(), token: "held" }));
    usage.recordLedger(reply, 0, { path: LEDGER_PATH });
    assert.equal(usage.ledgerTotals(1, { path: LEDGER_PATH }).requests, 1);
  } finally {
    holder.kill();
    await new Promise((resolve) => holder.once("close", resolve));
  }
});

test("replaceStoreFile writes private files and replaces the old content whole", () => {
  const target = join(CONFIG_DIR, "replaced.json");
  replaceStoreFile(target, "one\n");
  replaceStoreFile(target, "two\n");
  assert.equal(readFileSync(target, "utf8"), "two\n");
  if (process.platform !== "win32") assert.equal(fs.statSync(target).mode & 0o777, 0o600);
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

test("a providers.json that is not valid JSON is reported and left alone by every read and change", () => {
  // A hand edit that left a stray comma.
  const damaged = `{ "version": 1, "active": "p-2", "providers": [\n  { "id": "p-2", "name": "Two", "apiUrl": "https://two.example/v1", "apiKey": "sk-FAKE-two" },\n] }\n`;
  writeFileSync(PROVIDERS_PATH, damaged);
  const refused = (work) => assert.throws(work, (error) => {
    assert.match(error.message, /providers\.json is not valid JSON; fix or remove it\. It was left unchanged\./);
    assert.doesNotMatch(`${error.message} ${error.cause?.message ?? ""}`, /sk-FAKE|Two/, "the message quotes nothing from the file");
    return true;
  });
  refused(() => providers.readProviders());
  refused(() => providers.providersView());
  for (const change of everyChange) refused(change);
  assert.equal(readFileSync(PROVIDERS_PATH, "utf8"), damaged);
  assert.deepEqual(leftovers(), []);
});

test("a providers.json with an unexpected shape is refused too, and one with a byte order mark is read", () => {
  for (const content of ["[]", "null", `"text"`, `{ "providers": { "id": "p-2" } }`]) {
    writeFileSync(PROVIDERS_PATH, content);
    assert.throws(() => providers.readProviders(), /unexpected format; fix or remove it/, content);
    assert.throws(() => providers.setBalancing(true), /unexpected format/, content);
    assert.equal(readFileSync(PROVIDERS_PATH, "utf8"), content);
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
