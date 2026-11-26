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
    body, title, activeElement: null, defaultView: view, documentElement: body, scrollingElement: body, readyState: "complete",
    getElementsByTagName: () => [body, ...elementsBelow(body)],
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
  const listeners = [], detachListeners = [];
  const worlds = new Map();
  const tab = { page: firstPage, destroyed: false, loading: false, sent: [], onInput: () => {} };
  const alive = () => { if (tab.destroyed) throw new TypeError("Object has been destroyed"); };
  // A new document in the tab. announce: false leaves the driver to find out
  // from the failing call, as when the event is still on its way.
  tab.load = (page, { announce = true } = {}) => {
    tab.page = page;
    if (announce) for (const listener of listeners) listener({}, "Page.frameNavigated", { frame: { id: "main" } });
  };
  // The DevTools connection ends, for the reason Electron gives.
  tab.detach = (reason) => { for (const listener of detachListeners) listener({}, reason); };
  const debug = {
    on: (name, listener) => { (name === "message" ? listeners : detachListeners).push(listener); },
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

// --- Controls inside controls (#97) ------------------------------------------

test("a control inside another control has its own ref", () => {
  // The standard ARIA tree: items nested in items.
  assert.deepEqual(outline((el) => el("body", {}, el("ul", { role: "tree" },
    el("li", { role: "treeitem", "aria-expanded": "true" }, el("span", {}, "src"), el("ul", { role: "group" },
      el("li", { role: "treeitem" }, "main.js"), el("li", { role: "treeitem" }, "secrets.env")))))),
  ['[e1] treeitem "src" expanded', '[e2] treeitem "main.js"', '[e3] treeitem "secrets.env"']);
  // A combobox wrapper: the field to type into is the input inside it.
  assert.deepEqual(outline((el) => el("body", {}, el("div", { role: "combobox" }, el("input", { placeholder: "Search people" })))),
    ['[e1] combobox', '[e2] textbox "Search people" value=""']);
  // A clickable table row keeps its checkbox and its link.
  assert.deepEqual(outline((el) => el("body", {}, el("table", {}, el("tr", { onclick: "open(7)" },
    el("td", {}, el("input", { type: "checkbox", "aria-label": "Select invoice 7" })), el("td", {}, "Invoice 7"), el("td", {}, "Paid"), el("td", {}, el("a", { href: "/delete/7" }, "Delete")))))),
  ['[e1] clickable "Invoice 7 Paid"', '[e2] checkbox "Select invoice 7" unchecked', '[e3] link "Delete"']);
  // A control whose only text is a control inside it keeps that text as its name.
  assert.deepEqual(outline((el) => el("body", {}, el("a", { href: "/buy" }, el("button", {}, "Buy")))), ['[e1] link "Buy"', '[e2] button "Buy"']);
  // What is hidden inside a control stays out.
  assert.deepEqual(outline((el) => el("body", {}, el("div", { role: "button" }, "Menu", el("a", { href: "/x", style: { display: "none" } }, "Hidden")))), ['[e1] button "Menu"']);
});

test("a click handler on the body does not turn the page into one control", () => {
  assert.deepEqual(outline((el) => el("body", { onclick: "track()" }, el("h1", {}, "Orders"), el("p", {}, "Three open orders."), el("a", { href: "/orders/1" }, "Order 1"))),
    ['heading "Orders"', 'text "Three open orders."', '[e1] link "Order 1"']);
});

test("a click on a control with controls inside lands on the control's own text", () => {
  // The folder row is 200 x 60; its child item fills the middle of it.
  const page = standInDocument((el, text) => el("body", { rect: { left: 0, top: 0, width: 1000, height: 600 } },
    el("li", { role: "treeitem", rect: { left: 0, top: 0, width: 200, height: 60 } },
      el("span", { rect: { left: 0, top: 0, width: 200, height: 20 } }, text("src", { left: 20, top: 0, width: 30, height: 20 })),
      el("ul", { role: "group", rect: { left: 0, top: 20, width: 200, height: 40 } },
        el("li", { role: "treeitem", rect: { left: 0, top: 20, width: 200, height: 40 } }, "main.js")))));
  assert.deepEqual(refsIn(agent(page, "snapshot").content), ["e1", "e2"]);
  const folder = agent(page, "locate", { ref: "e1" });
  assert.deepEqual([folder.x, folder.y, folder.target], [35, 10, '[e1] treeitem "src"'], "not the middle of the box, where the child item is");
  const file = agent(page, "locate", { ref: "e2" });
  assert.deepEqual([file.x, file.y, file.target], [100, 40, '[e2] treeitem "main.js"']);
});

// --- Every result says where the page is (#159) ------------------------------

test("scroll says where the page is, like every other operation", async () => {
  const page = standInDocument((el) => el("body", {}, el("p", {}, "Long page")), { url: "https://example.test/list", title: "List" });
  page.document.body.scrollHeight = 2_000; page.document.body.clientHeight = 600;
  const tab = standInTab(page);
  const moved = await tab.driver.run("scroll", { delta_y: 400 });
  assert.deepEqual([moved.ok, moved.url, moved.title, moved.moved.y, moved.position.y, moved.at_top], [true, "https://example.test/list", "List", 400, 400, false]);
  const stuck = await tab.driver.run("scroll", { delta_y: -5_000 }).then(() => tab.driver.run("scroll", { delta_y: -100 }));
  assert.deepEqual([stuck.url, stuck.moved.y, stuck.at_top], ["https://example.test/list", 0, true]);
  assert.match(stuck.note, /Nothing scrolled/);
});

// --- A tab that closes under an action (#100) --------------------------------

const consentPage = () => standInDocument((el) => el("body", {}, el("button", {}, "Allow")), { url: "https://login.example/consent", title: "Allow access?" });

test("an action that closes its own tab is reported as done, with the tab closed", async () => {
  // A consent popup closes itself on the click that finishes it.
  const tab = standInTab(consentPage());
  await tab.driver.run("snapshot", {});
  tab.onInput = (_method, params) => { if (params.type === "mouseReleased") setTimeout(() => { tab.destroyed = true; }, 20); };
  const clicked = await tab.driver.run("click", { ref: "e1" });
  assert.deepEqual([clicked.ok, clicked.clicked, clicked.tab_closed, clicked.error], [true, '[e1] button "Allow"', true, undefined]);
  assert.match(clicked.note, /action was sent, and the tab then closed/);
  assert.equal("url" in clicked, false, "there is no page left to name");

  // A key press that submits and closes. The connection reports the page
  // gone ("target closed") a moment before the tab says it is destroyed.
  const keyed = standInTab(consentPage());
  keyed.onInput = () => { setTimeout(() => keyed.detach("target closed"), 20); };
  const key = await keyed.driver.run("press", { key: "Enter" });
  assert.deepEqual([key.ok, key.pressed, key.tab_closed], [true, "Enter", true]);
});

test("a tab that closes before or while its input is sent is an error that says which", async () => {
  // While: the press was sent, its release could not be.
  const abrupt = standInTab(consentPage());
  await abrupt.driver.run("snapshot", {});
  abrupt.onInput = (_method, params) => { if (params.type === "mousePressed") abrupt.destroyed = true; };
  const pressed = await abrupt.driver.run("click", { ref: "e1" });
  assert.deepEqual([pressed.ok, pressed.tab_closed, pressed.not_executed], [undefined, true, undefined]);
  assert.match(pressed.error, /closed while the action was being sent.*not known whether the page received it/);

  // Before: nothing was sent, whatever the operation.
  const tab = standInTab(consentPage());
  await tab.driver.run("snapshot", {});
  tab.destroyed = true;
  for (const [name, args] of [["snapshot", {}], ["click", { ref: "e1" }], ["type", { ref: "e1", text: "x" }], ["scroll", { delta_y: 100 }], ["wait_for", { text: "Done" }]]) {
    const result = await tab.driver.run(name, args);
    assert.deepEqual([result.ok, result.tab_closed, result.not_executed], [undefined, true, true], name);
    assert.match(result.error, /closed before anything was sent/, name);
    assert.doesNotMatch(result.error, /destroyed/, name);
  }
  assert.equal(tab.sent.some((method) => method.startsWith("Input.")), false);
  // Another connection ending (DevTools detached by hand) is not a closed tab.
  const detached = standInTab(consentPage());
  detached.detach("canceled_by_user");
  assert.equal((await detached.driver.run("snapshot", {})).content, '[e1] button "Allow"');
  // Cancelling is still cancelling, not a closed tab.
  const controller = new AbortController();
  const live = standInTab(consentPage());
  const pending = live.driver.run("wait_for", { text: "Never", timeout_ms: 5_000 }, controller.signal);
  controller.abort(new Error("Cancelled."));
  await assert.rejects(pending, /Cancelled/);
});

// --- Long web addresses (#95) ------------------------------------------------

test("a long web address is still a web address; only what is typed or passed in is capped", () => {
  const long = `https://login.example.com/saml2/idp/SSO?SAMLRequest=${"A".repeat(6_000)}`;
  // The navigation guard: a page's own navigation or redirect to it goes ahead.
  assert.equal(isWebUrl(long), true);
  for (const bad of [`file:///C:/${"a".repeat(6_000)}`, `javascript:${"a".repeat(6_000)}`, `ms-word:ofe|u|https://x/${"a".repeat(6_000)}`]) assert.equal(isWebUrl(bad), false, bad.slice(0, 20));
  // The tool's own arguments stay bounded.
  assert.equal(MAX_URL_CHARS, 4_096);
  const fits = `https://example.com/?q=${"a".repeat(MAX_URL_CHARS - 23)}`;
  assert.equal(fits.length, MAX_URL_CHARS);
  assert.equal(validateBrowserCall({ operation: "open", url: fits }).args.url, fits);
  assert.throws(() => validateBrowserCall({ operation: "open", url: `${fits}a` }), /invalid url/);
  assert.throws(() => validateBrowserCall({ operation: "navigate", tab: "t1", url: long }), /invalid url/);
});
