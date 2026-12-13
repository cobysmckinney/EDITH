// Done by Wingman (#748): a chat whose work the model marked finished moves
// to Done only after the user has seen the reply and left the chat, never
// when it is pinned, a bot's, waiting, working or unread
// (src/desktop/chats/model-done.js, src/desktop/chats.js). Real agents and
// the real chat manager, with a scripted model.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "wingman-model-done-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { createChatManager, createChatListStore } = await import("../src/desktop/chats.js");
const { createModelDone, windowInFront } = await import("../src/desktop/chats/model-done.js");
const { preferencesView, checkPreferenceChanges } = await import("../src/desktop/preferences.js");
const { rowPlace } = await import("../src/desktop/renderer/history-view.js");
const { createStore, receiveEvents, undoShowsChat } = await import("../src/desktop/renderer/chat-store.js");
mkdirSync(CONFIG_DIR);
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
beforeEach(() => { writeFileSync(CONFIG_PATH, baseConfig); process.env.MODEL = "fixture"; process.env.TOOL_MODE = "native"; });
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

let serial = 0;
const final = (text) => finishReply({ role: "assistant", content: text }, "stop");
const doneReply = (text) => finishReply({ role: "assistant", content: text,
  tool_calls: [{ id: `call-${++serial}`, type: "function", function: { name: "mark_done", arguments: "{}" } }] }, "tool_calls");
// The text the user typed in this chat (the request also carries client context).
const userSaid = (messages, text) => messages.some((message) => message.role === "user" && typeof message.content === "string" && message.content.includes(text));
async function until(condition, label = "condition", timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// The model marks the work done whenever the message says "finish" and it
// is offered mark_done, and answers plainly otherwise. `offered` collects whether each request
// offered mark_done.
async function managerWith(more = {}) {
  const events = [];
  const offered = [];
  const saved = [];
  const manager = createChatManager({
    createAgent, send: (event) => events.push(event), maxWorking: 4,
    store: { load: () => null, save: (data) => saved.push(structuredClone(data)) },
    agentDependencies: {
      loadCustomTools: async () => [],
      executeLlmCall: async (messages, _onText, _signal, options = {}) => {
        const canMark = (options.tools ?? []).some((tool) => tool.function?.name === "mark_done");
        offered.push(canMark);
        return canMark && userSaid(messages, "finish") && !userSaid(messages, "and then") ? doneReply("Finished it.") : final("Here you go.");
      },
    },
    ...more,
  });
  const first = manager.start();
  await until(() => manager.configured && manager.get(first).agent.ready, "first chat start");
  return { manager, events, offered, saved, first };
}
async function newChat(manager, { activate = true } = {}) {
  const { id } = manager.create({ activate });
  await manager.whenStarted(id);
  return id;
}
const summaryOf = (manager, id) => manager.list().chats.find((chat) => chat.id === id);
const doneEvents = (events) => events.filter((event) => event.type === "done-by-wingman");

test("a chat Wingman marked done moves only after it was seen and left, with Undo", async () => {
  const { manager, events, offered, saved, first } = await managerWith();
  await manager.submit(first, "Please finish the report").done;
  assert.deepEqual(offered, [true], "one request: the signal came with the final reply");
  assert.equal(summaryOf(manager, first).settled, false, "the chat stays while it is shown");
  const second = await newChat(manager);
  const moved = summaryOf(manager, first);
  assert.equal(moved.settled, true, "leaving the chat moves it to Done");
  assert.equal(moved.settledByModel, true);
  assert.equal(moved.settledAuto, false);
  assert.equal(manager.list().activeChatId, second);
  assert.deepEqual(doneEvents(events).map(({ id }) => id), [first], "the window is told, to offer Undo");
  assert.equal(saved.at(-1).chats.find((chat) => chat.id === first).settledByModel, true, "saved with the open-chat list");
  // Undo: back in Chats, no longer marked.
  manager.settle(first, false);
  assert.equal(summaryOf(manager, first).settled, false);
  assert.equal(summaryOf(manager, first).settledByModel, false);
  assert.equal(saved.at(-1).chats.find((chat) => chat.id === first).settledByModel, undefined);
  // The signal was used: leaving again does not move it.
  manager.activate(first);
  manager.activate(second);
  assert.equal(summaryOf(manager, first).settled, false);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("a reply finished while the chat was not shown waits until it is seen", async () => {
  const { manager, first } = await managerWith();
  const second = await newChat(manager, { activate: false });
  await manager.submit(second, "finish this in the background").done;
  assert.equal(summaryOf(manager, second).unseen, true);
  manager.activate(first);
  assert.equal(summaryOf(manager, second).settled, false, "unread: not moved");
  manager.activate(second);
  assert.equal(summaryOf(manager, second).settled, false, "seen now, still shown");
  manager.activate(first);
  assert.equal(summaryOf(manager, second).settled, true, "seen, then left");
  assert.equal(summaryOf(manager, second).settledByModel, true);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("off screen when the reply finished: seen once the window is back", async () => {
  let front = false;
  const { manager, first } = await managerWith({ onScreen: () => front });
  await manager.submit(first, "finish it").done;
  await newChat(manager);
  assert.equal(summaryOf(manager, first).settled, false, "never on screen: not seen");

  const { manager: other, first: chat } = await managerWith({ onScreen: () => front });
  await other.submit(chat, "finish it").done;
  front = true;
  other.windowShown();
  assert.equal(other.windowLeft(), true, "closing the window after seeing it moves it");
  assert.equal(summaryOf(other, chat).settled, true);
  await manager.quitAll({ timeoutMs: 2000 });
  await other.quitAll({ timeoutMs: 2000 });
});

test("opening a page over the chat leaves it; coming back sees it", async () => {
  const { manager, first } = await managerWith();
  manager.setInView(false);
  await manager.submit(first, "finish it").done;
  manager.setInView(true);
  assert.equal(summaryOf(manager, first).settled, false);
  manager.setInView(false);
  assert.equal(summaryOf(manager, first).settled, true);
  assert.throws(() => manager.setInView("no"), /Invalid view state/);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("a new message before the move cancels it", async () => {
  const { manager, first } = await managerWith();
  await manager.submit(first, "finish it").done;
  await manager.submit(first, "and then one more thing").done;
  await newChat(manager);
  assert.equal(summaryOf(manager, first).settled, false);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("a browser hand-back note is the user's message: it cancels a pending Done and holds the chat while queued", async () => {
  const { manager, events, first } = await managerWith();
  await manager.submit(first, "finish it").done;
  // The user took the tab over and handed it back with a note while the chat was idle.
  assert.equal(await manager.handBackNote(first, "I signed in, carry on"), "next-message");
  const second = await newChat(manager);
  assert.equal(summaryOf(manager, first).settled, false, "the note cancelled the pending Done");
  assert.equal(doneEvents(events).length, 0);

  // A seen signal is held back while a note queued for the next message waits in the chat.
  const { manager: other, first: chat } = await managerWith();
  await other.submit(chat, "finish it").done;
  other.get(chat).heldNotes = ["a note queued before the signal"];
  await newChat(other);
  assert.equal(summaryOf(other, chat).settled, false, "a queued note keeps the chat in Chats");
  manager.activate(second);
  for (const each of [manager, other]) await each.quitAll({ timeoutMs: 2000 });
});

test("never a pinned chat, one whose browser waits on the user, or with the setting off", async () => {
  const { manager, first } = await managerWith();
  await manager.submit(first, "finish it").done;
  manager.keep(first, true);
  await newChat(manager);
  assert.equal(summaryOf(manager, first).settled, false, "pinned after the signal");

  let waiting = [];
  const { manager: browser, first: browsing } = await managerWith({ browserWaiting: () => waiting });
  await browser.submit(browsing, "finish it").done;
  waiting = [browsing];
  await newChat(browser);
  assert.equal(summaryOf(browser, browsing).settled, false, "its browser waits on the user (a hand-off, or a tab the user took over)");

  let enabled = true;
  const { manager: setting, first: chat, offered } = await managerWith({ modelDone: () => enabled });
  await setting.submit(chat, "finish it").done;
  enabled = false;
  await newChat(setting);
  assert.equal(summaryOf(setting, chat).settled, false, "turned off after the signal");
  setting.activate(chat);
  await setting.submit(chat, "finish it again").done;
  assert.deepEqual(offered, [true, false], "not offered while the setting is off");
  for (const each of [manager, browser, setting]) await each.quitAll({ timeoutMs: 2000 });
});

test("a bot's chat is not offered mark_done", async () => {
  const { manager, first, offered } = await managerWith();
  manager.get(first).botId = "bot-fixture";
  await manager.submit(first, "finish it").done;
  assert.deepEqual(offered, [false]);
  manager.get(first).botId = null;
  await manager.quitAll({ timeoutMs: 2000 });
});

test("the rule: waiting, working or unread chats keep a seen signal from moving them", () => {
  const settled = [];
  let blockedBy = "";
  const rule = createModelDone({ enabled: () => true, onScreen: () => true, activeChatId: () => "chat-a", browserWaiting: () => [],
    blocked: () => blockedBy, settle: (chat) => settled.push(chat.id) });
  const chat = { id: "chat-a", agent: { kept: false }, botId: null, doneSignal: null };
  for (const reason of ["busy", "unread", "pinned", "gone"]) {
    rule.finished(chat, true);
    blockedBy = reason;
    assert.equal(rule.left(chat), false, reason);
    assert.equal(chat.doneSignal, null, `${reason}: the signal is dropped`);
  }
  blockedBy = "";
  rule.finished(chat, true);
  rule.cancel(chat);
  assert.equal(rule.left(chat), false, "a prompt or a new run cancelled it");
  rule.finished({ ...chat, botId: "bot-x" }, true);
  const bot = { ...chat, botId: "bot-x" };
  rule.finished(bot, true);
  assert.equal(bot.doneSignal, null, "a bot's chat gets no signal");
  rule.finished(chat, false);
  assert.equal(chat.doneSignal, null, "a reply without the signal");
  rule.finished(chat, true);
  assert.equal(rule.left(chat), true);
  assert.deepEqual(settled, ["chat-a"]);
});

test("stored data: an additive marker that the list reads back and 6.4 ignores", () => {
  const path = join(fixture, "desktop-chats.json");
  const store = createChatListStore(path);
  store.save({ activeChatId: "chat-aaaaaaaaaaaa", chats: [
    { id: "chat-aaaaaaaaaaaa", title: "A", settled: true, settledAt: 1, settledByModel: true },
    { id: "chat-bbbbbbbbbbbb", title: "B", settled: false, settledByModel: true },
    { id: "chat-cccccccccccc", title: "C", settled: true, settledAt: 1, settledAuto: true, settledByModel: true },
  ] });
  const loaded = store.load().chats;
  assert.deepEqual(loaded.map((chat) => chat.settledByModel), [true, false, false]);
  assert.deepEqual(loaded.map((chat) => chat.settled), [true, false, true], "settled stays what 6.4 reads");
});

test("Settings: the switch is on by default and saved as a boolean", () => {
  assert.equal(preferencesView({}).modelDone, true);
  assert.equal(preferencesView({ modelDone: false }).modelDone, false);
  assert.equal(preferencesView({ modelDone: "no" }).modelDone, true);
  assert.deepEqual(checkPreferenceChanges({ modelDone: false }), { modelDone: false });
  assert.throws(() => checkPreferenceChanges({ modelDone: "off" }), /Invalid Done setting/);
});

test("the window: History says Done by Wingman and the notice event reaches the store", () => {
  assert.equal(rowPlace({ done: true, byWingman: true }), "Done by Wingman");
  assert.equal(rowPlace({ done: true, auto: true, byWingman: true }), "Done automatically after idle days");
  assert.equal(rowPlace({ done: true }), "");
  const store = receiveEvents(createStore(), [{ type: "done-by-wingman", id: "chat-aaaaaaaaaaaa", title: "Report" }]);
  assert.deepEqual(store.doneByWingman, { chatId: "chat-aaaaaaaaaaaa", title: "Report", serial: 1 });
  assert.equal(receiveEvents(store, [{ type: "done-by-wingman", id: "chat-aaaaaaaaaaaa", title: "Report" }]).doneByWingman.serial, 2);
});

// Owner decisions, #825 round 5: a chat counts as on screen only while the
// window has focus, and Undo after Done by Wingman leaves the user where they are.
test("on screen means the window is visible, not minimized and focused", () => {
  const fake = (state = {}) => ({ isDestroyed: () => false, isVisible: () => true, isMinimized: () => false, isFocused: () => true, ...state });
  assert.equal(windowInFront(fake()), true);
  assert.equal(windowInFront(fake({ isFocused: () => false })), false, "another program's window in front");
  assert.equal(windowInFront(fake({ isMinimized: () => true })), false);
  assert.equal(windowInFront(fake({ isVisible: () => false })), false, "in the tray");
  assert.equal(windowInFront(fake({ isDestroyed: () => true })), false);
  assert.equal(windowInFront(null), false);
  assert.equal(windowInFront(fake({ isFocused: () => { throw new Error("gone"); } })), false);
});

test("a reply that finished while the window was not focused is seen once it gets focus", () => {
  const settled = [];
  let focused = false;
  const rule = createModelDone({ enabled: () => true, onScreen: () => focused, activeChatId: () => "chat-a", browserWaiting: () => [],
    blocked: () => "", settle: (chat) => settled.push(chat.id) });
  const chat = { id: "chat-a", agent: { kept: false }, botId: null, doneSignal: null };
  rule.finished(chat, true);
  rule.shown(chat);
  assert.equal(rule.left(chat), false, "shown, but behind another window: not seen, so it stays");
  assert.ok(chat.doneSignal, "the unseen signal waits");
  focused = true;
  rule.shown(chat);
  assert.equal(rule.left(chat), true, "seen once focused, then left: it moves");
  assert.deepEqual(settled, ["chat-a"]);
});

test("Undo shows the chat after the user's own Done, not after Done by Wingman", () => {
  assert.equal(undoShowsChat({ chatId: "chat-a", title: "Report" }), true);
  assert.equal(undoShowsChat({ chatId: "chat-a", title: "Report", byWingman: true }), false);
  assert.equal(undoShowsChat(null), true);
});
