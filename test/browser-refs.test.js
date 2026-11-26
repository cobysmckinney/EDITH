// EDITH's browser, the part that reads and acts on pages: the page agent
// (src/browser/page-agent.js) against a stand-in DOM, and the page driver
// (src/desktop/browser-driver.js) against a stand-in tab whose DevTools
// connection runs the real page agent.
import test from "node:test";
import assert from "node:assert/strict";

const { pageAgent } = await import("../src/browser/page-agent.js");
const { createPageDriver } = await import("../src/desktop/browser-driver.js");
const { validateBrowserCall, isWebUrl, MAX_URL_CHARS } = await import("../src/browser/operations.js");

// --- A stand-in page ---------------------------------------------------------

// One simple selector: tag, [attribute], tag[attribute] or [attribute=value].
function matchesSimple(node, selector) {
  const [, tag, name, value] = /^([a-z]+)?(?:\[([a-z-]+)(?:=['"]?([^'"\]]*)['"]?)?\])?$/.exec(selector.trim()) ?? [];
  if (tag === undefined && name === undefined) return false;
  if (tag && node.tagName !== tag.toUpperCase()) return false;
  if (name && !node.hasAttribute(name)) return false;
  return value === undefined || node.getAttribute(name) === value;
}
const matches = (node, selector) => selector.split(",").some((part) => matchesSimple(node, part));
const elementsBelow = (node) => node.childNodes.filter((child) => child.nodeType === 1).flatMap((child) => [child, ...elementsBelow(child)]);

// A document with just enough DOM for the page agent. Every element has a
// box; `rect` places it ({ left, top, width, height }) and the element at a
// point is the innermost one whose box holds it.
function standInDocument(build, { url = "https://example.test/", title = "Stand-in" } = {}) {
  const view = {};
  const page = { document: null, location: { href: url }, innerWidth: 1000, innerHeight: 600, window: view, getComputedStyle: (node) => node.style, agentState: undefined };
  const box = ({ left, top, width, height }) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const text = (value, rect) => ({ nodeType: 3, nodeValue: value, textContent: value, rect });
  const element = (tag, attributes = {}, ...children) => {
    const { style = {}, rect = { left: 0, top: 0, width: 100, height: 20 }, ...rest } = attributes;
    const node = {
      nodeType: 1, tagName: tag.toUpperCase(), style: { display: "block", visibility: "visible", cursor: "auto", ...style }, parentElement: null, parentNode: null,
      shadowRoot: null, hidden: false, inert: false, isConnected: true, tabIndex: "tabindex" in rest ? Number(rest.tabindex) : -1,
      type: rest.type ?? (tag === "input" ? "text" : ""), value: rest.value ?? "", rect,
      scrollTop: 0, scrollLeft: 0, scrollHeight: 20, clientHeight: 20, scrollWidth: 100, clientWidth: 100,
      childNodes: children.map((child) => (typeof child === "string" ? text(child) : child)),
      getAttribute: (name) => (name in rest ? String(rest[name]) : null), hasAttribute: (name) => name in rest,
      querySelector(selector) { return elementsBelow(this).find((item) => matches(item, selector)) ?? null; },
      querySelectorAll(selector) { return elementsBelow(this).filter((item) => matches(item, selector)); },
      closest(selector) { for (let current = this; current; current = current.parentElement) if (matches(current, selector)) return current; return null; },
      contains(other) { for (let current = other; current; current = current.parentNode) if (current === this) return true; return false; },
      getRootNode: () => ({ getElementById: () => null }),
      get textContent() { return this.childNodes.map((child) => child.textContent).join(""); },
      checkVisibility() {
        if (this.style.display === "contents" || this.style.visibility === "hidden") return false;
        for (let current = this; current; current = current.parentElement) if (current.style.display === "none") return false;
        return true;
      },
      assignedNodes: () => [],
      getClientRects() { return [box(this.rect)]; }, getBoundingClientRect() { return box(this.rect); },
      scrollIntoView() {}, focus() { page.document.activeElement = this; },
      scrollBy({ top = 0 }) { this.scrollTop = Math.max(0, Math.min(this.scrollTop + top, this.scrollHeight - this.clientHeight)); },
    };
    for (const child of node.childNodes) { child.parentNode = node; if (child.nodeType === 1) child.parentElement = node; }
    return node;
  };
  const body = build(element, text);
  const holds = (rect, x, y) => x >= rect.left && x < rect.left + rect.width && y >= rect.top && y < rect.top + rect.height;
  page.document = {
    body, title, activeElement: null, defaultView: view, documentElement: body, scrollingElement: body,
    elementFromPoint: (x, y) => [body, ...elementsBelow(body)].filter((node) => holds(node.rect, x, y)).at(-1) ?? null,
    // A range over one text node: its boxes are the text's.
    createRange: () => ({ node: null, selectNodeContents(node) { this.node = node; }, getClientRects() { return this.node.rect ? [box(this.node.rect)] : []; } }),
  };
  for (const node of [body, ...elementsBelow(body)]) node.ownerDocument = page.document;
  return page;
}

// Runs page code with the stand-in page as its globals and the document's
// own isolated world: the agent's state lives and dies with the document.
function inPage(page, run) {
  const names = ["document", "location", "innerWidth", "innerHeight", "window", "getComputedStyle", "__edithPageAgent"];
  const saved = Object.fromEntries(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names.slice(0, -1)) Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
  delete globalThis.__edithPageAgent;
  if (page.agentState) globalThis.__edithPageAgent = page.agentState;
  try { return run(); }
  finally {
    page.agentState = globalThis.__edithPageAgent;
    for (const name of names) { if (saved[name]) Object.defineProperty(globalThis, name, saved[name]); else delete globalThis[name]; }
  }
}

const agent = (page, method, args = {}) => inPage(page, () => pageAgent({ ...args, method }));
const outline = (build) => agent(standInDocument(build), "snapshot").content.split("\n");

// --- A stand-in tab ----------------------------------------------------------

// A tab's webContents for the page driver. Runtime.evaluate runs the
// expression in the tab's current document; an isolated world belongs to the
// document it was made in. onInput(method, params) sees each input event.
function standInTab(firstPage) {
  const listeners = [];
  const worlds = new Map();
  const tab = { page: firstPage, destroyed: false, loading: false, sent: [], onInput: () => {} };
  const alive = () => { if (tab.destroyed) throw new TypeError("Object has been destroyed"); };
  // A new document in the tab. announce: false leaves the driver to find out
  // from the failing call, as when the event is still on its way.
  tab.load = (page, { announce = true } = {}) => {
    tab.page = page;
    if (announce) for (const listener of listeners) listener({}, "Page.frameNavigated", { frame: { id: "main" } });
  };
  const debug = {
    on: (name, listener) => { if (name === "message") listeners.push(listener); },
    isAttached: () => true, attach() {}, detach() {},
    async sendCommand(method, params = {}) {
      alive();
      tab.sent.push(method);
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "main" } } };
      if (method === "Page.createIsolatedWorld") { worlds.set(worlds.size + 1, tab.page); return { executionContextId: worlds.size }; }
      if (method.startsWith("Input.")) { await tab.onInput(method, params); alive(); return {}; }
      if (method !== "Runtime.evaluate" || params.contextId === undefined) return {};
      if (worlds.get(params.contextId) !== tab.page) throw new Error("Cannot find context with specified id");
      try { return { result: { value: structuredClone(inPage(tab.page, () => new Function(`return ${params.expression}`)())) } }; }
      catch (error) { return { exceptionDetails: { exception: { description: `Error: ${error.message}\n    at <anonymous>` } } }; }
    },
  };
  tab.webContents = {
    debugger: debug, isDestroyed: () => tab.destroyed,
    isLoadingMainFrame: () => { alive(); return tab.loading; },
    getURL: () => { alive(); return tab.page.location.href; },
    getTitle: () => { alive(); return tab.page.document.title; },
    capturePage: async () => { alive(); return { isEmpty: () => true }; },
  };
  tab.driver = createPageDriver(tab.webContents);
  return tab;
}

const refsIn = (content) => [...content.matchAll(/\[(e\d+)\]/g)].map((match) => match[1]);

// --- Refs across documents (#96) ---------------------------------------------

const accountPage = (label) => standInDocument((el) => el("body", {}, el("h1", {}, "Account"), el("button", {}, label)), { url: "https://example.test/account" });

test("a ref from an earlier document never names a control of a later one", async () => {
  const tab = standInTab(accountPage("Cancel"));
  const first = await tab.driver.run("snapshot", {});
  assert.equal(first.content, 'heading "Account"\n[e1] button "Cancel"');

  // The page reloads itself: same address, another document.
  tab.load(accountPage("Delete account"));
  const second = await tab.driver.run("snapshot", { query: "button" });
  assert.equal(second.content, '[e2] button "Delete account"', "the new document's refs start after the old one's");
  await assert.rejects(tab.driver.run("click", { ref: "e1" }), /Ref e1 is not on this page any more.*Take a new snapshot/);
  assert.equal(tab.sent.includes("Input.dispatchMouseEvent"), false, "nothing was clicked");
  assert.equal(await tab.driver.describeRef("e1"), null, "an approval prompt cannot name the old control either");
  assert.match(await tab.driver.describeRef("e2"), /button "Delete account"/);

  // The same when the driver learns of the new document from the failing call.
  tab.load(accountPage("Close account"), { announce: false });
  const third = await tab.driver.run("snapshot", {});
  assert.deepEqual(refsIn(third.content), ["e3"]);
  await assert.rejects(tab.driver.run("type", { ref: "e2", text: "x" }), /Ref e2 is not on this page any more/);
});

test("refs keep their control within one document, and an upload cannot restart the numbering", async () => {
  const page = standInDocument((el) => el("body", {}, el("a", { href: "/a" }, "First"), el("input", { type: "file" })));
  const tab = standInTab(page);
  assert.deepEqual(refsIn((await tab.driver.run("snapshot", {})).content), ["e1", "e2"]);
  assert.deepEqual(refsIn((await tab.driver.run("snapshot", {})).content), ["e1", "e2"], "the same controls keep their refs");
  // A new document whose first call asks for an element handle (upload).
  tab.load(standInDocument((el) => el("body", {}, el("button", {}, "Pay now"))));
  await assert.rejects(tab.driver.run("upload", { ref: "e2", files: ["C:/x.pdf"] }), /Ref e2 is not on this page any more/);
  assert.deepEqual(refsIn((await tab.driver.run("snapshot", {})).content), ["e3"]);
});

test("the page agent numbers a new document's refs from the number it is given", () => {
  const page = accountPage("Cancel");
  assert.deepEqual(agent(page, "snapshot", { firstRef: 41, reportRefs: true }).nextRef, 42);
  assert.equal(agent(page, "snapshot", { firstRef: 90 }).content, 'heading "Account"\n[e41] button "Cancel"', "only a new document takes the number");
  assert.equal(agent(accountPage("Cancel"), "snapshot").content, 'heading "Account"\n[e1] button "Cancel"');
  assert.deepEqual(validateBrowserCall({ operation: "click", tab: "t1", ref: "e123456789" }).args, { tab: "t1", ref: "e123456789" });
  assert.throws(() => validateBrowserCall({ operation: "click", tab: "t1", ref: "e1234567890" }), /invalid ref/);
});
