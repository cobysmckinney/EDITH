// Take over and hand back in the chat (#848, owner decisions 2026-12-12):
// a note handed back while no browser operation waited for it is the user's
// own message in the tab's chat (a follow-up to a running task, or queued
// for the user's next message in an idle chat, which it does not start by
// itself), and a working chat whose tab the user has taken over says
// "Paused: you have the browser" in its status line and sidebar row.
// Real agents with mock model clients, no Electron.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";

agentFixture("hand-back-chat");
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
const { createChatManager, MAX_HELD_NOTE_CHARS } = await import("../src/desktop/chats.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { MAX_HAND_BACK_NOTE_CHARS } = await import("../src/desktop/renderer/browser-panel-view.js");
const { createChat, applyChatEvent, withBrowserWaits, chatStatusView, liveLabel, livePhase, BROWSER_PAUSED } = await import("../src/desktop/renderer/chat-store.js");
mkdirSync(CONFIG_DIR);
beforeEach(() => { writeFileSync(CONFIG_PATH, baseConfig); });

const call = (name, id) => finishReply({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] }, "tool_calls");
async function until(condition, label = "condition", timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
// The user messages of a request, as the model is sent them: what was
// typed, without the client context and the line that says when before it
// or the turn context after it.
const typed = (content) => content.split(/\[User message[^\]]*\]\n/).at(-1).split("\n\nORION TURN CONTEXT")[0];
const usersIn = (messages) => messages.filter((message) => message.role === "user" && typeof message.content === "string").map((message) => typed(message.content));

async function managerWith(reply, tools = [], now = Date.now) {
  const events = [];
  const requests = [];
  const manager = createChatManager({
    createAgent, now, send: (event) => events.push(event),
    agentDependencies: { executeLlmCall: (messages, _onText, signal) => { requests.push(messages); return reply(messages, signal); }, loadCustomTools: async () => tools },
  });
  const first = manager.start();
  await until(() => manager.configured && manager.get(first).agent.ready, "first chat start");
  return { manager, events, requests, first };
}
const followUps = (events, chatId) => events.filter((event) => event.chatId === chatId && event.type === "follow-up").map(({ status, text, next }) => ({ status, text, ...(next ? { next } : {}) }));
const youMessages = (events, chatId) => events.filter((event) => event.chatId === chatId && event.type === "message" && event.entry?.role === "YOU").map((event) => event.entry.text);

test("a browser note starting with a slash is text and cannot become a chat command", async () => {
  const { manager, requests, first } = await managerWith(async () => final("Noted."));
  try {
    await manager.submit(first, "Check the page").done;
    await manager.handBackNote(first, "/new is the path I picked");
    await manager.submit(first, "Use that page").done;
    assert.equal(requests.length, 2);
    assert.ok(usersIn(requests[1]).at(-1).startsWith("/new is the path I picked\n\nUse that page"));
    assert.equal(manager.get(first).agent.conversation.filter(message => message.role === "user").length, 2);
  } finally { await manager.quitAll(); }
});

test("an idle chat shows a handed-back note queued as the user's message and sends it with their next message, without starting a turn", async () => {
  const { manager, events, requests, first } = await managerWith(async () => final("Noted."));
  const { id: other } = manager.create({ activate: false });
  await manager.whenStarted(other);
  try {
    assert.equal(await manager.handBackNote(first, "I picked the afternoon slot"), "next-message");
    assert.equal(await manager.handBackNote(first, "  and saved the form  "), "next-message");
    assert.deepEqual(followUps(events, first), [
      { status: "queued", text: "I picked the afternoon slot", next: true },
      { status: "queued", text: "I picked the afternoon slot\n\nand saved the form", next: true },
    ]);
    assert.equal(requests.length, 0, "no turn starts by itself");
    assert.equal(manager.list().chats.find((chat) => chat.id === first).status, "idle");
    assert.deepEqual(followUps(events, other), [], "never another chat");

    // A slash command leaves it queued for the next message.
    await manager.submit(first, "/help").done;
    assert.equal(requests.length, 0);
    assert.equal(followUps(events, first).length, 2);

    await manager.submit(first, "Go on").done;
    assert.equal(requests.length, 1);
    const said = usersIn(requests[0]);
    assert.ok(said.some((text) => text.startsWith("I picked the afternoon slot\n\nand saved the form\n\nGo on")), JSON.stringify(said));
    assert.deepEqual(followUps(events, first).at(-1), { status: "applied", text: "I picked the afternoon slot\n\nand saved the form", next: true });
    assert.equal(youMessages(events, first).at(-1), "I picked the afternoon slot\n\nand saved the form\n\nGo on", "shown as the user's message");
    await manager.submit(first, "Thanks").done;
    assert.ok(!usersIn(requests[1]).at(-1).includes("afternoon"), "sent once");
    assert.deepEqual(usersIn(requests[1]).filter((text) => text.includes("afternoon")).length, 1, "the earlier message only");

    // A new conversation drops a note that was still queued.
    await manager.handBackNote(other, "for the old conversation");
    await manager.submit(other, "/new").done;
    await manager.submit(other, "Hello").done;
    assert.ok(!usersIn(requests.at(-1)).some((text) => text.includes("old conversation")));

    // Notes are bounded, and only open chats take them.
    await assert.rejects(manager.handBackNote(first, "x".repeat(MAX_HELD_NOTE_CHARS + 1)), /Invalid note/);
    await assert.rejects(manager.handBackNote(first, "   "), /Invalid note/);
    await assert.rejects(manager.handBackNote("chat-000000000000", "nobody"), /closed/);
    assert.equal(MAX_HELD_NOTE_CHARS, MAX_HAND_BACK_NOTE_CHARS, "the panel's limit");
    const logged = JSON.stringify(diagnosticEvents());
    for (const text of ["afternoon slot", "saved the form", "old conversation"]) assert.equal(logged.includes(text), false, "never in diagnostics");
  } finally { await manager.quitAll({ timeoutMs: 2000 }); }
});

test("a full queue rejects the extra note and holds the chat open until all accepted notes are sent", async () => {
  let clock = Date.now();
  const week = 7 * 86_400_000;
  const { manager, first, events, requests } = await managerWith(async () => final("Noted."), [], () => clock);
  try {
    await manager.submit(first, "Start here").done;
    const { id: other } = manager.create();
    await manager.whenStarted(other);
    clock += 2 * week;
    const notes = Array.from({ length: 5 }, (_, i) => `My note ${i + 1}`);
    for (const note of notes) assert.equal(await manager.handBackNote(first, note), "next-message");
    assert.equal(manager.list().chats.find(chat => chat.id === first).lastActivity, clock);
    await assert.rejects(manager.handBackNote(first, "My extra note"), /queue is full/);
    assert.equal(followUps(events, first).at(-1).text, notes.join("\n\n"));
    clock += 2 * week;
    assert.deepEqual(manager.autoDone(7), []);
    manager.activate(first);
    await manager.submit(first, "Continue").done;
    assert.equal(usersIn(requests.at(-1)).at(-1).trim(), [...notes, "Continue"].join("\n\n"));
    manager.activate(other);
    clock += 2 * week;
    assert.deepEqual(manager.autoDone(7), [first]);
  } finally { await manager.quitAll({ timeoutMs: 2000 }); }
});

test("a working chat's running task reads a handed-back note before its next step, as the user's follow-up", async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let rounds = 0;
  const tool = { name: "slow_step", execute: async () => { entered.resolve(); await release.promise; return { ok: true }; },
    definition: { type: "function", function: { name: "slow_step", description: "Fixture operation", parameters: { type: "object", properties: {}, additionalProperties: false } } } };
  const { manager, events, requests, first } = await managerWith(async () => (++rounds === 1 ? call("slow_step", "call-1") : final("Done with the note.")), [tool]);
  try {
    // One held while idle goes with it.
    await manager.handBackNote(first, "Held from before");
    const { done } = manager.submit(first, "Book a room");
    await entered.promise;
    assert.equal(await manager.handBackNote(first, "Use the third floor"), "follow-up");
    assert.deepEqual(followUps(events, first).at(-1), { status: "queued", text: "Use the third floor" });
    release.resolve();
    await done;
    assert.equal(requests.length, 2);
    const said = usersIn(requests[1]);
    assert.equal(said.at(-1), "Use the third floor", "the user's own message, before the next step");
    assert.ok(said.some((text) => text.startsWith("Held from before\n\nBook a room")), "the held note went with the message that started the task");
    assert.deepEqual(followUps(events, first).slice(-1), [{ status: "applied", text: "Use the third floor" }]);
    assert.equal(youMessages(events, first).at(-1), "Use the third floor");
    assert.equal(JSON.stringify(diagnosticEvents()).includes("third floor"), false);
  } finally { await manager.quitAll({ timeoutMs: 2000 }); }
});

test("the view keeps a note queued for the next message when a task ends, and shows it as plain text", () => {
  const play = (chat, list) => list.reduce((current, event, index) => applyChatEvent(current, { seq: index + 1, ...event }, 1000 + index), chat);
  const queued = play(createChat("chat-aaaaaaaaaaaa"), [{ type: "follow-up", status: "queued", text: "**not bold**", next: true }]);
  assert.deepEqual(queued.followUp, { text: "**not bold**", next: true });
  const finished = applyChatEvent(queued, { type: "finished", outcome: "Needs attention", seq: 9 }, 2000);
  assert.deepEqual(finished.followUp, { text: "**not bold**", next: true }, "not handed back to the message box");
  assert.equal(finished.restoreInput, null);
  assert.equal(applyChatEvent(queued, { type: "follow-up", status: "applied", text: "**not bold**", next: true, seq: 9 }, 2000).followUp, null);
  assert.equal(applyChatEvent(queued, { type: "reset", seq: 9 }, 2000).followUp, null);
});

test("a working chat whose browser tab the user has says Paused in its status line and sidebar row, and only that chat", () => {
  const list = [
    { id: "chat-aaaaaaaaaaaa", status: "working", phase: "Running browser" },
    { id: "chat-bbbbbbbbbbbb", status: "working", phase: "Running browser" },
    { id: "chat-cccccccccccc", status: "idle" },
  ];
  assert.equal(withBrowserWaits(list, [], []), list, "unchanged when nothing waits or is paused");
  const [paused, other, idle] = withBrowserWaits(list, [], ["chat-aaaaaaaaaaaa", "chat-cccccccccccc"]);
  assert.equal(BROWSER_PAUSED, "Paused: you have the browser");
  assert.equal(chatStatusView(paused).detail, BROWSER_PAUSED);
  assert.equal(chatStatusView(paused).label, "Working");
  assert.equal(chatStatusView(other).detail, "Running browser", "another chat keeps its own");
  assert.equal(chatStatusView(idle).detail, undefined, "an idle chat has no status line to pause");
  assert.equal(livePhase("Running browser", paused, true), BROWSER_PAUSED);
  assert.equal(livePhase("Running browser", other, true), "Running browser");
  assert.equal(livePhase("Ready", paused, false), "Ready", "not while the chat is idle");
  assert.equal(liveLabel([{ role: "STEP", status: "running" }, { role: "STEP", status: "running" }], BROWSER_PAUSED), BROWSER_PAUSED, "over a count of running steps");
  // Handed back: the next browser state no longer names the chat.
  const [back] = withBrowserWaits(list, [], []);
  assert.equal(chatStatusView(back).detail, "Running browser");
  // A browser wait still comes first.
  const [waits] = withBrowserWaits(list, [{ chat: "chat-aaaaaaaaaaaa", kind: "dialog" }], ["chat-aaaaaaaaaaaa"]);
  assert.equal(chatStatusView(waits).label, "A page in its browser asks you");
});
