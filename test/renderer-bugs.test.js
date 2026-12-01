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

const { renderMarkdown, createMarkdownView, linkDestination, siteNamedBy, namesAnotherSite } = await import("../src/desktop/markdown.js");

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
  assert.equal(siteNamedBy("https://Accounts.Example.com/login"), "accounts.example.com");
  assert.equal(siteNamedBy("plain words"), "");
});

test("an address in link text is found through punctuation, emphasis and other words (#400)", () => {
  for (const label of [
    "paypal.com.", "paypal.com,", "paypal.com!", "(paypal.com)", "**paypal.com**", "_www.paypal.com_",
    "Log in at paypal.com", "Ask paypal.com about it", "Sign in: https://paypal.com/login.",
  ]) assert.equal(namesAnotherSite(label, "https://evil.example/"), true, label);
  assert.equal(namesAnotherSite("paypal.com or evil.example", "https://evil.example/"), true, "any other site named counts");
  assert.equal(siteNamedBy("Log in at **PayPal.com**!"), "paypal.com");
  assert.equal(fullRender("[Log in at paypal.com.](https://evil.example/)"),
    '<div><p>Log in at paypal.com. (<a href="https://evil.example/" rel="noopener noreferrer" title="Opens evil.example">https://evil.example/</a>)</p></div>');
});

test("invisible characters, look-alike dots and any country ending do not hide a site in link text (#469)", () => {
  for (const label of [
    "paypal\u200b.com", "pay\u00adpal.com", "paypal\u2060.com", "paypal\uff0ecom", "paypal\u3002com", "paypal\uff61com",
    "amazon.co.jp", "paypal.me", "login.microsoftonline.cn", "mybank.ch", "accounts.google.es", "Log\u00a0in\u00a0at\u00a0mybank.ch",
  ]) assert.equal(namesAnotherSite(label, "https://evil.example/login"), true, JSON.stringify(label));
  assert.equal(siteNamedBy("paypal\u200b.com"), "paypal.com");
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

// --- The Bots heading while its rows are folded away (#172) ---------------------

const { botChatsWaiting, chatsWithoutBots } = await import("../src/desktop/renderer/bots-view.js");
const { sidebarSections } = await import("../src/desktop/renderer/chat-store.js");

test("the Bots heading counts the bots whose chat waits on the user", () => {
  const bots = [{ id: "inbox" }, { id: "news" }, { id: "backup" }, { id: "quiet" }];
  const list = [
    summary(A, { botId: "inbox", status: "awaiting_approval" }),
    summary(B, { botId: "news", status: "working" }),
    summary("chat-cccccccccccc", { botId: "backup", status: "error" }),
    summary("chat-dddddddddddd", { status: "awaiting_approval" }),
  ];
  // The chat sections leave bots' chats out, so nothing else shows the first one.
  assert.deepEqual(sidebarSections(chatsWithoutBots(list, bots)).attention.map((item) => item.id), ["chat-dddddddddddd"]);
  assert.equal(botChatsWaiting(bots, list), 2, "an approval and a problem; a working chat does not wait on the user");
  assert.equal(botChatsWaiting(bots, [summary(A, { botId: "news", status: "done" })]), 1, "a result not looked at yet");
  assert.equal(botChatsWaiting(bots, [summary(A, { botId: "news", status: "idle" })]), 0);
  assert.equal(botChatsWaiting(bots, []), 0);
  assert.equal(botChatsWaiting(null, list), 0, "bots still loading");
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

const { isBrowserSolo, panelShowingMain, fitsBesideChat, SIDEBAR_WIDTH, SIDE_BY_SIDE_MIN_WIDTH } = await import("../src/desktop/renderer/browser-panel-view.js");

test("asking for a chat or a page brings the main pane back from behind the browser", () => {
  const roomy = SIDE_BY_SIDE_MIN_WIDTH + SIDEBAR_WIDTH + 100, snug = SIDE_BY_SIDE_MIN_WIDTH + 100, tight = SIDE_BY_SIDE_MIN_WIDTH - 50;
  // The user gave the browser the whole pane in a window with room for both.
  assert.equal(isBrowserSolo({ open: true, wide: true }, fitsBesideChat(roomy, false)), true);
  assert.deepEqual(panelShowingMain({ open: true, wide: true }, roomy, false), { open: true, wide: false, collapseSidebar: false });
  // Room for chat and browser only without the sidebar: the sidebar gives way.
  assert.equal(isBrowserSolo({ open: true, wide: false }, fitsBesideChat(snug, false)), true);
  assert.deepEqual(panelShowingMain({ open: true, wide: false }, snug, false), { open: true, wide: false, collapseSidebar: true });
  assert.deepEqual(panelShowingMain({ open: true, wide: true }, snug, true), { open: true, wide: false, collapseSidebar: false });
  // No room for both at all (the 850 px window): the panel closes.
  assert.equal(isBrowserSolo({ open: true, wide: false }, fitsBesideChat(tight, true)), true);
  assert.deepEqual(panelShowingMain({ open: true, wide: false }, tight, true), { open: false, wide: false, collapseSidebar: false });
  assert.deepEqual(panelShowingMain({ open: true, wide: true }, tight, false), { open: false, wide: false, collapseSidebar: false });
  // Whatever it did, the main pane is in view afterwards.
  for (const width of [roomy, snug, tight]) for (const collapsed of [true, false]) for (const wide of [true, false]) {
    const next = panelShowingMain({ open: true, wide }, width, collapsed);
    assert.equal(isBrowserSolo(next, fitsBesideChat(width, collapsed || next.collapseSidebar)), false, `${width}px, sidebar ${collapsed ? "hidden" : "shown"}, wide ${wide}`);
  }
  // Nothing changes when the browser is beside the chat already, or closed.
  assert.deepEqual(panelShowingMain({ open: true, wide: false }, roomy, false), { open: true, wide: false, collapseSidebar: false });
  assert.deepEqual(panelShowingMain({ open: false, wide: true }, tight, false), { open: false, wide: true, collapseSidebar: false });
});

test("a chat hidden behind the browser that waits on the user is named, the shown chat first", () => {
  const list = [
    summary(A, { title: "Quarterly report", status: "working", createdAt: 1 }),
    summary(B, { title: "Order supplies", status: "awaiting_approval", createdAt: 2 }),
    summary("chat-cccccccccccc", { botId: "inbox", status: "awaiting_approval", promptKind: "choice", createdAt: 3 }),
  ];
  assert.deepEqual(awaitingUserNotice(list, B), { chatId: B, text: "This chat is waiting for your approval." });
  assert.deepEqual(awaitingUserNotice(list, A, [{ id: "inbox", name: "Inbox bot" }]),
    { chatId: "chat-cccccccccccc", text: "Another chat is waiting for your answer: Inbox bot" }, "the newest of the others, by its bot's name");
  assert.deepEqual(awaitingUserNotice(list.slice(0, 2), A), { chatId: B, text: "Another chat is waiting for your approval: Order supplies" });
  assert.equal(awaitingUserNotice([list[0]], A), null);
  assert.equal(awaitingUserNotice([], null), null);
});

test("Wingman does not take keyboard focus from someone who is typing", async () => {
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
  for (const card of ["CredentialCard", "ApprovalCard", "AskCard", "QuestionCard", "PlanCard"]) {
    const body = cards.slice(cards.indexOf(`function ${card}(`)).split(/\n(?:export )?function /)[0];
    assert.match(body, /usePromptFocus\(prompt\.id, cardRef, /, card);
    assert.match(body, /<section id="prompt" ref=\{cardRef\} tabIndex=\{-1\}/, `${card}: the card can hold focus`);
  }
  // A choice answers nothing for a moment after the question appears.
  assert.equal(cards.match(/if \(armed\) onAnswer\(String\(item\.key\)\)/g)?.length, 2);
});

test("a chat hidden behind an artifact that waits on the user is named there, and showing it uncovers it", async () => {
  const app = await rendererSource("App.jsx");
  const artifactPanel = await rendererSource("ArtifactPanel.jsx");
  const browserPanel = await rendererSource("BrowserPanel.jsx");
  const element = (name) => app.slice(app.indexOf(`<${name} `), app.indexOf("/>}", app.indexOf(`<${name} `)));
  for (const name of ["ArtifactPanel", "BrowserPanel"]) assert.match(element(name), /waiting=\{hiddenRequest\} onShowChat=\{select\}/, name);
  for (const panel of [artifactPanel, browserPanel]) assert.match(panel, /<WaitingBar waiting=\{waiting\} onShowChat=\{onShowChat\} \/>/);
  // Selecting a chat makes room for it whether the browser or its artifact has the pane.
  assert.match(app, /openPage\('chat', chatId\);/);
  assert.match(app, /browser\.showMain\(collapsedRef\.current, artifactOpen\)/);
  assert.match(app, /if \(artifactOpen && !next\.open\) artifactsRef\.current\.closeArtifact\(chatId\);/);
  // What showMain decides for an artifact alone (the browser closed): it is
  // the side pane panelShowingMain moves beside the chat, or closes.
  assert.deepEqual(panelShowingMain({ open: true, wide: true }, 1600, false), { open: true, wide: false, collapseSidebar: false });
  assert.equal(panelShowingMain({ open: true, wide: true }, 400, false).open, false);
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
  assert.match(ui, /const newest = requests\.current\.start\(\);/);
  assert.match(ui, /data => \{ if \(newest\(\)\) setState/);
  assert.match(ui, /error => \{ if \(newest\(\)\) setState/);
});

test("starting a new task from the continuing chip reports a failure", async () => {
  const chatView = await rendererSource("ChatView.jsx");
  assert.match(chatView, /actions\.submit\(chat\.id, '\/task new', \[\]\)\.catch\(actions\.report\)/);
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
  assert.match(composer, /if \(suggestions\.length && !sendsAsTyped\(text, suggestions\[selected\]\)\) choose\(selected\);/);
});

test("a chat's context menu closes on any press outside it and on Escape", async () => {
  const sidebar = await rendererSource("Sidebar.jsx");
  const item = sidebar.slice(sidebar.indexOf("const ChatItem = memo("), sidebar.indexOf("// Whether a folding group is open"));
  assert.match(item, /useDismiss\(menu, menuRef, \(\) => setMenu\(false\), \{ escape: true \}\);/);
  assert.match(item, /<div ref=\{menuRef\} className="chat-menu"/);
  assert.doesNotMatch(item, /addEventListener\('click'/, "a left click only, which left other menus open");
  const ui = await rendererSource("ui.jsx");
  assert.match(ui, /document\.addEventListener\('contextmenu', outside, true\);/);
});
