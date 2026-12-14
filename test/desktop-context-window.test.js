// A model that does not report its context window (#742): never a message
// in the chat. The chat store keeps what the agent said, the model picker
// marks the model with "Set context window", and Settings, AI model lists it
// with the field that saves it.
import test from "node:test";
import assert from "node:assert/strict";
import { markup } from "./fixtures/renderer-components.js";

const { ModelPicker } = await import("../src/desktop/renderer/ModelPicker.jsx");
const { ContextWindowSettings } = await import("../src/desktop/renderer/ProvidersSettings.jsx");
const { createStore, receiveEvents, hydrate, unknownWindows } = await import("../src/desktop/renderer/chat-store.js");

const NOOP = () => {};
const unknown = { providerId: "p1", provider: "Self-hosted", model: "qwen3-235b", assumedTokens: 32_000 };
const view = (windows = {}) => ({ active: "p1", model: "qwen3-235b", balance: { enabled: false, providers: [] },
  providers: [{ id: "p1", name: "Self-hosted", kind: "api", toolMode: "native", models: ["qwen3-235b", "small"], windows }] });

test("the chat store keeps the unknown window the agent reported, and forgets it once known", () => {
  const chatId = "chat-aaaaaaaaaaaa";
  let store = receiveEvents(createStore(), [{ type: "chats:status", chats: [{ id: chatId, title: "New chat", status: "idle", lastActivity: 0 }], activeChatId: chatId,
    maxWorking: 4, working: 0, awaitingApproval: 0 }]);
  store = hydrate(store, chatId, { chatId, seq: 0, events: [], truncated: false });
  store = receiveEvents(store, [{ type: "context-window", chatId, seq: 1, unknown }]);
  assert.deepEqual(store.chats[chatId].unknownWindow, unknown);
  assert.deepEqual(unknownWindows(store.chats), [unknown]);
  assert.ok(!store.chats[chatId].entries.some((entry) => entry.role === "SYSTEM"), "no message in the conversation");
  store = receiveEvents(store, [{ type: "context-window", chatId, seq: 2, unknown: null }]);
  assert.equal(store.chats[chatId].unknownWindow, null);
  assert.deepEqual(unknownWindows(store.chats), []);
});

test("the model picker marks a model whose window is unknown, until one is saved", () => {
  const props = { view: view(), selection: { providerId: "p1", model: "qwen3-235b" }, busy: false, onUse: NOOP, onManage: NOOP, onError: NOOP };
  const marked = markup(ModelPicker, { ...props, unknownWindow: unknown });
  assert.match(marked, /<span class="model-window-mark" role="img" aria-label="Context window not known" title="qwen3-235b does not report its context window, so Wingman assumes 32,000 tokens/);
  assert.doesNotMatch(markup(ModelPicker, props), /model-window-mark/);
  // Another model in this chat, or a window saved since: no mark.
  assert.doesNotMatch(markup(ModelPicker, { ...props, unknownWindow: { ...unknown, model: "small" } }), /model-window-mark/);
  assert.doesNotMatch(markup(ModelPicker, { ...props, view: view({ "qwen3-235b": 131_072 }), unknownWindow: unknown }), /model-window-mark/);
});

test("Settings, AI model lists each model with an unknown window and a field to set it", () => {
  const html = markup(ContextWindowSettings, { unknown: [unknown], view: view(), onChanged: NOOP, onError: NOOP });
  assert.match(html, /<section id="settings-context-window" class="settings-group"/);
  assert.match(html, /<h3 id="settings-context-window-title">Context window<\/h3>/);
  assert.match(html, /<strong>qwen3-235b<\/strong><small>On Self-hosted\. The server does not report it; Wingman assumes 32,000 tokens\.<\/small>/);
  assert.match(html, /<input class="short-input" inputMode="numeric" placeholder="32,000" aria-label="Context window of qwen3-235b in tokens" value=""\/>/);
  assert.match(html, /<button type="submit" class="outline-button small-button" disabled="">Set context window<\/button>/);
  assert.equal(markup(ContextWindowSettings, { unknown: [], view: view(), onChanged: NOOP }), "", "nothing to set: no group");
  assert.equal(markup(ContextWindowSettings, { unknown: [unknown], view: view({ "qwen3-235b": 131_072 }), onChanged: NOOP }), "", "saved since");
});
