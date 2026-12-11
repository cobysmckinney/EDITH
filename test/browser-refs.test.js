// Wingman's browser, the part that reads and acts on pages: the page agent
// (src/browser/page-agent.js) against a stand-in DOM, and the page driver
// (src/desktop/browser-driver.js) against a stand-in tab whose DevTools
// connection runs the real page agent.
import test from "node:test";
import assert from "node:assert/strict";

const { pageAgent } = await import("../src/browser/page-agent.js");
const { createPageDriver } = await import("../src/desktop/browser-driver.js");
const { validateBrowserCall, isWebUrl, MAX_URL_CHARS } = await import("../src/browser/operations.js");
const { pageOutline } = await import("../src/browser/outline.js");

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
// point is the innermost one whose box holds it. `shadow` gives an element an
// open shadow root with those children; `focusable: false` makes focus() do
// nothing, as on an element that cannot be focused.
function standInDocument(build, { url = "https://example.test/", title = "Stand-in" } = {}) {
  const view = {};
  const page = { document: null, location: { href: url }, innerWidth: 1000, innerHeight: 600, window: view, getComputedStyle: (node) => node.style, agentState: undefined };
  const box = ({ left, top, width, height }) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const text = (value, rect) => ({ nodeType: 3, nodeValue: value, textContent: value, rect });
  const element = (tag, attributes = {}, ...children) => {
    const { style = {}, rect = { left: 0, top: 0, width: 100, height: 20 }, shadow = null, focusable = true, ...rest } = attributes;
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
      getRootNode() { return this.root; },
      get textContent() { return this.childNodes.map((child) => child.textContent).join(""); },
      checkVisibility() {
        if (this.style.display === "contents" || this.style.visibility === "hidden") return false;
        for (let current = this; current; current = current.parentElement) if (current.style.display === "none") return false;
        return true;
      },
      assignedNodes: () => [],
      getClientRects() { return [box(this.rect)]; }, getBoundingClientRect() { return box(this.rect); },
      scrollIntoView() {}, focus() { if (focusable) moveFocus(this); },
      scrollBy({ top = 0 }) { this.scrollTop = Math.max(0, Math.min(this.scrollTop + top, this.scrollHeight - this.clientHeight)); },
    };
    for (const child of node.childNodes) { child.parentNode = node; if (child.nodeType === 1) child.parentElement = node; }
    if (shadow) node.shadowRoot = shadowRoot(node, shadow);
    return node;
  };
  const roots = [];
  // An open shadow root: a tree of its own, which the host's does not contain.
  const shadowRoot = (host, children) => {
    const root = { host, childNodes: children, activeElement: null, getElementById: () => null,
      elementFromPoint: (x, y) => children.flatMap((child) => [child, ...elementsBelow(child)]).filter((node) => holds(node.rect, x, y)).at(-1) ?? null };
    for (const child of children) child.parentNode = root;
    roots.push(root);
    return root;
  };
  // Focus as the DOM reports it: each tree names its own focused element,
  // and from outside a shadow tree that is the tree's host, never the field.
  const moveFocus = (target) => {
    for (const root of roots) root.activeElement = null;
    for (let node = target; node; node = node.root.host) node.root.activeElement = node;
  };
  const adopt = (node, root) => {
    node.ownerDocument = page.document; node.root = root;
    for (const child of node.childNodes) if (child.nodeType === 1) adopt(child, root);
    for (const child of node.shadowRoot?.childNodes ?? []) adopt(child, node.shadowRoot);
  };
  const body = build(element, text);
  const holds = (rect, x, y) => x >= rect.left && x < rect.left + rect.width && y >= rect.top && y < rect.top + rect.height;
  page.document = {
    body, title, activeElement: null, defaultView: view, documentElement: body, scrollingElement: body, readyState: "complete",
    getElementById: () => null,
    getElementsByTagName: () => [body, ...elementsBelow(body)],
    elementFromPoint: (x, y) => [body, ...elementsBelow(body)].filter((node) => holds(node.rect, x, y)).at(-1) ?? null,
    // A range over one text node: its boxes are the text's.
    createRange: () => ({ node: null, selectNodeContents(node) { this.node = node; }, getClientRects() { return this.node.rect ? [box(this.node.rect)] : []; } }),
  };
  roots.push(page.document);
  adopt(body, page.document);
  return page;
}

// Runs page code with the stand-in page as its globals and the document's
// own isolated world: the agent's state lives and dies with the document.
function inPage(page, run) {
  // The world's own globals: the agent's state and the installed agent.
  const worldNames = ["__edithPageAgent", "__edithPageAgentCall"];
  const pageNames = ["document", "location", "innerWidth", "innerHeight", "window", "getComputedStyle"];
  const names = [...pageNames, ...worldNames];
  const saved = Object.fromEntries(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of pageNames) Object.defineProperty(globalThis, name, { value: page[name], configurable: true, writable: true });
  page.world ??= {};
  for (const name of worldNames) { delete globalThis[name]; if (page.world[name]) globalThis[name] = page.world[name]; }
  try { return run(); }
  finally {
    for (const name of worldNames) page.world[name] = globalThis[name];
    for (const name of names) { if (saved[name]) Object.defineProperty(globalThis, name, saved[name]); else delete globalThis[name]; }
  }
}

const agent = (page, method, args = {}) => inPage(page, () => pageAgent({ ...args, method }));
// A snapshot's first page, as the driver makes it from the page agent's outline.
const snapshotOf = (page, args = {}) => pageOutline(agent(page, "outline", args));
const outline = (build) => snapshotOf(standInDocument(build)).content.split("\n");

// --- A stand-in tab ----------------------------------------------------------

// A tab's webContents for the page driver. Runtime.evaluate runs the
// expression in the tab's current document; an isolated world belongs to the
// document it was made in. onInput(method, params) sees each input event.
function standInTab(firstPage) {
  const listeners = [], detachListeners = [];
  const worlds = new Map();
  const tab = { page: firstPage, destroyed: false, loading: false, sent: [], expressions: [], onInput: () => {} };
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
      if (method.startsWith("Input.") || method === "DOM.setFileInputFiles") { await tab.onInput(method, params); alive(); return {}; }
      if (method !== "Runtime.evaluate" || params.contextId === undefined) return {};
      if (worlds.get(params.contextId) !== tab.page) throw new Error("Cannot find context with specified id");
      tab.expressions.push(params.expression);
      try {
        const value = inPage(tab.page, () => new Function(`return ${params.expression}`)());
        // A handle (upload's file field): the element stays in the page.
        return params.returnByValue === false ? { result: { objectId: "element-1" } } : { result: { value: structuredClone(value) } };
      }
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
  assert.deepEqual(agent(page, "outline", { firstRef: 41, reportRefs: true }).nextRef, 42);
  assert.equal(snapshotOf(page, { firstRef: 90 }).content, 'heading "Account"\n[e41] button "Cancel"', "only a new document takes the number");
  assert.equal(snapshotOf(accountPage("Cancel")).content, 'heading "Account"\n[e1] button "Cancel"');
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
  assert.deepEqual(refsIn(snapshotOf(page).content), ["e1", "e2"]);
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
  assert.equal(pressed.outcome_unknown, true, "held as unknown in the task record (#482)");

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

// --- A whole form in one call (#235) -----------------------------------------

const { fillApprovalText } = await import("../src/browser/fill-form.js");
const at = (top) => ({ left: 0, top, width: 200, height: 20 });

// A form with a text field, a password, a native dropdown, a checkbox and
// Save, each with a box of its own so a click lands on it. The stand-in tab
// takes typed text into the focused field and a click on a checkbox or Save.
function formTab() {
  const page = standInDocument((el) => {
    const field = (attributes) => Object.assign(el("input", attributes), { select() { this.selectedAll = true; }, setSelectionRange() { this.selectedAll = false; } });
    const option = (value, label, top) => Object.assign(el("option", { value, rect: at(top) }, label), { selected: false, disabled: false });
    const country = el("select", { "aria-label": "Country", rect: at(60) }, option("", "Choose", 60), option("ca", "Canada", 60), option("fr", "France", 60));
    Object.assign(country, { options: country.childNodes, multiple: false, disabled: false, events: [], dispatchEvent(event) { this.events.push(event.type); } });
    Object.defineProperty(country, "selectedOptions", { get() { return this.options.filter((item) => item.selected); } });
    country.options[0].selected = true;
    return el("body", { rect: { left: 0, top: 0, width: 1000, height: 600 } },
      field({ "aria-label": "Full name", value: "Old name", rect: at(0) }),
      field({ "aria-label": "Password", type: "password", rect: at(30) }),
      country,
      Object.assign(field({ "aria-label": "Subscribe", type: "checkbox", rect: at(90) }), { checked: false }),
      el("button", { rect: at(120) }, "Save"));
  }, { url: "https://example.test/profile", title: "Profile" });
  const tab = standInTab(page);
  tab.saved = 0;
  tab.onInput = (method, params) => {
    const document = tab.page.document;
    if (method === "Input.insertText") {
      const focused = document.activeElement;
      focused.value = focused.selectedAll ? params.text : focused.value + params.text;
      focused.selectedAll = false;
    }
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
      const hit = document.elementFromPoint(params.x, params.y);
      if (hit?.type === "checkbox") hit.checked = !hit.checked;
      if (hit?.tagName === "BUTTON") tab.saved++;
    }
  };
  return tab;
}

async function formRefs(tab) {
  const { content } = await tab.driver.run("snapshot", {});
  const ref = (pattern) => new RegExp(`\\[(e\\d+)\\] ${pattern}`).exec(content)?.[1];
  return { name: ref('textbox "Full name"'), password: ref('textbox "Password"'), country: ref('combobox "Country"'), subscribe: ref('checkbox "Subscribe"'), save: ref('button "Save"') };
}

const inputsSent = (tab) => tab.sent.filter((method) => method.startsWith("Input."));
const elementByLabel = (tab, label) => tab.page.document.getElementsByTagName().find((node) => node.getAttribute("aria-label") === label);

test("a form is filled by one call, every field and value on one approval, a password never shown", async () => {
  const tab = formTab();
  const refs = await formRefs(tab);
  const fields = [{ ref: refs.name, text: "Ada Lovelace" }, { ref: refs.password, text: "hunter22" }, { ref: refs.country, options: ["Canada"] }, { ref: refs.subscribe, checked: true }];
  const args = { fields, submit_ref: refs.save };

  const approval = fillApprovalText(args, await tab.driver.describeFill(fields, refs.save));
  assert.match(approval, /^Fill in 4 fields:\n1\. Set \[e\d+\] textbox "Full name" value="Old name" to "Ada Lovelace"\n/);
  assert.match(approval, /2\. Set \[e\d+\] textbox "Password" value="" to 8 characters, not shown \(a password\)\n/);
  assert.match(approval, /3\. Choose "Canada" in \[e\d+\] combobox "Country"/);
  assert.match(approval, /4\. Check \[e\d+\] checkbox "Subscribe" unchecked\nThen click \[e\d+\] button "Save"$/);
  assert.equal(approval.includes("hunter22"), false);
  assert.equal(inputsSent(tab).length, 0, "describing the fill changes nothing");

  const result = await tab.driver.run("fill", args);
  assert.equal(result.ok, true);
  assert.deepEqual(result.filled, [
    { ref: refs.name, field_holds: "Ada Lovelace" },
    { ref: refs.password, field_holds: "8 hidden characters" },
    { ref: refs.country, selected: ["Canada"] },
    { ref: refs.subscribe, checked: true },
  ]);
  assert.match(result.submitted, /button "Save"/);
  assert.deepEqual([result.url, result.title], ["https://example.test/profile", "Profile"], "the result says where the page is");
  assert.equal(JSON.stringify(result).includes("hunter22"), false, "the password is never returned");
  assert.deepEqual([elementByLabel(tab, "Full name").value, elementByLabel(tab, "Password").value, elementByLabel(tab, "Subscribe").checked, tab.saved],
    ["Ada Lovelace", "hunter22", true, 1]);
  assert.deepEqual(elementByLabel(tab, "Country").events, ["input", "change"]);

  // Nothing is submitted without submit_ref; a checkbox already right is not clicked.
  const clicks = tab.sent.filter((method) => method === "Input.dispatchMouseEvent").length;
  const again = await tab.driver.run("fill", { fields: [{ ref: refs.subscribe, checked: true }] });
  assert.deepEqual(again.filled, [{ ref: refs.subscribe, checked: true, unchanged: true }]);
  assert.equal(tab.sent.filter((method) => method === "Input.dispatchMouseEvent").length, clicks);
  assert.equal(tab.saved, 1);
  assert.match(fillApprovalText({ fields: [{ ref: refs.subscribe, checked: true }] }, await tab.driver.describeFill([{ ref: refs.subscribe, checked: true }])),
    /1\. Leave \[e\d+\] checkbox "Subscribe" checked as it is\nNothing is submitted\.$/);
});

test("a bad ref or a missing option anywhere in a fill leaves every field untouched", async () => {
  for (const spoil of [
    (refs) => ({ ref: refs.country, options: ["Mars"] }),
    (refs) => ({ ref: refs.subscribe, text: "yes" }),
    (refs) => ({ ref: refs.country, checked: true }),
    () => ({ ref: "e999", text: "x" }),
  ]) {
    const tab = formTab();
    const refs = await formRefs(tab);
    const bad = spoil(refs);
    const fields = [{ ref: refs.name, text: "Ada" }, ...(bad.ref === refs.country ? [] : [{ ref: refs.country, options: ["France"] }]), bad];
    await assert.rejects(tab.driver.run("fill", { fields, submit_ref: refs.save }),
      new RegExp(`fill field ${fields.length} of ${fields.length} \\(${bad.ref}\\): .*No field was changed\\.`), JSON.stringify(bad));
    assert.deepEqual(inputsSent(tab), [], JSON.stringify(bad));
    assert.equal(elementByLabel(tab, "Full name").value, "Old name");
    assert.deepEqual(elementByLabel(tab, "Country").events, [], "the dropdown was not changed either");
    // The approval says so beforehand.
    assert.match(fillApprovalText({ fields }, await tab.driver.describeFill(fields)), /this will be refused and change nothing/);
  }
});

test("a fill that stops part-way says exactly which fields were entered", async () => {
  const tab = formTab();
  const refs = await formRefs(tab);
  // Entering the name makes the page take the password field away.
  const enter = tab.onInput;
  tab.onInput = (method, params) => { enter(method, params); if (method === "Input.insertText") elementByLabel(tab, "Password").isConnected = false; };
  const fields = [{ ref: refs.name, text: "Ada" }, { ref: refs.password, text: "hunter22" }, { ref: refs.subscribe, checked: true }];
  const result = await tab.driver.run("fill", { fields, submit_ref: refs.save });
  assert.equal(result.ok, undefined);
  assert.match(result.error, new RegExp(`^fill stopped at field 2 of 3 \\(${refs.password}\\): Ref ${refs.password} is not on this page any more.* Entered: field 1\\. Not entered: fields 2-3\\. The submit control was not clicked\\.`));
  assert.deepEqual(result.filled, [{ ref: refs.name, field_holds: "Ada" }]);
  assert.deepEqual(result.not_filled, [refs.password, refs.subscribe]);
  assert.equal(result.uncertain, undefined);
  assert.equal(result.url, "https://example.test/profile");
  assert.deepEqual([elementByLabel(tab, "Subscribe").checked, tab.saved], [false, 0]);
});

// --- The outline with an action's result (#238) ------------------------------

test("an action returns the page's outline when asked, and its result is unchanged otherwise", async () => {
  const tab = formTab();
  const refs = await formRefs(tab);
  const plain = await tab.driver.run("click", { ref: refs.subscribe });
  assert.equal("page" in plain, false);
  assert.match(plain.now, /checkbox "Subscribe" checked/);
  const outlined = await tab.driver.run("click", { ref: refs.subscribe, snapshot: true });
  assert.equal(outlined.ok, true);
  assert.match(outlined.page.content, /checkbox "Subscribe" unchecked/);
  assert.deepEqual([outlined.page.items, outlined.page.total_items], [5, 5]);
  const only = await tab.driver.run("type", { ref: refs.name, text: "!", snapshot: true, query: "Save" });
  assert.deepEqual(only.page, { items: 1, total_items: 1, content: `[${refs.save}] button "Save"` });
  assert.equal(only.field_holds, "Old name!");
});

// --- Link addresses, tables and regions (#239) --------------------------------

test("a snapshot gives link addresses only when asked", () => {
  const page = standInDocument((el) => el("body", {}, el("a", { href: "/orders/7?view=full" }, "Order 7"), el("a", { href: "javascript:void(0)" }, "Menu"),
    el("a", { href: "mailto:help@example.test" }, "Help")));
  assert.deepEqual(snapshotOf(page, { links: true }).content.split("\n"),
    ['[e1] link "Order 7" href="https://example.test/orders/7?view=full"', '[e2] link "Menu"', '[e3] link "Help"']);
  assert.deepEqual(snapshotOf(page).content.split("\n"), ['[e1] link "Order 7"', '[e2] link "Menu"', '[e3] link "Help"']);
});

// Invoices: a header row and `count` rows, row 5 with a long note, row 3
// with a password field in it, each row with a link.
function invoicePage(count) {
  return standInDocument((el) => el("body", {},
    el("h1", {}, "Billing"),
    el("main", {},
      el("p", {}, "Your invoices."),
      el("table", { "aria-label": "Invoices" },
        el("thead", {}, el("tr", {}, el("th", {}, "Number"), el("th", {}, "Note"), el("th", {}, "Open"))),
        el("tbody", {}, ...Array.from({ length: count }, (_, index) => el("tr", {},
          el("td", {}, `INV-${index + 1}`),
          el("td", {}, index === 2 ? el("input", { type: "password", value: "hunter22" }) : index === 4 ? "x".repeat(500) : "Paid"),
          el("td", {}, el("a", { href: `/invoices/${index + 1}` }, "View"))))))),
    el("footer", {}, el("p", {}, "Contact us"))), { url: "https://example.test/billing" });
}

test("a table is read as columns and rows, paged, without clipping, a password field hidden", async () => {
  const tab = standInTab(invoicePage(200));
  const { content } = await tab.driver.run("snapshot", {});
  const [, main] = /^\[(e\d+)\] main$/m.exec(content);
  const [, table] = /^\[(e\d+)\] table "Invoices" 200 rows x 3 columns$/m.exec(content);
  const first = await tab.driver.run("read", { ref: table, format: "table" });
  assert.deepEqual(first.columns, ["Number", "Note", "Open"]);
  assert.deepEqual(first.rows[0], ["INV-1", "Paid", "View"]);
  assert.equal(first.rows[2][1], "(hidden)");
  assert.equal(first.rows[4][1], "x".repeat(500), "a long cell is not cut at 300 characters");
  assert.equal(first.total_rows, 200);
  assert.equal(JSON.stringify(first).includes("hunter22"), false, "the password field's value never leaves the page");
  assert.match(first.table, /table "Invoices"/);
  // Paged by size: every row once, in order.
  const seen = [];
  for (let offset = 0, pages = 0; offset !== undefined; pages++) {
    const page = await tab.driver.run("read", { ref: table, format: "table", offset, max_chars: 2_000 });
    seen.push(...page.rows);
    assert.ok(pages < 40);
    offset = page.next_offset;
  }
  assert.deepEqual(seen.map((row) => row[0]), Array.from({ length: 200 }, (_, index) => `INV-${index + 1}`));
  // With links, each link's address is in its cell.
  const linked = await tab.driver.run("read", { ref: table, format: "table", links: true, max_chars: 300 });
  assert.equal(linked.rows[0][2], "View (https://example.test/invoices/1)");
  assert.equal(linked.next_offset, linked.rows.length);
  // read with the main region's ref returns only what is in it.
  const region = await tab.driver.run("read", { ref: main });
  assert.match(region.text, /^Your invoices\./);
  assert.equal(/Billing|Contact us/.test(region.text), false);
  await assert.rejects(tab.driver.run("read", { ref: main, format: "table" }), /is not a table/);
});

test("a whole table is saved as CSV when asked", async () => {
  const tab = standInTab(invoicePage(3));
  const saved = [];
  const driver = createPageDriver(tab.webContents, { saveTable: (csv) => { saved.push(csv); return "C:\\Users\\me\\.edith\\outputs\\table.csv"; } });
  const [, table] = /\[(e\d+)\] table/.exec((await driver.run("snapshot", {})).content);
  const result = await driver.run("read", { ref: table, format: "table", save: true });
  assert.equal(result.saved_csv, "C:\\Users\\me\\.edith\\outputs\\table.csv");
  assert.equal(saved[0], "Number,Note,Open\r\nINV-1,Paid,View\r\nINV-2,Paid,View\r\nINV-3,(hidden),View\r\n");
  await assert.rejects(tab.driver.run("read", { ref: table, format: "table", save: true }), /Saving a table is not available here/);
});

test("an ARIA grid is a table too, and its result says it holds the rows the page drew", async () => {
  const cell = (el, role, text) => el("div", { role }, text);
  const page = standInDocument((el) => el("body", {}, el("div", { role: "grid", "aria-label": "Tickets", "aria-rowcount": "1000" },
    el("div", { role: "row" }, cell(el, "columnheader", "Id"), cell(el, "columnheader", "Subject")),
    el("div", { role: "row" }, cell(el, "gridcell", "T-1"), cell(el, "gridcell", "Printer offline")),
    el("div", { role: "row" }, cell(el, "gridcell", "T-2"), cell(el, "gridcell", "VPN")))));
  const tab = standInTab(page);
  const { content } = await tab.driver.run("snapshot", {});
  const [, grid] = /^\[(e\d+)\] table "Tickets" 2 rows shown of 999 x 2 columns$/m.exec(content);
  const result = await tab.driver.run("read", { ref: grid, format: "table" });
  assert.deepEqual([result.columns, result.rows], [["Id", "Subject"], [["T-1", "Printer offline"], ["T-2", "VPN"]]]);
  assert.match(result.note, /rows the page has drawn/);
});

test("a table that only lays out the page gets no line of its own", () => {
  const lines = outline((el) => el("body", {}, el("table", {}, el("tr", {}, el("td", {}, "Logo"), el("td", {}, el("table", {}, el("tr", {}, el("td", {}, "Menu"))))))));
  assert.equal(lines.some((line) => line.includes("table")), false, lines.join("\n"));
});

// --- Fields that hold a secret without type=password (#468) -------------------

const { typedText } = await import("../src/browser/fill-form.js");

test("a field marked or masked as a password, or one that was, never gives its value", async () => {
  const page = standInDocument((el) => el("body", {},
    el("input", { "aria-label": "Code", autocomplete: "current-password", value: "s3cret-a", rect: at(0) }),
    el("input", { "aria-label": "PIN", value: "s3cret-b", style: { webkitTextSecurity: "disc" }, rect: at(30) }),
    el("input", { "aria-label": "Shown", type: "password", value: "s3cret-c", rect: at(60) }),
    el("input", { "aria-label": "Note", value: "plain", rect: at(90) })));
  const tab = standInTab(page);
  const first = await tab.driver.run("snapshot", {});
  // The page's "show password" button turns the field into a text field.
  elementByLabel(tab, "Shown").type = "text";
  const again = await tab.driver.run("snapshot", {});
  for (const result of [first, again]) {
    assert.equal(/s3cret/.test(JSON.stringify(result)), false, result.content);
    assert.match(result.content, /textbox "Note" value="plain"/);
  }
  assert.match(again.content, /textbox "Shown" value="\(hidden\)"/);
  const ref = (label) => new RegExp(`\\[(e\\d+)\\] textbox "${label}"`).exec(again.content)[1];
  tab.onInput = (method, params) => { if (method === "Input.insertText") tab.page.document.activeElement.value += params.text; };
  for (const label of ["Code", "PIN", "Shown"]) {
    const typed = await tab.driver.run("type", { ref: ref(label), text: "x" });
    assert.equal(typed.field_holds, "9 hidden characters", label);
    assert.equal((await tab.driver.run("read", { ref: ref(label) })).text, "", label);
    // type's approval prompt asks the page, as fill's does.
    const seen = (await tab.driver.describeFill([{ ref: ref(label), text: "1234" }])).fields[0];
    assert.equal(typedText("1234", seen), "4 characters, not shown (a password)", label);
  }
  const plain = (await tab.driver.describeFill([{ ref: ref("Note"), text: "hello" }])).fields[0];
  assert.equal(typedText("hello", plain), '"hello"');
  assert.equal(typedText("hello", null), "5 characters, not shown (the field cannot be checked)");
});

// --- Uploads and actions whose effect is not known (#483, #482) ----------------

test("an upload whose field the page replaces once it has its files is reported attached, not refused", async () => {
  const page = standInDocument((el) => el("body", {}, el("input", { type: "file", "aria-label": "Receipt" })));
  const tab = standInTab(page);
  const [, ref] = /\[(e\d+)\] file input/.exec((await tab.driver.run("snapshot", {})).content);
  const given = [];
  tab.onInput = (method, params) => { if (method === "DOM.setFileInputFiles") { given.push(params.files); elementByLabel(tab, "Receipt").isConnected = false; } };
  const result = await tab.driver.run("upload", { ref, files: ["C:/receipt.pdf"] });
  assert.deepEqual([result.ok, result.not_executed, result.attached_count], [true, undefined, 1]);
  assert.match(result.note, /given to the field.*do not attach them again/);
  assert.deepEqual(given, [["C:/receipt.pdf"]]);
});

test("an action that fails once its input is on its way is marked as sent; a refusal is not", async () => {
  const tab = standInTab(consentPage());
  await tab.driver.run("snapshot", {});
  tab.onInput = (_method, params) => { if (params.type === "mouseReleased") throw new Error("The page did not respond in time."); };
  await assert.rejects(tab.driver.run("click", { ref: "e1" }), (error) => error.sentToPage === true);
  await assert.rejects(tab.driver.run("click", { ref: "e99" }), (error) => error.sentToPage === undefined && /not on this page/.test(error.message));
});

// --- Results that fit the result budget (#485) ---------------------------------

test("a long outline is paged by size as well, and next_offset says where it stopped", async () => {
  const links = (el) => Array.from({ length: 150 }, (_, index) => el("a", { href: `/item/${index}/${"x".repeat(250)}` }, `Item ${index} ${"y".repeat(100)}`));
  const page = standInDocument((el) => el("body", {}, ...links(el)), { url: `https://example.test/?state=${"s".repeat(200_000)}` });
  const tab = standInTab(page);
  const first = await tab.driver.run("snapshot", { max_items: 400, links: true });
  assert.ok(first.items > 0 && first.items < 150, String(first.items));
  assert.equal(first.next_offset, first.items);
  assert.equal(first.content.split("\n").length, first.items, "whole lines only");
  assert.ok(JSON.stringify(first).length < 60_000);
  assert.ok(first.url.length <= 2_000, "the address is clipped");
  const seen = [];
  for (let offset = 0, pages = 0; offset !== undefined; pages++) {
    assert.ok(pages < 20);
    const next = await tab.driver.run("snapshot", { offset, max_items: 400, links: true });
    seen.push(...next.content.split("\n"));
    offset = next.next_offset;
  }
  assert.equal(new Set(seen).size, 150, "every line once");
  // The outline with an action's result is smaller, and says where it stopped.
  const pressed = await tab.driver.run("press", { key: "Tab", snapshot: true, links: true });
  assert.equal(pressed.ok, true);
  assert.ok(pressed.url.length <= 2_000);
  assert.ok(JSON.stringify(pressed).length < 30_000);
  assert.equal(pressed.page.next_offset, pressed.page.items);
});

// --- The page agent, sent once (#533) ------------------------------------------

test("the page agent is sent to a document's world once, then called by name", async () => {
  const tab = standInTab(accountPage("Cancel"));
  for (let count = 0; count < 3; count++) await tab.driver.run("snapshot", {});
  await tab.driver.run("wait_for", { url_contains: "account" });
  const withSource = () => tab.expressions.filter((expression) => expression.includes("function pageAgent"));
  assert.equal(withSource().length, 1);
  assert.ok(tab.expressions.length >= 5);
  assert.ok(tab.expressions.filter((expression) => !expression.includes("function pageAgent")).every((expression) => expression.length < 1_000));
  tab.load(accountPage("Delete"));
  assert.match((await tab.driver.run("snapshot", {})).content, /Delete/);
  assert.equal(withSource().length, 2, "a new document's world gets it once too");
  // wait_for reads only what its condition needs.
  assert.deepEqual(Object.keys(agent(accountPage("x"), "waitState", {})).sort(), ["ready", "url"]);
  assert.deepEqual(Object.keys(agent(accountPage("x"), "waitState", { settled: true })).sort(), ["ready", "size", "url"]);
});

// --- Focus inside a shadow root, and a key for a ref (#660) ---------------------

// The element the page's keys go to: through every shadow root that has one.
function focusedElement(page) {
  let active = page.document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}
const typesIntoFocus = (tab) => (method, params) => { if (method === "Input.insertText") focusedElement(tab.page).value += params.text; };
const refOf = (content, line) => new RegExp(`\\[(e\\d+)\\] ${line}`).exec(content)[1];

const shadowFormPage = () => standInDocument((el) => el("body", {},
  el("input", { "aria-label": "Search", rect: at(0) }),
  el("my-field", { rect: at(30), shadow: [el("input", { placeholder: "Name", rect: at(30) })] }),
  el("my-field", { rect: at(60), shadow: [el("my-inner", { rect: at(60), shadow: [el("input", { type: "password", "aria-label": "Passphrase", value: "hunter2", rect: at(60) })] })] })));

test("a field inside a shadow root takes typed text and a fill, and shows as focused", async () => {
  const tab = standInTab(shadowFormPage());
  tab.onInput = typesIntoFocus(tab);
  const name = refOf((await tab.driver.run("snapshot", {})).content, 'textbox "Name"');
  const typed = await tab.driver.run("type", { ref: name, text: "Ada" });
  assert.deepEqual([typed.ok, typed.field_holds], [true, "Ada"]);
  assert.match(typed.typed_into, /textbox "Name"/);
  // The document itself names only the host as focused.
  assert.equal(tab.page.document.activeElement.tagName, "MY-FIELD");
  const filled = await tab.driver.run("fill", { fields: [{ ref: name, text: " Lovelace", replace: false }], snapshot: true });
  assert.deepEqual(filled.filled, [{ ref: name, field_holds: "Ada Lovelace" }]);
  assert.match(filled.page.content, /textbox "Name" value="Ada Lovelace" focused/);
  assert.doesNotMatch(filled.page.content, /"Search"[^\n]*focused/);
});

test("a password field inside a shadow root is typed into and never gives its value", async () => {
  const tab = standInTab(shadowFormPage());
  tab.onInput = typesIntoFocus(tab);
  const first = await tab.driver.run("snapshot", {});
  const ref = refOf(first.content, 'textbox "Passphrase"');
  const typed = await tab.driver.run("type", { ref, text: "!", snapshot: true });
  assert.equal(typed.field_holds, "8 hidden characters");
  assert.match(typed.page.content, /textbox "Passphrase" value="\(hidden\)" focused/);
  const read = await tab.driver.run("read", { ref });
  assert.equal(read.text, "");
  const fill = (await tab.driver.describeFill([{ ref, text: "1234" }])).fields[0];
  assert.equal(fill.password, true);
  assert.equal(/hunter2/.test(JSON.stringify([first, typed, read, fill])), false);
});

test("a field that does not take focus is still refused, in a shadow root too", async () => {
  const page = standInDocument((el) => el("body", {},
    el("input", { "aria-label": "Search", rect: at(0) }),
    el("my-field", { rect: at(30), shadow: [el("input", { placeholder: "Name", focusable: false, rect: at(30) })] })));
  const tab = standInTab(page);
  tab.onInput = typesIntoFocus(tab);
  const content = (await tab.driver.run("snapshot", {})).content;
  await tab.driver.run("type", { ref: refOf(content, 'textbox "Search"'), text: "a" });
  await assert.rejects(tab.driver.run("type", { ref: refOf(content, 'textbox "Name"'), text: "b" }), /textbox "Name"[^\n]* did not take focus/);
  assert.equal(elementByLabel(tab, "Search").value, "a", "nothing was typed into the field that had focus");
});

test("press with a ref sends the key only when that control took focus", async () => {
  const page = standInDocument((el) => el("body", {},
    el("input", { "aria-label": "City", rect: at(0) }),
    el("div", { role: "option", focusable: false, rect: at(30) }, "Berlin, Germany"),
    el("button", { rect: at(60) }, "Search"),
    el("my-list", { rect: at(90), shadow: [el("button", { rect: at(90) }, "More")] })));
  const tab = standInTab(page);
  tab.onInput = typesIntoFocus(tab);
  const content = (await tab.driver.run("snapshot", {})).content;
  await tab.driver.run("type", { ref: refOf(content, 'textbox "City"'), text: "Ber" });
  const keysSent = () => tab.sent.filter((method) => method === "Input.dispatchKeyEvent").length;

  // The option cannot be focused: Enter would go to the field and submit "Ber".
  await assert.rejects(tab.driver.run("press", { ref: refOf(content, 'option "Berlin, Germany"'), key: "Enter" }),
    (error) => error.sentToPage === undefined && /option "Berlin, Germany" did not take focus, so the key was not sent/.test(error.message));
  assert.equal(keysSent(), 0);
  assert.equal(focusedElement(tab.page), elementByLabel(tab, "City"), "focus is where it was");

  // A control that takes focus gets the key, in a shadow root as well.
  for (const label of ["Search", "More"]) {
    const before = keysSent();
    const pressed = await tab.driver.run("press", { ref: refOf(content, `button "${label}"`), key: "Enter" });
    assert.equal(pressed.ok, true, label);
    assert.match(pressed.on, new RegExp(`button "${label}"`));
    assert.ok(keysSent() > before, label);
    assert.equal(focusedElement(tab.page).textContent, label);
  }
  // Without a ref the key goes to whatever has focus, as before.
  assert.equal((await tab.driver.run("press", { key: "Tab" })).ok, true);
});

// --- Frames of other origins and site dropdowns ------------------------------

const { withFrameLines, createRefSpans } = await import("../src/browser/outline.js");

const checkoutPage = () => standInDocument((el) => {
  const tracker = el("iframe", { title: "tracker" });
  tracker.clientWidth = 1; tracker.clientHeight = 1;
  return el("body", {}, el("h1", {}, "Checkout"), el("iframe", { title: "Card details" }), tracker, el("button", {}, "Pay"));
}, { url: "https://shop.example/checkout" });

test("a frame of another origin leaves a slot in the outline that its own lines fill", async () => {
  const page = checkoutPage();
  const whole = agent(page, "outline", {});
  assert.deepEqual(whole.lines, ['heading "Checkout"', 'frame "Card details" (content not readable here: use screenshot and click by x, y)', '[e1] button "Pay"'],
    "a frame too small to see gets no line");
  assert.deepEqual(whole.frames, [{ at: 1, slot: 0, header: 'frame "Card details"' }]);
  assert.equal(pageOutline(whole).frames, undefined, "the slots stay between the agent and the driver");
  const filled = await withFrameLines(whole, async () => ({ lines: ['[e2] textbox "Card number"'], truncated: true }));
  assert.deepEqual(filled, { lines: ['heading "Checkout"', 'frame "Card details"', '[e2] textbox "Card number"', "end of frame", '[e1] button "Pay"'], truncated: true });
  const unread = await withFrameLines(whole, async () => null);
  assert.deepEqual(unread.lines, whole.lines, "a frame that cannot be read keeps the line that says so");
  assert.throws(() => agent(page, "frameSlot", { slot: 5 }), /That frame is not on the page any more/, "a slot the outline did not hand out names nothing");
});

test("each frame's refs are known by their numbers, until its document goes", () => {
  const spans = createRefSpans();
  spans.add(1, 4, null);
  spans.add(4, 9, "card");
  spans.add(9, 12, "card");
  spans.add(12, 12, "empty");
  spans.add(12, 15, "map");
  assert.deepEqual(["e1", "e3", "e4", "e11", "e12", "e14", "e15", "bad"].map((ref) => spans.frameOf(ref)), [null, null, "card", "card", "map", "map", null, null]);
  spans.forget((frame) => frame === "card");
  assert.equal(spans.frameOf("e5"), null);
  assert.equal(spans.frameOf("e13"), "map");
  spans.clear();
  assert.equal(spans.frameOf("e13"), null);
});

test("a ref number given for a frame's document is never handed out twice in the page", () => {
  const page = accountPage("Cancel");
  assert.equal(snapshotOf(page).content, 'heading "Account"\n[e1] button "Cancel"');
  page.document.body.childNodes.push(page.document.body.childNodes[1]);
  const added = standInDocument((el) => el("body", {}, el("button", {}, "Delete"))).document.body.childNodes[0];
  added.parentNode = added.parentElement = page.document.body; added.root = page.document; added.ownerDocument = page.document;
  page.document.body.childNodes.splice(-1, 1, added);
  // The driver gave refs e2 to e30 to a frame's document meanwhile.
  assert.equal(snapshotOf(page, { firstRef: 31 }).content, 'heading "Account"\n[e1] button "Cancel"\n[e31] button "Delete"');
});

const shippingPage = () => standInDocument((el) => el("body", {},
  el("button", { "aria-haspopup": "listbox", "aria-expanded": "false" }, "Shipping"),
  el("input", { role: "combobox", "aria-label": "Country" }),
  el("div", { role: "listbox", "aria-label": "Speed" },
    el("div", { role: "option" }, "Standard"), el("div", { role: "option" }, "Express"),
    el("div", { role: "option" }, "Express overnight"), el("div", { role: "option", "aria-disabled": "true" }, "Drone")),
  el("button", {}, "Continue")));

test("select tells a site's own dropdowns apart, and refuses what is not one", () => {
  const page = shippingPage();
  const content = snapshotOf(page).content;
  const kind = (line) => agent(page, "choiceKind", { ref: refOf(content, line) });
  assert.deepEqual(kind('button "Shipping" collapsed'), { kind: "opener", target: `[${refOf(content, 'button "Shipping"')}] button "Shipping" collapsed`, expanded: false });
  assert.equal(kind('combobox "Country"').kind, "field");
  assert.deepEqual({ ...kind('listbox "Speed"'), target: undefined }, { kind: "listbox", target: undefined, multiple: false });
  assert.match(kind('button "Continue"').refused, /neither a dropdown nor a list of options/);
});

test("an option is found by its text, then ignoring case, then by the only one it starts", () => {
  const page = shippingPage();
  const content = snapshotOf(page).content;
  const find = (label) => agent(page, "findOption", { ref: refOf(content, 'listbox "Speed"'), label });
  assert.equal(find("Express").label, "Express", "the exact text wins over a longer one it starts");
  assert.equal(find("express").label, "Express");
  assert.equal(find("stan").label, "Standard");
  assert.deepEqual(find("Exp"), { shown: ["Standard", "Express", "Express overnight", "Drone"], count: 4 }, "two options start with it: none is picked");
  assert.match(find("Drone").refused, /Option "Drone" is disabled/);
  assert.match(find("Express").ref, /^e\d+$/);
});

test("a document the agent cannot watch for changes is not called quiet", () => {
  assert.deepEqual(agent(accountPage("Cancel"), "quiet"), { age: null });
});

test("hover moves the pointer onto a control and says what it rests on", async () => {
  const page = standInDocument((el) => el("body", {}, el("button", { rect: { left: 300, top: 40, width: 120, height: 30 } }, "Account")), { url: "https://shop.example/" });
  const tab = standInTab(page);
  const moves = [];
  tab.onInput = (method, params) => { if (method === "Input.dispatchMouseEvent") moves.push(params); };
  const ref = refOf((await tab.driver.run("snapshot", {})).content, 'button "Account"');
  const result = await tab.driver.run("hover", { ref });
  assert.equal(result.ok, true);
  assert.match(JSON.stringify(result.hovering), /Account/);
  assert.ok(moves.length >= 1 && moves.every((move) => move.type === "mouseMoved" && move.button === "none"), "nothing is pressed");
  assert.deepEqual([moves.at(-1).x, moves.at(-1).y], [360, 55]);
  const byPoint = await tab.driver.run("hover", { x: 10, y: 12 });
  assert.deepEqual([byPoint.hovering, moves.at(-1).x, moves.at(-1).y], [{ x: 10, y: 12 }, 10, 12]);
});

test("wait_for text_gone waits until the text has left the page", async () => {
  const page = standInDocument((el) => el("body", {}, el("p", {}, "Loading orders"), el("p", {}, "Orders")), { url: "https://shop.example/orders" });
  Object.defineProperty(page.document.body, "innerText", { get() { return this.textContent; } });
  const tab = standInTab(page);
  const gone = await tab.driver.run("wait_for", { text_gone: "Nothing like this", timeout_ms: 2_000 });
  assert.deepEqual([gone.satisfied, gone.url], [true, "https://shop.example/orders"]);
  const stays = await tab.driver.run("wait_for", { text_gone: "loading", timeout_ms: 600 });
  assert.deepEqual([stays.satisfied, stays.timed_out], [false, true], "case is ignored, as text's is");
  setTimeout(() => { page.document.body.childNodes.shift(); }, 300);
  const leaves = await tab.driver.run("wait_for", { text_gone: "Loading", timeout_ms: 3_000 });
  assert.equal(leaves.satisfied, true);
});
