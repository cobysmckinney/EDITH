// Renderer fixes from the 2026-12-12 review (#916, #917, #918). Effects do
// not run in these tests (there is no DOM), so each covers the logic or the
// handler a component uses.
import test from "node:test";
import assert from "node:assert/strict";
import { markup } from "./fixtures/renderer-components.js";

const { activeSuggestion, commandSuggestions } = await import("../src/desktop/renderer/composer-input.js");
const { createStore, receiveEvent, hydrate, chatsNeedingSnapshot, snapshotTargets } = await import("../src/desktop/renderer/chat-store.js");
const { escapeGoesBack, escapeClosesDrawer } = await import("../src/desktop/renderer/place-keys.js");
const { fullTour } = await import("../src/desktop/renderer/tour-steps.js");
const { PanelHead } = await import("../src/desktop/renderer/PanelHead.jsx");
const { SidePanel } = await import("../src/desktop/renderer/SidePanel.jsx");
const { Welcome } = await import("../src/desktop/renderer/Welcome.jsx");

const A = "chat-aaaaaaaaaaaa", B = "chat-bbbbbbbbbbbb", C = "chat-cccccccccccc";

// The first element of a component's tree with this id.
function byId(node, id) {
  if (Array.isArray(node)) return node.map(child => byId(child, id)).find(Boolean) ?? null;
  if (!node?.props) return null;
  return node.props.id === id ? node : byId(node.props.children, id);
}

test("the highlighted command stays inside a list that shrank when a task started", () => {
  const commands = ["/help", "/new", "/model", "/stop", "/btw"].map(command => ({ command, description: command }));
  const fourth = 3;
  assert.equal(commandSuggestions("/", commands, false).length, 5);
  const busy = commandSuggestions("/", commands, true);
  assert.equal(busy.length, 2);
  assert.equal(busy[activeSuggestion(fourth, busy.length)].command, "/btw");
  assert.equal(activeSuggestion(1, 5), 1);
  assert.equal(activeSuggestion(3, 0), 0, "an empty list");
});

test("a chat whose snapshot failed does not hold up the others", () => {
  assert.deepEqual(snapshotTargets([A, B, C], C, new Set()), { shown: C, next: null });
  assert.deepEqual(snapshotTargets([A, B], C, new Set()), { shown: null, next: A });
  assert.deepEqual(snapshotTargets([A, B], C, new Set([A])), { shown: null, next: B });
  // The shown chat failed: the background goes on.
  assert.deepEqual(snapshotTargets([C, B], C, new Set([C])), { shown: null, next: B });
  assert.deepEqual(snapshotTargets([A], A, new Set([A])), { shown: null, next: null });
});

test("a late event of a closed chat creates no chat; its finished run still counts", () => {
  let store = receiveEvent(createStore(), { type: "chats:status", chats: [{ id: A }], activeChatId: A });
  store = hydrate(store, A, { seq: 0, events: [] });
  const late = receiveEvent(store, { type: "state", chatId: B, seq: 9, phase: "Ready", busy: false });
  assert.equal(late, store);
  const finished = receiveEvent(store, { type: "finished", chatId: B, seq: 10, outcome: "Stopped" });
  assert.equal(finished.runsFinished, store.runsFinished + 1);
  assert.deepEqual(chatsNeedingSnapshot(finished), []);
});

test("Chat in a full-width panel passes no chat, not the click event", () => {
  const calls = [];
  const head = { kind: "browser", files: 0, solo: true, canSplit: false, wide: false, onChat: value => calls.push(value) };
  byId(PanelHead({ head, scope: "" }), "panel-chat").props.onClick({ type: "click" });
  assert.deepEqual(calls, [null]);
});

test("Escape inside the side answer closes it and gives the message box the keyboard", () => {
  let closed = 0, focused = 0, prevented = 0;
  const before = globalThis.document;
  globalThis.document = { getElementById: id => (id === "input" ? { focus: () => focused++ } : null) };
  try {
    const panel = SidePanel({ side: { question: "q", text: "a", status: "done" }, onClose: () => closed++ });
    const press = (key, defaultPrevented = false) => panel.props.onKeyDown({ key, defaultPrevented, preventDefault: () => prevented++ });
    press("Enter");
    press("Escape", true);
    assert.deepEqual([closed, focused, prevented], [0, 0, 0]);
    press("Escape");
    assert.deepEqual([closed, focused, prevented], [1, 1, 1]);
  } finally { globalThis.document = before; }
});

// A document with these things open over the window, and a drawer holding
// these targets.
const doc = (...open) => ({ querySelector: selector => (selector.split(", ").some(part => open.includes(part)) ? {} : null) });
const target = (field = false) => ({ closest: () => (field ? {} : null) });
const drawer = (...inside) => ({ contains: node => inside.includes(node) });
const escape = (node, over = {}) => ({ key: "Escape", defaultPrevented: false, target: node, ...over });

test("Escape closes the Activity drawer, and not the page behind it", () => {
  const open = doc("#activity:not([hidden])");
  const outside = target(), checkbox = target(true);
  assert.equal(escapeGoesBack(escape(outside), open), false, "the page stays while the drawer is open");
  assert.equal(escapeClosesDrawer(escape(outside), drawer(), open), true);
  assert.equal(escapeClosesDrawer(escape(checkbox), drawer(checkbox), open), true, "from its own checkbox");
  assert.equal(escapeClosesDrawer(escape(target(true)), drawer(), open), false, "typing elsewhere");
  assert.equal(escapeClosesDrawer(escape(outside), drawer(), doc("[role=menu]")), false, "a menu has the key");
  assert.equal(escapeClosesDrawer(escape(outside, { defaultPrevented: true }), drawer(outside), open), false);
  assert.equal(escapeClosesDrawer(escape(outside, { shiftKey: true }), drawer(outside), open), false);
  assert.equal(escapeClosesDrawer(escape(outside, { key: "Enter" }), drawer(outside), open), false);
});

test("the welcome screen and tour offer no work in apps on screen", () => {
  const welcome = markup(Welcome, {});
  const tour = fullTour().steps[0].body;
  for (const text of [welcome, tour]) assert.doesNotMatch(text, /on (your |my )?screen|app on screen/i);
  assert.match(welcome, /Do something on a website/);
});
