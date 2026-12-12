// The desktop window's tabs: chats, Wingman's browser and documents open as
// tabs, and the browser or a document can sit beside the tab in front.
// Places (Settings, History...) are never tabs (#745).
import test from "node:test";
import assert from "node:assert/strict";

const tabs = await import("../src/desktop/renderer/tabs-view.js");
const { BROWSER_TAB, EMPTY_TABS, MAX_TABS, activateTab, addTab, artifactTab, chatTab, closeTab, pageOf, parseTab, pruneTabs,
  restoredTabs, showBeside, storedTabs, tabAfterShortcut, canSitBeside, hideBeside } = tabs;

const A = "chat-00000000000a", B = "chat-00000000000b", C = "chat-00000000000c";
const open = (...keys) => keys.reduce((state, key) => activateTab(state, key), EMPTY_TABS);

test("a tab key names a chat, the browser or a document, and nothing else", () => {
  assert.deepEqual(parseTab(chatTab(A)), { kind: "chat", chatId: A });
  assert.deepEqual(parseTab(BROWSER_TAB), { kind: "browser" });
  assert.deepEqual(parseTab(artifactTab(A, 2, "a7")), { kind: "artifact", chatId: A, conversation: 2, artifactId: "a7" });
  for (const bad of [null, "", "chat:", "chat:x", `chat:${A}:1`, "page:settings", "page:history", "page:nowhere", "page:__proto__",
    `artifact:${A}:x:a1`, `artifact:${A}:1:b1`, "browser:1"]) {
    assert.equal(parseTab(bad), null, String(bad));
  }
  assert.equal(pageOf(chatTab(A)), "chat");
  assert.equal(pageOf("page:memory"), null, "a place is not a tab");
  assert.equal(pageOf(BROWSER_TAB), "browser");
  assert.equal(pageOf(artifactTab(A, 0, "a1")), "artifact");
  assert.equal(pageOf(null), null);
  assert.equal(canSitBeside(BROWSER_TAB), true);
  assert.equal(canSitBeside(artifactTab(A, 0, "a1")), true);
  assert.equal(canSitBeside(chatTab(A)), false, "a chat has one place in the window");
});

test("opening a tab puts it after the one in front and brings it forward; opening it again only brings it forward", () => {
  let state = open(chatTab(A), chatTab(B));
  assert.deepEqual(state.keys, [chatTab(A), chatTab(B)]);
  state = activateTab(state, chatTab(A));
  state = activateTab(state, BROWSER_TAB);
  assert.deepEqual(state.keys, [chatTab(A), BROWSER_TAB, chatTab(B)], "next to the tab it was opened from");
  assert.equal(state.active, BROWSER_TAB);
  state = activateTab(state, chatTab(B));
  assert.deepEqual(state.keys, [chatTab(A), BROWSER_TAB, chatTab(B)], "no second tab");
  assert.equal(activateTab(state, "page:settings"), state, "a place never opens as a tab");
  const behind = addTab(state, chatTab(C));
  assert.equal(behind.active, chatTab(B), "added behind the tab in front");
  assert.ok(behind.keys.includes(chatTab(C)));
  assert.equal(activateTab(state, "nonsense"), state);
});

test("the browser and documents sit beside the chat in front, never in two places", () => {
  let state = open(chatTab(A));
  state = showBeside(state, BROWSER_TAB);
  assert.equal(state.active, chatTab(A));
  assert.equal(state.beside, BROWSER_TAB);
  // A document takes the side pane; the browser's tab stays open.
  state = showBeside(state, artifactTab(A, 0, "a1"));
  assert.equal(state.beside, artifactTab(A, 0, "a1"));
  assert.ok(state.keys.includes(BROWSER_TAB));
  // Brought to the front, the beside tab leaves the side pane.
  state = activateTab(state, artifactTab(A, 0, "a1"));
  assert.equal(state.active, artifactTab(A, 0, "a1"));
  assert.equal(state.beside, null);
  // From the front, beside again: the chat last in front comes back.
  state = showBeside(state, artifactTab(A, 0, "a1"));
  assert.deepEqual([state.active, state.beside], [chatTab(A), artifactTab(A, 0, "a1")]);
  assert.equal(showBeside(state, chatTab(B)), state, "a chat never sits beside");
  // Two documents are never on screen at once: the window has one view for them.
  state = activateTab(showBeside(open(chatTab(A)), artifactTab(A, 0, "a1")), artifactTab(A, 0, "a2"));
  assert.equal(state.beside, null);
  // Hiding the side pane keeps the tab.
  const hidden = hideBeside(showBeside(open(chatTab(A)), BROWSER_TAB));
  assert.deepEqual([hidden.active, hidden.beside, hidden.keys.includes(BROWSER_TAB)], [chatTab(A), null, true]);
  assert.equal(hideBeside(hidden), hidden);
  // With nothing to sit beside, the browser comes to the front.
  assert.equal(showBeside(EMPTY_TABS, BROWSER_TAB).active, BROWSER_TAB);
});

test("closing a tab goes back to the chat last in front, else to a neighbour", () => {
  let state = open(chatTab(A), chatTab(B), BROWSER_TAB);
  assert.equal(state.lastMain, chatTab(B));
  state = closeTab(state, BROWSER_TAB);
  assert.equal(state.active, chatTab(B), "back to the chat");
  state = open(chatTab(A), chatTab(B), chatTab(C));
  state = activateTab(state, chatTab(B));
  state = closeTab(state, chatTab(B));
  assert.equal(state.active, chatTab(C), "the neighbour on the right");
  state = closeTab(state, chatTab(C));
  assert.equal(state.active, chatTab(A));
  state = closeTab(state, chatTab(A));
  assert.deepEqual(state, { keys: [], active: null, beside: null, lastMain: null, lastBeside: null });
  // The browser took the document's place beside the chat: closing it brings the document back.
  const document = artifactTab(A, 0, "a1");
  state = closeTab(showBeside(showBeside(open(chatTab(A)), document), BROWSER_TAB), BROWSER_TAB);
  assert.deepEqual([state.active, state.beside, state.lastBeside], [chatTab(A), document, null]);
  // Closing the beside tab empties the side pane only.
  state = closeTab(showBeside(open(chatTab(A)), BROWSER_TAB), BROWSER_TAB);
  assert.deepEqual([state.active, state.beside], [chatTab(A), null]);
  assert.equal(closeTab(state, chatTab(C)), state, "a tab that is not open");
});

test("tabs of closed chats and stale documents are pruned", () => {
  let state = showBeside(open(chatTab(A), chatTab(B)), artifactTab(B, 0, "a1"));
  state = pruneTabs(state, key => parseTab(key).chatId !== B);
  assert.deepEqual(state.keys, [chatTab(A)]);
  assert.deepEqual([state.active, state.beside], [chatTab(A), null]);
});

test("Ctrl+Tab and Ctrl+1..9 go along the strip and wrap around", () => {
  const state = activateTab(open(chatTab(A), chatTab(B), BROWSER_TAB), chatTab(A));
  assert.equal(tabAfterShortcut(state, { step: 1 }), chatTab(B));
  assert.equal(tabAfterShortcut(state, { step: -1 }), BROWSER_TAB, "wraps to the end");
  assert.equal(tabAfterShortcut(state, { index: 2 }), BROWSER_TAB);
  assert.equal(tabAfterShortcut(state, { index: 8 }), null, "no ninth tab");
  assert.equal(tabAfterShortcut(EMPTY_TABS, { step: 1 }), null);
});

test("the open tabs are kept across launches, without documents or anything unknown", () => {
  const state = showBeside(open(chatTab(B), chatTab(A)), artifactTab(A, 3, "a2"));
  const stored = JSON.parse(JSON.stringify(storedTabs(state)));
  assert.deepEqual(stored.keys, [chatTab(B), chatTab(A)], "a document's key counts this window's conversations");
  assert.equal(stored.beside, null);
  assert.deepEqual(restoredTabs(stored), { keys: [chatTab(B), chatTab(A)], active: chatTab(A), beside: null, lastMain: chatTab(A), lastBeside: null });
  assert.deepEqual(restoredTabs({ keys: ["evil", 7, BROWSER_TAB, BROWSER_TAB], active: "evil", beside: BROWSER_TAB }),
    { keys: [BROWSER_TAB], active: BROWSER_TAB, beside: null, lastMain: null, lastBeside: null });
  for (const bad of [null, "x", { keys: "x" }, []]) assert.deepEqual(restoredTabs(bad), EMPTY_TABS);
});

test("a layout saved with page tabs (before Wingman 27) loads without them", () => {
  // Settings was in front with the browser beside it, History open behind.
  const saved = { keys: [chatTab(A), "page:history", "page:settings", BROWSER_TAB], active: "page:settings", beside: BROWSER_TAB,
    lastMain: "page:settings", lastBeside: null };
  const restored = restoredTabs(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(restored.keys, [chatTab(A), BROWSER_TAB]);
  assert.equal(restored.active, chatTab(A), "the chat comes to the front in the page's place");
  assert.equal(restored.beside, BROWSER_TAB, "the browser stays beside it");
  assert.equal(restored.lastMain, null);
  assert.ok(!storedTabs(restored).keys.some(key => key.startsWith("page:")), "and saves none again");
});

test("too many tabs close the oldest chat tab that is not on screen", () => {
  let state = EMPTY_TABS;
  for (let i = 0; i < MAX_TABS + 3; i++) state = activateTab(state, chatTab(`chat-${String(i).padStart(12, "0")}`));
  assert.equal(state.keys.length, MAX_TABS);
  assert.equal(state.active, chatTab(`chat-${String(MAX_TABS + 2).padStart(12, "0")}`));
  assert.ok(!state.keys.includes(chatTab("chat-000000000000")), "the oldest went first");
});
