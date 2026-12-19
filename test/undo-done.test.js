// Undo on a "… is Done" notice (#996): Done made the main process show a new
// chat, so the chat Undo brings back must be shown with main told
// (chats.activate), or main goes on treating the new chat as the shown one.
// Runs the window's real useChatHandlers on a stand-in React that keeps hook
// state between renders and runs no effects.
import test from "node:test";
import assert from "node:assert/strict";
import module from "node:module";
import { latestOnly } from "../src/desktop/renderer/latest-only.js";

const REACT_URL = "wingman-test:react";
globalThis.__wingmanStandInReact = (() => {
  const slots = [];
  let index = 0;
  const slot = (make) => { const at = index++; if (!(at in slots)) slots[at] = make(); return slots[at]; };
  return {
    begin() { index = 0; },
    reset() { slots.length = 0; },
    useState: (initial) => slot(() => {
      const cell = [initial, (value) => { cell[0] = typeof value === "function" ? value(cell[0]) : value; }];
      return cell;
    }),
    useRef: (initial) => slot(() => ({ current: initial })),
    useCallback: (fn) => slot(() => fn),
    useMemo: (fn) => slot(fn),
    useEffect: () => {},
    createContext: () => ({}),
    useContext: () => null,
  };
})();
const canStandIn = typeof module.registerHooks === "function";
if (canStandIn) {
  module.registerHooks({
    resolve: (specifier, context, next) => (specifier === "react" ? { url: REACT_URL, shortCircuit: true } : next(specifier, context)),
    load: (url, context, next) => (url === REACT_URL
      ? { format: "module", shortCircuit: true, source: "export const { useState, useRef, useCallback, useMemo, useEffect, createContext, useContext } = globalThis.__wingmanStandInReact;" }
      : next(url, context)),
  });
}
const skip = !canStandIn && "needs module.registerHooks";

const calls = [];
globalThis.window = {
  wingman: {
    chats: {
      settle: async (chatId, settled) => { calls.push(["settle", chatId, settled]); return { settled }; },
      activate: async (chatId) => { calls.push(["activate", chatId]); },
      onEvent: () => () => {},
    },
  },
};
const { useChatHandlers } = canStandIn ? await import("../src/desktop/renderer/chat-actions.js") : {};
const flush = () => new Promise((resolve) => setImmediate(resolve));

function windowWithChats() {
  globalThis.__wingmanStandInReact.reset();
  const { start: beginVisit } = latestOnly();
  const store = { current: { list: [{ id: "chat-a", title: "Report" }, { id: "chat-new", title: "" }], selectedChatId: "chat-a", chats: {} } };
  const errors = [];
  // workspace-layout.js's showChat: tell (default true) means chats.activate.
  const showChat = (chatId, tell = true) => {
    beginVisit();
    store.current.selectedChatId = chatId;
    if (tell) window.wingman.chats.activate(chatId);
  };
  const props = {
    store: store.current, storeRef: store, dispatch: () => {}, report: (error) => errors.push(error),
    layout: { beginVisit, showChat, currentMain: () => store.current.list[0].id, openPage: () => {}, closeSidebarIfNarrow: () => {} },
    pages: { navigate: () => {}, compose: () => {}, showBots: () => {}, showMemory: () => {} },
    reloadBots: () => {}, setProviders: () => {},
  };
  const render = () => { globalThis.__wingmanStandInReact.begin(); return useChatHandlers(props); };
  return { store, errors, render, showChat };
}

test("Undo after the user's own Done shows the chat and tells main, which had moved to a new chat", { skip }, async () => {
  const { store, errors, render } = windowWithChats();
  render().chatActions.settle("chat-a", true);
  await flush();
  // Main showed a new chat after Done, and the window followed it.
  store.current.selectedChatId = "chat-new";
  const handlers = render();
  assert.deepEqual(handlers.doneNotice, { chatId: "chat-a", title: "Report" });
  calls.length = 0;
  handlers.undoDone();
  await flush();
  assert.deepEqual(calls, [["settle", "chat-a", false], ["activate", "chat-a"]]);
  assert.equal(store.current.selectedChatId, "chat-a");
  assert.deepEqual(errors, []);
});

test("Undo keeps a bot picked before the change finished saving in view", { skip }, async () => {
  const { store, render, showChat } = windowWithChats();
  render().chatActions.settle("chat-a", true);
  await flush();
  calls.length = 0;
  render().undoDone();
  showChat("chat-new");
  await flush();
  assert.deepEqual(calls, [["settle", "chat-a", false], ["activate", "chat-new"]]);
  assert.equal(store.current.selectedChatId, "chat-new");
});

test("Undo after Done by Wingman brings the chat back without showing it", { skip }, async () => {
  const { store, render } = windowWithChats();
  render().showDoneByWingman({ chatId: "chat-a", title: "Report" });
  store.current.selectedChatId = "chat-new";
  const handlers = render();
  calls.length = 0;
  handlers.undoDone();
  await flush();
  assert.deepEqual(calls, [["settle", "chat-a", false]]);
  assert.equal(store.current.selectedChatId, "chat-new");
});
