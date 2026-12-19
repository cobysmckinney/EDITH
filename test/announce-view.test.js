// The window's one polite live region (#759, src/desktop/renderer/
// announce-view.js): four things are said (started, needs your answer,
// finished, something went wrong), never each phase, and a sidebar row's
// accessible name carries the chat's status.
import test from "node:test";
import assert from "node:assert/strict";

const { announcement, chatChange } = await import("../src/desktop/renderer/announce-view.js");
const { botRowLabel, botPresence, wingman } = await import("../src/desktop/renderer/bots-view.js");

const chat = (id, status, extra = {}) => ({ id, title: `Chat ${id}`, status, outcome: null, ...extra });
// Plays lists one after another; returns what was said after each.
function play(lists, selected = "a") {
  let states = null;
  return lists.map((list) => {
    const result = announcement(states, list, selected);
    states = result.states;
    return result.text;
  });
}

test("the first list is remembered, not announced", () => {
  assert.deepEqual(play([[chat("a", "working"), chat("b", "awaiting_approval")]]), [""]);
});

test("the chat in view: started, needs your answer, finished", () => {
  const said = play([
    [chat("a", "idle")],
    [chat("a", "working", { phase: "Thinking" })],
    [chat("a", "working", { phase: "Waiting for response" })],
    [chat("a", "awaiting_approval")],
    [chat("a", "working")],
    [chat("a", "idle", { outcome: "Finished" })],
  ]);
  assert.deepEqual(said, ["", "Started.", "", "Needs your answer.", "", "Finished."]);
});

test("a reply that failed or was stopped says so", () => {
  assert.deepEqual(play([[chat("a", "working")], [chat("a", "idle", { outcome: "Failed" })]]), ["", "Something went wrong."]);
  assert.deepEqual(play([[chat("a", "working")], [chat("a", "idle", { outcome: "Stopped" })]]), ["", "Stopped."]);
  assert.deepEqual(play([[chat("a", "idle")], [chat("a", "error")]]), ["", "Something went wrong."], "a chat that could not start");
  assert.deepEqual(play([[chat("a", "working")], [chat("a", "idle", { outcome: "Partial" })]]), ["", "Finished."]);
});

test("another chat is named; its start is not announced", () => {
  const said = play([
    [chat("a", "idle"), chat("b", "idle")],
    [chat("a", "idle"), chat("b", "working")],
    [chat("a", "idle"), chat("b", "awaiting_approval", { promptKind: "choice" })],
    [chat("a", "idle"), chat("b", "working")],
    [chat("a", "idle"), chat("b", "done", { outcome: "Finished" })],
  ]);
  assert.deepEqual(said, ["", "", "Chat b needs your answer.", "", "Chat b finished."]);
  assert.deepEqual(play([[chat("b", "working")], [chat("b", "error", { outcome: "Failed" })]]), ["", "Chat b: something went wrong."]);
});

test("reading a finished chat or leaving it idle says nothing", () => {
  assert.deepEqual(play([[chat("a", "done", { outcome: "Finished" })], [chat("a", "idle", { outcome: "Finished" })]]), ["", ""]);
  assert.equal(chatChange({ status: "error" }, { status: "error", outcome: "Failed" }), null);
});

test("a browser that waits on the user counts as needing an answer", () => {
  const said = play([[chat("b", "working")], [chat("b", "working", { browserWait: "handoff" })]]);
  assert.deepEqual(said, ["", "Chat b needs your answer."]);
});

test("two changes at once are said together", () => {
  const said = play([[chat("a", "idle"), chat("b", "working")], [chat("a", "working"), chat("b", "done", { outcome: "Finished" })]]);
  assert.deepEqual(said, ["", "Started. Chat b finished."]);
});

test("a bot's name includes the status, step, time, draft and pin even in the compact sidebar", () => {
  const bot = { name: "Scout", id: "scout", enabled: true, mission: "Compare quotes" };
  const label = (entry, age, draft) => botRowLabel(bot, entry, botPresence(bot, entry, undefined, draft), age);
  assert.equal(label(chat("a", "awaiting_approval", { promptKind: "choice" }), "5m"), "Scout, Needs your answer, 5m");
  assert.equal(label(chat("a", "awaiting_approval", { promptKind: "confirm" })), "Scout, Needs approval");
  assert.equal(label(chat("a", "working", { phase: "Running command" }), "now"), "Scout, Running command, now, Working");
  assert.equal(label(chat("a", "working")), "Scout, Working");
  assert.equal(label(chat("a", "done")), "Scout, New reply");
  assert.equal(label(chat("a", "error")), "Scout, Needs attention");
  assert.equal(label(chat("a", "idle")), "Scout, Compare quotes");
  assert.equal(label(null, "3d", { text: "Send email" }), "Scout, Draft, Send email, 3d");
  const main = chat("b", "awaiting_approval", { promptKind: "choice", kept: true });
  assert.equal(botRowLabel(wingman, main, botPresence(wingman, main), "1h"), "Wingman, Main bot, Needs your answer, 1h, Pinned");
});

test("the arrow keys move through a menu's items, wrapping", async () => {
  const { menuStep } = await import("../src/desktop/renderer/focus-policy.js");
  assert.equal(menuStep("ArrowDown", -1, 3), 0);
  assert.equal(menuStep("ArrowDown", 2, 3), 0);
  assert.equal(menuStep("ArrowUp", 0, 3), 2);
  assert.equal(menuStep("ArrowUp", -1, 3), 2);
  assert.equal(menuStep("Home", 1, 3), 0);
  assert.equal(menuStep("End", 0, 3), 2);
  assert.equal(menuStep("Enter", 0, 3), null);
  assert.equal(menuStep("ArrowDown", -1, 0), null);
});
