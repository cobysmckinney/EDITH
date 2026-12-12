// What the desktop window shows where (src/desktop/renderer/workspace-view.js):
// the rules useWorkspaceLayout and the chat handlers follow, without React.
import test from "node:test";
import assert from "node:assert/strict";

const { BROWSER_TAB, EMPTY_TABS, activateTab, artifactTab, chatTab, showBeside, storedTabs } = await import("../src/desktop/renderer/tabs-view.js");
const { SIDEBAR_WIDTH, SIDE_BY_SIDE_MIN_WIDTH } = await import("../src/desktop/renderer/browser-panel-view.js");
const view = await import("../src/desktop/renderer/workspace-view.js");
const { readTabs, sameTabs, sideLayout, visibleTabs, sidebarForPanel, tabsToKeep, tabsWithSelected, artifactsToggle, replaceSide, toggleSideWide,
  reusableChat, idleChatId, placeToShow } = view;
const { escapeGoesBack } = await import("../src/desktop/renderer/place-keys.js");

const A = "chat-00000000000a", B = "chat-00000000000b";
const open = (...keys) => keys.reduce((state, key) => activateTab(state, key), EMPTY_TABS);
// Window widths: room for both panes with the sidebar, only without it, and not at all.
const ROOMY = SIDE_BY_SIDE_MIN_WIDTH + SIDEBAR_WIDTH + 100, SNUG = SIDE_BY_SIDE_MIN_WIDTH + 100, TIGHT = SIDE_BY_SIDE_MIN_WIDTH - 50;
const DOC = artifactTab(A, 0, "a1");

test("the saved tabs are read back, and anything unreadable gives none", () => {
  const state = showBeside(open(chatTab(B), chatTab(A)), BROWSER_TAB);
  const restored = readTabs(JSON.stringify(storedTabs(state)));
  assert.ok(sameTabs(restored, state));
  for (const bad of [null, "", "{", "[]", "\"chat\"", "{\"keys\":7}"]) assert.deepEqual(readTabs(bad), EMPTY_TABS, String(bad));
  assert.equal(sameTabs(state, activateTab(state, chatTab(B))), false, "another tab in front");
  assert.equal(sameTabs(open(chatTab(A), chatTab(B)), open(chatTab(B), chatTab(A))), false, "the order counts");
});

test("the browser or a document sits beside the chat when there is room, and otherwise has the whole place", () => {
  const chatOnly = open(chatTab(A));
  assert.deepEqual(sideLayout(chatOnly, ROOMY, false), { wantsBeside: false, sideInFront: false, besideShown: false, besideCovers: false, sideKey: null, solo: false });
  const beside = showBeside(chatOnly, BROWSER_TAB);
  assert.deepEqual(sideLayout(beside, ROOMY, false), { wantsBeside: true, sideInFront: false, besideShown: true, besideCovers: false, sideKey: BROWSER_TAB, solo: false });
  assert.equal(sideLayout(beside, SNUG, true).besideShown, true, "without the sidebar it fits");
  assert.deepEqual(sideLayout(beside, SNUG, false), { wantsBeside: true, sideInFront: false, besideShown: false, besideCovers: true, sideKey: BROWSER_TAB, solo: true });
  const inFront = activateTab(chatOnly, DOC);
  assert.deepEqual(sideLayout(inFront, ROOMY, false), { wantsBeside: false, sideInFront: true, besideShown: false, besideCovers: false, sideKey: DOC, solo: true });
  // What is on screen, as the browser button and the Files button see it.
  assert.deepEqual(visibleTabs(chatOnly, ROOMY, false), [chatTab(A)]);
  assert.deepEqual(visibleTabs(beside, ROOMY, false), [chatTab(A), BROWSER_TAB]);
  assert.deepEqual(visibleTabs(beside, SNUG, false), [BROWSER_TAB], "too narrow: the browser covers the chat");
  assert.deepEqual(visibleTabs(inFront, TIGHT, true), [DOC]);
});

test("a place opens over the chat: the browser beside stays, one in front is covered", () => {
  const beside = showBeside(open(chatTab(A)), BROWSER_TAB);
  assert.deepEqual(sideLayout(beside, ROOMY, false, "settings"), sideLayout(beside, ROOMY, false), "the browser stays beside the place");
  assert.deepEqual(visibleTabs(beside, ROOMY, false, "history"), [chatTab(A), BROWSER_TAB]);
  const inFront = activateTab(open(chatTab(A)), BROWSER_TAB);
  assert.deepEqual(sideLayout(inFront, ROOMY, false, "settings"), { wantsBeside: false, sideInFront: false, besideShown: false, besideCovers: false, sideKey: null, solo: false });
  assert.deepEqual(visibleTabs(inFront, ROOMY, false, "settings"), [], "the browser is under the place: its button opens it again");
});

test("a place opens only when it is one this platform has", () => {
  for (const place of ["settings", "history", "skills", "memory", "help", "bots"]) assert.equal(placeToShow(place, { windowsAdmin: false }), place);
  // Schedule is the Bots page's Upcoming view (#757): navigate turns it into
  // Bots before a place is chosen, so it is not a place of its own.
  assert.equal(placeToShow("schedule", { windowsAdmin: false }), null);
  // The Windows admin places need the pack; before the overview arrives they open (the page checks again).
  assert.equal(placeToShow("scripts", { windowsAdmin: false }), null);
  assert.equal(placeToShow("changes", { windowsAdmin: false }), null);
  assert.equal(placeToShow("changes", { windowsAdmin: true }), "changes");
  assert.equal(placeToShow("scripts", null), "scripts");
  for (const other of ["chat", "browser", "artifact", "usage", "none", "nowhere", "__proto__", undefined]) assert.equal(placeToShow(other, null), null, String(other));
});

test("the sidebar gives way to a panel beside only when that makes it fit, and comes back after", () => {
  const base = { wantsBeside: true, sideInFront: false, collapsed: false, hiddenForPanel: false };
  assert.equal(sidebarForPanel({ ...base, windowWidth: SNUG }), "hide");
  assert.equal(sidebarForPanel({ ...base, windowWidth: ROOMY }), null, "room enough with the sidebar");
  assert.equal(sidebarForPanel({ ...base, windowWidth: TIGHT }), null, "hiding it would not make room");
  assert.equal(sidebarForPanel({ ...base, collapsed: true, windowWidth: SNUG }), null, "already hidden");
  const after = { wantsBeside: false, sideInFront: false, collapsed: true, windowWidth: SNUG };
  assert.equal(sidebarForPanel({ ...after, hiddenForPanel: true }), "show");
  assert.equal(sidebarForPanel({ ...after, hiddenForPanel: false }), null, "the user hid it: it stays hidden");
  assert.equal(sidebarForPanel({ ...after, sideInFront: true, hiddenForPanel: true }), null, "the panel is still on screen");
});

test("tabs of closed chats and gone documents close", () => {
  const chats = {
    [A]: { id: A, conversation: 1, hydrated: true, artifacts: [{ id: "a1" }] },
    [B]: { id: B, conversation: 0, hydrated: false, artifacts: [] },
  };
  // At launch the list is complete: a restored tab of a chat not in it closes.
  const atLaunch = tabsToKeep({ open: new Set([A]), seen: null, chats });
  assert.equal(atLaunch(chatTab(A)), true);
  assert.equal(atLaunch(chatTab(B)), false);
  // Later, a chat closes only once it left the list: a new one may have its tab first.
  const later = tabsToKeep({ open: new Set([A]), seen: new Set([A, B]), chats });
  assert.equal(later(chatTab(B)), false);
  assert.equal(tabsToKeep({ open: new Set([A]), seen: new Set([A]), chats })(chatTab(B)), true);
  // Documents: of the chat's current conversation, and still in its list (once loaded).
  const keep = tabsToKeep({ open: new Set([A, B]), seen: new Set([A, B]), chats });
  assert.equal(keep(artifactTab(A, 1, "a1")), true);
  assert.equal(keep(artifactTab(A, 1, "a2")), false);
  assert.equal(keep(artifactTab(A, 0, "a1")), false, "an earlier conversation's document");
  assert.equal(keep(artifactTab(B, 0, "a4")), true, "not loaded yet: kept");
  assert.equal(keep(artifactTab("chat-00000000000c", 0, "a1")), false);
  assert.equal(keep(BROWSER_TAB), true);
});

test("the chat the main process makes active comes to the front unless the browser or a document is in front", () => {
  const onBrowser = open(chatTab(A), BROWSER_TAB);
  const behind = tabsWithSelected(onBrowser, B, false);
  assert.equal(behind.active, BROWSER_TAB, "the browser stays in front");
  assert.ok(behind.keys.includes(chatTab(B)));
  assert.equal(tabsWithSelected(onBrowser, B, true).active, chatTab(B), "after closing the chat in front it follows");
  assert.equal(tabsWithSelected(open(chatTab(A)), B, false).active, chatTab(B));
  assert.equal(tabsWithSelected(EMPTY_TABS, B, false).active, chatTab(B));
});

test("the Files button closes the chat's document on screen, or shows the last one shown, or the newest", () => {
  const artifacts = [{ id: "a1" }, { id: "a2" }, { id: "a3" }];
  assert.deepEqual(artifactsToggle([chatTab(A), artifactTab(A, 0, "a2")], A, artifacts, "a1"), { close: artifactTab(A, 0, "a2") });
  assert.deepEqual(artifactsToggle([chatTab(A), artifactTab(B, 0, "a2")], A, artifacts, "a1"), { show: "a1" }, "another chat's document does not count");
  assert.deepEqual(artifactsToggle([chatTab(A)], A, artifacts, undefined), { show: "a3" });
  assert.deepEqual(artifactsToggle([chatTab(A)], A, artifacts, "a9"), { show: "a3" }, "the last one shown is gone");
  assert.equal(artifactsToggle([chatTab(A)], A, [], undefined), null);
});

test("picking another document replaces the one shown, beside or in front, and the split button moves it", () => {
  const first = artifactTab(A, 0, "a1"), second = artifactTab(A, 0, "a2");
  const beside = showBeside(open(chatTab(A)), first);
  const replaced = replaceSide(beside, first, second);
  assert.equal(replaced.active, chatTab(A));
  assert.equal(replaced.beside, second);
  assert.ok(!replaced.keys.includes(first));
  const inFront = activateTab(open(chatTab(A)), first);
  const front = replaceSide(inFront, first, second);
  assert.equal(front.active, second);
  assert.ok(!front.keys.includes(first));
  // Split: in front it goes beside the chat last in front; beside, it comes to the front.
  const split = toggleSideWide(inFront, first);
  assert.equal(split.active, chatTab(A));
  assert.equal(split.beside, first);
  assert.equal(toggleSideWide(split, first).active, first);
});

test("a new or resumed conversation takes over the shown chat only when it is empty, idle and nobody's", () => {
  const chat = (over = {}) => ({ id: A, entries: [], busy: false, prompt: null, ...over });
  const store = (shown, listed = {}) => ({ chats: { [A]: shown }, list: [{ id: A, ...listed }], selectedChatId: A });
  assert.equal(reusableChat(store(chat())).id, A);
  assert.equal(reusableChat(store(chat({ entries: [{ id: 1 }] }))), null);
  assert.equal(reusableChat(store(chat({ busy: true }))), null);
  assert.equal(reusableChat(store(chat({ prompt: { id: "p" } }))), null);
  assert.equal(reusableChat(store(chat(), { botId: "inbox" })), null, "a bot's chat keeps to its bot");
  assert.equal(reusableChat(store(chat(), { sessionId: "s1" })), null, "still opening its saved conversation");
  assert.equal(reusableChat({ chats: {}, list: [], selectedChatId: null }), null);
});

test("deleting a saved conversation runs in the shown chat if it is idle, else the first idle one", () => {
  const chats = { [A]: { busy: true }, [B]: { busy: false, prompt: null } };
  const list = [{ id: A }, { id: B }];
  assert.equal(idleChatId({ chats, list, selectedChatId: A }), B);
  assert.equal(idleChatId({ chats, list, selectedChatId: B }), B);
  assert.equal(idleChatId({ chats: { ...chats, [B]: { prompt: { id: "p" } } }, list, selectedChatId: A }), undefined);
  assert.equal(idleChatId({ chats: {}, list: [], selectedChatId: null }), undefined);
});

test("Escape on a place goes back to the chat unless a field, a menu, a dialog or a handler has it", () => {
  // A stand-in element and document: closest() finds a field around the
  // target, querySelector() something open over the window.
  const element = (field = false) => ({ closest: () => (field ? {} : null) });
  const doc = (open = false) => ({ querySelector: () => (open ? {} : null) });
  const key = (over = {}) => ({ key: "Escape", defaultPrevented: false, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, target: element(), ...over });
  assert.equal(escapeGoesBack(key(), doc()), true);
  assert.equal(escapeGoesBack(key({ target: null }), doc()), true, "nothing focused");
  assert.equal(escapeGoesBack(key({ key: "Enter" }), doc()), false);
  assert.equal(escapeGoesBack(key({ defaultPrevented: true }), doc()), false, "a handler took the key");
  assert.equal(escapeGoesBack(key({ target: element(true) }), doc()), false, "typing in a field");
  assert.equal(escapeGoesBack(key(), doc(true)), false, "a menu, dialog or the tour is open");
  assert.equal(escapeGoesBack(key({ shiftKey: true }), doc()), false);
});
