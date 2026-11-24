import test from "node:test";
import assert from "node:assert/strict";
import { groupByTurn, splitTurn, workSummary, liveStatus, thinkingDuration, formatElapsed, formatStepDuration } from "../src/desktop/renderer/turns.js";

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

test("the folded summary counts steps and failures, or reports only thinking time", () => {
  const turn = { startedAt: 0, finishedAt: 9_200 };
  assert.equal(workSummary([think(0), step(1_000), step(2_000, "failed"), text(8_000)], turn, 0), "Worked for 9s · 2 steps · 1 failed");
  assert.equal(workSummary([step(0)], turn, 0), "Worked for 9s · 1 step");
  assert.equal(workSummary([step(0)], { ...turn, outcome: "Stopped" }, 0), "Stopped after 9s · 1 step");
  assert.equal(workSummary([step(0)], { ...turn, outcome: "Partial" }, 0), "Partial · 9s · 1 step");
  assert.equal(workSummary([step(0)], { ...turn, outcome: "Verified" }, 0), "Verified · 9s · 1 step");
  assert.equal(workSummary([think(1_000), text(7_000)], turn, 0), "Thought for 6s");
});

test("durations and labels read naturally", () => {
  assert.equal(thinkingDuration([think(1_000), text(4_000)], 0, 99_000), 3_000);
  assert.equal(thinkingDuration([think(1_000)], 0, 5_500), 4_500);
  assert.equal(formatElapsed(200), "1s");
  assert.equal(formatElapsed(65_000), "1m 5s");
  assert.equal(formatStepDuration(12.4), "12 ms");
  assert.equal(formatStepDuration(1_250), "1.3s");
});

test("the live status row appears only when nothing else shows progress", () => {
  assert.equal(liveStatus([], "Thinking"), "Thinking");
  assert.equal(liveStatus([text(0)], "Waiting for response"), "Waiting for response");
  assert.equal(liveStatus([text(0)], "Streaming"), null);
  assert.equal(liveStatus([think(0)], "Thinking"), null, "the reasoning row has its own indicator");
  assert.equal(liveStatus([step(0, "running")], "Tool: read_file"), null, "a running step has its own indicator");
  assert.equal(liveStatus([step(0)], "Ready"), null);
});

test("the folded work line includes the turn's token usage when reported", () => {
  const step = { role: "STEP", status: "done", at: 0 };
  assert.equal(workSummary([step], { startedAt: 0, finishedAt: 9_000, usage: "12k tokens · $0.03" }, 0), "Worked for 9s · 1 step · 12k tokens · $0.03");
});
