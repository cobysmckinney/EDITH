// The website (site/): the one-line installer and the live demo.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateReleaseKeyPair, signRelease } from "../src/update/signing.js";
import { RELEASE_PUBLIC_KEYS } from "../src/update/release-key.js";
import { DEFAULT_UPDATE_URL } from "../src/update/updater.js";
import { install, parseManifest, safePath, RELEASE_PUBLIC_KEYS as INSTALLER_KEYS, DEFAULT_BASE } from "../site/public/install.mjs";
import { createDemoBackend, readOnlyFallback, shiftDates, titleFor } from "../site/demo/backend.js";
import { SCENARIOS, matchScenario } from "../site/demo/scenarios.js";
import { createStore, receiveEvents, hydrate } from "../src/desktop/renderer/chat-store.js";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const keys = generateReleaseKeyPair();
const DAY = 86_400_000;

function release(files, { channel = "stable", releasedAt = "2026-11-20T10:00:00.000Z", expires = new Date(Date.now() + 30 * DAY).toISOString(), commit = "abcdef1234567", modules } = {}) {
  const manifest = { format: 2, name: "EDITH", channel, version: "9.9.9", commit, releasedAt, expires, notes: "test",
    files: Object.entries(files).map(([path, content]) => [path, sha(Buffer.from(content)), Buffer.byteLength(content)]), ...(modules ? { modules } : {}) };
  const bytes = Buffer.from(JSON.stringify(manifest));
  return { [`channels/${channel}.json`]: bytes, [`channels/${channel}.json.sig`]: Buffer.from(signRelease(bytes, keys.privateKey)),
    ...Object.fromEntries(Object.values(files).map((content) => [`objects/${sha(Buffer.from(content))}`, Buffer.from(content)])) };
}

async function server(t, files) {
  const requests = [];
  const listener = http.createServer((request, response) => {
    const path = decodeURIComponent(request.url).replace(/^\/content\//, "");
    requests.push(path);
    if (files[path]) return response.end(files[path]);
    response.writeHead(404); response.end();
  });
  await new Promise((done) => listener.listen(0, "127.0.0.1", done));
  t.after(() => listener.close());
  return { base: `http://127.0.0.1:${listener.address().port}/content/`, requests };
}

function folder(t) {
  const directory = mkdtempSync(join(tmpdir(), "edith-site-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const FILES = { "src/main.js": "// EDITH", "package.json": "{\"name\":\"EDITH\"}", "docs/a.txt": "same", "docs/b.txt": "same", "docs/empty.txt": "" };
const quiet = { progress: () => {}, publicKeys: [keys.publicKey], npmCi: (directory) => mkdirSync(join(directory, "node_modules")) };

test("the installer trusts the same release keys and server as the app", () => {
  assert.deepEqual([...INSTALLER_KEYS], [...RELEASE_PUBLIC_KEYS]);
  assert.equal(DEFAULT_BASE, DEFAULT_UPDATE_URL);
});

test("the installer installs a signed release, checks every file and leaves an updatable copy", async (t) => {
  const site = await server(t, release(FILES));
  const target = join(folder(t), "EDITH");
  const result = await install({ directory: target, base: site.base, ...quiet });
  assert.equal(result.status, "installed");
  assert.equal(readFileSync(join(target, "src", "main.js"), "utf8"), "// EDITH");
  assert.equal(readFileSync(join(target, "docs", "b.txt"), "utf8"), "same");
  assert.equal(readFileSync(join(target, "docs", "empty.txt"), "utf8"), "");
  assert.ok(existsSync(join(target, "node_modules")), "dependencies installed");
  assert.deepEqual(JSON.parse(readFileSync(join(target, "release.json"), "utf8")),
    { version: "9.9.9", commit: "abcdef1234567", releasedAt: "2026-11-20T10:00:00.000Z", channel: "stable" });
  assert.deepEqual(JSON.parse(readFileSync(join(target, "versions", "active.json"), "utf8")), { channel: "stable", stable: null, beta: null });
  assert.equal(site.requests.filter((path) => path === `objects/${sha(Buffer.from("same"))}`).length, 1, "duplicate content downloads once");
  assert.deepEqual(readdirSync(join(target, "..")), ["EDITH"], "no staging folder is left");
  // Running it again changes nothing.
  assert.equal((await install({ directory: target, base: site.base, ...quiet })).status, "already-installed");
});

// A node_modules archive made with this platform's own tool, as
// scripts/release-ftp.js makes it; null when there is none.
function modulesZip(directory) {
  mkdirSync(join(directory, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(directory, "node_modules", "dep", "index.js"), "export default 1;");
  const archive = join(directory, "modules.zip");
  const result = process.platform === "win32"
    ? spawnSync(join(process.env.SystemRoot || "C:\Windows", "System32", "tar.exe"), ["-a", "-c", "-f", archive, "-C", directory, "node_modules"])
    : spawnSync("zip", ["-qr", archive, "node_modules"], { cwd: directory });
  return result.status === 0 ? readFileSync(archive) : null;
}

test("the installer unpacks the release's prebuilt dependencies for this platform", async (t) => {
  const zip = modulesZip(folder(t));
  if (!zip) return t.skip("no zip tool on this computer");
  const files = release(FILES, { modules: { fingerprint: "f".repeat(64), builds: {
    [`${process.platform}-${process.arch}`]: { file: "modules/deps.zip", size: zip.length, sha256: sha(zip) } } } });
  const site = await server(t, { ...files, "modules/deps.zip": zip });
  const target = join(folder(t), "EDITH");
  const result = await install({ directory: target, base: site.base, ...quiet, npmCi: () => assert.fail("npm ci is not needed") });
  assert.equal(result.dependencies, "prebuilt");
  assert.equal(readFileSync(join(target, "node_modules", "dep", "index.js"), "utf8"), "export default 1;");
  assert.ok(!existsSync(join(target, ".modules.zip")));
});

test("the installer refuses unsigned, tampered, unsafe and expired releases and leaves nothing behind", async (t) => {
  const parent = folder(t);
  const tampered = release(FILES);
  tampered[`objects/${sha(Buffer.from("// EDITH"))}`] = Buffer.from("// evil!");
  const unsigned = release(FILES);
  unsigned["channels/stable.json.sig"] = Buffer.from(signRelease(Buffer.from("something else"), keys.privateKey));
  const cases = [
    [tampered, /did not match its signed checksum/],
    [unsigned, /not signed by the EDITH release key/],
    [release({ ...FILES, "../outside.txt": "x" }), /invalid path/],
    [release(FILES, { expires: new Date(Date.now() - DAY).toISOString() }), /expired/],
    [release({ "README.md": "no app" }), /does not contain EDITH/],
  ];
  for (const [files, error] of cases) {
    const site = await server(t, files);
    await assert.rejects(install({ directory: join(parent, "EDITH"), base: site.base, ...quiet }), error);
    assert.deepEqual(readdirSync(parent), [], `nothing installed for ${error}`);
  }
  // The release key in the installer is the real one, not the test key.
  const site = await server(t, release(FILES));
  await assert.rejects(install({ directory: join(parent, "EDITH"), base: site.base, ...quiet, publicKeys: INSTALLER_KEYS }), /not signed/);
});

test("the installer will not write into a folder that holds something else", async (t) => {
  const site = await server(t, release(FILES));
  const target = join(folder(t), "Busy");
  mkdirSync(target);
  writeFileSync(join(target, "mine.txt"), "keep");
  await assert.rejects(install({ directory: target, base: site.base, ...quiet }), /not an EDITH install/);
  assert.equal(readFileSync(join(target, "mine.txt"), "utf8"), "keep");
});

test("beta installs whichever of beta and stable is newer", async (t) => {
  const stable = release(FILES, { commit: "1111111" });
  const newerBeta = release(FILES, { channel: "beta", commit: "2222222", releasedAt: "2026-11-22T10:00:00.000Z" });
  const olderBeta = release(FILES, { channel: "beta", commit: "3333333", releasedAt: "2026-11-01T10:00:00.000Z" });
  for (const [files, commit] of [[{ ...stable, ...newerBeta }, "2222222"], [{ ...stable, ...olderBeta }, "1111111"], [stable, "1111111"]]) {
    const site = await server(t, files);
    const target = join(folder(t), "EDITH");
    assert.equal((await install({ directory: target, channel: "beta", base: site.base, ...quiet })).commit, commit);
    assert.equal(JSON.parse(readFileSync(join(target, "versions", "active.json"), "utf8")).channel, "beta");
  }
});

test("installer manifest checks match the app's path rules", () => {
  for (const path of ["src/main.js", "docs/a b.txt", "scripts/install-edith.ps1"]) assert.ok(safePath(path), path);
  for (const path of ["../x", "a/../b", "/abs", "C:/x", "node_modules/x", "release.json", ".git/config", "con.txt", "a/b. ", "versions/x"]) assert.ok(!safePath(path), path);
  assert.throws(() => parseManifest(Buffer.from("{}"), "stable"), /missing fields/);
});

// --- The live demo ----------------------------------------------------------

const recording = JSON.parse(readFileSync(new URL("../site/demo/recorded.json", import.meta.url), "utf8"));

test("the demo recording covers every scenario and holds no local details", () => {
  for (const scenario of SCENARIOS) {
    for (const branch of scenario.branches ?? [null]) {
      const recorded = recording.scenarios.find((item) => item.id === scenario.id && item.branch === branch);
      assert.ok(recorded, `${scenario.id} ${branch ?? ""} is recorded`);
      assert.equal(recorded.request, scenario.request, `${scenario.id} was recorded from the current request; run npm run site:record`);
      assert.equal(recorded.events.at(-1).event.type === "finished" || recorded.events.some(({ event }) => event.type === "finished"), true);
    }
  }
  const text = JSON.stringify(recording);
  assert.doesNotMatch(text, /[A-Z]:\\\\Users\\\\(?!alex\\\\|alex")/i, "only the demo user's home appears");
  assert.doesNotMatch(text, /127\.0\.0\.1|AppData|\\\\Temp\\\\/);
});

// Replays every scenario through the backend into the renderer's own store.
async function play(text, answer) {
  const timers = new Set();
  const backend = createDemoBackend(recording, { schedule: (fn) => { const timer = setImmediate(() => { timers.delete(timer); fn(); }); timers.add(timer); return timer; }, cancel: clearImmediate });
  const api = backend.api;
  let store = createStore();
  api.chats.onEvent((event) => { store = receiveEvents(store, [event]); });
  const { activeChatId } = await api.ready();
  store = receiveEvents(store, [{ type: "chats:status", ...(await api.chats.list()) }]);
  store = hydrate(store, activeChatId, await api.chats.snapshot(activeChatId));
  await api.chats.submit(activeChatId, text);
  for (let i = 0; i < 20_000 && backend.isWorking(); i++) {
    const prompt = store.chats[activeChatId].prompt;
    if (prompt && !answer) break;
    if (prompt) await api.chats.answer(activeChatId, prompt.id, answer);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { store: () => store, chat: store.chats[activeChatId], api, backend };
}

test("every demo scenario replays into the renderer's store and finishes", async () => {
  for (const scenario of SCENARIOS) {
    const { chat, store: current } = await play(scenario.request, "approve");
    const store = current();
    assert.equal(chat.busy, false, `${scenario.id} finished`);
    assert.equal(chat.prompt, null);
    const turn = Object.values(chat.turns).at(-1);
    assert.ok(turn.finishedAt, `${scenario.id} turn closed`);
    assert.equal(chat.entries.find((entry) => entry.role === "YOU").text, scenario.request);
    assert.ok(chat.entries.some((entry) => entry.role === "EDITH" && entry.text.length > 20), `${scenario.id} answered`);
    assert.ok(chat.entries.filter((entry) => entry.role === "STEP").every((step) => step.status === "done"), `${scenario.id} steps done`);
    assert.equal(store.list[0].status, "idle");
  }
});

test("a demo approval follows the user's choice", async () => {
  const request = SCENARIOS.find((item) => item.id === "cleanup").request;
  const waiting = await play(request);
  // Not answered: the run waits at the approval.
  assert.equal(waiting.chat.prompt?.kind, "confirm");
  assert.equal(waiting.store().list[0].status, "awaiting_approval");
  assert.equal(await waiting.api.chats.answer(waiting.chat.id, waiting.chat.prompt.id, null), true);
  for (let i = 0; i < 20_000 && waiting.backend.isWorking(); i++) await new Promise((resolve) => setImmediate(resolve));
  const denied = waiting.store().chats[waiting.chat.id];
  assert.match(denied.entries.findLast((entry) => entry.role === "EDITH").text, /Nothing was deleted/);
  assert.equal(denied.entries.find((entry) => entry.role === "STEP").status, "failed");
  const approved = await play(request, "approve");
  assert.match(approved.chat.entries.findLast((entry) => entry.role === "EDITH").text, /Deleted/);
});

test("the demo answers requests it has no recording for, and refuses what it cannot do", async () => {
  const { chat, api } = await play("What's the weather in Lisbon?");
  assert.match(chat.entries.findLast((entry) => entry.role === "EDITH").text, /replays a few recorded tasks/);
  await assert.rejects(api.saveMemory({ name: "x" }), /demo/);
  await assert.rejects(api.learning.undo("x"), /demo/);
  assert.equal(matchScenario("please remember my seat preference")?.id, "remember");
  assert.equal(matchScenario("hello"), null);
  assert.equal(titleFor("a".repeat(80)).length, 60);
  assert.equal(typeof readOnlyFallback({}).then, "undefined", "the API is not mistaken for a promise");
  assert.equal(shiftDates({ at: "2026-01-01T00:00:00.000Z", name: "x" }, DAY).at, "2026-01-02T00:00:00.000Z");
});
