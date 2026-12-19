// Wingman's browser manager (src/desktop/browser-view.js): which tabs, windows
// and downloads belong to whom, and tabs that end without being closed here.
// The manager runs on a stand-in for Electron, just enough for its tabs to
// exist; pages themselves are exercised in the real app by test/desktop-smoke.js.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import module from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-browser-tabs-"));
const originalEnv = { ...process.env };
process.env.HOME = fixture; process.env.USERPROFILE = fixture;
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

// A tab's webContents: no page, a DevTools connection that answers {} (or
// what onCommand says), and the window-open handler the manager sets.
class StandInContents extends EventEmitter {
  static next = 1;
  constructor() {
    super();
    this.id = StandInContents.next++;
    this.url = "about:blank";
    this.destroyed = false;
    this.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
    this.onCommand = async () => ({});
    this.debugger = { on() {}, isAttached: () => true, attach() {}, detach() {}, sendCommand: (method, params) => this.onCommand(method, params) };
    // An address that never finishes loading.
    this.slow = new Set();
  }
  once(name, handler) { if (name === "dom-ready") { setImmediate(handler); return this; } return super.once(name, handler); }
  loadURL(url) { this.url = url; return this.slow.has(url) ? new Promise(() => {}) : Promise.resolve(); }
  stop() {}
  setWindowOpenHandler(handler) { this.openHandler = handler; }
  setBackgroundThrottling() {}
  setAudioMuted(muted) { this.muted = muted; }
  isDestroyed() { return this.destroyed; }
  close() { this.destroyed = true; this.emit("destroyed"); }
  getURL() { return this.url; }
  getTitle() { return "Page"; }
  isLoadingMainFrame() { return false; }
  focus() {}
}
const removed = [];
class StandInWindow extends EventEmitter {
  contentView = { addChildView() {}, removeChildView(view) { removed.push(view); } };
  isDestroyed() { return false; }
  destroy() {}
}
const sessionEvents = new EventEmitter();
const standInSession = {
  getUserAgent: () => "Mozilla/5.0 Electron/1.0", setUserAgent() {},
  setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDevicePermissionHandler() {},
  on: (name, handler) => sessionEvents.on(name, handler), off: (name, handler) => sessionEvents.off(name, handler),
  webRequest: { onBeforeRequest() {} },
};
const created = [];
const app = Object.assign(new EventEmitter(), { getPath: () => fixture });
globalThis.__wingmanStandInElectron = {
  app, BrowserWindow: StandInWindow, dialog: {}, shell: {},
  WebContentsView: class {
    constructor() {
      this.webContents = new StandInContents();
      created.push(this.webContents);
      // Electron drops the view's reference when the page goes away.
      this.webContents.once("destroyed", () => { this.webContents = undefined; });
    }
    setBounds() {}
  },
  session: { fromPath: () => standInSession },
};

const canStandIn = typeof module.registerHooks === "function";
if (canStandIn) {
  const ELECTRON_URL = "edith-test:electron";
  module.registerHooks({
    resolve: (specifier, context, next) => (specifier === "electron" ? { url: ELECTRON_URL, shortCircuit: true } : next(specifier, context)),
    load: (url, context, next) => (url === ELECTRON_URL
      ? { format: "module", shortCircuit: true, source: "export const { app, BrowserWindow, WebContentsView, Menu, clipboard, dialog, session, shell } = globalThis.__wingmanStandInElectron;" }
      : next(url, context)),
  });
}
const { createBrowserManager } = canStandIn ? await import("../src/desktop/browser-view.js") : {};
const settle = () => new Promise((resolve) => setImmediate(resolve));
const skip = !canStandIn && "needs module.registerHooks";
const tabCount = (browser) => browser.view().tabs.length;
const contentsOf = (url) => created.findLast((each) => each.getURL() === url);

// What a page's window.open gets, for the window Electron would create.
async function pageOpens(contents, url) {
  const answer = contents.openHandler({ url });
  assert.equal(answer.action, "allow");
  const opened = answer.createWindow({});
  await settle(); await settle();
  return opened;
}

// Date.now() moved on by ms while work runs.
async function later(ms, work) {
  const realNow = Date.now;
  Date.now = () => realNow() + ms;
  try { return await work(); } finally { Date.now = realNow; }
}

test("closing a tab before its first document is ready cancels pending navigation", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-early-close") });
  try {
    const first = browser.user.open("https://early.example/");
    browser.user.close(first);
    const second = browser.user.open("");
    const page = created.at(-1);
    const finish = page.close.bind(page);
    page.close = () => {}; // The tab closes before Chromium finishes destroying the page.
    browser.user.navigate(second, "https://late.example/");
    browser.user.close(second);
    await settle(); await settle();
    finish();
    assert.equal(page.getURL(), "about:blank");
    assert.equal(tabCount(browser), 0);
  } finally { browser.dispose(); }
});

test("Reopen keeps a pending address even if the first attempt hits the loaded tab limit", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-early-reopen"), maxLoadedTabs: 1 });
  try {
    browser.user.close(browser.user.open("https://reopen.example/"));
    const blank = browser.user.open("");
    assert.throws(() => browser.user.reopen(), /Close a tab first/);
    browser.user.close(blank);
    assert.ok(browser.user.reopen());
    await settle(); await settle();
    assert.equal(browser.view().tabs[0].url, "https://reopen.example/");
    assert.equal(browser.user.reopen(), null);
  } finally { browser.dispose(); }
});

test("Stop cancels even a navigation still waiting for its first document", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-early-stop") });
  try {
    const tab = browser.user.open("https://stopped.example/");
    browser.user.stop(tab);
    await settle(); await settle();
    assert.equal(browser.view().tabs[0].url, "about:blank");
    assert.equal(browser.view().tabs[0].loading, false);
    browser.user.navigate(tab, "https://later.example/");
    await settle();
    assert.equal(browser.view().tabs[0].url, "https://later.example/");
  } finally { browser.dispose(); }
});

test("unloading a tab before its first document is ready keeps its address for the right chat", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-early-unload"), maxLoadedTabs: 1 });
  try {
    browser.showChat("chat-aaaaaaaaaaaa");
    browser.user.open("https://early.example/");
    const page = created.at(-1);
    browser.showChat("chat-bbbbbbbbbbbb");
    const other = browser.user.open("https://other.example/");
    await settle(); await settle();
    assert.equal(page.isDestroyed(), true);
    assert.equal(downloadFrom(page, "late.csv").prevented, true);
    browser.showChat("chat-aaaaaaaaaaaa");
    await settle(); await settle();
    assert.equal(browser.view().tabs[0].url, "https://early.example/");
    browser.showChat("chat-bbbbbbbbbbbb");
    await settle(); await settle();
    browser.endChat("chat-aaaaaaaaaaaa");
    assert.equal(browser.view().activeTabId, other);
    assert.equal(browser.view().tabs[0].url, "https://other.example/");
  } finally { browser.dispose(); }
});

test("a window a run's page opens long after its last action is still the run's (#515)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-515") });
  try {
    const userTab = browser.user.open("https://news.example/");
    await settle(); await settle();
    const run = "run-515";
    const opened = await browser.run("open", { url: "https://sso.example/start" }, { run });
    assert.equal(opened.ok, true);
    // A slow sign-in popup, well after the run's last action.
    const popup = await later(60_000, () => pageOpens(contentsOf("https://sso.example/start"), "https://sso.example/popup"));
    const popupTab = (await browser.run("tabs", {}, { run })).tabs.find((tab) => tab.tab !== opened.tab);
    assert.ok(popupTab, "the run sees the popup");
    assert.equal(popupTab.opened_by, "Wingman");
    assert.equal(browser.view().activeTabId, userTab, "the popup does not take the user's panel");
    assert.deepEqual((await browser.run("tabs", {})).tabs.map((tab) => tab.tab), [userTab], "the chats do not see the run's tabs");
    browser.endRun(run);
    assert.equal(popup.isDestroyed(), true, "it closes with the run");
    assert.equal(tabCount(browser), 1);
    // The user's own tab: what its page opens long after Wingman acted there is the user's.
    await browser.run("press", { tab: userTab, key: "Tab" }, {});
    await later(60_000, () => pageOpens(contentsOf("https://news.example/"), "https://news.example/story"));
    const story = (await browser.run("tabs", {})).tabs.find((tab) => tab.tab !== userTab);
    assert.equal(story?.opened_by, "the user");
  } finally { browser.dispose(); }
});

// A download as Electron's will-download hands it over.
function downloadFrom(contents, name) {
  const item = Object.assign(new EventEmitter(), {
    getFilename: () => name, getTotalBytes: () => 10, getReceivedBytes: () => 10, setSavePath(path) { this.path = path; },
    cancels: 0, cancel() { this.cancels++; this.emit("done", {}, "cancelled"); },
  });
  sessionEvents.emit("will-download", { preventDefault() { item.prevented = true; } }, item, contents);
  return item;
}

test("only downloads from the operation's own tab, or a tab it opened, are its own (#516)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-516") });
  try {
    const mine = (await browser.run("open", { url: "https://bank.example/" }, {})).tab;
    const users = browser.user.open("https://payroll.example/");
    await settle(); await settle();
    const own = contentsOf("https://bank.example/");
    // The user's download in their own tab, while Wingman presses a key in its tab.
    const once = (start) => { let started = false; return async (method) => { if (method === "Input.dispatchKeyEvent" && !started) { started = true; start(); } return {}; }; };
    own.onCommand = once(() => downloadFrom(contentsOf("https://payroll.example/"), "payslip.pdf"));
    const pressed = await browser.run("press", { tab: mine, key: "Enter" }, {});
    assert.equal(pressed.ok, true);
    assert.equal(pressed.downloads, undefined, "the user's download is not Wingman's result");
    assert.equal(JSON.stringify(pressed).includes("payslip"), false);
    // A download from Wingman's own tab is.
    own.onCommand = once(() => downloadFrom(own, "statement.pdf").emit("done", {}, "completed"));
    const second = await browser.run("press", { tab: mine, key: "Enter" }, {});
    assert.deepEqual(second.downloads.map((entry) => entry.name), ["statement.pdf"]);
    // wait_for download in Wingman's tab does not wait on the user's download.
    const waited = await browser.run("wait_for", { tab: mine, download: true, timeout_ms: 300 }, {});
    assert.equal(waited.download.name, "statement.pdf");
    assert.ok(users);
  } finally { browser.dispose(); }
});

test("wait_for download after a second action cannot return the first action's file", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "download-wait") });
  const caller = { chat: "export" };
  try {
    const url = "https://export.example/";
    const { tab } = await browser.run("open", { url }, caller);
    const contents = contentsOf(url);
    const wait = () => browser.run("wait_for", { tab, download: true, timeout_ms: 300 }, caller);
    downloadFrom(contents, "first.csv").emit("done", {}, "completed");
    assert.equal((await wait()).download.name, "first.csv");
    await browser.run("press", { tab, key: "Enter" }, caller);
    const pending = await wait();
    assert.equal(pending.timed_out, true);
    assert.equal(pending.download, undefined);
    const second = downloadFrom(contents, "second.csv");
    const progressing = await wait();
    assert.equal(progressing.download.name, "second.csv");
    assert.equal(progressing.satisfied, false);
    second.emit("done", {}, "completed");
    await browser.run("tabs", {}, caller);
    assert.equal((await wait()).download.name, "second.csv");
    assert.deepEqual((await browser.run("downloads", {}, caller)).downloads.map(item => item.name), ["second.csv", "first.csv"]);
  } finally { browser.dispose(); }
});

test("closing a chat or ending a run stops only its unfinished downloads, including a late start", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "download-lifetime") });
  try {
    const start = async (label, caller) => {
      const url = `https://${label}.example/file`;
      await browser.run("open", { url }, caller);
      return downloadFrom(contentsOf(url), `${label}.pdf`);
    };
    const finished = await start("ready", { chat: "a" });
    finished.emit("done", {}, "completed");
    const first = await start("first", { chat: "a" });
    const second = await start("second", { chat: "b" });
    const run = await start("run", { run: "work" });
    const source = contentsOf("https://run.example/file");
    browser.endRun("work");
    assert.deepEqual([first.cancels, second.cancels, run.cancels], [0, 0, 1]);
    const late = downloadFrom(source, "late.pdf");
    assert.equal(late.prevented, true);
    assert.equal(late.path, undefined);
    browser.endChat("a", { closed: false });
    assert.equal(first.cancels, 0, "Done chats can reopen");
    browser.endChat("a");
    assert.deepEqual([first.cancels, second.cancels, finished.cancels], [1, 0, 0]);
    assert.deepEqual((await browser.run("downloads", {}, { chat: "a" })).downloads, [], "a new profile starts with an empty list");
    assert.equal(downloadFrom(undefined, "unowned.pdf").prevented, true);
    browser.endChat("b");
    assert.equal(second.cancels, 1);
  } finally { browser.dispose(); }
});

test("a cancelled open leaves no tab, and a tab its page closes leaves the window (#578)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-578") });
  try {
    const before = tabCount(browser);
    const controller = new AbortController();
    const original = StandInContents.prototype.loadURL;
    StandInContents.prototype.loadURL = function loadURL(url) { if (url === "https://slow.example/") this.slow.add(url); return original.call(this, url); };
    let pending;
    try { pending = browser.run("open", { url: "https://slow.example/" }, { signal: controller.signal }); }
    finally { StandInContents.prototype.loadURL = original; }
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort(new Error("Stopped."));
    await assert.rejects(pending, /Stopped/);
    assert.equal(tabCount(browser), before, "the half-opened tab is closed");

    // A sign-in popup closes itself: its view leaves the window that held it.
    const opened = await browser.run("open", { url: "https://login.example/" }, {});
    const contents = contentsOf("https://login.example/");
    removed.length = 0;
    contents.close();
    assert.equal(removed.length, 1, "the view is taken out of its window");
    assert.equal((await browser.run("tabs", {})).tabs.some((tab) => tab.tab === opened.tab), false);
  } finally { browser.dispose(); }
});

test("an action that fails once its input was sent is reported as of unknown effect (#482)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-482") });
  try {
    const tab = (await browser.run("open", { url: "https://shop.example/" }, {})).tab;
    contentsOf("https://shop.example/").onCommand = async (method) => {
      if (method === "Input.dispatchKeyEvent") throw new Error("The page did not respond in time.");
      return {};
    };
    const result = await browser.run("press", { tab, key: "Enter" }, {});
    assert.equal(result.outcome_unknown, true);
    assert.equal(result.not_executed, undefined);
    assert.match(result.error, /did not respond in time.*not known whether the page received it/);
  } finally { browser.dispose(); }
});

test("bookmarking a tab keeps the page's whole address, not the shortened one a result shows", { skip }, async () => {
  const { createBookmarkStore } = await import("../src/browser/bookmarks.js");
  const bookmarks = createBookmarkStore({ path: join(fixture, "bookmarks-long.json") });
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-long"), bookmarks });
  try {
    const long = `https://reports.example/view?state=${"a".repeat(3_000)}`;
    const tab = (await browser.run("open", { url: "https://reports.example/" }, {})).tab;
    contentsOf("https://reports.example/").url = long;
    const saved = await browser.run("bookmark", { tab }, {});
    assert.equal(saved.ok, true);
    assert.equal(saved.bookmark.url, long);
    assert.equal(bookmarks.list()[0].url, long);
  } finally { browser.dispose(); }
});

test("a refusal for another caller's tab names the tab that was asked for (#660)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-660") });
  try {
    const runs = (await browser.run("open", { url: "https://run.example/" }, { run: "run-660" })).tab;
    const chats = (await browser.run("open", { url: "https://chat.example/" }, {})).tab;
    const refusal = (tab) => new RegExp(`^There is no tab ${tab}\\. Use operation tabs`);
    const fromChat = await browser.run("read", { tab: runs }, {});
    assert.equal(fromChat.not_executed, true);
    assert.match(fromChat.error, refusal(runs));
    assert.match((await browser.run("read", { tab: chats }, { run: "run-660" })).error, refusal(chats));
    // The same words as for a tab that does not exist: the refusal does not say the tab is another's.
    assert.match((await browser.run("read", { tab: "t999" }, {})).error, refusal("t999"));
  } finally { browser.dispose(); }
});

// --- Each chat's own browser (#808) and its limits (#810) -------------------

test("two chats each see, list and act on only their own tabs; the other's id is refused unsent (#808)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-808") });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    const tabA = (await browser.run("open", { url: "https://bank.example/" }, a)).tab;
    const tabB = (await browser.run("open", { url: "https://mail.example/" }, b)).tab;
    assert.deepEqual((await browser.run("tabs", {}, a)).tabs.map((tab) => tab.tab), [tabA]);
    assert.deepEqual((await browser.run("tabs", {}, b)).tabs.map((tab) => tab.tab), [tabB]);
    assert.equal((await browser.run("status", {}, a)).tabs, 1);
    assert.equal((await browser.run("status", {}, a)).max_tabs, 8);
    // Neither sees the other's, and a caller without a chat sees neither.
    assert.deepEqual((await browser.run("tabs", {})).tabs, []);
    // Chat B asks for chat A's tab: refused before anything reaches the page.
    const bank = contentsOf("https://bank.example/");
    const sent = [];
    bank.onCommand = async (method) => { sent.push(method); return {}; };
    for (const [operation, args] of [["read", {}], ["click", { x: 5, y: 5 }], ["type", { ref: "e1", text: "secret" }], ["close_tab", {}], ["show", {}]]) {
      const refused = await browser.run(operation, { ...args, tab: tabA }, b);
      assert.equal(refused.not_executed, true, operation);
      assert.match(refused.error, new RegExp(`^There is no tab ${tabA}\\.`), operation);
    }
    assert.deepEqual(sent, [], "nothing was sent to chat A's page");
    assert.equal(bank.isDestroyed(), false);
    // An approval prompt in chat B never names chat A's page.
    assert.equal(await browser.describe("click", { tab: tabA, ref: "e1" }, b), "Click e1 (not on the page now)");
    assert.match(await browser.describe("close_tab", { tab: tabA }, a), /Page: Page — https:\/\/bank\.example\//);
    // Runs still see only their own tabs, and close them when they end.
    const runTab = (await browser.run("open", { url: "https://run.example/" }, { run: "run-808" })).tab;
    assert.deepEqual((await browser.run("tabs", {}, { run: "run-808" })).tabs.map((tab) => tab.tab), [runTab]);
    assert.equal((await browser.run("read", { tab: tabA }, { run: "run-808" })).not_executed, true);
    assert.equal((await browser.run("read", { tab: runTab }, a)).not_executed, true);
    browser.endRun("run-808");
    assert.equal(contentsOf("https://run.example/").isDestroyed(), true);
    assert.deepEqual((await browser.run("tabs", {}, a)).tabs.map((tab) => tab.tab), [tabA]);
  } finally { browser.dispose(); }
});

test("a page's popup belongs to its opener's chat, and an open in a chat out of view does not take the panel (#808)", { skip }, async () => {
  const events = [];
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-808-popup"), send: (event) => events.push(event) });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    browser.showChat(a.chat);
    const tabA = (await browser.run("open", { url: "https://sso.example/start" }, a)).tab;
    await browser.run("press", { tab: tabA, key: "Enter" }, a);
    await pageOpens(contentsOf("https://sso.example/start"), "https://sso.example/popup");
    const listedA = (await browser.run("tabs", {}, a)).tabs;
    assert.equal(listedA.length, 2, "the popup is chat A's");
    assert.equal((await browser.run("tabs", {}, b)).tabs.length, 0, "chat B does not see it");
    // Chat B opens a page while the user looks at chat A: no browser-show, and the panel keeps chat A's tabs.
    const shownBefore = events.filter((event) => event.type === "browser-show").length;
    const panelBefore = browser.view().activeTabId;
    const opened = await browser.run("open", { url: "https://other.example/" }, b);
    assert.equal(events.filter((event) => event.type === "browser-show").length, shownBefore);
    assert.equal(browser.view().activeTabId, panelBefore);
    assert.deepEqual(browser.view().tabs.map((tab) => tab.id).sort(), listedA.map((tab) => tab.tab).sort());
    const shown = await browser.run("show", { tab: opened.tab }, b);
    assert.equal(shown.ok, true);
    assert.match(shown.note, /when the user views this chat/);
    assert.equal(events.filter((event) => event.type === "browser-show").length, shownBefore, "show does not take the panel from chat A");
    // The user switches to chat B: the panel has chat B's tab, shown.
    browser.showChat(b.chat);
    assert.deepEqual(browser.view().tabs.map((tab) => tab.id), [opened.tab]);
    assert.equal(browser.view().activeTabId, opened.tab);
  } finally { browser.dispose(); }
});

test("the user's tabs belong to the chat in view, and the panel cannot act on another chat's tab (#808)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-808-user") });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    browser.showChat(a.chat);
    const mine = browser.user.open("https://news-808.example/");
    for (let i = 0; i < 50 && !contentsOf("https://news-808.example/"); i++) await settle();
    assert.deepEqual((await browser.run("tabs", {}, a)).tabs.map((tab) => [tab.tab, tab.opened_by]), [[mine, "the user"]]);
    assert.deepEqual((await browser.run("tabs", {}, b)).tabs, []);
    browser.showChat(b.chat);
    assert.deepEqual(browser.view().tabs, [], "chat B's panel is empty");
    assert.equal(browser.view().activeTabId, null);
    for (const action of ["activate", "close", "reload", "stop"]) assert.throws(() => browser.user[action](mine), /not open in this chat/, action);
    assert.throws(() => browser.user.navigate(mine, "https://evil.example/"), /not open in this chat/);
    assert.equal(contentsOf("https://news-808.example/").isDestroyed(), false);
    // A tab closed in chat A is not reopened in chat B.
    browser.showChat(a.chat);
    browser.user.close(mine);
    browser.showChat(b.chat);
    assert.equal(browser.user.reopen(), null);
    browser.showChat(a.chat);
    assert.ok(browser.user.reopen());
  } finally { browser.dispose(); }
});

test("a chat out of view whose browser needs the user is listed as waiting, the panel stays, and only that chat in view can answer (#809)", { skip }, async () => {
  const events = [];
  const requests = [];
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-809-waiting"), send: (event) => events.push(event),
    onHandoff: request => requests.push(request) });
  const lastState = () => events.findLast((event) => event.type === "browser-state")?.view;
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    browser.showChat(a.chat);
    const tabA = (await browser.run("open", { url: "https://news-809.example/" }, a)).tab;
    const tabB = (await browser.run("open", { url: "https://portal-809.example/" }, b)).tab;
    assert.deepEqual(browser.view().waiting, [], "nothing waits yet");
    // Chat B hands its tab to the user while chat A is in view: B is listed, nothing moves.
    const shownBefore = events.filter((event) => event.type === "browser-show").length;
    const handOff = browser.run("show", { tab: tabB, reason: "Sign in", wait: true }, b);
    await settle();
    assert.deepEqual(lastState().waiting, [{ chat: b.chat, kind: "handoff" }]);
    assert.deepEqual(requests, [{ chatId: b.chat, kind: "handoff" }]);
    assert.equal(events.filter((event) => event.type === "browser-show").length, shownBefore, "the panel does not jump to chat B");
    assert.deepEqual(browser.view().tabs.map((tab) => tab.id), [tabA], "the panel keeps chat A's tabs");
    // A certificate request in chat B: listed too (the hand-off comes first for that chat).
    const portal = contentsOf("https://portal-809.example/");
    let answered = null;
    app.emit("select-client-certificate", { preventDefault() {} }, portal, "https://portal-809.example/", [{ subjectName: "Card", issuerName: "CA" }], (chosen) => { answered = chosen ?? "none"; });
    assert.deepEqual(browser.view().waiting, [{ chat: b.chat, kind: "certificate" }]);
    assert.deepEqual(requests[1], { chatId: b.chat, kind: "certificate" }, "no site, certificate or prompt details");
    // From chat A's panel, chat B's tab cannot be answered, handed back or taken over by its id.
    assert.throws(() => browser.user.handoff(tabB, true), /not open in this chat/);
    assert.throws(() => browser.user.takeOver(tabB), /not open in this chat/);
    assert.throws(() => browser.user.handBack(tabB, ""), /not open in this chat/);
    assert.throws(() => browser.user.chooseCertificate(tabB, "c1", 0), /not open in this chat/);
    await assert.rejects(browser.user.answerDialog(tabB, true), /not open in this chat/);
    assert.equal(answered, null, "no certificate was chosen for the user");
    // The user views chat B: its tab is the panel's, with the request; they answer there.
    browser.showChat(b.chat);
    const shown = browser.view().tabs.find((tab) => tab.id === tabB);
    assert.equal(browser.view().activeTabId, tabB);
    assert.ok(shown.certificate, "the panel shows the certificate request");
    browser.user.chooseCertificate(tabB, shown.certificate.id, null);
    assert.equal(answered, "none");
    assert.equal(browser.user.handoff(tabB, true), true);
    assert.equal((await handOff).handed_back, true);
    assert.deepEqual(browser.view().waiting, [], "nothing waits any more");
  } finally { browser.dispose(); }
});

test("a chat at its tab limit gets a refusal that lists its own tabs (#810)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-810-cap"), maxChatTabs: 2 });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    const first = (await browser.run("open", { url: "https://one.example/" }, a)).tab;
    const second = (await browser.run("open", { url: "https://two.example/" }, a)).tab;
    const before = created.length;
    const refused = await browser.run("open", { url: "https://three.example/" }, a);
    assert.equal(refused.not_executed, true);
    assert.match(refused.error, /Wingman has 2 tabs open in this chat, the most allowed\..*close_tab.*Nothing was opened/);
    assert.deepEqual(refused.tabs.map((tab) => tab.tab), [first, second]);
    assert.equal(created.length, before, "no page was made");
    assert.equal((await browser.run("status", {}, a)).max_tabs, 2);
    // Another chat still has room of its own.
    assert.equal((await browser.run("open", { url: "https://four.example/" }, b)).ok, true);
    // A page in the full chat cannot open a tab either; the next result says why.
    const answer = contentsOf("https://one.example/").openHandler({ url: "https://popup.example/" });
    assert.equal(answer.action, "deny");
    const next = await browser.run("press", { tab: first, key: "Tab" }, a);
    assert.match(next.page_requests_refused.join(" "), /Wingman already has 2 tabs open in this chat/);
  } finally { browser.dispose(); }
});

test("the user's own tabs are never refused by the chat's limit and do not count toward Wingman's (#810)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-810-user-cap") });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" };
    browser.showChat(a.chat);
    // The user opens 9 tabs by hand: every one opens.
    const users = Array.from({ length: 9 }, (_, index) => browser.user.open(`https://user-${index}.example/`));
    assert.equal(new Set(users).size, 9);
    let status = await browser.run("status", {}, a);
    assert.deepEqual([status.tabs, status.opened_by_wingman, status.max_tabs], [9, 0, 8]);
    // Wingman still opens its own 8 beside them; its 9th is refused, with every tab of the chat listed.
    for (let index = 0; index < 8; index++) assert.equal((await browser.run("open", { url: `https://agent-${index}.example/` }, a)).ok, true, `Wingman's tab ${index + 1}`);
    const refused = await browser.run("open", { url: "https://agent-8.example/" }, a);
    assert.equal(refused.not_executed, true);
    assert.match(refused.error, /Wingman has 8 tabs open in this chat/);
    assert.equal(refused.tabs.length, 17);
    // The user can still open a tab of their own.
    assert.ok(browser.user.open("https://user-9.example/"));
    status = await browser.run("status", {}, a);
    assert.deepEqual([status.tabs, status.opened_by_wingman], [18, 8]);
  } finally { browser.dispose(); }
});

test("past the loaded limit an idle chat's least recently used tab out of view is unloaded, and loads again when viewed (#810)", { skip }, async () => {
  const working = new Set();
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-810-unload"), maxLoadedTabs: 3, chatWorking: (id) => working.has(id) });
  try {
    const idle = { chat: "chat-aaaaaaaaaaaa" }, busy = { chat: "chat-bbbbbbbbbbbb" }, shown = { chat: "chat-cccccccccccc" };
    working.add(busy.chat);
    browser.showChat(shown.chat);
    const old = (await browser.run("open", { url: "https://old.example/" }, idle)).tab;
    await later(1_000, () => browser.run("open", { url: "https://newer.example/" }, idle));
    const busyTab = (await browser.run("open", { url: "https://busy.example/" }, busy)).tab;
    const oldPage = contentsOf("https://old.example/");
    // The 4th loaded page: the idle chat's oldest tab goes, not the working chat's.
    await later(2_000, () => browser.run("open", { url: "https://mine.example/" }, shown));
    assert.equal(oldPage.isDestroyed(), true, "the idle chat's least recently used page is unloaded");
    assert.equal(contentsOf("https://newer.example/").isDestroyed(), false);
    assert.equal(contentsOf("https://busy.example/").isDestroyed(), false, "a working chat's tabs are never unloaded");
    // The tab is still the idle chat's, with its address.
    const listed = (await browser.run("tabs", {}, idle)).tabs.find((tab) => tab.tab === old);
    assert.deepEqual([listed.url, listed.unloaded], ["https://old.example/", true]);
    assert.equal((await browser.run("status", {}, idle)).tabs, 2);
    // Viewing the idle chat loads it again at its address.
    browser.showChat(idle.chat);
    await settle(); await settle();
    const reloaded = contentsOf("https://old.example/");
    assert.notEqual(reloaded, oldPage);
    assert.equal(reloaded.isDestroyed(), false);
    assert.equal(browser.view().tabs.find((tab) => tab.id === old).url, "https://old.example/");
    // Nothing idle out of view is left to unload: the busy chat and the chat in view keep theirs.
    working.add(shown.chat);
    browser.showChat(busy.chat);
    assert.equal(contentsOf("https://busy.example/").isDestroyed(), false);
    assert.ok(busyTab);
  } finally { browser.dispose(); }
});

test("an agent's call on an unloaded tab loads it first, and a held dialog keeps a tab loaded (#810)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-810-wake"), maxLoadedTabs: 1 });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    const tab = (await browser.run("open", { url: "https://a.example/" }, a)).tab;
    await later(1_000, () => browser.run("open", { url: "https://b.example/" }, b));
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true);
    const read = await later(2_000, () => browser.run("press", { tab, key: "Tab" }, a));
    assert.equal(read.ok, true);
    assert.equal(contentsOf("https://a.example/").isDestroyed(), false, "the call loaded its tab again");
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, undefined);
  } finally { browser.dispose(); }
});

test("bookmarking an unloaded tab saves its address without loading it (#995)", { skip }, async () => {
  const { createBookmarkStore } = await import("../src/browser/bookmarks.js");
  const bookmarks = createBookmarkStore({ path: join(fixture, "bookmarks-995.json") });
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-995-bookmark"), maxLoadedTabs: 1, bookmarks });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    const tab = (await browser.run("open", { url: "https://a-995.example/page" }, a)).tab;
    await later(1_000, () => browser.run("open", { url: "https://b-995.example/" }, b));
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true);
    const pages = created.length;
    const saved = await later(2_000, () => browser.run("bookmark", { tab }, a));
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(saved.bookmark.url, "https://a-995.example/page");
    assert.equal(bookmarks.list()[0].url, "https://a-995.example/page");
    assert.equal(created.length, pages, "no page was made for it");
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true, "the tab stays unloaded");
    // Loading again, before its reload lands: the address it kept, not the blank page's.
    bookmarks.remove(bookmarks.list()[0].id);
    browser.showChat(a.chat);
    const again = await browser.run("bookmark", { tab }, a);
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.bookmark.url, "https://a-995.example/page");
  } finally { browser.dispose(); }
});

test("showing an unloaded tab waits for its page before saying where it is (#995)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-995-show"), maxLoadedTabs: 1 });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    const tab = (await browser.run("open", { url: "https://a-995.example/show" }, a)).tab;
    await later(1_000, () => browser.run("open", { url: "https://b-995.example/" }, b));
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true);
    const shown = await later(2_000, () => browser.run("show", { tab }, a));
    assert.equal(shown.ok, true, JSON.stringify(shown));
    assert.equal(shown.url, "https://a-995.example/show");

    // With wait: the reload is not the user navigating.
    await later(3_000, () => browser.run("open", { url: "https://c-995.example/" }, b));
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true);
    const handOff = later(4_000, () => browser.run("show", { tab, reason: "Sign in", wait: true }, a));
    await settle(); await settle(); await settle();
    browser.showChat(a.chat);
    assert.equal(browser.user.handoff(tab, true), true);
    const back = await handOff;
    assert.equal(back.handed_back, true, JSON.stringify(back));
    assert.equal(back.url, "https://a-995.example/show");
    assert.equal(back.navigated, false);

    // Stopped while the page loads again: the call is cancelled.
    browser.showChat(b.chat);
    await later(5_000, () => browser.run("open", { url: "https://d-995.example/" }, b));
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true);
    const controller = new AbortController();
    const stopped = browser.run("show", { tab }, { ...a, signal: controller.signal });
    created.at(-1).slow.add("https://a-995.example/show");
    await settle(); await settle();
    controller.abort(new Error("stopped"));
    await assert.rejects(stopped, /stopped/);
  } finally { browser.dispose(); }
});

test("settling or closing a chat closes its tabs, loaded or not, with no page left (#810)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-810-end"), maxLoadedTabs: 2 });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    browser.showChat(a.chat);
    const userTab = browser.user.open("https://user.example/");
    for (let i = 0; i < 50 && !contentsOf("https://user.example/"); i++) await settle();
    await later(1_000, () => browser.run("open", { url: "https://agent.example/" }, a));
    browser.showChat(b.chat);
    await later(2_000, () => browser.run("open", { url: "https://b-end.example/" }, b));
    assert.equal((await browser.run("tabs", {}, a)).tabs.filter((tab) => tab.unloaded).length, 1, "one of chat A's tabs is unloaded");
    browser.endChat(a.chat);
    assert.deepEqual((await browser.run("tabs", {}, a)).tabs, []);
    assert.equal(contentsOf("https://user.example/")?.isDestroyed() ?? true, true);
    assert.equal(contentsOf("https://agent.example/").isDestroyed(), true);
    assert.equal(contentsOf("https://b-end.example/").isDestroyed(), false, "chat B's tab stays");
    browser.showChat(a.chat);
    assert.deepEqual(browser.view().tabs, []);
    assert.equal(browser.user.reopen(), null, "a settled chat's tabs are not offered to reopen");
    assert.ok(userTab);
  } finally { browser.dispose(); }
});

test("a certificate request from anything but a live tab gets no certificate, also while its pages close (#907)", { skip }, async () => {
  const listeners = () => app.listenerCount("select-client-certificate");
  const before = listeners();
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-907-certificates") });
  const card = [{ subjectName: "Card", issuerName: "CA" }];
  const ask = (contents) => {
    const asked = { prevented: false, answers: [] };
    app.emit("select-client-certificate", { preventDefault() { asked.prevented = true; } }, contents, "https://portal-907.example/", card,
      (...chosen) => asked.answers.push(chosen));
    return asked;
  };
  const none = { prevented: true, answers: [[]] };
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" };
    const closedTab = (await browser.run("open", { url: "https://closed-907.example/" }, a)).tab;
    await browser.run("open", { url: "https://open-907.example/" }, a);
    const closing = contentsOf("https://closed-907.example/"), open = contentsOf("https://open-907.example/");
    // Pages close in their own time, as Electron's do.
    const finish = [];
    for (const contents of [closing, open]) contents.close = () => finish.push(() => { contents.destroyed = true; contents.emit("destroyed"); });
    await browser.run("close_tab", { tab: closedTab }, a);
    assert.deepEqual(ask(closing), none, "a tab just closed");
    assert.deepEqual(ask({}), none, "contents that are not the browser's");
    browser.dispose();
    assert.deepEqual(ask(open), none, "while Wingman quits");
    finish.shift()();
    assert.deepEqual(ask(open), none, "a page is still closing");
    finish.shift()();
    assert.equal(listeners(), before, "the listener goes once every page is gone");
  } finally { browser.dispose(); }
});

test("an upload's approval names every file by its full path (#907)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-907-upload") });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" };
    const tab = (await browser.run("open", { url: "https://upload-907.example/" }, a)).tab;
    const files = [join(fixture, ".aws", "credentials"), join(fixture, "project", "credentials")];
    const text = await browser.describe("upload", { tab, ref: "e2", files }, a);
    assert.match(text, /^Attach 2 files to /);
    for (const file of files) assert.ok(text.split("\n").includes(file), `${file} is on its own line`);
  } finally { browser.dispose(); }
});

test("the page of an unloaded tab gets no certificate while it closes (#907)", { skip }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-907-unloaded"), maxLoadedTabs: 1 });
  try {
    const a = { chat: "chat-aaaaaaaaaaaa" }, b = { chat: "chat-bbbbbbbbbbbb" };
    await browser.run("open", { url: "https://unloaded-907.example/" }, a);
    const contents = contentsOf("https://unloaded-907.example/");
    contents.close = () => {};
    browser.showChat(b.chat);
    await browser.run("open", { url: "https://other-907.example/" }, b);
    assert.equal((await browser.run("tabs", {}, a)).tabs[0].unloaded, true);
    const answers = [];
    app.emit("select-client-certificate", { preventDefault() {} }, contents, "https://unloaded-907.example/", [{ subjectName: "Card", issuerName: "CA" }],
      (...chosen) => answers.push(chosen));
    assert.deepEqual(answers, [[]]);
    assert.equal(browser.view().waiting.length, 0, "nothing waits on the user for it");
    contents.destroyed = true; contents.emit("destroyed");
  } finally { browser.dispose(); }
});
