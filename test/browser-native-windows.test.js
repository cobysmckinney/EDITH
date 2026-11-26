// EDITH's browser opens no window for a page, and keeps what it writes and
// holds to itself: what a page asked for and did not get, screenshots, the
// profile. The tabs themselves are checked in Electron (test/desktop-smoke.js).
import test from "node:test";
import assert from "node:assert/strict";
import { pageRequestNotes, PAGE_REQUEST_KINDS } from "../src/browser/page-requests.js";
import { pageDialogScript, frameWindowScript, parseDialogRequest, DIALOG_PATH, PRINT_REQUEST } from "../src/browser/page-dialogs.js";
import { createPageDriver } from "../src/desktop/browser-driver.js";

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
  const window = { print: () => "native", open: () => null };
  for (const name of PICKERS) window[name] = () => "native";
  return { window, requests, run: (script) => new Function("window", "XMLHttpRequest", script)(window, Request) };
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

test("what a page asked for and did not get is told once each, in words", () => {
  assert.deepEqual(pageRequestNotes([]), []);
  const [limit] = pageRequestNotes(new Set(["tab_limit"]), { maxTabs: 12 });
  assert.match(limit, /already has 12 tabs open, the most allowed, so none was opened/);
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
  // A listener that throws does not break the page's connection.
  const broken = standInTab();
  createPageDriver(broken.webContents, { onPageRequest: () => { throw new Error("no"); } });
  assert.doesNotThrow(() => broken.emit("Page.fileChooserOpened", { mode: "selectSingle", backendNodeId: 1 }));
});
