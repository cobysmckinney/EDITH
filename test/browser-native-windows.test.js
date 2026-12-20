// Orion's browser opens no window for a page, and keeps what it writes and
// holds to itself: what a page asked for and did not get, screenshots, the
// profile. The tabs themselves are checked in Electron (test/desktop-smoke.js).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { claimProfile, refreshProfileClaim, releaseProfile, profileOwnerPath, PROFILE_REFRESH_MS, PROFILE_HELD_BY_BACKGROUND, PROFILE_HELD_BY_WINDOW } from "../src/browser/profile-owner.js";
import { basename, dirname, join } from "node:path";
import { createScreenshotStore } from "../src/browser/screenshots.js";
import { pageRequestNotes, PAGE_REQUEST_KINDS } from "../src/browser/page-requests.js";
import { pageDialogScript, frameWindowScript, parseDialogRequest, DIALOG_PATH, PRINT_REQUEST, COLOR_REQUEST } from "../src/browser/page-dialogs.js";
import { createPageDriver, MAX_HELD_DIALOGS } from "../src/desktop/browser-driver.js";
import { browserViewOf } from "../src/desktop/renderer/browser-panel-view.js";
import { refuseBluetoothChoice, refuseDevicePermissions } from "../src/browser/devices.js";
import { temporaryFolder, removeTree } from "./helpers/fixture-home.js";

const TOKEN = "ab12cd34ef56ab12cd34ef56";
const PICKERS = ["showOpenFilePicker", "showSaveFilePicker", "showDirectoryPicker"];

// A page's window, just enough for the injected scripts. Requests the page
// script makes are recorded; each is answered "declined".
function standInWindow() {
  const requests = [];
  class Request {
    open(_method, url) { this.url = url; }
    send() { requests.push(this.url); this.status = 200; this.responseText = JSON.stringify({ accept: false }); }
  }
  // Elements and listeners, enough for a field's click and showPicker().
  const listeners = [];
  class Element { attachShadow() { const root = { addEventListener: (type, handler, capture) => listeners.push({ type, handler, capture, root }) }; return root; } }
  class HTMLInputElement extends Element {
    constructor(type) { super(); this.type = type; }
    showPicker() { return "native"; }
  }
  const window = { print: () => "native", open: () => null, Element, HTMLInputElement,
    addEventListener: (type, handler, capture) => listeners.push({ type, handler, capture, root: window }) };
  for (const name of PICKERS) window[name] = () => "native";
  // A click on target: through the window, then through the shadow roots
  // in it (shadowRoots), capturing. Says whether its default was prevented.
  const click = (target, shadowRoots = []) => {
    const event = { defaultPrevented: false, composedPath: () => [target], preventDefault() { this.defaultPrevented = true; } };
    for (const root of [window, ...shadowRoots]) {
      for (const listener of listeners) if (listener.root === root && listener.type === "click" && listener.capture) listener.handler(event);
    }
    return event.defaultPrevented;
  };
  return { window, requests, click, run: (script) => new Function("window", "XMLHttpRequest", script)(window, Request) };
}

// A tab's webContents for the driver: commands are recorded and answered
// with nothing; `emit` delivers a DevTools event.
function standInTab() {
  const sent = [];
  let onMessage = () => {};
  const webContents = {
    debugger: {
      on(name, handler) { if (name === "message") onMessage = handler; },
      isAttached: () => true, attach() {}, detach() {},
      sendCommand: async (method, params, sessionId) => { sent.push({ method, params, ...(sessionId ? { sessionId } : {}) }); return {}; },
    },
    isDestroyed: () => false, isLoadingMainFrame: () => false, getURL: () => "https://shop.example/", getTitle: () => "Shop",
  };
  return { webContents, sent, emit: (method, params, sessionId) => onMessage({}, method, params, sessionId) };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

const fixture = temporaryFolder("orion-native-windows-");
const emptyFolder = (name) => { const path = join(fixture, name); mkdirSync(path); return path; };

test("what a page asked for and did not get is told once each, in words", () => {
  assert.deepEqual(pageRequestNotes([]), []);
  const [limit] = pageRequestNotes(new Set(["tab_limit"]), { maxTabs: 8 });
  assert.match(limit, /Orion already has 8 tabs open here, the most allowed, so none was opened/);
  assert.match(pageRequestNotes(["loaded_limit"], { maxLoaded: 24 })[0], /already has 24 pages loaded, the most at once/);
  assert.match(limit, /close_tab/);
  const [address] = pageRequestNotes(["not_web", "not_web"]);
  assert.match(address, /not a web page, so none was opened/);
  // An unknown kind says nothing; the order does not depend on arrival.
  assert.deepEqual(pageRequestNotes(["something_else"]), []);
  assert.deepEqual(pageRequestNotes(["not_web", "tab_limit"], { maxTabs: 12 }), pageRequestNotes(["tab_limit", "not_web"], { maxTabs: 12 }));
  for (const kind of PAGE_REQUEST_KINDS) assert.equal(pageRequestNotes([kind], { maxTabs: 12 }).length, 1, kind);
  // A file chooser and printing say what to do instead.
  assert.match(pageRequestNotes(["file_chooser"])[0], /No file window was opened.*operation upload/);
  assert.match(pageRequestNotes(["print"])[0], /does not print.*nothing was printed/);
});

test("a page gets no Bluetooth or other device, and the refusal is told (#395)", () => {
  const handlers = {};
  const contents = { on(name, handler) { handlers[name] = handler; } };
  let refused = 0;
  refuseBluetoothChoice(contents, () => { refused++; });
  const event = { prevented: false, preventDefault() { this.prevented = true; } };
  const chosen = [];
  handlers["select-bluetooth-device"](event, [{ deviceId: "AA:BB", deviceName: "Headset" }], (id) => chosen.push(id));
  assert.equal(event.prevented, true, "Electron does not pick the first device");
  assert.deepEqual(chosen, [""], "the request is cancelled");
  assert.equal(refused, 1);
  let deviceHandler;
  refuseDevicePermissions({ setDevicePermissionHandler(handler) { deviceHandler = handler; } });
  for (const deviceType of ["hid", "serial", "usb", "bluetooth"]) assert.equal(deviceHandler({ deviceType, origin: "https://shop.example" }), false, deviceType);
  assert.match(pageRequestNotes(["bluetooth"])[0], /Bluetooth device.*none was chosen/);
});

test("a page's print prints nothing and says that it was asked", () => {
  const page = standInWindow();
  page.run(pageDialogScript(TOKEN));
  assert.equal(page.window.print(), undefined);
  assert.equal(page.requests.length, 1);
  assert.ok(page.requests[0].startsWith(`${DIALOG_PATH}${TOKEN}?d=`));
  assert.deepEqual(parseDialogRequest(`https://shop.example${page.requests[0]}`, TOKEN), { type: PRINT_REQUEST });
  // Another tab's token: not this tab's request.
  assert.equal(parseDialogRequest(`https://shop.example${page.requests[0]}`, "ffffffffffffffffffffffff"), null);
});

test("a color field opens no color window, and the page's asking is told once (#396)", () => {
  const page = standInWindow();
  page.run(pageDialogScript(TOKEN));
  const { HTMLInputElement, Element } = page.window;
  const color = new HTMLInputElement("color");
  assert.equal(page.click(color), true, "its click does nothing");
  assert.equal(page.requests.length, 1);
  assert.deepEqual(parseDialogRequest(`https://shop.example${page.requests[0]}`, TOKEN), { type: COLOR_REQUEST });
  assert.equal(color.showPicker(), undefined, "showPicker() does nothing");
  assert.equal(page.requests.length, 2);
  // Other fields are left alone.
  const date = new HTMLInputElement("date");
  assert.equal(page.click(date), false);
  assert.equal(date.showPicker(), "native");
  assert.equal(page.click({ type: "color" }), false, "only an input element is a color field");
  assert.equal(page.requests.length, 2);
  // In a shadow root the page attaches (a closed one is not seen from the window), told once.
  const root = new Element().attachShadow({ mode: "closed" });
  assert.equal(page.click(color, [root]), true);
  assert.equal(page.requests.length, 3);
  // Another site's frame: the same, but it asks nothing of the tab.
  const frame = standInWindow();
  frame.run(frameWindowScript());
  const framed = new frame.window.HTMLInputElement("color");
  assert.equal(frame.click(framed), true);
  assert.equal(framed.showPicker(), undefined);
  assert.equal(frame.requests.length, 0);
  assert.match(pageRequestNotes(["color_chooser"])[0], /color picker.*no color was chosen/);
});

test("a page finds no file picker of the system's, in its own window or another site's frame", () => {
  for (const script of [pageDialogScript(TOKEN), frameWindowScript()]) {
    const page = standInWindow();
    page.run(script);
    for (const name of PICKERS) assert.equal(name in page.window, false, name);
    assert.notEqual(page.window.print(), "native");
  }
  // A frame of another site only loses them: it asks nothing of the tab.
  const frame = standInWindow();
  frame.run(frameWindowScript());
  frame.window.print();
  assert.equal(frame.requests.length, 0);
});

test("a window the page opens and fills in itself prints nothing either", () => {
  const page = standInWindow();
  const written = { print: () => "native" };
  const otherSite = Object.defineProperty({}, "print", { set() { throw new Error("SecurityError"); } });
  const results = [written, otherSite, null];
  const calls = [];
  page.window.open = function (...parameters) { calls.push([this === page.window, ...parameters]); return results.shift(); };
  page.run(pageDialogScript(TOKEN));
  assert.equal(page.window.open("", "_blank"), written);
  assert.deepEqual(calls, [[true, "", "_blank"]], "the page's own call goes through unchanged");
  assert.equal(written.print(), undefined);
  assert.equal(page.requests.length, 1, "its print is reported like the page's own");
  // Another site's window cannot be touched, and a refused one is null: both come back as they are.
  assert.equal(page.window.open("https://other.example/"), otherSite);
  assert.equal(page.window.open("https://blocked.example/"), null);
});

test("the tab's connection intercepts file choosers and reaches other sites' frames", async () => {
  const tab = standInTab();
  const asked = [];
  const driver = createPageDriver(tab.webContents, { onPageRequest: (request) => asked.push(request) });
  await driver.prepare();
  assert.deepEqual(tab.sent.find((command) => command.method === "Page.setInterceptFileChooserDialog").params, { enabled: true });
  const frames = tab.sent.find((command) => command.method === "Target.setAutoAttach").params;
  assert.deepEqual([frames.autoAttach, frames.waitForDebuggerOnStart, frames.flatten, frames.filter], [true, true, true, [{ type: "iframe" }]]);

  // A file field asked for its chooser: the tab is told, and can give the field its files.
  tab.emit("Page.fileChooserOpened", { mode: "selectMultiple", backendNodeId: 41 });
  assert.deepEqual([asked[0].kind, asked[0].multiple], ["file_chooser", true]);
  await asked[0].setFiles(["/reports/june.pdf"]);
  assert.deepEqual(tab.sent.at(-1), { method: "DOM.setFileInputFiles", params: { files: ["/reports/june.pdf"], backendNodeId: 41 } });

  // Another site's frame: set up over its own connection before it runs, then let go.
  tab.sent.length = 0;
  tab.emit("Target.attachedToTarget", { sessionId: "frame-1", targetInfo: { type: "iframe" } });
  await settle();
  assert.ok(tab.sent.length >= 5 && tab.sent.every((command) => command.sessionId === "frame-1"));
  const order = tab.sent.map((command) => command.method);
  assert.deepEqual(order.slice(0, 4), ["Page.enable", "Page.addScriptToEvaluateOnNewDocument", "Page.setInterceptFileChooserDialog", "Target.setAutoAttach"]);
  assert.ok(order.indexOf("Runtime.runIfWaitingForDebugger") > 3, "the frame runs only once it is set up");
  assert.equal(tab.sent[1].params.source, frameWindowScript());
  // Its file field is answered over the frame's connection.
  tab.emit("Page.fileChooserOpened", { mode: "selectSingle", backendNodeId: 7 }, "frame-1");
  assert.equal(asked[1].multiple, false);
  await asked[1].setFiles(["/reports/june.pdf"]);
  assert.deepEqual(tab.sent.at(-1), { method: "DOM.setFileInputFiles", params: { files: ["/reports/june.pdf"], backendNodeId: 7 }, sessionId: "frame-1" });
  // Nothing else from a frame's connection is taken for the page's own.
  tab.sent.length = 0;
  tab.emit("Fetch.requestPaused", { requestId: "r9", request: { url: "https://other.example/" } }, "frame-1");
  assert.equal(tab.sent.length, 0);
});

test("a frame that goes away while it is set up is still let go", async () => {
  const tab = standInTab();
  const record = tab.webContents.debugger.sendCommand;
  tab.webContents.debugger.sendCommand = async (method, params, sessionId) => {
    await record(method, params, sessionId);
    if (method === "Page.addScriptToEvaluateOnNewDocument") throw new Error("Session closed.");
    return {};
  };
  createPageDriver(tab.webContents);
  tab.emit("Target.attachedToTarget", { sessionId: "frame-2", targetInfo: { type: "iframe" } });
  await settle();
  assert.ok(tab.sent.some((command) => command.method === "Runtime.runIfWaitingForDebugger" && command.sessionId === "frame-2"));
});

test("a page cannot pile up held dialogs: past the cap each is declined at once (#474)", async () => {
  const tab = standInTab();
  let changes = 0;
  const driver = createPageDriver(tab.webContents, { onDialogChange: () => { changes++; } });
  await driver.prepare();
  const token = /"([a-f0-9]{24})"/.exec(tab.sent.find((command) => command.method === "Page.addScriptToEvaluateOnNewDocument").params.source)[1];
  const asked = (n) => ({ url: `https://shop.example${DIALOG_PATH}${token}?d=${encodeURIComponent(JSON.stringify({ type: "alert", message: `m${n}` }))}` });
  tab.sent.length = 0;
  for (let n = 0; n < MAX_HELD_DIALOGS + 30; n++) tab.emit("Fetch.requestPaused", { requestId: `r${n}`, request: asked(n) });
  await settle();
  assert.equal(changes, MAX_HELD_DIALOGS, "the panel hears of the held ones only");
  const declined = tab.sent.filter((command) => command.method === "Fetch.fulfillRequest");
  assert.equal(declined.length, 30);
  assert.equal(declined[0].params.requestId, `r${MAX_HELD_DIALOGS}`);
  assert.deepEqual(JSON.parse(Buffer.from(declined[0].params.body, "base64").toString("utf8")), { accept: false });
  assert.equal(driver.pendingDialog().message, "m0", "the oldest still waits for its answer");
});

test("each held dialog has an id of its own, so the same question asked twice is a new card (#997)", async () => {
  const tab = standInTab();
  const driver = createPageDriver(tab.webContents);
  await driver.prepare();
  const token = /"([a-f0-9]{24})"/.exec(tab.sent.find((command) => command.method === "Page.addScriptToEvaluateOnNewDocument").params.source)[1];
  const confirm = { url: `https://shop.example${DIALOG_PATH}${token}?d=${encodeURIComponent(JSON.stringify({ type: "confirm", message: "Delete order 1042?" }))}` };
  tab.emit("Fetch.requestPaused", { requestId: "r1", request: confirm });
  await settle();
  const first = driver.pendingDialog();
  assert.deepEqual(first, { type: "confirm", message: "Delete order 1042?", id: first.id });
  assert.ok(Number.isSafeInteger(first.id) && first.id > 0);
  await assert.rejects(driver.run("snapshot", {}), /Delete order 1042/);
  assert.equal(await driver.answerDialog(first.id, true), true);
  assert.equal(driver.pendingDialog(), null);
  // The page asks exactly the same again: another dialog, another id.
  tab.emit("Fetch.requestPaused", { requestId: "r2", request: confirm });
  await settle();
  const second = driver.pendingDialog();
  assert.equal(second.message, first.message);
  assert.notEqual(second.id, first.id);
  assert.equal(await driver.answerDialog(first.id, true), false, "a late answer cannot accept another prompt");
  await assert.rejects(driver.run("dialog", { accept: true }), /dialog changed.*Delete order 1042/i);
  assert.deepEqual(driver.pendingDialog(), second);
  // The panel's view carries the id through; the model's words never have it.
  assert.equal(browserViewOf({ tabs: [{ id: "t1", url: "https://shop.example/", dialog: second }] }).tabs[0].dialog.id, second.id);
  assert.equal(browserViewOf({ tabs: [{ id: "t1", url: "https://shop.example/", dialog: { type: "alert", message: "Hi", id: "<x>" } }] }).tabs[0].dialog.id, 0);
  const answered = await driver.run("dialog", { accept: false });
  assert.deepEqual(answered.answered, { type: "confirm", accepted: false });
  assert.equal(driver.pendingDialog(), null);
  assert.doesNotMatch(JSON.stringify(answered), /"id"/);
});

test("a print request is answered at once and is never a dialog to answer", async () => {
  const tab = standInTab();
  const asked = [];
  const driver = createPageDriver(tab.webContents, { onPageRequest: (request) => asked.push(request.kind) });
  await driver.prepare();
  // The tab's own token, from the script the driver registered for its pages.
  const token = /"([a-f0-9]{24})"/.exec(tab.sent.find((command) => command.method === "Page.addScriptToEvaluateOnNewDocument").params.source)[1];
  const request = (withToken) => ({ url: `https://shop.example${DIALOG_PATH}${withToken}?d=${encodeURIComponent(JSON.stringify({ type: PRINT_REQUEST }))}` });
  tab.sent.length = 0;
  tab.emit("Fetch.requestPaused", { requestId: "r1", request: request(token) });
  await settle();
  assert.deepEqual(asked, ["print"]);
  assert.equal(driver.pendingDialog(), null);
  assert.deepEqual(tab.sent.map((command) => command.method), ["Fetch.fulfillRequest"]);
  assert.equal(tab.sent[0].params.requestId, "r1");
  assert.deepEqual(JSON.parse(Buffer.from(tab.sent[0].params.body, "base64").toString("utf8")), { accept: false });
  // The same path with another token is the site's own request and goes on.
  tab.emit("Fetch.requestPaused", { requestId: "r2", request: request("ffffffffffffffffffffffff") });
  assert.equal(tab.sent.at(-1).method, "Fetch.continueRequest");
  assert.deepEqual(asked, ["print"]);
  // A color field's request is answered the same way, and told as a color chooser (#396).
  tab.sent.length = 0;
  tab.emit("Fetch.requestPaused", { requestId: "r3", request: { url: `https://shop.example${DIALOG_PATH}${token}?d=${encodeURIComponent(JSON.stringify({ type: COLOR_REQUEST }))}` } });
  await settle();
  assert.deepEqual(asked, ["print", "color_chooser"]);
  assert.equal(driver.pendingDialog(), null);
  assert.deepEqual(tab.sent.map((command) => [command.method, command.params.requestId]), [["Fetch.fulfillRequest", "r3"]]);
  // A listener that throws does not break the page's connection.
  const broken = standInTab();
  createPageDriver(broken.webContents, { onPageRequest: () => { throw new Error("no"); } });
  assert.doesNotThrow(() => broken.emit("Page.fileChooserOpened", { mode: "selectSingle", backendNodeId: 1 }));
});

test("screenshots go to a folder of this process's own and leave with it", () => {
  const directory = emptyFolder("shots");
  const store = createScreenshotStore({ directory, keep: 3 });
  assert.deepEqual(readdirSync(directory), [], "no folder until there is a screenshot");
  const first = store.save(Buffer.from("one"), "png");
  const folder = dirname(first);
  assert.equal(dirname(folder), directory);
  assert.match(basename(folder), new RegExp(`^orion-browser-pages-${process.pid}-[A-Za-z0-9]{6}$`), "a new folder under a name nobody could prepare");
  assert.equal(readFileSync(first, "utf8"), "one");
  if (process.platform !== "win32") {
    assert.equal(statSync(folder).mode & 0o777, 0o700);
    assert.equal(statSync(first).mode & 0o777, 0o600);
  }
  // Only the newest few stay.
  const paths = [first, ...["two", "three", "four", "five"].map((text) => store.save(Buffer.from(text), "jpg"))];
  assert.equal(new Set(paths).size, 5);
  assert.deepEqual(paths.map((path) => existsSync(path)), [false, false, true, true, true]);
  assert.ok(paths.every((path) => dirname(path) === folder));
  // What a process that is gone left there is removed on request; this process's own stays.
  // Under either name: releases before 27.1 wrote edith-browser-pages-.
  for (const name of ["edith-browser-pages-999999999-AbC123", "orion-browser-pages-999999998-AbC123"]) mkdirSync(join(directory, name));
  store.prune();
  assert.deepEqual(readdirSync(directory), [basename(folder)]);
  // Closing the browser removes them all; a later screenshot starts a new folder.
  store.dispose();
  assert.deepEqual(readdirSync(directory), []);
  store.dispose();
  const again = store.save(Buffer.from("six"), "png");
  assert.notEqual(dirname(again), folder);
  // A folder cleared away under the store (a temp cleaner) is replaced.
  removeTree(dirname(again));
  const replaced = store.save(Buffer.from("seven"), "png");
  assert.equal(readFileSync(replaced, "utf8"), "seven");
  store.dispose();
  assert.deepEqual(readdirSync(directory), []);
});

test("screenshots a process left behind are removed by the next one", () => {
  const directory = emptyFolder("stale");
  const LIVE = 4242, GONE = 4343, SELF = 4444;
  const alive = (pid) => pid === LIVE;
  const folderOf = (pid, suffix = "AbC123", prefix = "orion") => { const path = join(directory, `${prefix}-browser-pages-${pid}-${suffix}`); mkdirSync(path); writeFileSync(join(path, "page-1.png"), "x"); return path; };
  const live = folderOf(LIVE), gone = folderOf(GONE), earlierSelf = folderOf(SELF);
  // What a release before 27.1 left, under its name: removed alike, unless its process runs.
  const goneEarlier = folderOf(GONE, "XyZ789", "edith"), liveEarlier = folderOf(LIVE, "XyZ789", "edith");
  // Not ours to remove: other names, and a file that only looks like one of the folders.
  const others = ["edith-browser-tool-AbC123", "edith-browser-pages-4343-toolong1", "edith-browser-pages-x-AbC123"].map((name) => { mkdirSync(join(directory, name)); return join(directory, name); });
  const lookalike = join(directory, "edith-browser-pages-4343-File12");
  writeFileSync(lookalike, "not a folder");
  // What earlier versions left in the shared folder: one from a process that is gone, one still in use.
  const legacy = join(directory, "edith-browser");
  mkdirSync(legacy);
  for (const name of [`page-${GONE}-3.png`, `page-${SELF}-1.jpg`, `page-${LIVE}-1.png`, "notes.txt"]) writeFileSync(join(legacy, name), "x");

  const store = createScreenshotStore({ directory });
  const own = dirname(store.save(Buffer.from("own"), "png"));
  store.prune({ pid: SELF, alive });
  assert.deepEqual([live, gone, earlierSelf, own].map((path) => existsSync(path)), [true, false, false, true], "this store's own folder stays");
  assert.deepEqual([goneEarlier, liveEarlier].map((path) => existsSync(path)), [false, true]);
  store.dispose();
  assert.ok([...others, lookalike].every((path) => existsSync(path)));
  assert.deepEqual(readdirSync(legacy).sort(), ["notes.txt", `page-${LIVE}-1.png`], "pictures of processes that are gone are removed; the rest stays");

  // Once nothing is left in it, the shared folder goes too.
  const emptied = emptyFolder("legacy-only");
  mkdirSync(join(emptied, "edith-browser"));
  writeFileSync(join(emptied, "edith-browser", `page-${GONE}-1.png`), "x");
  createScreenshotStore({ directory: emptied }).prune({ pid: SELF, alive });
  assert.deepEqual(readdirSync(emptied), []);
  // A missing directory is nothing to do.
  assert.doesNotThrow(() => createScreenshotStore({ directory: join(fixture, "missing") }).prune({ alive }));
});

test("a link where a screenshot folder should be is never followed", { skip: process.platform === "win32" && "creating links needs a privilege on Windows" }, () => {
  const directory = emptyFolder("links");
  const target = emptyFolder("elsewhere");
  writeFileSync(join(target, "keep.txt"), "x");
  symlinkSync(target, join(directory, "edith-browser-pages-4343-Link12"));
  symlinkSync(target, join(directory, "edith-browser"));
  writeFileSync(join(target, "page-4343-1.png"), "x");
  createScreenshotStore({ directory }).prune({ pid: 1, alive: () => false });
  assert.deepEqual(readdirSync(target).sort(), ["keep.txt", "page-4343-1.png"]);
  assert.equal(readdirSync(directory).length, 2);
});

test("one Orion process at a time holds the browser's profile", () => {
  const profile = join(emptyFolder("profiles"), "browser");
  const record = profileOwnerPath(profile);
  const NOW = 1_800_000_000_000;
  const window = { pid: 500, startedAt: NOW - 60_000 }, background = { pid: 400, startedAt: NOW - 3_600_000 };
  const everyoneAlive = () => true;
  const refreshedAt = (time) => utimesSync(record, time / 1000, time / 1000);

  // The first to open it holds it, and keeps holding it when asked again.
  assert.equal(claimProfile(profile, { ...background, alive: everyoneAlive, now: NOW }), true);
  assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), background);
  assert.equal(claimProfile(profile, { ...background, alive: everyoneAlive, now: NOW }), true);
  // A window opened meanwhile is refused while that process runs and shows life.
  refreshedAt(NOW - 20_000);
  assert.equal(claimProfile(profile, { ...window, alive: everyoneAlive, now: NOW }), false);
  assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), background, "the holder's record is left alone");
  // Only the holder refreshes or removes its record.
  assert.equal(refreshProfileClaim(profile, { ...window, now: NOW }), false);
  releaseProfile(profile, window);
  assert.equal(existsSync(record), true);
  assert.equal(refreshProfileClaim(profile, { ...background, now: NOW + PROFILE_REFRESH_MS }), true);
  assert.equal(Math.round(statSync(record).mtimeMs), NOW + PROFILE_REFRESH_MS);

  // The holder exited: the next one takes over.
  releaseProfile(profile, background);
  assert.equal(existsSync(record), false);
  assert.equal(claimProfile(profile, { ...window, alive: everyoneAlive, now: NOW }), true);
  assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), window);

  // A holder that crashed left its record. Its process is gone...
  assert.equal(claimProfile(profile, { ...background, alive: (pid) => pid !== window.pid, now: NOW }), true);
  // ...or its number went to another program, which never refreshes the record.
  refreshedAt(NOW - 10 * 60_000);
  assert.equal(claimProfile(profile, { ...window, alive: everyoneAlive, now: NOW }), true);
  assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), window);
  // A record nobody can read is no claim.
  writeFileSync(record, "{");
  assert.equal(claimProfile(profile, { ...background, alive: everyoneAlive, now: NOW }), true);

  // Each side is told what holds the browser, in its own words.
  assert.match(PROFILE_HELD_BY_BACKGROUND, /using this browser profile in the background.*when that work finishes/);
  assert.match(PROFILE_HELD_BY_WINDOW, /continues without the browser/);
});
