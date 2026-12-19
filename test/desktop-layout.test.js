// What the desktop window shows where: the right panel's rules
// (src/desktop/renderer/panel-view.js, #754) and the main area's
// (workspace-view.js), which useWorkspaceLayout and the chat handlers
// follow, without React. There is no tab strip.
import test from "node:test";
import assert from "node:assert/strict";

const { SIDEBAR_WIDTH, SIDE_BY_SIDE_MIN_WIDTH } = await import("../src/desktop/renderer/browser-panel-view.js");
const { reusableChat, idleChatId, placeToShow } = await import("../src/desktop/renderer/workspace-view.js");
const panels = await import("../src/desktop/renderer/panel-view.js");
const { CLOSED_PANEL, readPanel, storedPanel, samePanel, togglePanel, showPanel, closePanel, toggleWide, backToChat, panelLayout, sidebarForPanel,
  closeFrontAction, filesArtifact, pickedKey } = panels;
const { escapeGoesBack } = await import("../src/desktop/renderer/place-keys.js");
const { withBrowserWaits, chatStatusView, waitingOnUser } = await import("../src/desktop/renderer/chat-store.js");
const { historyRows, groupHistory } = await import("../src/desktop/renderer/history-view.js");
const { browserViewOf } = await import("../src/desktop/renderer/browser-panel-view.js");

const A = "chat-00000000000a", B = "chat-00000000000b", C = "chat-00000000000c", D = "chat-00000000000d";
// Window widths: room for both panes with the sidebar, only without it, and not at all.
const ROOMY = SIDE_BY_SIDE_MIN_WIDTH + SIDEBAR_WIDTH + 100, SNUG = SIDE_BY_SIDE_MIN_WIDTH + 100, TIGHT = SIDE_BY_SIDE_MIN_WIDTH - 50;
const BROWSER = { open: true, kind: "browser", wide: false };

test("the panel is kept across launches, and a layout saved with tabs by an earlier release loads without errors", () => {
  for (const panel of [CLOSED_PANEL, BROWSER, { open: true, kind: "files", wide: true }]) assert.ok(samePanel(readPanel(storedPanel(panel)), panel));
  for (const bad of [null, "", "{", "[]", "\"browser\"", "7"]) assert.deepEqual(readPanel(bad), CLOSED_PANEL, String(bad));
  assert.deepEqual(readPanel(JSON.stringify({ open: true, kind: "rdp", wide: true })), CLOSED_PANEL);
  assert.deepEqual(readPanel(JSON.stringify({ open: true, kind: "nowhere", wide: "yes" })), BROWSER, "unknown values fall back");
  assert.deepEqual(readPanel(JSON.stringify({ open: false, kind: "files", wide: true })), { open: false, kind: "files", wide: false });
  // Before 27.1 the window saved tabs ("edith.tabs"): the browser beside the chat, or in front.
  const tabs = (over) => JSON.stringify({ keys: [`chat:${A}`, "browser"], active: `chat:${A}`, beside: null, lastMain: `chat:${A}`, lastBeside: null, ...over });
  assert.deepEqual(readPanel(null, tabs({ beside: "browser" })), BROWSER);
  assert.deepEqual(readPanel(null, tabs({ active: "browser" })), { open: true, kind: "browser", wide: true });
  assert.deepEqual(readPanel(null, tabs({})), CLOSED_PANEL, "the browser's tab was open but not on screen");
  assert.deepEqual(readPanel(null, JSON.stringify({ keys: [`chat:${A}`, "page:settings"], active: "page:settings" })), CLOSED_PANEL, "page tabs of 6.x");
  for (const bad of [null, "", "{", "[]", "{\"keys\":7}", "{\"keys\":[\"browser\"],\"beside\":{}}"]) assert.doesNotThrow(() => readPanel(null, bad), String(bad));
  assert.deepEqual(readPanel(storedPanel(CLOSED_PANEL), tabs({ beside: "browser" })), CLOSED_PANEL, "the panel's own saved state wins");
});

test("the header's buttons and the switch open, change and close the panel", () => {
  assert.deepEqual(togglePanel(CLOSED_PANEL, "browser"), BROWSER);
  assert.deepEqual(togglePanel(BROWSER, "browser"), CLOSED_PANEL);
  assert.deepEqual(togglePanel(BROWSER, "files"), { open: true, kind: "files", wide: false }, "Files on the browser switches");
  assert.deepEqual(showPanel({ ...BROWSER, wide: true }, "files"), { open: true, kind: "files", wide: true }, "the switch keeps the whole window");
  assert.deepEqual(showPanel(BROWSER, "nowhere"), BROWSER);
  assert.deepEqual(closePanel({ ...BROWSER, wide: true }), { open: false, kind: "browser", wide: false }, "it opens beside the chat next time");
  assert.deepEqual(toggleWide(BROWSER), { ...BROWSER, wide: true });
  assert.deepEqual(toggleWide(CLOSED_PANEL), CLOSED_PANEL);
});

test("the panel sits beside the chat when there is room, and otherwise has the whole place", () => {
  const at = (panel, windowWidth, collapsed = false, place = null) => panelLayout(panel, { windowWidth, collapsed, place });
  assert.deepEqual(at(CLOSED_PANEL, ROOMY), { shown: false, solo: false, beside: false, wantsBeside: false, inFront: false });
  assert.deepEqual(at(BROWSER, ROOMY), { shown: true, solo: false, beside: true, wantsBeside: true, inFront: false });
  assert.equal(at(BROWSER, SNUG, true).beside, true, "without the sidebar it fits");
  assert.deepEqual(at(BROWSER, SNUG), { shown: true, solo: true, beside: false, wantsBeside: true, inFront: false }, "the sidebar takes the room until it gives way");
  assert.deepEqual(at({ ...BROWSER, wide: true }, ROOMY), { shown: true, solo: true, beside: false, wantsBeside: false, inFront: true });
  assert.equal(at(BROWSER, TIGHT, true).solo, true, "a narrow window: the panel has the whole place");
  // A place: the panel beside stays beside it; one with the whole place is covered.
  assert.deepEqual(at(BROWSER, ROOMY, false, "settings"), at(BROWSER, ROOMY));
  assert.equal(at({ ...BROWSER, wide: true }, ROOMY, false, "settings").shown, false);
  assert.equal(at(BROWSER, TIGHT, true, "history").shown, false);
});

test("Chat in a panel with the whole place brings the chat back, beside the panel when there is room", () => {
  assert.deepEqual(backToChat({ ...BROWSER, wide: true }, true), BROWSER);
  assert.deepEqual(backToChat({ ...BROWSER, wide: true }, false), CLOSED_PANEL, "no room for both: the panel closes");
  assert.deepEqual(backToChat(BROWSER, false), CLOSED_PANEL);
  assert.deepEqual(backToChat(CLOSED_PANEL, true), CLOSED_PANEL);
});

test("the sidebar gives way to a panel beside only when that makes it fit, and comes back after", () => {
  const base = { wantsBeside: true, collapsed: false, hiddenForPanel: false };
  assert.equal(sidebarForPanel({ ...base, windowWidth: SNUG }), "hide");
  assert.equal(sidebarForPanel({ ...base, windowWidth: ROOMY }), null, "room enough with the sidebar");
  assert.equal(sidebarForPanel({ ...base, windowWidth: TIGHT }), null, "hiding it would not make room");
  assert.equal(sidebarForPanel({ ...base, collapsed: true, windowWidth: SNUG }), null, "already hidden");
  const after = { wantsBeside: false, collapsed: true, windowWidth: SNUG };
  assert.equal(sidebarForPanel({ ...after, hiddenForPanel: true }), "show");
  assert.equal(sidebarForPanel({ ...after, hiddenForPanel: false }), null, "the user hid it: it stays hidden");
  const split = { wantsBeside: true, collapsed: true, hiddenForPanel: true };
  assert.equal(sidebarForPanel({ ...split, windowWidth: SIDE_BY_SIDE_MIN_WIDTH }), null);
  assert.equal(sidebarForPanel({ ...split, windowWidth: SIDE_BY_SIDE_MIN_WIDTH + SIDEBAR_WIDTH - 1 }), null);
  for (const windowWidth of [SIDE_BY_SIDE_MIN_WIDTH - 1, SIDE_BY_SIDE_MIN_WIDTH + SIDEBAR_WIDTH]) {
    assert.equal(sidebarForPanel({ ...split, windowWidth }), "show", "resizing frees the borrowed space");
    assert.equal(sidebarForPanel({ ...split, windowWidth, hiddenForPanel: false }), null, "the user's preference survives resizing");
  }
});

test("Ctrl+W goes back from a place, otherwise closes the panel, otherwise does nothing", () => {
  assert.equal(closeFrontAction({ place: "settings", panelShown: true }), "back");
  assert.equal(closeFrontAction({ place: null, panelShown: true }), "close-panel");
  assert.equal(closeFrontAction({ place: null, panelShown: false }), null, "Done stays a deliberate click");
});

test("History joins live work to saved aliases and keeps unsaved drafts and requests reachable", () => {
  const saved = [{ id: "manual", ids: ["manual", "auto"], title: "First task", kept: true },
    { id: "second", title: "Earlier task" }, { id: "archive", title: "Finished work" }];
  const list = [
    { id: A, status: "idle", sessionId: "auto" },
    { id: B, status: "awaiting_approval", sessionId: "second" },
    { id: C, status: "idle" },
    { id: D, status: "idle", sessionId: "archive", settled: true, settledAuto: true },
    { id: "bot", status: "awaiting_approval", botId: "inbox" },
    { id: "pending", status: "working", phase: "Reading a document" },
    { id: "unsaved", status: "idle" },
    { id: "blank", status: "idle" },
  ];
  const drafts = { [C]: { attachments: [{ id: "image-1" }] }, unsaved: { text: "A fresh draft" } };
  const rows = historyRows(saved, list, [{ id: "inbox" }], id => drafts[id]);
  const groups = groupHistory(rows);
  assert.deepEqual(groups.map(group => group.name), ["Needs you", "In progress", "Drafts", "Pinned", "Earlier"]);
  assert.deepEqual(groups[0].items.map(item => item.workId), [B], "the specialist already has its own row");
  assert.equal(groups[0].items[0].label, "Needs approval");
  assert.equal(groups[1].items[0].label, "Reading a document");
  assert.deepEqual(groups[2].items.map(item => item.title), ["Unsent attachment", "A fresh draft"]);
  assert.ok(groups[2].items.every(item => item.temporary && item.workId));
  assert.equal(groups[3].items[0].workId, A);
  assert.equal(rows.filter(item => item.workId === A).length, 1, "a manual save and recovery copy share one entry");
  assert.equal(groups[4].items[0].workId, null, "reopen a finished session through the normal resume path");
  assert.equal(groups[4].items[0].place, "Done automatically after idle days");
  assert.equal(rows.length, 6, "an untouched blank Orion session adds no row");
  const unsent = historyRows(saved, list, [{ id: "inbox" }], id => id === D && { text: "Append to finished work" });
  assert.equal(unsent.find(row => row.workId === D).group, "Drafts", "a draft after Done stays reachable");
});

test("History matches a manual save even when recovery is off and its record id differs", () => {
  const live = { id: A, sessionId: "unwritten", conversationId: "work1", customTitle: true, title: "A label" };
  const saved = [{ id: "manual", ids: ["manual"], conversationId: "work1" }];
  const rows = historyRows(saved, [live], []);
  assert.deepEqual(rows.map(({ id, workId, title }) => [id, workId, title]), [["manual", A, "A label"]]);
  assert.equal(historyRows([], [{ ...live, active: true }], []).length, 0, "removing a save leaves the current messages on Orion");
  assert.equal(historyRows([], [live], [])[0].title, live.title, "unsaved work is reachable once it leaves the foreground");
});

test("the Files panel shows the document last picked in this conversation of the chat, else the newest", () => {
  const chat = { id: A, conversation: 0, artifacts: [{ id: "a1" }, { id: "a2" }, { id: "a3" }] };
  assert.equal(filesArtifact(chat, null).id, "a3");
  assert.equal(filesArtifact(chat, "a1").id, "a1");
  assert.equal(filesArtifact(chat, "a9").id, "a3", "one no longer in the chat");
  assert.equal(filesArtifact({ ...chat, artifacts: [] }, "a1"), null);
  assert.equal(filesArtifact(null, "a1"), null);
  assert.equal(pickedKey(chat), `${A}:0`);
  assert.notEqual(pickedKey({ ...chat, conversation: 1 }), pickedKey(chat), "a new conversation numbers its documents from a1 again");
  assert.equal(pickedKey(null), "");
});

test("a chat whose browser waits on the user is marked Needs you, saying for what (#809)", () => {
  // The browser's state lists them, checked: chat ids and known kinds only.
  const view = browserViewOf({ tabs: [], waiting: [{ chat: B, kind: "handoff" }, { chat: C, kind: "certificate" }, { chat: "../x", kind: "dialog" }, { chat: D, kind: "cookie" }, null] });
  assert.deepEqual(view.waiting, [{ chat: B, kind: "handoff" }, { chat: C, kind: "certificate" }]);
  assert.deepEqual(browserViewOf({ tabs: [] }).waiting, []);
  const list = [{ id: A, status: "idle", createdAt: 1 }, { id: B, status: "working", createdAt: 2 }, { id: C, status: "awaiting_approval", createdAt: 3 }];
  assert.equal(withBrowserWaits(list, []), list, "the same list when nothing waits");
  const marked = withBrowserWaits(list, view.waiting);
  const requests = groupHistory(historyRows([], marked, []));
  assert.equal(requests[0].name, "Needs you");
  assert.deepEqual(requests[0].items.map(item => item.workId).sort(), [B, C]);
  assert.equal(waitingOnUser(marked), 2);
  assert.deepEqual(chatStatusView(marked[1]), { status: "awaiting_approval", tone: "attention", label: "Needs you in its browser" });
  assert.equal(chatStatusView({ ...marked[0], browserWait: "certificate" }).label, "Choose a certificate in its browser");
  assert.equal(chatStatusView({ ...marked[0], browserWait: "dialog" }).label, "A page in its browser asks you");
  assert.equal(chatStatusView(marked[2]).label, "Needs approval", "an approval in the chat says so first");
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

test("a new or resumed conversation takes over the shown chat only when it is empty, idle and nobody's", () => {
  const chat = (over = {}) => ({ id: A, entries: [], busy: false, prompt: null, ...over });
  const store = (shown, listed = {}) => ({ chats: { [A]: shown }, list: [{ id: A, ...listed }], selectedChatId: A });
  assert.equal(reusableChat(store(chat())).id, A);
  assert.equal(reusableChat(store(chat()), { text: "Draft" }), null);
  assert.equal(reusableChat(store(chat()), { attachments: [{ id: "img-1" }] }), null);
  assert.equal(reusableChat(store(chat({ restoreInput: { text: "Unsent" } }))), null);
  assert.equal(reusableChat(store(chat(), { customTitle: "My title" })), null);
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
  const target = { ...element(true), dataset: { pageSearch: "true" }, value: "topic" };
  assert.equal(escapeGoesBack(key({ target }), doc()), false, "clear the query");
  target.value = "";
  assert.equal(escapeGoesBack(key({ target }), doc()), true, "back from empty search");
  assert.equal(escapeGoesBack(key({ target, repeat: true }), doc()), false);
  assert.equal(escapeGoesBack(key({ target, isComposing: true }), doc()), false);
  assert.equal(escapeGoesBack(key({ target }), doc(true)), false);
});
