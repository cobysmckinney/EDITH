import test from "node:test";
import assert from "node:assert/strict";
import { groupByTurn, splitTurn, thinkingDuration, formatElapsed, formatStepDuration, appendCapped } from "../src/desktop/renderer/turns.js";
import { foldSummary, liveLabel, outcomeView } from "../src/desktop/renderer/chat-store.js";
import { groupHistory, historyRows } from "../src/desktop/renderer/history-view.js";

test("History groups active requests ahead of pins and leaves completed work in its saved period", () => {
  const chat = (id, createdAt, fields = {}) => ({ id, sessionId: id, createdAt, status: "idle", settled: false, ...fields });
  const list = [
    chat("a", 1), chat("b", 3, { status: "working" }), chat("c", 2), chat("d", 4, { status: "awaiting_approval" }),
    chat("e", 5), chat("f", 0, { settled: true, settledAt: 10 }), chat("g", 6, { settled: true, settledAt: 20 }),
    chat("h", 7, { status: "done" }), chat("i", 8, { status: "error" }), chat("j", 9, { status: "working" }),
    chat("k", 1, { status: "awaiting_approval" }), chat("l", 11, { status: "done", settled: true, settledAt: 5 }),
    chat("m", 0, { kept: true }), chat("n", -1, { kept: true, status: "working" }),
  ];
  const saved = [...list].sort((a, b) => b.createdAt - a.createdAt).map(({ id, kept }) => ({ id, kept }));
  const groups = groupHistory(historyRows(saved, list, []));
  assert.deepEqual(groups.map(({ name, items }) => [name, items.map(item => item.id)]), [
    ["Needs you", ["d", "k", "i"]], ["In progress", ["j", "b", "n"]], ["New results", ["h"]],
    ["Pinned", ["m"]], ["Earlier", ["l", "g", "e", "c", "a", "f"]],
  ]);
  const archived = groups.at(-1).items.filter(item => !item.workId);
  assert.deepEqual(archived.map(item => item.id), ["l", "g", "f"], "completed work is only in the archive");
});

import { validateTaskCorrection } from '../src/desktop/task-update.js';

test('desktop correction requires exact active task, nonempty bounded input, and in-flight state', () => {
  assert.equal(validateTaskCorrection('task-1', ' revised target ', 'task-1', true), 'revised target');
  for (const args of [
    ['task-2', 'wrong', 'task-1', true], ['task-1', 'text', 'task-1', false],
    ['task-1', '   ', 'task-1', true], ['task-1', 'x'.repeat(50001), 'task-1', true],
  ]) assert.throws(() => validateTaskCorrection(...args), /task update/i);
});

const think = (at, turnId = "t1") => ({ id: `think-${at}`, role: "THINKING", text: "reasoning", at, turnId });
const text = (at, turnId = "t1") => ({ id: `text-${at}`, role: "EDITH", text: "words", at, turnId });
const step = (at, status = "done", turnId = "t1") => ({ id: `step-${at}`, role: "STEP", label: "Reading", status, at, turnId });

test("entries of one run group together; other messages stay standalone", () => {
  const you = { id: "you", role: "YOU", text: "hi" };
  const error = { id: "err", role: "ERROR", text: "boom" };
  const groups = groupByTurn([you, think(0), step(1), text(2), error, think(10, "t2")]);
  assert.deepEqual(groups.map((group) => group.turnId ?? group.entry.id), ["you", "t1", "err", "t2"]);
  assert.equal(groups[1].entries.length, 3);
});

test("the answer is what follows the last reasoning block or step; interim text is work", () => {
  const entries = [think(0), text(1), step(2), step(3), think(4), text(5), text(6)];
  const { work, answer } = splitTurn(entries);
  assert.deepEqual(work.map((entry) => entry.id), ["think-0", "text-1", "step-2", "step-3", "think-4"]);
  assert.deepEqual(answer.map((entry) => entry.id), ["text-5", "text-6"]);
  assert.deepEqual(splitTurn([text(0)]), { work: [], answer: [text(0)] });
});

test("the folded summary counts steps, failures and stops, or reports only thinking time", () => {
  const turn = { startedAt: 0, finishedAt: 9_200 };
  assert.equal(foldSummary([think(0), step(1_000), step(2_000, "failed"), text(8_000)], turn).text, "2 steps · 9s · 1 failed");
  assert.equal(foldSummary([step(0)], turn).text, "1 step · 9s");
  assert.equal(foldSummary([step(0, "stopped")], { ...turn, outcome: "Stopped" }).text, "1 step · 9s · 1 stopped");
  assert.equal(foldSummary([think(1_000), text(7_000)], turn).text, "Thought · 9s");
  // The outcome is a badge beside the reply, not part of the line.
  assert.deepEqual(outcomeView("Partial"), { label: "Partial", tone: "warning" });
  assert.deepEqual(outcomeView("Verified"), { label: "Verified", tone: "done" });
});

test("durations and labels read naturally", () => {
  assert.equal(thinkingDuration([think(1_000), text(4_000)], 0, 99_000), 3_000);
  assert.equal(thinkingDuration([think(1_000)], 0, 5_500), 4_500);
  assert.equal(formatElapsed(200), "1s");
  assert.equal(formatElapsed(65_000), "1m 5s");
  assert.equal(formatStepDuration(12.4), "", "no time under a second (#742)");
  assert.equal(formatStepDuration(1_250), "1.3s");
});

test("the live status line names what is happening while a reply runs", () => {
  assert.equal(liveLabel([], "Thinking"), "Thinking");
  assert.equal(liveLabel([text(0)], "Waiting for response"), "Waiting for response");
  assert.equal(liveLabel([text(0)], "Streaming"), "Writing");
  assert.equal(liveLabel([think(0)], "Streaming"), "Thinking");
  assert.equal(liveLabel([step(0, "running")], "Reading · a.md"), "Reading · a.md");
  assert.equal(liveLabel([step(0)], "Ready"), null);
});

test("the folded work line includes the turn's token usage when reported", () => {
  const step = { role: "STEP", status: "done", at: 0 };
  assert.equal(foldSummary([step], { startedAt: 0, finishedAt: 9_000, usage: "12k tokens · $0.03" }).text, "1 step · 9s · 12k tokens · $0.03");
});

test("activity entries are capped wherever they come from", () => {
  let activity = [];
  for (let index = 0; index < 450; index++) activity = appendCapped(activity, { id: index }, 200);
  assert.equal(activity.length, 200);
  assert.equal(activity[0].id, 250);
  assert.equal(activity.at(-1).id, 449);
});

test("grouping reuses unchanged turns so memoized turns skip re-rendering", () => {
  const you = { id: "you", role: "YOU", text: "hi" };
  const a = { id: "a", role: "EDITH", text: "done", turnId: "t1" };
  const b = { id: "b", role: "THINKING", text: "x", turnId: "t2" };
  const first = groupByTurn([you, a, b]);
  const streamed = { ...b, text: "xy" };
  const second = groupByTurn([you, a, streamed], first);
  assert.equal(second[0], first[0]);
  assert.equal(second[1], first[1], "the finished turn keeps the same group and entries array");
  assert.notEqual(second[2], first[2], "the streaming turn gets a new group");
  assert.deepEqual(second[2].entries, [streamed]);
});
