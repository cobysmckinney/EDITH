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
  on: (name, handler) => sessionEvents.on(name, handler), webRequest: { onBeforeRequest() {} },
};
const created = [];
const app = Object.assign(new EventEmitter(), { getPath: () => fixture });
globalThis.__edithStandInElectron = {
  app, BrowserWindow: StandInWindow, dialog: {}, shell: {},
  WebContentsView: class { constructor() { this.webContents = new StandInContents(); created.push(this.webContents); } setBounds() {} },
  session: { fromPath: () => standInSession },
};

const canStandIn = typeof module.registerHooks === "function";
if (canStandIn) {
  const ELECTRON_URL = "edith-test:electron";
  module.registerHooks({
    resolve: (specifier, context, next) => (specifier === "electron" ? { url: ELECTRON_URL, shortCircuit: true } : next(specifier, context)),
    load: (url, context, next) => (url === ELECTRON_URL
      ? { format: "module", shortCircuit: true, source: "export const { app, BrowserWindow, WebContentsView, Menu, clipboard, dialog, session, shell } = globalThis.__edithStandInElectron;" }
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
  });
  sessionEvents.emit("will-download", {}, item, contents);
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
