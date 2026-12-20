// The desktop's IPC surface is declared once, in the tables in
// src/desktop/ipc/ (#772). From them scripts/build-ipc.js writes the bridge
// (src/desktop/preload.cjs) and the method tables in PROTOCOL.md, and main's
// handle() checks every call with them. These checks keep the rest in step:
// the handlers in the main process (src/desktop/main.js, and history.js which
// main hands `handle`), the renderer, and the website demo's stand-in
// window.orion (site/demo/backend.js) (#262).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import vm from "node:vm";
import { createDemoBackend, DEMO_REFUSES } from "../site/demo/backend.js";
import { CHAT_ID_PATTERN, SESSION_ID_PATTERN, BOT_ID_PATTERN } from "../src/desktop/ids.js";
import { ARTIFACT_ID } from "../src/artifacts/store.js";
import { IPC_METHODS, IPC_CHANNELS, declarationProblems, methodForChannel } from "../src/desktop/ipc/index.js";
import * as contract from "../src/desktop/ipc/contract.js";
import { arg, chat, method, methodsFor, v } from "../src/desktop/ipc/declare.js";
import { staleIpcFiles, renderPreload, renderProtocol, signature } from "../scripts/build-ipc.js";

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const preloadSource = source("src/desktop/preload.cjs");
const protocol = source("src/desktop/PROTOCOL.md");
const declared = (path) => IPC_METHODS.find((entry) => entry.path === path);

// Every channel main registers: handle('name', ...) calls, plus the browser
// actions registered in one loop.
function mainChannels() {
  const channels = new Set();
  for (const file of ["src/desktop/main.js", "src/desktop/history.js", "src/desktop/automation-handlers.js"]) {
    const text = source(file);
    for (const match of text.matchAll(/\bhandle\('([^']+)'/g)) channels.add(match[1]);
    for (const match of text.matchAll(/for \(const (\w+) of \[([^\]]+)\]\) handle\(`([a-z]+):\$\{\1\}`/g)) {
      for (const name of match[2].matchAll(/'([^']+)'/g)) channels.add(`${match[3]}:${name[1]}`);
    }
  }
  return channels;
}

// The preload run as Electron would run it, with a stand-in electron module:
// the object it exposes as window.orion.
function exposedBridge() {
  let exposed = null;
  const electron = {
    contextBridge: { exposeInMainWorld: (key, value) => { assert.equal(key, "orion"); exposed = value; } },
    ipcRenderer: { invoke: async () => undefined, on: () => {} },
    webUtils: { getPathForFile: () => "" },
  };
  const require = (name) => { assert.equal(name, "electron", "the sandboxed preload requires electron only"); return electron; };
  vm.runInNewContext(preloadSource, { require, Promise, Error, Object, Array, Number, Float32Array, Set, DOMException: Error });
  assert.ok(exposed, "the preload exposes window.orion");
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

// What the renderer calls on window.orion (each page names it `api`).
function rendererCalls() {
  const folder = new URL("../src/desktop/renderer/", import.meta.url);
  const calls = new Set();
  for (const file of readdirSync(folder).filter((name) => /\.(jsx?|mjs)$/.test(name))) {
    const text = readFileSync(new URL(file, folder), "utf8");
    for (const match of text.matchAll(/\b(?:api|window\.orion)\.([A-Za-z]+(?:\.[A-Za-z]+)*)/g)) calls.add(match[1]);
  }
  return calls;
}

const minimalRecording = { recordedAt: "2026-01-01T00:00:00.000Z", model: "demo", data: {}, scenarios: [] };

test("the generated preload and PROTOCOL.md method tables are current", () => {
  assert.deepEqual(staleIpcFiles(), [], "Run npm run build:ipc and commit the result");
  const scripts = JSON.parse(source("package.json")).scripts;
  assert.equal(scripts["build:ipc"], "node scripts/build-ipc.js");
  assert.match(scripts.build, /^npm run build:ipc && /, "npm run build writes them first");
});

test("grouped declarations preserve the full method and reject misspelled checks", () => {
  const params = [chat(), arg("flag", v.boolean())];
  const fields = { params, invalid: "Invalid.", rules: [["example", "flag"]] };
  const row = { signature: "test(chatId, flag)", returns: "value", notes: "note" };
  const chats = methodsFor("chats");
  assert.deepEqual(chats("test", "example", { ...fields, ...row }),
    method("chats.test", "example", { ...fields, doc: { table: "chats", ...row } }));
  assert.equal(methodsFor("history", "")("sessions", "list", row).path, "sessions");
  assert.throws(() => chats("test", "example", { param: params }), /unknown field param/);
});

test("the tables are consistent, and an inconsistent one is caught", () => {
  assert.deepEqual(declarationProblems(), []);
  const problems = declarationProblems([
    method("a.b", "x"), method("a.c", "x"), method("a", "y"),
    method("d", "z", { params: [arg("n", ["nope"]), arg("m", v.string({ pattern: "NOPE" }), { shape: ["nope"] })], invalid: "No." }),
    method("e", "w", { params: [arg("n", v.boolean())] }),
  ]);
  assert.deepEqual(problems, ["a.c: channel x declared twice", "a: declared twice", 'd(n): unknown check ["nope"]',
    "d(m): unknown pattern NOPE", "d(m): unknown shape nope", "e(n): checked, but the method has no refusal"]);
});

test("main registers exactly the channels the tables declare", () => {
  const main = mainChannels(), channels = new Set(IPC_CHANNELS);
  assert.ok(main.size > 80 && channels.size > 80, `found ${main.size} handlers and ${channels.size} declared channels`);
  assert.deepEqual([...channels].filter((channel) => !main.has(channel)).sort(), [], "declared, handled nowhere");
  assert.deepEqual([...main].filter((channel) => !channels.has(channel)).sort(), [], "handled in main, undeclared");
  assert.throws(() => methodForChannel("not-a-channel"), /No IPC declaration for not-a-channel/);
});

// Every handler is registered through handle(), which runs the channel's
// checks before the handler sees the arguments.
test("main checks every call with the same table before its handler runs", () => {
  const main = source("src/desktop/main.js");
  const handle = main.slice(main.indexOf("function handle(name, handler) {"), main.indexOf("\n}\n", main.indexOf("function handle(name, handler) {")));
  assert.match(handle, /const method = methodForChannel\(name\);/);
  assert.match(handle, /ipcMain\.handle\(`\$\{CHANNEL_PREFIX\}\$\{name\}`/);
  assert.match(handle, /throw new Error\('Untrusted desktop request\.'\);\n {4}\}\n {4}return handler\(\.\.\.checkArguments\(method, args\)\);/);
  assert.equal(main.match(/ipcMain\.handle\(/g).length, 1, "main.js registers only through handle()");
  assert.doesNotMatch(source("src/desktop/history.js"), /ipcMain/, "history.js registers through main's handle()");
  // What main receives has crossed IPC already: the preload's own steps are not run again.
  const attach = methodForChannel("chats:attach-paths");
  assert.deepEqual(contract.checkArguments(attach, ["chat-0123456789ab", ["C:/a"]]), ["chat-0123456789ab", ["C:/a"]]);
  // A call that skipped the preload is refused in main with the preload's sentence.
  const check = (channel, ...args) => () => contract.checkArguments(methodForChannel(channel), args);
  assert.throws(check("chats:settle", "chat-0123456789ab", "yes"), /^Error: Invalid settle request\.$/);
  assert.throws(check("chats:settle", "chat-x", "yes"), /^Error: Invalid settle request\.$/, "the chat is checked last");
  assert.throws(check("chats:settle", "chat-x"), /^Error: Invalid chat\.$/);
  assert.throws(check("browser:navigate", "t1", 5), /Invalid address\./);
  assert.throws(check("artifacts:show", "chat-x", "x1"), /Invalid artifact\./);
  assert.throws(check("learning-suggestion", null, "s1", "reject", "edited"), /Invalid suggestion\./);
  for (const channel of ["memories", "skills", "learning", "memory-save", "memory-delete", "memory-undo", "learning-edit", "learning-source"]) {
    assert.throws(check(channel), /Invalid bot\./);
    assert.throws(check(channel, "../other"), /Invalid bot\./);
  }
});

test("browser calls reject malformed arguments in main even if the caller skipped the preload", () => {
  const check = (name, ...args) => contract.checkArguments(methodForChannel("browser:" + name), args);
  assert.deepEqual(check("find", "t2", "text"), ["t2", "text", true, false]);
  assert.deepEqual(check("history"), ["", 50]);
  assert.deepEqual(check("certificate", "t2", "c1"), ["t2", "c1", null]);
  assert.deepEqual(check("hand-back", "t2"), ["t2", ""]);
  for (const [name, ...args] of [
    ["open", "a".repeat(4097)], ["navigate", "t0", "example.org"], ["stop", 1], ["zoom", "t2", 1],
    ["history-menu", "t2", "in"], ["find", "t2", "x".repeat(201)], ["find", "t2", "q", false, 1],
    ["dialog", "t2", true, "x".repeat(2001)], ["handoff", "t2", 1], ["hand-back", "t2", "x".repeat(501)],
    ["certificate", "t2", "c1", 50], ["certificate", "t2", "c0", 0], ["history", "", 0],
    ["bookmark-update", "b1", { url: "https://example.org" }], ["bookmark-update", "b1", { note: "n".repeat(301) }],
    ["bookmark-remove", "d1"], ["show-download", "b1"], ["clear-data", "chat-0123456789ab", "shared"],
  ]) assert.throws(() => check(name, ...args), /Invalid/, name);
});

test("the desktop bridge exposes no script library or recorded change methods", () => {
  for (const channel of ["script", "scripts", "script-import", "script-export", "script-delete", "script-restore", "script-import-choose", "change", "changes", "change-folder"]) {
    assert.throws(() => methodForChannel(channel), /No IPC declaration/, channel);
  }
});

test("checks fill defaults, send copies and leave out an optional argument not given", () => {
  const check = (channel, ...args) => contract.checkArguments(methodForChannel(channel), args);
  assert.deepEqual(check("chats:settle", "chat-0123456789ab"), ["chat-0123456789ab", true]);
  const first = check("chats:submit", "chat-0123456789ab", "hi"), second = check("chats:submit", "chat-0123456789ab", "hi");
  assert.deepEqual(first, ["chat-0123456789ab", "hi", []]);
  assert.notEqual(first[2], second[2], "each call gets its own default");
  assert.deepEqual(check("browser:bounds", { x: 1, y: 2, width: 3, height: 4, extra: 5 }), [{ x: 1, y: 2, width: 3, height: 4 }]);
  assert.deepEqual(check("overview"), []);
  assert.deepEqual(check("use-model", "openai", "gpt"), ["openai", "gpt"]);
  assert.deepEqual(check("use-model", "openai", "gpt", "chat-0123456789ab"), ["openai", "gpt", "chat-0123456789ab"]);
  assert.deepEqual(check("learning-suggestion", "ab112233", "s1", "approve", "edited"), ["ab112233", "s1", "approve", "edited"]);
  assert.deepEqual(check("memories", null), [null]);
});

test("every window.orion method is described in PROTOCOL.md", () => {
  const { methods } = paths(exposedBridge());
  const undocumented = [...methods].filter((path) => !protocol.includes(`${path.split(".").at(-1)}(`));
  assert.deepEqual(undocumented, []);
  for (const entry of IPC_METHODS) assert.ok(protocol.includes(`| \`${entry.path.replace(/[^.]+$/, "")}${signature(entry)}\` |`), `${entry.path} is in Every method`);
});

test("the Accounts table distinguishes GitHub and Microsoft sign-in", () => {
  const accounts = protocol.split("<!-- BEGIN GENERATED ipc connections:")[1].split("<!-- END GENERATED ipc -->")[0];
  for (const name of ["status()", "github.status()", "signIn(options)", "github.signIn()", "github.signOut(host, login)"]) {
    assert.ok(accounts.includes("| `" + name + "` |"), name);
  }
});

// #684: a caller written from the document must not be refused by the preload.
test("PROTOCOL.md gives the permission methods the arguments the preload requires", async () => {
  for (const path of ["removePermission", "movePermission"]) {
    assert.ok(protocol.includes(`\`${signature(declared(path))}\``), `PROTOCOL.md lists ${signature(declared(path))}`);
  }
  assert.equal(signature(declared("removePermission")), "removePermission(index, id)");
  assert.equal(signature(declared("movePermission")), "movePermission(index, direction, id)");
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
    assert.ok(!methods.has(retired), `${retired} is not on window.orion`);
  }
  assert.ok(!IPC_METHODS.some((entry) => /\bshown\b|\bswitching\b/.test(`${entry.path} ${entry.channel}`)));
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
  assert.deepEqual(calls, ["orion:ready"]);
});

test("the bridge has exactly the declared methods, frozen", () => {
  const bridge = exposedBridge();
  assert.deepEqual([...paths(bridge).methods].sort(), IPC_METHODS.map((entry) => entry.path).sort());
  assert.ok(Object.isFrozen(bridge) && Object.isFrozen(bridge.chats) && Object.isFrozen(bridge.browser));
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
  ...["forward", "stop"].map((name) => [`browser.${name}`, "BrowserPanel.jsx: api.browser[name]"]),
  ...["cancel", "download", "remove"].map((name) => [`dictation.${name}`, "Dictation.jsx: api.dictation[action]"]),
]);

test("the renderer calls every bridge method, apart from a listed few (#561)", () => {
  const calls = rendererCalls();
  const unused = [...paths(exposedBridge()).methods].filter((path) => !calls.has(path) && !NOT_CALLED_BY_NAME.has(path)).sort();
  assert.deepEqual(unused, [], "on window.orion but never called: remove them (its table entry, main's handler, the demo) or list them here");
  for (const path of NOT_CALLED_BY_NAME.keys()) assert.ok(!calls.has(path), `${path} is called now: take it off the list`);
});

// Every method is answered by the demo or listed as refused there: a method
// added to a table fails here until the demo covers it.
test("the demo answers or explicitly refuses every method", async () => {
  const { api } = createDemoBackend(minimalRecording);
  const answered = (path) => {
    let object = api;
    for (const key of path.split(".")) {
      if (!object || !Object.keys(object).includes(key)) return false;
      object = object[key];
    }
    return typeof object === "function";
  };
  const paths = new Set(IPC_METHODS.map((entry) => entry.path));
  assert.deepEqual(IPC_METHODS.filter((entry) => !answered(entry.path)).map((entry) => entry.path), [], "neither answered nor listed in DEMO_REFUSES");
  assert.deepEqual(DEMO_REFUSES.filter((path) => !paths.has(path)), [], "DEMO_REFUSES lists methods the bridge does not have");
  assert.equal(new Set(DEMO_REFUSES).size, DEMO_REFUSES.length);
  await assert.rejects(api.browser.navigate("t1", "x"), /demo/);
  await assert.rejects(api.dictation.transcribe(), /demo/);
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
  assert.deepEqual(await api.diagnostics(), { packs: [], logs: { bytes: 0, files: 0 } }, "Activity and Settings, Tools and folders read real figures");
});

test("the preload's id patterns are the canonical ones", () => {
  const literal = (name) => preloadSource.match(new RegExp(`^const ${name} = /(.+)/;$`, "m"))?.[1];
  assert.equal(literal("CHAT_ID"), CHAT_ID_PATTERN.source);
  assert.equal(literal("BOT_ID"), BOT_ID_PATTERN.source);
  assert.equal(literal("ARTIFACT_ID"), ARTIFACT_ID.source);
  assert.equal(contract.CHAT_ID.source, CHAT_ID_PATTERN.source);
  assert.equal(contract.BOT_ID.source, BOT_ID_PATTERN.source);
  assert.equal(contract.ARTIFACT_ID.source, ARTIFACT_ID.source);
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

test("the preload imports nothing but electron and carries no documentation", () => {
  const preload = renderPreload();
  assert.doesNotMatch(preload, /^\s*(?:import|export)\b/m, "a sandboxed preload cannot import or export");
  assert.equal([...preload.matchAll(/\brequire\(/g)].length, 1);
  assert.doesNotMatch(preload, /"doc":/, "PROTOCOL.md's notes stay out of the window");
  assert.match(preload, /^contextBridge\.exposeInMainWorld\(BRIDGE_NAME, createBridge\(\{ ipcRenderer, webUtils \}, METHODS\)\);$/m);
  // The bridge's names are written in one place, for the rename (#766).
  assert.equal(contract.BRIDGE_NAME, "orion");
  assert.equal(contract.CHANNEL_PREFIX, "orion:");
  assert.equal(contract.EVENT_CHANNEL, "orion:event");
  for (const file of ["src/desktop/main.js", "src/desktop/ipc/bridge.js"]) {
    assert.doesNotMatch(source(file), /'orion:(?!quit')|`orion:/, `${file} names the bridge through contract.js`);
  }
  const count = (text) => text.match(/orion[:'"]/g)?.length ?? 0;
  assert.equal(count(preloadSource), count(source("src/desktop/ipc/contract.js")), "the preload names the bridge only in contract.js's copy");
});

test("a generated part of PROTOCOL.md without its markers is an error, not a silent skip", () => {
  assert.throws(() => renderProtocol("# Desktop chat protocol\n"), /needs exactly one generated part "chats"/);
  const twice = protocol + protocol.slice(protocol.indexOf("<!-- BEGIN GENERATED ipc chats"));
  assert.throws(() => renderProtocol(twice), /exactly one generated part "chats"/);
});

test("a method's signature in PROTOCOL.md comes from its parameters", () => {
  const settle = method("chats.settle", "chats:settle", { params: [chat(), arg("settled", v.boolean(), { default: true })], invalid: "x" });
  assert.equal(signature(settle), "settle(chatId, settled = true)");
  assert.equal(signature(method("a.b", "c", { params: [arg("q", null, { default: "" }), arg("n", null, { optional: true })] })), "b(q = '', n?)");
});
