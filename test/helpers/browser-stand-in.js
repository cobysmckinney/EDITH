// A stand-in for Electron, just enough for Wingman's browser manager
// (src/desktop/browser-view.js) to have tabs, windows, menus and downloads in
// a plain Node test, as test/browser-quick-wins.test.js does. Pages
// themselves are exercised in the real app by test/desktop-smoke.js.
//
//   const browser = await standInBrowser();   // once per test file
//   browser.createBrowserManager(...)         // the real manager
//   browser.contentsOf(url)                   // a tab's stand-in page
//
// Set HOME before calling it: the manager's modules read the home folder
// when they load. skip is a reason to skip when this Node cannot stand in.
import { EventEmitter } from "node:events";
import module from "node:module";

class StandInContents extends EventEmitter {
  static next = 1;
  constructor() {
    super();
    this.id = StandInContents.next++;
    this.url = "about:blank";
    this.destroyed = false;
    this.zoomFactor = 1;
    this.entries = [{ url: "about:blank", title: "" }];
    this.active = 0;
    const self = this;
    this.navigationHistory = {
      canGoBack: () => self.active > 0, canGoForward: () => self.active < self.entries.length - 1,
      getAllEntries: () => self.entries.map((entry) => ({ ...entry })), getActiveIndex: () => self.active,
      getEntryAtIndex: (index) => self.entries[index], goToIndex(index) { self.active = index; self.url = self.entries[index].url; },
      goBack() { self.active--; }, goForward() { self.active++; },
    };
    // What the page's DevTools connection answers: (method, params) => result.
    this.onCommand = async () => ({});
    this.debugger = { on() {}, isAttached: () => true, attach() {}, detach() {}, sendCommand: (method, params) => this.onCommand(method, params) };
  }
  once(name, handler) { if (name === "dom-ready") { setImmediate(handler); return this; } return super.once(name, handler); }
  // A load: the page's address and title change, and it navigates (as Electron says it did).
  loadURL(url) {
    this.url = url;
    if (url !== "about:blank") {
      this.entries = [...this.entries.slice(0, this.active + 1), { url, title: `Page at ${new URL(url).host}` }];
      this.active = this.entries.length - 1;
      setImmediate(() => { if (!this.destroyed) this.emit("did-navigate", {}, url, 200); });
    }
    return Promise.resolve();
  }
  setWindowOpenHandler(handler) { this.openHandler = handler; }
  setBackgroundThrottling() {}
  setAudioMuted() {}
  isDestroyed() { return this.destroyed; }
  close() { this.destroyed = true; this.emit("destroyed"); }
  getURL() { return this.url; }
  getTitle() { return this.entries[this.active]?.title ?? ""; }
  isLoadingMainFrame() { return false; }
  getZoomFactor() { return this.zoomFactor; }
  setZoomFactor(factor) { this.zoomFactor = factor; }
  setZoomLevel(level) { this.zoomLevel = level; }
  reload() {}
  reloadIgnoringCache() {}
  stop() {}
  focus() {}
}

class StandInWindow extends EventEmitter {
  contentView = { addChildView() {}, removeChildView() {} };
  webContents = { focus() {} };
  isDestroyed() { return false; }
  isVisible() { return true; }
  isMinimized() { return false; }
  isFocused() { return true; }
  destroy() {}
}

let installed = null;

export async function standInBrowser() {
  if (installed) return installed;
  const sessionEvents = new EventEmitter();
  const cleared = [];
  const standInSession = {
    getUserAgent: () => "Mozilla/5.0 Electron/1.0", setUserAgent() {},
    setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDevicePermissionHandler() {},
    on: (name, handler) => sessionEvents.on(name, handler), webRequest: { onBeforeRequest() {} },
    clearStorageData: async () => { cleared.push("storage"); }, clearCache: async () => { cleared.push("cache"); },
  };
  const created = [];
  const menus = [];
  const Menu = { buildFromTemplate: (template) => ({ popup: () => { menus.push(template); } }) };
  const app = Object.assign(new EventEmitter(), { getPath: () => process.env.HOME });
  globalThis.__wingmanBrowserStandIn = {
    app, BrowserWindow: StandInWindow, dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }, shell: {}, Menu, clipboard: {},
    WebContentsView: class { constructor() { this.webContents = new StandInContents(); created.push(this.webContents); } setBounds() {} },
    session: {
      fromPath: () => standInSession,
      fromPartition: () => ({ ...standInSession, setProxy: async () => {}, protocol: { handle() {} } }),
    },
  };
  const canStandIn = typeof module.registerHooks === "function";
  if (canStandIn) {
    const ELECTRON_URL = "wingman-test:electron-browser-stand-in";
    module.registerHooks({
      resolve: (specifier, context, next) => (specifier === "electron" ? { url: ELECTRON_URL, shortCircuit: true } : next(specifier, context)),
      load: (url, context, next) => (url === ELECTRON_URL
        ? { format: "module", shortCircuit: true, source: "export const { app, BrowserWindow, WebContentsView, Menu, clipboard, dialog, session, shell } = globalThis.__wingmanBrowserStandIn;" }
        : next(url, context)),
    });
  }
  const { createBrowserManager } = canStandIn ? await import("../../src/desktop/browser-view.js") : {};
  installed = {
    createBrowserManager, StandInWindow, created, menus, sessionEvents, cleared,
    skip: !canStandIn && "needs module.registerHooks",
    // The newest stand-in page at an address.
    contentsOf: (url) => created.findLast((each) => each.getURL() === url),
    settle: () => new Promise((resolve) => setImmediate(resolve)),
    // Long enough for the manager's coalesced publish (80 ms).
    published: () => new Promise((resolve) => setTimeout(resolve, 120)),
  };
  return installed;
}
