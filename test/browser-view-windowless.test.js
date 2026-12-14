// Wingman's browser after the window closes while chats keep working
// (src/desktop/browser-view.js, continueWithoutWindow): nobody can take over
// a tab any more, so nothing waits for them (#397). The browser manager runs
// here on a stand-in for Electron, just enough for its tabs to exist; pages
// themselves are exercised in the real app by test/desktop-smoke.js.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import module from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-browser-windowless-"));
const originalEnv = { ...process.env };
process.env.HOME = fixture; process.env.USERPROFILE = fixture;
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

// A tab's webContents: no page, a DevTools connection that answers nothing.
class StandInContents extends EventEmitter {
  static next = 1;
  constructor() {
    super();
    this.id = StandInContents.next++;
    this.url = "about:blank";
    this.destroyed = false;
    this.navigationHistory = { canGoBack: () => false, canGoForward: () => false };
    this.debugger = { on() {}, isAttached: () => true, attach() {}, detach() {}, sendCommand: async () => ({}) };
  }
  // The blank page a new tab loads is ready at once.
  once(name, handler) { if (name === "dom-ready") { setImmediate(handler); return this; } return super.once(name, handler); }
  loadURL(url) { this.url = url; return Promise.resolve(); }
  setWindowOpenHandler() {}
  setBackgroundThrottling() {}
  setAudioMuted(muted) { this.muted = muted; }
  isDestroyed() { return this.destroyed; }
  close() { this.destroyed = true; this.emit("destroyed"); }
  getURL() { return this.url; }
  getTitle() { return "Portal"; }
  isLoadingMainFrame() { return false; }
  focus() {}
}
const contentView = () => ({ addChildView() {}, removeChildView() {} });
class StandInWindow extends EventEmitter {
  contentView = contentView();
  isDestroyed() { return false; }
  destroy() {}
}
const standInSession = {
  getUserAgent: () => "Mozilla/5.0 Electron/1.0", setUserAgent() {},
  setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDevicePermissionHandler() {},
  on() {}, webRequest: { onBeforeRequest() {} },
};
const created = [];
const app = Object.assign(new EventEmitter(), { getPath: () => fixture });
globalThis.__wingmanStandInElectron = {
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
      ? { format: "module", shortCircuit: true, source: "export const { app, BrowserWindow, WebContentsView, Menu, clipboard, dialog, session, shell } = globalThis.__wingmanStandInElectron;" }
      : next(url, context)),
  });
}
const { createBrowserManager } = canStandIn ? await import("../src/desktop/browser-view.js") : {};
const settle = () => new Promise((resolve) => setImmediate(resolve));

// A tab the user opened and Wingman worked in (so it stays when the window closes).
async function workedInTab(browser, url) {
  const id = browser.user.open(url);
  await settle(); await settle();
  await browser.run("press", { tab: id, key: "Tab" }, {});
  return id;
}

test("a hand-off waiting when the window closes ends at once, and nothing waits for the user afterwards (#397)", { skip: !canStandIn && "needs module.registerHooks" }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser"), handoffLimitMs: 60_000 });
  try {
    const tab = await workedInTab(browser, "https://portal.example/login");
    const handoff = browser.run("show", { tab, reason: "Sign in", wait: true }, {});
    await settle();
    assert.equal(browser.view().tabs.find((each) => each.id === tab).handoff.waiting, true, "the chat waits for the user");

    browser.continueWithoutWindow();
    const ended = await Promise.race([handoff, new Promise((resolve) => setTimeout(() => resolve("still waiting"), 2_000))]);
    assert.notEqual(ended, "still waiting", "the hand-off is answered when the window closes, not after its time limit");
    assert.equal(ended.handed_back, false);
    assert.equal(ended.window_closed, true);
    assert.equal(ended.tab, tab, "the tab Wingman worked in stays for the chat");
    assert.match(ended.note, /portal\.example needed the user to take over this tab, and Wingman's window is closed/);
    assert.equal(browser.view().tabs.find((each) => each.id === tab).handoff, null);

    // A later hand-off is not started: nobody is there to take it.
    const later = await browser.run("show", { tab, wait: true }, {});
    assert.equal(later.not_executed, true);
    assert.match(later.error, /Wingman's window is closed, so nobody can do it now/);
    assert.equal(browser.view().tabs.find((each) => each.id === tab).handoff, null, "the tab is not handed over");

    // A site that asks for a certificate: Wingman is told nobody can choose one now.
    const contents = created.find((each) => each.getURL() === "https://portal.example/login");
    const answers = [];
    app.emit("select-client-certificate", { preventDefault() {} }, contents, "https://portal.example/login", [], (...chosen) => answers.push(chosen));
    const acted = await browser.run("press", { tab, key: "Tab" }, {});
    assert.equal(acted.certificate_request.site, "portal.example");
    assert.match(acted.note, /client certificate.*Wingman's window is closed, so nobody can do it now/);
  } finally { browser.dispose(); }
});

test("an unattended run is still told it is unattended (#397)", { skip: !canStandIn && "needs module.registerHooks" }, async () => {
  const browser = createBrowserManager({ profilePath: join(fixture, "browser-run"), handoffLimitMs: 60_000 });
  try {
    const tab = await workedInTab(browser, "https://portal.example/login");
    const refused = await browser.run("show", { tab, wait: true }, { unattended: true });
    assert.equal(refused.not_executed, true);
    assert.match(refused.error, /nobody is watching this unattended run/);
  } finally { browser.dispose(); }
});
