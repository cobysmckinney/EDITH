// Renderer fixes that are logic rather than layout: each test names the
// behaviour it keeps. The DOM here is the small stand-in the Markdown tests
// use, enough for src/desktop/markdown.js.
import test from "node:test";
import assert from "node:assert/strict";

class FakeNode {
  constructor() { this.parent = null; this.childNodes = []; }
  append(...nodes) {
    for (const node of nodes) {
      const moved = node instanceof FakeFragment ? [...node.childNodes] : [node];
      if (node instanceof FakeFragment) node.childNodes = [];
      for (const child of moved) { child.remove(); child.parent = this; this.childNodes.push(child); }
    }
  }
  replaceChildren(...nodes) {
    for (const child of [...this.childNodes]) child.remove();
    this.append(...nodes);
  }
  remove() {
    if (!this.parent) return;
    const siblings = this.parent.childNodes;
    siblings.splice(siblings.lastIndexOf(this), 1);
    this.parent = null;
  }
  get html() { return this.childNodes.map((child) => child.html).join(""); }
}
class FakeFragment extends FakeNode {}
class FakeElement extends FakeNode {
  constructor(tag) { super(); this.tagName = tag.toUpperCase(); this.attributes = []; }
  set textContent(text) { this.replaceChildren(new FakeText(text)); }
  setAttribute(name, value) { this.attributes.push([name, String(value)]); }
  get html() {
    const tag = this.tagName.toLowerCase();
    const attributes = this.attributes.map(([name, value]) => ` ${name}="${value}"`).join("");
    return `<${tag}${attributes}>${super.html}</${tag}>`;
  }
}
class FakeText extends FakeNode {
  constructor(text) { super(); this.text = String(text); }
  get html() { return this.text.replace(/&/g, "&amp;").replace(/</g, "&lt;"); }
}
globalThis.document ??= {
  createDocumentFragment: () => new FakeFragment(),
  createElement: (tag) => new FakeElement(tag),
  createTextNode: (text) => new FakeText(text),
};

const { renderMarkdown, createMarkdownView, linkDestination, namesAnotherSite } = await import("../src/desktop/markdown.js");

function fullRender(text) {
  const target = new FakeElement("div");
  renderMarkdown(target, text);
  return target.html;
}

// --- Markdown view: replaced text (#169) -------------------------------------

test("a Markdown view shows the new text when its text is replaced by one of the same length", () => {
  const rest = "The rest of the notebook is long enough that its last characters are far from the change. ".repeat(4);
  const edited = `Runs at 9:00 each weekday.\n\n${rest}`;
  const restored = `Runs at 8:00 each weekday.\n\n${rest}`;
  assert.equal(edited.length, restored.length);
  const target = new FakeElement("div");
  const view = createMarkdownView(target);
  view.update(edited);
  view.update(restored);
  assert.equal(target.html, fullRender(restored));
  assert.ok(!target.html.includes("9:00"), "the replaced block is gone");
});

test("a Markdown view shows the new text when an earlier block changes and more is added at the end", () => {
  const rest = "Notes that stay as they were, well past the first paragraph and its blank line. ".repeat(5);
  const before = `Check the inbox at 8:00.\n\n${rest}`;
  const after = `Check the inbox at 9:00.\n\n${rest}\n\nAlso look at the calendar.`;
  const target = new FakeElement("div");
  const view = createMarkdownView(target);
  view.update(before);
  view.update(after);
  assert.equal(target.html, fullRender(after));
});

// --- Markdown links: where a link really goes (#171) -------------------------

test("every link says in its tooltip where it goes", () => {
  assert.equal(linkDestination("https://www.example.com/a?b=1"), "Opens example.com");
  assert.equal(linkDestination("https://trusted.example@other.example:8443/login"), "Opens other.example:8443");
  assert.equal(linkDestination("mailto:me@example.com?subject=Hi"), "Email to me@example.com");
  assert.equal(fullRender("[the docs](https://example.com/docs)"),
    '<div><p><a href="https://example.com/docs" rel="noopener noreferrer" title="Opens example.com">the docs</a></p></div>');
});

test("link text that names another site stays text, and the real address is the link", () => {
  assert.equal(fullRender("[https://accounts.google.com](https://evil.example/login)"),
    '<div><p>https://accounts.google.com (<a href="https://evil.example/login" rel="noopener noreferrer" title="Opens evil.example">https://evil.example/login</a>)</p></div>');
  for (const [label, href] of [
    ["accounts.google.com", "https://evil.example/login"],
    ["www.paypal.com/signin", "https://paypal.com.evil.example/signin"],
    ["HTTPS://Bank.Example/", "https://bank.example.evil.example/"],
    ["https://example.com", "mailto:someone@other.example"],
  ]) assert.equal(namesAnotherSite(label, href), true, `${label} -> ${href}`);
});

test("link text that names the site it opens, or no site at all, is an ordinary link", () => {
  for (const [label, href] of [
    ["https://example.com/a", "https://example.com/a"],
    ["example.com", "https://www.example.com/pricing"],
    ["WWW.Example.com.", "https://example.com/"],
    ["example.com", "https://docs.example.com/start"],
    ["the docs", "https://example.com/docs"],
    ["notes.md", "https://git.example/project/notes.md"],
    ["Node.js", "https://nodejs.example/"],
    ["v1.2", "https://example.com/releases/1.2"],
    ["Log in at paypal.com.", "https://www.paypal.com/signin"],
    ["e.g. the docs", "https://example.com/docs"],
  ]) assert.equal(namesAnotherSite(label, href), false, `${label} -> ${href}`);
  // The site an address in the text names, whatever its case; plain words name none.
  assert.equal(namesAnotherSite("https://Accounts.Example.com/login", "https://accounts.example.com/"), false);
  assert.equal(namesAnotherSite("https://Accounts.Example.com/login", "https://evil.example/"), true);
  assert.equal(namesAnotherSite("plain words", "https://evil.example/"), false);
});

test("an address in link text is found through punctuation, emphasis and other words (#400)", () => {
  for (const label of [
    "paypal.com.", "paypal.com,", "paypal.com!", "(paypal.com)", "**paypal.com**", "_www.paypal.com_",
    "Log in at paypal.com", "Ask paypal.com about it", "Sign in: https://paypal.com/login.",
  ]) assert.equal(namesAnotherSite(label, "https://evil.example/"), true, label);
  assert.equal(namesAnotherSite("paypal.com or evil.example", "https://evil.example/"), true, "any other site named counts");
  assert.equal(namesAnotherSite("Log in at **PayPal.com**!", "https://www.paypal.com/signin"), false, "the site named is paypal.com");
  assert.equal(fullRender("[Log in at paypal.com.](https://evil.example/)"),
    '<div><p>Log in at paypal.com. (<a href="https://evil.example/" rel="noopener noreferrer" title="Opens evil.example">https://evil.example/</a>)</p></div>');
});

test("invisible characters, look-alike dots and any country ending do not hide a site in link text (#469)", () => {
  for (const label of [
    "paypal\u200b.com", "pay\u00adpal.com", "paypal\u2060.com", "paypal\uff0ecom", "paypal\u3002com", "paypal\uff61com",
    "amazon.co.jp", "paypal.me", "login.microsoftonline.cn", "mybank.ch", "accounts.google.es", "Log\u00a0in\u00a0at\u00a0mybank.ch",
  ]) assert.equal(namesAnotherSite(label, "https://evil.example/login"), true, JSON.stringify(label));
  assert.equal(namesAnotherSite("paypal\u200b.com", "https://paypal.com/"), false, "the site named is paypal.com");
  assert.equal(namesAnotherSite("mybank.ch", "https://www.mybank.ch/login"), false, "the site the link opens");
  for (const label of ["notes.md", "Node.js", "v1.2", "e.g. the docs", "report.pdf", "setup.py", "i.e. this"]) {
    assert.equal(namesAnotherSite(label, "https://evil.example/"), false, label);
  }
  assert.match(fullRender("[paypal\u200b.com](https://evil.example/login)"), /\(<a href="https:\/\/evil\.example\/login"/);
});

test("a long line that is almost a table separator is checked in linear time (#401)", () => {
  const started = performance.now();
  const html = fullRender(`| a |\n${" ".repeat(40_000)}x`);
  assert.ok(performance.now() - started < 500, "no quadratic backtracking");
  assert.ok(!html.includes("<table>"));
  for (const separator of ["|---|", " | :--- | ---: | ", "---|:---:", "|\t---\t|"]) {
    assert.ok(fullRender(`| A | B |\n${separator}`).includes("<table>"), JSON.stringify(separator));
  }
  for (const separator of ["|", "||", "| -- |", "|---||---|", "| --- | x |", ""]) {
    assert.ok(!fullRender(`| A | B |\n${separator}`).includes("<table>"), JSON.stringify(separator));
  }
});

// --- Chat store ---------------------------------------------------------------

const { createStore, receiveEvent, hydrate, inputRestored, pendingRestore, awaitingUserNotice } = await import("../src/desktop/renderer/chat-store.js");

const A = "chat-aaaaaaaaaaaa";
const B = "chat-bbbbbbbbbbbb";
const summary = (id, fields = {}) => ({ id, title: "New chat", status: "idle", lastActivity: 0, ...fields });
const status = (chats, activeChatId = chats[0]?.id) => ({ type: "chats:status", chats, activeChatId, maxWorking: 4, working: 0, awaitingApproval: 0 });
function storeWith(...chats) {
  let store = receiveEvent(createStore(), status(chats));
  for (const chat of chats) store = hydrate(store, chat.id, { chatId: chat.id, seq: 0, events: [], truncated: false });
  return store;
}

// --- A trimmed snapshot that begins inside a run (#168) -------------------------

test("steps of a run whose start was trimmed away still form a turn, and its end settles them", () => {
  let store = receiveEvent(createStore(), status([summary(A)]));
  store = hydrate(store, A, { chatId: A, seq: 6, truncated: true, events: [
    { type: "step-finish", chatId: A, seq: 1, id: 3, ok: true, label: "Reading · a.txt", summary: "2 lines", detail: "a\nb", duration_ms: 10 },
    { type: "step-start", chatId: A, seq: 2, id: 4, label: "Reading · b.txt" },
    { type: "step-finish", chatId: A, seq: 3, id: 4, ok: true, summary: "1 line", detail: "c", duration_ms: 20 },
    { type: "step-start", chatId: A, seq: 4, id: 5, label: "Running · build" },
    { type: "message", chatId: A, seq: 5, entry: { id: 9, role: "EDITH", text: "Done so far." } },
    { type: "finished", chatId: A, seq: 6, outcome: "Stopped" },
  ] }, 1_000);
  const chat = store.chats[A];
  assert.deepEqual(chat.groups.map((group) => (group.turnId ? group.entries.map((entry) => entry.role) : group.entry.role)),
    ["SYSTEM", ["STEP", "STEP", "STEP", "EDITH"]], "no step stands alone as a message");
  const turn = chat.turns[chat.groups[1].turnId];
  assert.equal(turn.outcome, "Stopped");
  assert.equal(turn.replayed, true);
  assert.equal(chat.entries.find((entry) => entry.id === "step-5").status, "stopped", "a step still running is settled by the end of its run");
  assert.equal(chat.currentTurn, null);
});

test("a trimmed snapshot of a run still going keeps its steps in the turn that live events continue", () => {
  let store = receiveEvent(createStore(), status([summary(A)]));
  store = hydrate(store, A, { chatId: A, seq: 2, truncated: true, events: [
    { type: "message", chatId: A, seq: 1, entry: { id: 2, role: "EDITH", text: "Looking." } },
    { type: "step-start", chatId: A, seq: 2, id: 8, label: "Reading · notes.md" },
  ] }, 1_000);
  store = receiveEvent(store, { type: "step-finish", chatId: A, seq: 3, id: 8, ok: true, summary: "ok", detail: "" }, 2_000);
  store = receiveEvent(store, { type: "finished", chatId: A, seq: 4, outcome: "Finished" }, 3_000);
  const chat = store.chats[A];
  assert.equal(chat.groups.length, 2);
  assert.deepEqual(chat.groups[1].entries.map((entry) => entry.role), ["EDITH", "STEP"]);
  assert.equal(Object.keys(chat.turns).length, 1);
});

test("a trimmed snapshot that begins between runs opens no turn of its own", () => {
  let store = receiveEvent(createStore(), status([summary(A)]));
  store = hydrate(store, A, { chatId: A, seq: 5, truncated: true, events: [
    { type: "message", chatId: A, seq: 1, entry: { id: 1, role: "EDITH", text: "A reply from the resumed conversation." } },
    { type: "message", chatId: A, seq: 2, entry: { id: 2, role: "YOU", text: "next" } },
    { type: "run-start", chatId: A, seq: 3 },
    { type: "step-start", chatId: A, seq: 4, id: 1, label: "Reading · x" },
    { type: "finished", chatId: A, seq: 5, outcome: "Finished" },
  ] }, 1_000);
  const chat = store.chats[A];
  assert.deepEqual(Object.keys(chat.turns), ["turn-3"]);
  assert.deepEqual(chat.groups.map((group) => group.turnId ?? group.entry.role), ["SYSTEM", "EDITH", "YOU", "turn-3"]);
});

// --- A follow-up handed back while its chat is not on screen (#109) -------------

test("a queued follow-up released while its chat is off screen stays owed to the message box until it is offered", () => {
  let store = storeWith(summary(A), summary(B));
  store = receiveEvent(store, { type: "run-start", chatId: A, seq: 1 });
  store = receiveEvent(store, { type: "follow-up", chatId: A, seq: 2, status: "queued", text: "also check the Q3 sheet" });
  assert.equal(pendingRestore(store.chats[A]), null, "nothing to refill while it is queued");
  // The user is in chat B when chat A's task ends without reading it.
  store = receiveEvent(store, { type: "finished", chatId: A, seq: 3, outcome: "Needs attention" });
  assert.equal(store.chats[A].followUp, null);
  const owed = pendingRestore(store.chats[A]);
  assert.deepEqual({ text: owed.text, ifEmpty: owed.ifEmpty }, { text: "also check the Q3 sheet", ifEmpty: true });
  // A hint for another showing does not clear it; the offer itself does, once.
  assert.equal(inputRestored(store, A, owed.nonce + 1), store);
  assert.equal(inputRestored(store, "chat-unknown00000", owed.nonce), store);
  store = inputRestored(store, A, owed.nonce);
  assert.equal(pendingRestore(store.chats[A]), null, "shown again later, the box is not refilled a second time");
});

test("refused text sent back while its chat is off screen fills the message box only if it is empty", () => {
  let store = storeWith(summary(A));
  store = receiveEvent(store, { type: "restore-input", chatId: A, seq: 1, text: "send this later" });
  assert.equal(store.chats[A].restoreInput.ifEmpty, undefined, "shown, it replaces the text as before");
  assert.deepEqual(pendingRestore(store.chats[A]), { text: "send this later", nonce: 1, ifEmpty: true });
});

// --- The message box ------------------------------------------------------------

const { pasteAction, canSend, BUSY_ATTACH_MESSAGE } = await import("../src/desktop/renderer/composer-input.js");

// --- Pasting text that comes with a picture of itself (#107) --------------------

test("a paste that carries text is pasted as text, even with an image beside it", () => {
  assert.equal(pasteAction({ hasFiles: true, text: "Region\tSales\nNorth\t12" }), "text", "spreadsheet cells: text plus a rendering");
  assert.equal(pasteAction({ hasFiles: false, text: "plain words" }), "text");
  assert.equal(pasteAction({ hasFiles: false, text: "" }), "text", "nothing to attach: the text box decides");
  assert.equal(pasteAction({ hasFiles: true, text: "" }), "attach", "a screenshot, or files copied in the file manager");
  assert.equal(pasteAction({ hasFiles: true, text: " \n" }), "attach");
  assert.equal(pasteAction({ hasFiles: true, text: undefined }), "attach");
});

// --- Files and a running task (#106) --------------------------------------------

test("files pasted while a task runs are refused with a reason, and pasted text still goes in", () => {
  assert.equal(pasteAction({ hasFiles: true, text: "", busy: true }), "refuse");
  assert.equal(pasteAction({ hasFiles: true, text: "", busy: false }), "attach");
  assert.equal(pasteAction({ hasFiles: true, text: "use this layout", busy: true }), "text");
  assert.equal(pasteAction({ hasFiles: false, text: "use this layout", busy: true }), "text");
  assert.match(BUSY_ATTACH_MESSAGE, /while a task is running/);
});

test("a follow-up can be sent while attachments staged earlier wait for the next message", () => {
  // The dead end: a task (re)starts with a draft that has attachments staged.
  assert.equal(canSend({ text: "use this layout", attachments: 1, busy: true }), true, "the text goes as a follow-up");
  assert.equal(canSend({ text: "", attachments: 1, busy: true }), false, "attachments alone are not a follow-up");
  assert.equal(canSend({ text: "  ", attachments: 0, busy: true }), false);
  // Without a running task nothing changes.
  assert.equal(canSend({ text: "", attachments: 2 }), true);
  assert.equal(canSend({ text: "hello" }), true);
  assert.equal(canSend({ text: "" }), false);
  assert.equal(canSend({ text: "hello", attachments: 1, waiting: true }), false, "a question above is answered first");
});

// Requests for hidden bots still count when the sidebar is closed (#172).
const { botPresence, chatsWithoutBots } = await import("../src/desktop/renderer/bots-view.js");
const { waitingOnUser } = await import("../src/desktop/renderer/chat-store.js");

test("hidden bots count requests and mark new results separately", () => {
  const bots = ["inbox", "news", "backup", "quiet"].map(id => ({ id, enabled: true }));
  const list = [
    summary(A, { botId: "inbox", status: "awaiting_approval" }),
    summary(B, { botId: "news", status: "working" }),
    summary("chat-cccccccccccc", { botId: "backup", status: "error" }),
    summary("chat-dddddddddddd", { status: "awaiting_approval" }),
  ];
  assert.equal(waitingOnUser(list), 3, "two approvals and one problem");
  assert.deepEqual(chatsWithoutBots(list, bots).map(item => item.id), ["chat-dddddddddddd"]);
  assert.deepEqual(chatsWithoutBots(list, null), chatsWithoutBots(list, bots), "wait for the directory");
  for (const status of ["done", "idle"]) {
    const chat = summary(A, { botId: "news", status });
    assert.equal(waitingOnUser([chat]), 0);
    assert.equal(botPresence(bots[1], chat).tone, status === "done" ? "unread" : "idle");
  }
  assert.equal(waitingOnUser([]), 0);
});

// --- A dialog keeps the keyboard (#173) -----------------------------------------

const { trappedTabTarget } = await import("../src/desktop/renderer/focus-policy.js");

test("Tab stays in an open dialog and comes back to it from anywhere else", () => {
  const cancel = { name: "Cancel" }, proceed = { name: "Continue here" }, behind = { name: "a control under the backdrop" };
  const controls = [cancel, proceed];
  assert.equal(trappedTabTarget(controls, cancel), null, "the next control is inside: Tab moves as usual");
  assert.equal(trappedTabTarget(controls, proceed), cancel, "past the last control it wraps to the first");
  assert.equal(trappedTabTarget(controls, cancel, true), proceed, "Shift+Tab before the first wraps to the last");
  assert.equal(trappedTabTarget(controls, proceed, true), null);
  assert.equal(trappedTabTarget(controls, behind), cancel, "focus that left the dialog comes back in");
  assert.equal(trappedTabTarget(controls, behind, true), proceed);
  assert.equal(trappedTabTarget(controls, null), cancel);
  assert.equal(trappedTabTarget([], behind), null);
  assert.equal(trappedTabTarget([cancel], cancel), cancel, "a single control keeps focus");
});

// --- The site demo leaves the page's focus alone (#108) -------------------------

const { installFocusGate } = await import("../site/demo/focus-gate.js");

test("the demo takes focus only after the visitor's own click or key, not after its autoplay's", () => {
  const listeners = {};
  const page = { addEventListener: (type, listener, capture) => { assert.equal(capture, true); listeners[type] = listener; } };
  const focused = [];
  const prototype = { focus(options) { focused.push(options); } };
  const engaged = installFocusGate(page, prototype);
  const field = Object.create(prototype);

  field.focus();
  assert.deepEqual(focused, [], "nothing takes focus before the visitor uses the demo");
  // The driver submits a scenario with a keydown it creates: not the visitor's.
  listeners.keydown({ type: "keydown", key: "Enter", isTrusted: false });
  listeners.pointerdown({ type: "pointerdown", isTrusted: false });
  field.focus();
  assert.equal(engaged(), false);
  assert.deepEqual(focused, [], "a reply after autoplay does not pull focus into the demo");

  listeners.pointerdown({ type: "pointerdown", isTrusted: true });
  field.focus({ preventScroll: false });
  assert.equal(engaged(), true);
  assert.deepEqual(focused, [{ preventScroll: true }], "then focus works, and never scrolls the page");
});

// --- The browser with the whole pane (#105) -------------------------------------

const { fitsBesideChat, SIDEBAR_WIDTH, SIDE_BY_SIDE_MIN_WIDTH } = await import("../src/desktop/renderer/browser-panel-view.js");
const panelView = await import("../src/desktop/renderer/panel-view.js");

test("asking for a chat or a place brings it in front of the panel, which stays open", async () => {
  const roomy = SIDE_BY_SIDE_MIN_WIDTH + SIDEBAR_WIDTH + 100, snug = SIDE_BY_SIDE_MIN_WIDTH + 100, tight = SIDE_BY_SIDE_MIN_WIDTH - 50;
  // Room for chat and browser side by side, with the sidebar or without it.
  assert.equal(fitsBesideChat(roomy, false), true);
  assert.equal(fitsBesideChat(snug, false), false);
  assert.equal(fitsBesideChat(snug, true), true);
  assert.equal(fitsBesideChat(tight, true), false);
  const { panelLayout, backToChat, sidebarForPanel } = panelView;
  const wide = { open: true, kind: "browser", wide: true };
  // The panel with the whole place: a place asked for covers it; the panel stays open.
  assert.equal(panelLayout(wide, { windowWidth: roomy, collapsed: false, place: null }).solo, true);
  assert.equal(panelLayout(wide, { windowWidth: roomy, collapsed: false, place: "settings" }).shown, false);
  // "Chat" brings the chat back beside the panel, or closes it when there is no room for both.
  assert.deepEqual(backToChat(wide, true), { ...wide, wide: false });
  assert.equal(backToChat(wide, false).open, false);
  const layout = (await import("node:fs")).readFileSync(new URL("../src/desktop/renderer/workspace-layout.js", import.meta.url), "utf8");
  assert.match(layout, /if \(!layout\.solo\) return;\s+updatePanel\(state => backToChat\(state, fitsBesideChat\(window\.innerWidth, true\)\)\);/);
  assert.match(layout, /sidebarForPanel\(\{ wantsBeside, collapsed, compact, hiddenForPanel, windowWidth: window\.innerWidth \}\)/);
  assert.match(layout, /useStoredFlag\(SIDEBAR_FOR_PANEL_KEY, false\)/, "the reason for hiding the sidebar survives a restart");
  assert.match(layout, /const layout = panelLayout\(panel, \{ windowWidth, collapsed, compact, place \}\);/);
  assert.match(layout, /if \(placeRef\.current && layoutNow\(null\)\.solo\) setPlace\(null\);/, "the panel asked for with the whole place takes the place of a place");
  // The panel opens beside the chat when the window has room for both
  // without the sidebar (which gives way), otherwise with the whole place.
  const beside = { open: true, kind: "browser", wide: false };
  assert.equal(panelLayout(beside, { windowWidth: snug, collapsed: true }).beside, true);
  assert.equal(panelLayout(beside, { windowWidth: snug, collapsed: false }).beside, false, "the sidebar takes the room");
  assert.equal(sidebarForPanel({ wantsBeside: true, collapsed: false, hiddenForPanel: false, windowWidth: snug }), "hide");
  assert.equal(sidebarForPanel({ wantsBeside: true, collapsed: false, hiddenForPanel: false, windowWidth: roomy }), null);
});

test("a chat hidden behind the browser that waits on the user is named, the shown chat first", () => {
  const list = [
    summary(A, { title: "Quarterly report", status: "working", createdAt: 1 }),
    summary(B, { title: "Order supplies", status: "awaiting_approval", createdAt: 2 }),
    summary("chat-cccccccccccc", { botId: "inbox", status: "awaiting_approval", promptKind: "choice", createdAt: 3 }),
  ];
  assert.deepEqual(awaitingUserNotice(list, B), { chatId: B, text: "Waiting for your approval." });
  assert.deepEqual(awaitingUserNotice(list, A, [{ id: "inbox", name: "Inbox bot" }]),
    { chatId: "chat-cccccccccccc", text: "Inbox bot needs your answer." }, "the newest of the others, by its bot's name");
  assert.deepEqual(awaitingUserNotice(list.slice(0, 2), A), { chatId: B, text: "Order supplies needs your approval." });
  assert.equal(awaitingUserNotice([list[0]], A), null);
  assert.equal(awaitingUserNotice([], null), null);
});

test("Orion does not take keyboard focus from someone who is typing", async () => {
  const policy = await import("../src/desktop/renderer/focus-policy.js");
  const field = (tagName, extra = {}) => ({ tagName, type: "", ...extra });
  const NOW = 1_000_000;

  // A prompt appears. Typing in a field that still works: focus stays there.
  assert.equal(policy.promptFocus({ active: field("INPUT", { type: "url" }), lastKeyAt: NOW - 50, now: NOW }), "stay");
  assert.equal(policy.promptFocus({ active: field("TEXTAREA"), lastKeyAt: 0, now: NOW }), "stay");
  // The message box was just disabled under the user's hands: the card gets
  // focus, where Space and Enter answer nothing.
  assert.equal(policy.promptFocus({ active: field("TEXTAREA", { disabled: true }), lastKeyAt: NOW - 200, now: NOW }), "card");
  assert.equal(policy.promptFocus({ active: field("BODY"), lastKeyAt: NOW - policy.TYPING_WINDOW_MS + 1, now: NOW }), "card");
  // A default button that refuses (Deny on a risky action) may still get focus: a stray Enter denies.
  assert.equal(policy.promptFocus({ active: field("TEXTAREA", { disabled: true }), lastKeyAt: NOW - 200, now: NOW, affirmative: false }), "button");
  assert.equal(policy.promptFocus({ active: field("INPUT", { type: "url" }), lastKeyAt: NOW - 200, now: NOW, affirmative: false }), "stay");
  // Nobody is typing: the prompt's default button, as before.
  assert.equal(policy.promptFocus({ active: field("BODY"), lastKeyAt: NOW - policy.TYPING_WINDOW_MS, now: NOW }), "button");
  assert.equal(policy.promptFocus({ active: null, lastKeyAt: 0, now: NOW }), "button");
  assert.ok(policy.ARM_DELAY_MS >= 300, "Approve stays inert long enough to cover a key already on its way down");

  // What counts as a field keystrokes go into.
  for (const typing of [field("INPUT"), field("INPUT", { type: "search" }), field("INPUT", { type: "password" }), field("TEXTAREA"), field("SELECT"), field("DIV", { isContentEditable: true })]) {
    assert.equal(policy.isTextEntry(typing), true, JSON.stringify(typing));
  }
  for (const other of [null, field("BODY"), field("BUTTON"), field("INPUT", { type: "checkbox" }), field("INPUT", { disabled: true }), field("TEXTAREA", { readOnly: true }), field("DIV")]) {
    assert.equal(policy.isTextEntry(other), false, JSON.stringify(other));
  }

  // A finished reply offers the message box focus.
  const composer = field("TEXTAREA");
  assert.equal(policy.mayTakeFocus(null), true);
  assert.equal(policy.mayTakeFocus(field("BODY")), true);
  assert.equal(policy.mayTakeFocus(composer, { ownField: composer }), true);
  assert.equal(policy.mayTakeFocus(field("INPUT", { type: "text" })), false, "a chat being renamed, the address bar");
  assert.equal(policy.mayTakeFocus({ tagName: "BUTTON", closest: (selector) => (selector.includes("dialog") ? {} : null) }), false, "the tour card");
  assert.equal(policy.mayTakeFocus({ tagName: "BUTTON", closest: (selector) => (selector.includes("menu") ? {} : null) }), false, "an open chat menu");
  assert.equal(policy.mayTakeFocus({ tagName: "BUTTON", closest: selector => selector.includes("dialog[open]") ? {} : null }), false, "a bot editor dialog");
  assert.equal(policy.mayTakeFocus({ tagName: "BUTTON", closest: () => null }), true);

  // Only keys that type something count as typing.
  const before = policy.lastTypedAt();
  for (const key of ["Shift", "Control", "Alt", "Meta", "Tab", "Escape"]) policy.noteKey({ key, target: field("TEXTAREA") }, NOW);
  policy.noteKey({ key: "Enter", target: field("BUTTON") }, NOW);
  assert.equal(policy.lastTypedAt(), before);
  policy.noteKey({ key: "a", target: field("TEXTAREA") }, NOW);
  assert.equal(policy.lastTypedAt(), NOW);
});

// --- Focus, side panels, stale loads, the command menu (renderer audit) ----------

const rendererSource = async (name) => (await import("node:fs")).readFileSync(new URL(`../src/desktop/renderer/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("every prompt card takes focus by the typing rule, never straight to its field", async () => {
  const cards = await rendererSource("ApprovalCard.jsx");
  // Each card asks usePromptFocus (focus-policy.js) where focus goes.
  assert.doesNotMatch(cards, /first\.current\?\.focus\(\)/, "no card focuses its first field by itself");
  for (const card of ["CredentialCard", "ApprovalCard", "QuestionCard", "PlanCard"]) {
    const body = cards.slice(cards.indexOf(`function ${card}(`)).split(/\n(?:export )?function /)[0];
    assert.match(body, /usePromptFocus\(prompt\.id, cardRef, /, card);
    assert.match(body, /<section id="prompt" ref=\{cardRef\} tabIndex=\{-1\}/, `${card}: the card can hold focus`);
  }
  // The same gate now guards suggestions and standalone choices.
  assert.match(cards, /if \(armed\) onAnswer\(String\(item\.key\)\)/);
});

test("a chat hidden behind an artifact that waits on the user is named there, and showing it uncovers it", async () => {
  const app = await rendererSource("App.jsx");
  // The shared row must be visible even if the main pane is hidden or a panel fails.
  const notices = app.slice(app.indexOf('<div className="workspace"'), app.indexOf('<div className="workspace-body">'));
  assert.match(app, /browserSolo \? awaitingUserNotice\(list, selectedId, sidebarBots\) : null/);
  assert.match(notices, /\{hiddenRequest && <div className="browser-waiting-bar" role="alert">/);
  assert.match(notices, /\{hiddenRequest.text\}[\s\S]*?showChatInView\(hiddenRequest.chatId\)/);
  // Showing the chat brings it into view, and the panel that had the whole place goes beside it.
  const layout = await rendererSource("workspace-layout.js");
  assert.match(app, /const \{ [^}]*showChatInView[^}]*\} = layout;/);
  assert.match(layout, /const showChatInView = useStableCallback\(chatId => \{\s+if \(chatId\) showChat\(chatId\);\s+if \(!layout\.solo\) return;\s+updatePanel/);
});

test("a loader shows only the newest request's reply", async () => {
  const { latestOnly } = await import("../src/desktop/renderer/latest-only.js");
  const requests = latestOnly();
  const first = requests.start();
  assert.equal(first(), true);
  const second = requests.start();
  assert.equal(first(), false, "the previous chat's figures, arriving last, are dropped");
  assert.equal(second(), true);
  const ui = await rendererSource("ui.jsx");
  assert.match(ui, /const \[requests\] = useState\(latestOnly\);/);
  assert.match(ui, /const newest = requests\.start\(\);/);
  assert.match(ui, /data => \{ if \(newest\(\)\) setState/);
  assert.match(ui, /error => \{ if \(newest\(\)\) setState/);
});

test("starting a new task from the continuing chip reports a failure", async () => {
  const chatView = await rendererSource("ChatView.jsx");
  // report: actions.report for this chat (#504).
  assert.match(chatView, /actions\.submit\(chat\.id, '\/task new', \[\]\)\.catch\(report\)/);
});

test("Enter sends a command typed in full that needs no argument", async () => {
  const { sendsAsTyped, commandSuggestions } = await import("../src/desktop/renderer/composer-input.js");
  const commands = [
    { command: "/stop", description: "Stop the running task", usage: "" },
    { command: "/btw", description: "Ask a side question", usage: "<question>" },
    { command: "/model", description: "Show or change the active model", usage: "[model-id]" },
    { command: "/models", description: "Browse available models", usage: "[filter]" },
  ];
  const first = (text) => commandSuggestions(text, commands, false)[0];
  assert.equal(sendsAsTyped("/stop", first("/stop")), true);
  assert.equal(sendsAsTyped("/model", first("/model")), true, "an optional argument may be left out");
  assert.equal(sendsAsTyped("/btw", first("/btw")), false, "a required argument: Enter fills the command in");
  assert.equal(sendsAsTyped("/sto", first("/sto")), false, "half typed: Enter completes it");
  assert.equal(sendsAsTyped("/mod", commandSuggestions("/mod", commands, false)[1]), false);
  assert.equal(sendsAsTyped("/stop", undefined), false);
  const composer = await rendererSource("Composer.jsx");
  assert.match(composer, /if \(suggestions\.length && !sendsAsTyped\(text, suggestions\[highlighted\]\)\) choose\(highlighted\);/);
});

test("the sidebar Tools menu closes on any press outside it and on Escape", async () => {
  const sidebar = await rendererSource("Sidebar.jsx");
  const menu = componentBody(sidebar, "ToolsMenu");
  assert.match(menu, /const \{ root, trigger, open, setOpen, act \} = useMenu\(\);/);
  assert.match(menu, /className="sidebar-tools" ref=\{root\}/);
  assert.match(menu, /role="menu" aria-label="Tools" onKeyDown=\{onMenuKeys\}/);
  const ui = await rendererSource("ui.jsx");
  assert.match(ui, /document\.addEventListener\('contextmenu', outside, true\);/);
});

// --- Renderer audit of 2026-11-30: focus, failed sends, re-renders ----------

// The body of a top-level function or component in a renderer file.
const componentBody = (source, name) => {
  const start = source.search(new RegExp(`(?:function|const) ${name}\\b`));
  assert.ok(start >= 0, `${name} is defined`);
  return source.slice(start).split(/\n(?=(?:export )?(?:function|const) [A-Z])/)[0];
};

test("the browser panel does not take the keyboard from someone typing, nor answer a page or send a certificate by a stray key (#463)", async () => {
  const policy = await import("../src/desktop/renderer/focus-policy.js");
  assert.equal(typeof policy.usePromptFocus, "function", "one prompt-focus hook, shared by the chat's cards and the browser's prompts");
  const cards = await rendererSource("ApprovalCard.jsx");
  assert.match(cards, /import \{ usePromptFocus \} from '\.\/focus-policy\.js';/);
  assert.doesNotMatch(cards, /function usePromptFocus/);

  const panel = await rendererSource("BrowserPanel.jsx");
  // A new blank tab (one Orion opens while the user types a follow-up)
  // takes focus only by the typing rule.
  const address = componentBody(panel, "AddressBar");
  assert.match(address, /!tab\.loading && mayTakeFocus\(document\.activeElement, \{ ownField: field\.current \}\)\) field\.current\?\.focus\(\);/);
  const prompt = componentBody(panel, "BrowserPrompt");
  assert.match(prompt, /<div ref=\{card\} tabIndex=\{-1\}[^>]*role="alertdialog"/, "the prompt can hold focus");
  assert.match(prompt, /<form [^}]*event\.preventDefault\(\); if \(armed\) onAccept\(\);/, "Enter answers nothing until armed");
  for (const [name, key] of [["PageDialog", "dialog.id"], ["CertificatePrompt", "certificate.id"]]) {
    const body = componentBody(panel, name);
    assert.doesNotMatch(body, /primary\.current\?\.focus\(\)|field\)\.current\?\.focus\(\)/, `${name} does not focus its button by itself`);
    assert.match(body, new RegExp(`const armed = usePromptFocus\\(\`\\$\\{tab\\.id\\}:\\$\\{${key.replace(".", "\\.")}\\}\`, card, `), name);
    assert.match(body, /<BrowserPrompt card=\{card\}[^>]*armed=\{armed\} onAccept=\{\(\) => answer\(/, `${name}: use the guarded form`);
    assert.match(body, /<Button ref=\{primary\} type="submit" variant="primary" small aria-disabled=\{!armed\}/, name);
  }
  // Escape and "Continue without one" are the safe answers and stay immediate.
  assert.match(componentBody(panel, "CertificatePrompt"), /onClick=\{\(\) => answer\(null\)\}>Continue without one/);
});

test("the address bar takes the keyboard for a Ctrl+L pressed while it is shown, not again each time the panel is mounted (#663)", async () => {
  // The app counts the Ctrl+L presses and never resets the count, and the
  // panel is mounted anew each time it is shown.
  const app = await rendererSource("App.jsx");
  assert.match(app, /else if \(event\?\.type === 'browser-focus-address'\) setFocusAddress\(value => value \+ 1\);/);
  assert.match(app, /\{browserShown && (?:<ErrorBoundary [^>]*>)?<BrowserPanel [^>]*focusAddress=\{browser\.focusAddress\}/);
  // So the count the bar mounts with is an old request: only a change takes focus.
  const address = componentBody(await rendererSource("BrowserPanel.jsx"), "AddressBar");
  assert.match(address, /const shownFocusRequest = useRef\(focusRequest\);\n  useEffect\(\(\) => \{\n    if \(focusRequest === shownFocusRequest\.current\) return;\n    shownFocusRequest\.current = focusRequest;\n    field\.current\?\.focus\(\);\n    field\.current\?\.select\(\);\n  \}, \[focusRequest\]\);/);
  assert.equal(address.match(/field\.current\?\.select\(\)/g).length, 1, "nothing else selects the address by itself");
  assert.doesNotMatch(address, /if \(focusRequest\) \{ field\.current\?\.focus\(\)/);
});

test("a problem is shown while the browser or an artifact has the whole pane (#664)", async () => {
  const { createStore, receiveEvent, hydrate, errorNeedsToast } = await import("../src/desktop/renderer/chat-store.js");
  let store = receiveEvent(createStore(), { type: "chats:status", activeChatId: "chat-a",
    chats: [{ id: "chat-a", title: "A", status: "idle" }, { id: "chat-b", title: "B", status: "idle" }] });
  store = hydrate({ ...store, selectedChatId: "chat-a" }, "chat-a", { chatId: "chat-a", seq: 0, events: [], truncated: false });
  // On screen in its own conversation: the entry there is enough.
  assert.equal(errorNeedsToast(store, "chat-a", { page: "chat", solo: false }), false);
  assert.equal(errorNeedsToast(store, "chat-a", { page: "chat" }), false);
  assert.equal(errorNeedsToast(store, undefined, { page: "chat" }), true, "app problems must be visible");
  assert.equal(errorNeedsToast({ ...store, selectedChatId: null }, null, { page: "chat" }), true);
  // The side pane has the place of the chat: the conversation is not displayed.
  assert.equal(errorNeedsToast(store, "chat-a", { page: "chat", solo: true }), true);
  // As before: another page, another chat, or a run writing its reply.
  assert.equal(errorNeedsToast(store, "chat-a", { page: "settings", solo: false }), true);
  assert.equal(errorNeedsToast(store, "chat-b", { page: "chat", solo: false }), true);
  const running = receiveEvent(store, { type: "run-start", chatId: "chat-a", seq: 1 });
  assert.equal(errorNeedsToast(running, "chat-a", { page: "chat", solo: false }), true);

  const app = await rendererSource("App.jsx");
  const css = (await import("node:fs")).readFileSync(new URL("../src/desktop/style.css", import.meta.url), "utf8");
  // Solo hides the main pane, where the toast is drawn...
  assert.match(css, /\.browser-solo \.main-pane \{ display: none; \}/);
  assert.match(await rendererSource("workspace-layout.js"), /shownRef\.current = \{ page, solo \};/);
  assert.match(await rendererSource("window-store.js"), /if \(errorNeedsToast\(storeRef\.current, chatId, shownRef\.current\)\) setShown\(\{ text, kind: 'error' \}\);/);
  assert.match(app, /const browserSolo = solo;/);
  assert.match(app, /toast && <div className=\{browserSolo \? 'browser-toast-bar' : 'toast'\} role=\{toastKind === 'error' \? 'alert' : 'status'\}>/);
  assert.match(app, /<span>\{toast\}<\/span><CloseButton label="Dismiss" onClick=\{dismissToast\}/);
  // The native page covers overlays, so solo notices must precede the panel.
  assert.match(app, /<div className="workspace" inert=\{sidebarOverlay\}>[\s\S]*?\{browserSolo && notice\}[\s\S]*?<div className="workspace-body">/);
  assert.match(app, /<div className="main-pane">\s*\{!browserSolo && notice\}/);
  assert.match(css, /\.browser-toast-bar \{ flex: none; /, "a row above the panel");
});

test("focus comes back after a prompt is answered, a rename ends, Escape closes a menu and Activity closes (#503)", async () => {
  const chatView = await rendererSource("ChatView.jsx");
  assert.match(chatView, /useChange\(Boolean\(chat\.prompt\), shown => \{ if \(!shown && mayTakeFocus\(document\.activeElement, \{ ownField: input\.current \}\)\) input\.current\?\.focus\(\); \}\);/);

  const ui = await rendererSource("ui.jsx");
  const dismiss = componentBody(ui, "useMenu");
  assert.match(dismiss, /event\.key !== 'Escape'/);
  assert.match(dismiss, /if \(!focused \|\| focused === document\.body \|\| root\.current\?\.contains\(focused\)\) trigger\.current\?\.focus\(\);/,
    "closing a menu leaves focus alone if it already moved outside");
  assert.match(dismiss, /event\.preventDefault\(\);\s+close\(\);/, "Escape restores focus");
  assert.match(dismiss, /close\(\); action\(\);/, "actions can move focus to a new view");
  const picker = await rendererSource("ModelPicker.jsx");
  assert.match(picker, /const \{ open, setOpen, root, trigger, act, close \} = useMenu\(\);/);
  assert.match(dismiss, /document\.addEventListener\('focusin', outside\);/);
  assert.match(picker, /<button ref=\{trigger\} type="button" className="model-trigger"/);

  // A rename ended by Enter or Escape gives focus back to the row; one ended
  // by a click elsewhere leaves it there. It ends once (the blur that follows
  // removing the field does not rename again).
  // The header and History share the field (#561).
  const field = componentBody(await rendererSource("ui.jsx"), "RenameField");
  assert.match(field, /onBlur=\{\(\) => finish\(true, false\)\}/);
  assert.match(field, /finish\(true, true\)/);
  assert.match(field, /finish\(false, true\)/);
  assert.match(field, /if \(done\.current\) return;/);
  const historyRow = componentBody(await rendererSource("HistoryPage.jsx"), "SessionRow");
  assert.match(historyRow, /const focusOpen = useFocusAfterRender\(openRef\);/);
  assert.match(historyRow, /onDone=\{\(value, byKey\) => \{ setRenaming\(false\); if \(byKey\) focusOpen\(\);/);
  assert.match(historyRow, /<button ref=\{openRef\} type="button"/);
  assert.match(await rendererSource("ChatView.jsx"), /<RenameField /);

  const app = await rendererSource("App.jsx");
  // Activity opens from the chat's "⋯" menu (#749): focus goes back to that menu's button.
  assert.match(app, /dispatch\(\{ type: 'drawer', open: false \}\);\n\s+if \(held\) \(document\.getElementById\('chat-menu-toggle'\) \?\? document\.getElementById\('place-back'\)\)\?\.focus\(\);/);
  assert.match(app, /<ActivityDrawer open=\{store\.drawerOpen\} chatId=\{selectedId\} onClose=\{closeActivity\}/);
});

test("a failed send keeps newer typing and goes back to its own chat, and its error is reported there (#504)", async () => {
  const { createStore, receiveEvent, unsentInput, pendingRestore, localError } = await import("../src/desktop/renderer/chat-store.js");
  let store = createStore();
  store = receiveEvent(store, { type: "chats:status", activeChatId: "chat-a", chats: [{ id: "chat-a", title: "A" }, { id: "chat-b", title: "B" }] }, 1);
  assert.ok(store.chats["chat-a"] && store.chats["chat-b"]);
  // The message box of chat A went away (B is shown): the message waits for
  // A's box, and fills it only if nothing was typed there since.
  const handedBack = unsentInput(store, "chat-a", "book the flight", 42);
  assert.ok(handedBack.draftRevision > store.draftRevision, "the roster and History can see the returned draft");
  assert.deepEqual(handedBack.chats["chat-a"].restoreInput, { text: "book the flight", nonce: 42, ifEmpty: true });
  assert.deepEqual(pendingRestore(handedBack.chats["chat-a"]), { text: "book the flight", nonce: 42, ifEmpty: true });
  assert.equal(handedBack.chats["chat-b"], store.chats["chat-b"], "the shown chat is untouched");
  assert.equal(unsentInput(store, "chat-gone", "x", 1), store);
  assert.equal(unsentInput(store, "chat-a", "", 1), store);
  const first = { id: "a1", name: "schedule.pdf" }, second = { id: "a2", name: "map.pdf" };
  const withFiles = unsentInput(unsentInput(handedBack, "chat-a", "", 43, [first]), "chat-a", "", 44, [first, second]);
  assert.deepEqual(pendingRestore(withFiles.chats["chat-a"]),
    { text: "book the flight", nonce: 44, ifEmpty: true, attachments: [first, second] });
  assert.equal(withFiles.draftRevision, handedBack.draftRevision + 2, "late attachments trigger a new preview");
  assert.equal(withFiles.chats["chat-b"], store.chats["chat-b"]);
  assert.equal(unsentInput(store, "chat-gone", "", 45, [first]), store);
  // An error names its chat.
  const reported = localError(store, "chat-a", "Could not send", 5);
  assert.equal(reported.chats["chat-a"].entries.at(-1).text, "Could not send");
  assert.equal(reported.chats["chat-b"].entries.length, 0);

  const composer = await rendererSource("Composer.jsx");
  assert.match(composer, /if \(!mounted\.current\) \{ onUnsent\?\.\(value, attached\); return; \}\n\s+restoreIfEmpty\(value\);/);
  assert.match(composer, /if \(draft\.ifEmpty\) \{ restoreIfEmpty\(draft\.text\)/);
  assert.match(composer, /base\.fallback \?\?= value/);
  assert.match(composer, /finishDictation\(base, text, words\)/);
  assert.doesNotMatch(composer, /onError\(error\); setText\(value\);/, "the failed text no longer replaces what was typed since");
  const windowStore = await rendererSource("window-store.js");
  assert.ok(windowStore.includes("dispatch({ type: 'error', chatId, text, now: Date.now() });"), "preserve the caller's target");
  // Per-chat actions name their chat.
  const chatActions = await rendererSource("chat-actions.js");
  for (const call of ["cancel(chatId)", "setMode(chatId, mode)", "answer(chatId, requestId, value)", "answerCredential(chatId, requestId, value)"]) {
    assert.ok(chatActions.includes(`api.chats.${call}.catch(error => report(error, chatId))`), call);
  }
  assert.match(chatActions, /api\.chats\.settle\(chatId, settled\)\n\s+\.then\([^]*?\.catch\(error => report\(error, chatId\)\);/, "Done names its chat");
  assert.match(chatActions, /api\.chats\.delete\(chatId\)\.then\(refreshSessions\)\.catch\(error => report\(error, chatId\)\);/, "Delete names its chat");
  assert.ok(chatActions.includes("api.chats.keep(chatId, kept).then(refreshSessions).catch(error => report(error, chatId))"), "Pin names its chat");
  assert.match(chatActions, /restoreUnsent = useCallback\(\(chatId, text, attachments = \[\]\) => \{/);
  const chatView = await rendererSource("ChatView.jsx");
  assert.match(chatView, /const report = useCallback\(error => actions\.report\(error, chat\.id\), \[chat\.id\]\);/);
  assert.match(chatView, /onUnsent=\{\(text, attached\) => actions\.restoreUnsent\(chat\.id, text, attached\)\}/);
  assert.doesNotMatch(chatView, /onError=\{actions\.report\}/);
});

test("useLoader tracks refresh, key and delay without reloading for a new fetcher (#521, #576)", async () => {
  const loader = componentBody(await rendererSource("ui.jsx"), "useLoader");
  assert.match(loader, /function useLoader\(fetcher, refresh, key, delay = 0\)/);
  assert.match(loader, /const latest = useLatest\(\{ key, fetcher \}\);/);
  assert.match(loader, /const reload = useCallback\([^]*?const \{ fetcher \} = latest\.current;[^]*?\n  \}, \[key\]\);/);
  assert.match(loader, /useEffect\(\(\) => \{\n\s+if \(!delay\) \{ reload\(\); return; \}\n\s+const timer = setTimeout\(reload, delay\);\n\s+return \(\) => clearTimeout\(timer\);\n  \}, \[delay, refresh, reload\]\);/);
  assert.match(loader, /const data = state\.key === key \? state\.data : null;/);
  assert.match(loader, /const error = state\.key === key \? state\.error : '';/);
  // What a fetcher used to vary on is now the key.
  const keyed = [
    ["BrowserPanel.jsx", /api\.browser\.history\(query, limit, chatId\)\.then\(visitsOf\),\s+null, JSON\.stringify\(\[chatId, query\]\), query \? delay : 0\)/],
    ["ActivityDrawer.jsx", /useLoader\(\(\) => \(chatId \? api\.chats\.context\(chatId\) : Promise\.resolve\(null\)\), refresh, chatId\)/],
    ["ActivityDrawer.jsx", /useLoader\(\(\) => \(chatId \? api\.chats\.usage\(chatId\) : Promise\.resolve\(null\)\), refresh, chatId\)/],
    ["UsageSettings.jsx", /useLoader\(\(\) => api\.usageReport\(period\), refresh, period\)/],
    ["ScriptsPage.jsx", /useLoader\(\(\) => api\.script\(name, choice\?\.version\), null, choice\?\.version\)/],
    ["ChangesPage.jsx", /useLoader\(\(\) => api\.change\(id\), null, id\)/],
    ["HelpPage.jsx", /api\.help\.topics\(words\)[^\n]+\s+null, words, words \? SEARCH_DELAY_MS : 0\)/],
    ["HelpPage.jsx", /api\.help\.topic\(selected\);\s+\}, null, selected\)/],
    ["SkillsPage.jsx", /useLoader\(\(\) => api\.learning\.source\(name\), 0, name\)/],
    ["SkillsPage.jsx", /useLoader\(\(\) => api\.learning\.history\(name\), refresh, name\)/],
    ["window-store.js", /useLoader\(\(\) => api\.overview\(overviewSince\), refresh, overviewSince\)/],
  ];
  for (const [file, pattern] of keyed) assert.match(await rendererSource(file), pattern, file);
  // Effects that only report errors do not run again when onError changes.
  for (const file of ["ConnectionsSettings.jsx", "Dictation.jsx"]) {
    const source = await rendererSource(file);
    assert.match(source, /const reportError = useLatest\(onError\);/, file);
    assert.doesNotMatch(source, /\[[^\]\n]*onError\]\)/, `${file}: no effect or callback keyed on onError`);
  }
});

test("a streamed frame re-renders only what shows it (#528)", async () => {
  // Formatters are built once per set of options, with the same text as before.
  const { formatDate } = await import("../src/desktop/renderer/date-format.js");
  const when = new Date(2026, 10, 24, 14, 31);
  for (const [method, options] of [["toLocaleTimeString", { hour: "numeric", minute: "2-digit" }], ["toLocaleDateString", { month: "short", day: "numeric" }],
    ["toLocaleDateString", { month: "long", year: "numeric" }], ["toLocaleDateString", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }]]) {
    assert.equal(formatDate(when, options), when[method](undefined, options), JSON.stringify(options));
  }
  const { clockLabel } = await import("../src/desktop/renderer/activity-view.js");
  const { rowDate } = await import("../src/desktop/renderer/history-view.js");
  const now = new Date(2026, 10, 30, 9, 0).getTime();
  assert.equal(clockLabel(when.getTime(), now), `${when.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${when.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`);
  assert.equal(rowDate(when.toISOString(), new Date(now)), when.toLocaleDateString(undefined, { month: "short", day: "numeric" }));
  for (const file of ["activity-view.js", "history-view.js", "chat-store.js", "schedule-view.js"]) {
    assert.doesNotMatch(await rendererSource(file), /toLocale(?:Time|Date)?String\(undefined, \{/, `${file} uses the cached formatters`);
  }

  // What App re-renders on every frame is memoized, with props that keep their identity.
  const memoized = [["ChatView.jsx", "ChatView"], ["ActivityDrawer.jsx", "ActivityDrawer"], ["ActivityDrawer.jsx", "LogLine"], ["BrowserPanel.jsx", "BrowserPanel"],
    ["ArtifactPanel.jsx", "FilesPanel"], ["MemoryPage.jsx", "MemoryPage"], ["BotsPage.jsx", "BotsPage"], ["SkillsPage.jsx", "SkillsPage"],
    ["ScriptsPage.jsx", "ScriptsPage"], ["ChangesPage.jsx", "ChangesPage"], ["UsageSettings.jsx", "UsageSettings"], ["HistoryPage.jsx", "HistoryPage"], ["HelpPage.jsx", "HelpPage"],
    ["SettingsPanel.jsx", "SettingsPanel"]];
  for (const [file, name] of memoized) assert.match(await rendererSource(file), new RegExp(`const ${name} = memo\\(function ${name}\\(`), name);
  const app = await rendererSource("App.jsx");
  const markup = app.slice(app.indexOf("<SectionPage "), app.indexOf("<Splash "));
  assert.ok(markup.includes("<BrowserPanel ") && markup.includes("<FilesPanel ") && markup.includes("<ActivityDrawer "), "the panels and the drawer are checked");
  assert.doesNotMatch(markup, /=\{\(?[\w, ]*\)? =>/, "no handler re-created on each render goes to a memoized page or panel");
  const pages = await rendererSource("SectionPage.jsx");
  assert.match(pages, /case 'memory': return <MemoryPage /);
  assert.doesNotMatch(pages, /=\{\(?[\w, ]*\)? =>/, "no page gets a handler re-created on each render");
  // The chat view reads its actions from the context, not a prop.
  assert.match(app, /<ChatActionsContext\.Provider value=\{handlers\.chatActions\}>/);
  assert.doesNotMatch(app, /actions=\{/);
  // The recall list is read when an arrow is pressed, not built per frame.
  const chatView = await rendererSource("ChatView.jsx");
  assert.match(chatView, /const sentHistory = useCallback\(\(\) => sentMessages\(entries\.current\), \[\]\);/);
  assert.doesNotMatch(chatView, /useMemo\(\(\) => sentMessages/);
});

// --- Pages: five small defects (#672) -----------------------------------------

test("Microsoft 365 sign-in options outlive a failed or cancelled attempt (#672a)", async () => {
  const { SIGN_IN_DEFAULTS, signInRequest, signInOptionsChanged } = await import("../src/desktop/renderer/connections-view.js");
  assert.deepEqual(SIGN_IN_DEFAULTS, { tenant: "", grantedOnly: true });
  assert.deepEqual(signInRequest("USGov", "browser", SIGN_IN_DEFAULTS), { cloud: "USGov", method: "browser", grantedOnly: true });
  assert.deepEqual(signInRequest("Global", "device_code", { tenant: " contoso.example ", grantedOnly: false }),
    { cloud: "Global", method: "device_code", grantedOnly: false, tenant: "contoso.example" });
  assert.equal(signInOptionsChanged(SIGN_IN_DEFAULTS), false);
  assert.equal(signInOptionsChanged({ tenant: "contoso.example", grantedOnly: true }), true);
  assert.equal(signInOptionsChanged({ tenant: " ", grantedOnly: false }), true);
  // The form unmounts while a sign-in waits, so the page holds what was chosen.
  const source = await rendererSource("ConnectionsSettings.jsx");
  const form = componentBody(source, "SignInForm");
  assert.doesNotMatch(form, /useState\((?:''|true)\)/, "tenant and the toggle are not the form's own state");
  assert.match(form, /open=\{optionsOpen\}/, "More options reopens when an option was changed");
  assert.match(componentBody(source, "ConnectionsSettings"), /useState\(SIGN_IN_DEFAULTS\)/);
});

test("the background offer appears only with active scheduled work (#672c)", async () => {
  const line = componentBody(await rendererSource("ScheduleParts.jsx"), "SchedulerLine");
  // Only the dismissal is state: whether there is something to offer is read on each render.
  assert.doesNotMatch(line, /useState\(\(\) => offerBackground/);
  assert.match(line, /const \[dismissed, setDismissed\] = useState\(\(\) => backgroundOfferDismissed\(\)\);/);
  assert.match(line, /\{!dismissed && offerBackground\(background, count\) && </);
  const { markup } = await import("./fixtures/renderer-components.js");
  const { SchedulerLine } = await import("../src/desktop/renderer/ScheduleParts.jsx");
  const options = { background: { supported: true, enabled: false }, count: 1, scheduler: { enabled: true } };
  assert.match(markup(SchedulerLine, options), /background-offer/);
  assert.doesNotMatch(markup(SchedulerLine, { ...options, count: 0 }), /background-offer/);
  for (const scheduler of [{ runsDisabled: true }, { enabled: false }, { enabled: true, blocked: true }, null]) {
    assert.doesNotMatch(markup(SchedulerLine, { ...options, scheduler }), /background-offer/);
  }
  const paused = markup(SchedulerLine, { ...options, scheduler: { enabled: false } });
  assert.match(paused, /Settings, Bots and tasks/);
  assert.match(paused, /can still message/);
});

test("a failed search inside conversations says so instead of reading as no match (#672d)", async () => {
  const { contentSearchNote } = await import("../src/desktop/renderer/history-view.js");
  assert.equal(contentSearchNote("vpn", { query: "vpn", results: [], pending: 0, failed: true }), "Could not search inside conversations; showing title matches only.");
  assert.equal(contentSearchNote("vpn", { query: "vpn", results: [], pending: 3 }), "Older conversations are still being indexed (3 left); results will fill in.");
  assert.equal(contentSearchNote("vpn", { query: "vpn", results: [], pending: 0 }), "");
  assert.equal(contentSearchNote("vpn client", { query: "vpn", results: [], pending: 0, failed: true }), "", "an answer for an earlier query says nothing");
  assert.equal(contentSearchNote("vpn", null), "");
  assert.equal(contentSearchNote("  ", { query: "  ", results: [], pending: 0, failed: true }), "");
  assert.match(await rendererSource("HistoryPage.jsx"), /contentSearchNote\(query, content\)/);
});

test("Memory search keeps memories that hold every word typed, in any order (#672e)", async () => {
  const { filterMemories } = await import("../src/desktop/renderer/memory-view.js");
  const home = { name: "home-address", description: "Home address", content: "12 Rue de Lyon, Paris.", project: null, application: null };
  const rules = { name: "rules", description: "Mail rules", content: "Server side.", project: "finance", application: "outlook" };
  const names = (query) => filterMemories([home, rules], query).map((memory) => memory.name);
  assert.deepEqual(names("home paris"), ["home-address"]);
  assert.deepEqual(names("Paris HOME"), ["home-address"]);
  assert.deepEqual(names("home tea"), []);
  assert.deepEqual(names("outlook rules"), ["rules"], "where a memory applies is searched too");
  assert.deepEqual(names("finance"), ["rules"]);
  assert.deepEqual(names("  "), ["home-address", "rules"]);
});

// --- Skills page: files that did not load (#677) ------------------------------

test("the Skills page lists the skill files that were skipped, as text, and nothing when there are none (#677)", async () => {
  const { skippedSkillFiles } = await import("../src/desktop/renderer/learning-view.js");
  const warnings = [{ file: "long-sop.md", reason: "The skill is longer than 32,000 characters." }, { file: "<b>odd</b>.md", reason: "Its edith-skill-metadata block is malformed." }];
  assert.deepEqual(skippedSkillFiles({ mode: "auto", skillWarnings: warnings }), warnings);
  // A view without the field (a main process that does not send it yet) shows nothing.
  for (const view of [null, undefined, {}, { skillWarnings: [] }, { skillWarnings: "long-sop.md" }, { skillWarnings: null }]) assert.deepEqual(skippedSkillFiles(view), []);
  // Only names and reasons are taken, and only entries that have both.
  assert.deepEqual(skippedSkillFiles({ skillWarnings: [{ file: "a.md", reason: "Unreadable.", content: "secret steps" }, { file: "", reason: "x" }, { file: "b.md" }, null, "c.md"] }),
    [{ file: "a.md", reason: "Unreadable." }]);
  const page = await rendererSource("SkillsPage.jsx");
  const list = componentBody(page, "SkippedFiles");
  assert.match(list, /if \(!files\.length\) return null;/, "nothing is drawn without warnings");
  assert.match(list, /<dt>\{file\}<\/dt><dd>\{reason\}<\/dd>/, "names and reasons are text nodes");
  assert.doesNotMatch(page, /dangerouslySetInnerHTML/);
  const yours = page.slice(page.indexOf('<h2 className="section-title">Yours</h2>'), page.indexOf('<h2 className="section-title">Built in</h2>'));
  assert.match(yours, /^<h2 className="section-title">Yours<\/h2>\n\s*<SkippedFiles files=\{skippedSkillFiles\(learning\)\} \/>/);
});

test("an import names the Orion it came from as people read versions (#997)", async () => {
  const transfer = await rendererSource("DataTransferSettings.jsx");
  assert.match(transfer, /import \{ displayVersion \} from '\.\.\/\.\.\/update\/version-scheme\.js';/);
  assert.match(transfer, /\{preview\.edith && ` from Orion \$\{displayVersion\(preview\.edith\)\}`\}/);
  const { displayVersion } = await import("../src/update/version-scheme.js");
  assert.equal(displayVersion("27.1.0-beta.20261212"), "27.1 beta (Dec 12)");
});

test("first run remembers the provider it saved across Back, so Continue again edits it (#997)", async () => {
  const firstRun = await rendererSource("FirstRun.jsx");
  const connect = componentBody(firstRun, "ConnectScreen");
  const screens = componentBody(firstRun, "FirstRun");
  assert.doesNotMatch(connect, /const \[savedId, setSavedId\]/, "the connect screen keeps no id of its own: Back unmounts it");
  assert.match(connect, /if \(savedId\) fields\.id = savedId;/);
  assert.match(connect, /onSaved\(provider\.id\);/);
  assert.match(screens, /const \[savedId, setSavedId\] = useState\(null\);/);
  assert.match(screens, /<ConnectScreen [^>]*savedId=\{savedId\} onSaved=\{setSavedId\}/);
});
