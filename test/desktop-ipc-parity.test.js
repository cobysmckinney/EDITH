// The desktop's IPC surface is written in four places: the handlers in the
// main process (src/desktop/main.js, and history.js which main hands
// `handle`), the bridge in src/desktop/preload.cjs, its description in
// src/desktop/PROTOCOL.md and the website demo's stand-in window.edith
// (site/demo/backend.js). These checks keep them in step (#262).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";
import { createDemoBackend } from "../site/demo/backend.js";
import { CHAT_ID_PATTERN, SESSION_ID_PATTERN, BOT_ID_PATTERN } from "../src/desktop/ids.js";
import { ARTIFACT_ID } from "../src/artifacts/store.js";

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const preloadSource = source("src/desktop/preload.cjs");
const protocol = source("src/desktop/PROTOCOL.md");

// Every channel main registers: handle('name', ...) calls, plus the browser
// actions registered in one loop.
function mainChannels() {
  const channels = new Set();
  for (const file of ["src/desktop/main.js", "src/desktop/history.js"]) {
    const text = source(file);
    for (const match of text.matchAll(/\bhandle\('([^']+)'/g)) channels.add(match[1]);
    for (const match of text.matchAll(/for \(const (\w+) of \[([^\]]+)\]\) handle\(`([a-z]+):\$\{\1\}`/g)) {
      for (const name of match[2].matchAll(/'([^']+)'/g)) channels.add(`${match[3]}:${name[1]}`);
    }
  }
  return channels;
}

// Every channel the preload invokes (directly, or through its chat and tab helpers).
function preloadChannels() {
  return new Set([...preloadSource.matchAll(/\b(?:invoke|callChat|callTab)\('([^']+)'/g)].map((match) => match[1]));
}

// The preload run as Electron would run it, with a stand-in electron module:
// the object it exposes as window.edith.
function exposedBridge() {
  let exposed = null;
  const electron = {
    contextBridge: { exposeInMainWorld: (key, value) => { assert.equal(key, "edith"); exposed = value; } },
    ipcRenderer: { invoke: async () => undefined, on: () => {} },
    webUtils: { getPathForFile: () => "" },
  };
  const require = (name) => { assert.equal(name, "electron", "the sandboxed preload requires electron only"); return electron; };
  vm.runInNewContext(preloadSource, { require, Promise, Error, Object, Array, Number, Float32Array, Set, DOMException: Error });
  assert.ok(exposed, "the preload exposes window.edith");
  return exposed;
}

// Dotted paths of an object's methods ("chats.list") and of its groups ("chats").
function paths(object, prefix = "") {
  const methods = new Set(), groups = new Set();
  for (const key of Object.keys(object)) {
    const path = prefix + key;
    if (typeof object[key] === "function") methods.add(path);
    else if (object[key] && typeof object[key] === "object") {
      groups.add(path);
      const inner = paths(object[key], `${path}.`);
      for (const item of inner.methods) methods.add(item);
      for (const item of inner.groups) groups.add(item);
    }
  }
  return { methods, groups };
}

// What the renderer calls on window.edith (each page names it `api`).
function rendererCalls() {
  const folder = new URL("../src/desktop/renderer/", import.meta.url);
  const calls = new Set();
  for (const file of readdirSync(folder).filter((name) => /\.(jsx?|mjs)$/.test(name))) {
    const text = readFileSync(new URL(file, folder), "utf8");
    for (const match of text.matchAll(/\b(?:api|window\.edith)\.([A-Za-z]+(?:\.[A-Za-z]+)*)/g)) calls.add(match[1]);
  }
  return calls;
}

const minimalRecording = { recordedAt: "2026-01-01T00:00:00.000Z", model: "demo", data: {}, scenarios: [] };

test("main registers exactly the channels the preload invokes", () => {
  const main = mainChannels(), preload = preloadChannels();
  assert.ok(main.size > 80 && preload.size > 80, `found ${main.size} handlers and ${preload.size} preload channels`);
  assert.deepEqual([...preload].filter((channel) => !main.has(channel)).sort(), [], "invoked by the preload, handled nowhere");
  assert.deepEqual([...main].filter((channel) => !preload.has(channel)).sort(), [], "handled in main, unreachable from the renderer");
});

test("every window.edith method is described in PROTOCOL.md", () => {
  const { methods } = paths(exposedBridge());
  const undocumented = [...methods].filter((path) => !protocol.includes(`${path.split(".").at(-1)}(`));
  assert.deepEqual(undocumented, []);
});

// #684: a caller written from the document must not be refused by the preload.
test("PROTOCOL.md gives the permission methods the arguments the preload requires", async () => {
  for (const method of ["removePermission", "movePermission"]) {
    const parameters = new RegExp(`\\b${method}: \\(([^)]*)\\) =>`).exec(preloadSource)?.[1];
    assert.ok(parameters, `${method} is in the preload`);
    assert.ok(protocol.includes(`\`${method}(${parameters})\``), `PROTOCOL.md lists ${method}(${parameters})`);
  }
  const bridge = exposedBridge();
  await assert.rejects(bridge.removePermission(0), /Invalid rule removal/);
  await assert.rejects(bridge.movePermission(0, "up"), /Invalid rule move/);
});

// #684: a chat's status is "error" for every outcome src/outcomes.js rates as failed.
test("PROTOCOL.md describes status error as any failed outcome, not one of them", () => {
  const text = protocol.replace(/\s+/g, " ");
  assert.doesNotMatch(text, /`error` = outcome `Needs attention`/);
  assert.match(text, /`error` = an outcome that failed or did not end properly \(`isFailure` in `src\/outcomes\.js`/);
  assert.match(source("src/desktop/chats.js"), /chat\.lastOutcome && isFailure\(chat\.lastOutcome\) \? "error" : "done"/, "statusOf still decides it that way");
});

test("the older single-chat bridge is gone", () => {
  const bridge = exposedBridge();
  const { methods } = paths(bridge);
  for (const retired of ["submit", "stop", "answer", "onEvent", "usage", "saveSession", "resumeSession", "deleteSession", "taskState",
    "attachDialog", "openDebugFolder", "chats.shown", "chats.show", "chats.markSeen"]) {
    assert.ok(!methods.has(retired), `${retired} is not on window.edith`);
  }
  assert.doesNotMatch(preloadSource, /\bshown\b|\bswitching\b/);
  assert.doesNotMatch(protocol, /Older single-chat API|chats\.shown\(\)/);
});

test("ready() makes one IPC call and fetches no snapshot", async () => {
  const calls = [];
  let exposed;
  const electron = {
    contextBridge: { exposeInMainWorld: (_key, value) => { exposed = value; } },
    ipcRenderer: { invoke: async (channel) => { calls.push(channel); return { activeChatId: "chat-0123456789ab" }; }, on: () => {} },
    webUtils: { getPathForFile: () => "" },
  };
  vm.runInNewContext(preloadSource, { require: () => electron, Promise, Error, Object, Array, Number, Float32Array, Set });
  exposed.chats.onEvent(() => {});
  assert.deepEqual(await exposed.ready(), { activeChatId: "chat-0123456789ab" });
  assert.deepEqual(calls, ["edith:ready"]);
});

test("the renderer calls only what the bridge has, and the demo stands in for nothing else", () => {
  const bridge = paths(exposedBridge());
  const known = new Set([...bridge.methods, ...bridge.groups]);
  assert.deepEqual([...rendererCalls()].filter((path) => !known.has(path)).sort(), [], "renderer calls missing from the preload");
  const demo = paths(createDemoBackend(minimalRecording).api);
  assert.deepEqual([...demo.methods].filter((path) => !bridge.methods.has(path)).sort(), [], "demo stand-ins for methods the bridge does not have");
});

// Bridge methods the renderer does not call by name, and why they stay.
const NOT_CALLED_BY_NAME = new Map([
  ...["open", "reveal"].map((name) => [`artifacts.${name}`, "ArtifactPanel.jsx: api.artifacts[name]"]),
  ...["back", "forward", "reload", "stop"].map((name) => [`browser.${name}`, "BrowserPanel.jsx: api.browser[name]"]),
  ...["cancel", "download", "remove"].map((name) => [`dictation.${name}`, "Dictation.jsx: api.dictation[action]"]),
]);

test("the renderer calls every bridge method, apart from a listed few (#561)", () => {
  const calls = rendererCalls();
  const unused = [...paths(exposedBridge()).methods].filter((path) => !calls.has(path) && !NOT_CALLED_BY_NAME.has(path)).sort();
  assert.deepEqual(unused, [], "on window.edith but never called: remove them (main's handler, PROTOCOL.md, the demo) or list them here");
  for (const path of NOT_CALLED_BY_NAME.keys()) assert.ok(!calls.has(path), `${path} is called now: take it off the list`);
});

test("every method the renderer calls is in the demo, or refused there by its read-only fallback", async () => {
  const { api } = createDemoBackend(minimalRecording);
  const bridge = paths(exposedBridge());
  for (const path of rendererCalls()) {
    if (!bridge.methods.has(path)) continue;
    const method = path.split(".").reduce((object, key) => object?.[key], api);
    assert.equal(typeof method, "function", `${path} answers in the demo`);
    // The same function on every read, like the bridge's: the renderer may
    // key an effect on it (a new one per read re-rendered the demo endlessly).
    const again = path.split(".").reduce((object, key) => object?.[key], api);
    assert.equal(again, method, `${path} is one function in the demo`);
  }
  assert.equal(api.chats, api.chats, "a group is one object");
  assert.equal(api.notInTheBridge, api.notInTheBridge, "a refused method is one function");
  await assert.rejects(api.notInTheBridge(), /demo/);
  assert.deepEqual(await api.diagnostics(), { packs: [], logs: { bytes: 0, files: 0 } }, "Activity and Settings, Storage read real figures");
});

test("the preload's id patterns are the canonical ones", () => {
  const literal = (name) => preloadSource.match(new RegExp(`^const ${name} = /(.+)/;$`, "m"))?.[1];
  assert.equal(literal("CHAT_ID"), CHAT_ID_PATTERN.source);
  assert.equal(literal("BOT_ID"), BOT_ID_PATTERN.source);
  assert.equal(literal("ARTIFACT_ID"), ARTIFACT_ID.source);
  // The preload passes session ids on as they are; main checks them.
  assert.doesNotMatch(preloadSource, /A-Za-z0-9_-\]\{1,96\}/);
});

test("desktop handlers accept every session id the session store does", async () => {
  const { sessionPath } = await import("../src/sessions.js");
  const main = source("src/desktop/main.js");
  assert.match(main, /const checkSessionId = id => \{\n\s+if \(typeof id !== 'string' \|\| !SESSION_ID_PATTERN\.test\(id\)\)/);
  for (const id of ["2026-11-27T09-00-00-000-0d1c", "scheduled-abc.1", "a".repeat(160)]) {
    assert.ok(SESSION_ID_PATTERN.test(id), id);
    assert.doesNotThrow(() => sessionPath(id));
  }
  for (const id of [".hidden", "a".repeat(161), "a/b"]) assert.ok(!SESSION_ID_PATTERN.test(id), id);
  for (const file of ["src/desktop/main.js", "src/desktop/chats.js", "src/desktop/background.js"]) {
    assert.doesNotMatch(source(file), /\/\^chat-\[0-9a-f\]\{12\}\$\/|\/\^\[A-Za-z0-9\]\[A-Za-z0-9\._-\]\{0,159\}\$\//, `${file} imports its id patterns`);
  }
});
