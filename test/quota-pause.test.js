// Usage limits during a task: the task pauses and continues by itself when
// the quota resets; and earlier turns' tool results are sent shortened so
// long tasks spend fewer tokens.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";

const { workspace } = agentFixture("quota");
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { RESUME_TEXT } = await import("../src/agent/quota-pause.js");
const { shortenEarlierResults } = await import("../src/context.js");
mkdirSync(CONFIG_DIR, { recursive: true });
beforeEach(() => writeFileSync(CONFIG_PATH, baseConfig));

function mockUi(extra = {}) {
  const events = [];
  const ui = { events, viewMode: "splash", ...extra };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "beginRun", "endRun"]) ui[name] = (...args) => { events.push([name, ...args]); };
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  ui.confirmTool = async () => true;
  return ui;
}
const final = (text = "done") => finishReply({ role: "assistant", content: text }, "stop");
const calls = (name, args) => finishReply({ role: "assistant", content: null, tool_calls: [{ id: `id-${Math.random().toString(16).slice(2)}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
// A usage limit whose provider is back almost at once (the pause adds a
// minute of grace to the reset, so this one waits about a second).
const exhausted = () => Object.assign(new Error("Provider A reached its usage limit, so Orion switched it off until 1:38 PM."),
  { usageLimit: true, resumeAt: new Date(Date.now() - 59_500) });
const outcomes = (ui) => ui.events.filter((event) => event[0] === "endRun").map((event) => event[1]);
const messages = (ui, role) => ui.events.filter((event) => event[0] === "message" && event[1] === role).map((event) => String(event[2]));
async function until(condition, ms = 5_000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("a task that runs out of quota pauses, then continues by itself as the same task when the quota resets", async () => {
  const sent = [];
  const api = async (messages) => { sent.push(messages); if (sent.length === 1) throw exhausted(); return final("Finished the review."); };
  const ui = mockUi();
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("Review the checklists");
  assert.deepEqual(outcomes(ui), ["Paused"]);
  assert.match(messages(ui, "SYSTEM").join("\n"), /paused this task and will continue it automatically at/);
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  await until(() => outcomes(ui).length === 2);
  assert.equal(outcomes(ui)[1], "Finished");
  assert.match(JSON.stringify(sent[1]), new RegExp(RESUME_TEXT.slice(0, 40)));
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskId, "the continuation is the same task");
  agent.quit();
});

test("anything the user does cancels the automatic continuation", async () => {
  let count = 0;
  const api = async () => { if (++count === 1) throw exhausted(); return final("ok"); };
  const ui = mockUi();
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("Long task");
  assert.deepEqual(outcomes(ui), ["Paused"]);
  await agent.submit("/stop");
  assert.match(messages(ui, "SYSTEM").join("\n"), /will not continue automatically/);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(count, 1, "nothing ran after /stop");
  agent.quit();
});

test("unattended runs and limits without a known reset are not paused", async () => {
  const headlessUi = mockUi({ headless: true });
  const agent = createAgent(headlessUi, { executeLlmCall: async () => { throw exhausted(); }, loadCustomTools: async () => [], headless: true });
  await agent.start();
  await agent.submit("Scheduled work");
  assert.deepEqual(outcomes(headlessUi), ["Needs attention"]);
  agent.quit();
  const ui = mockUi();
  const other = createAgent(ui, { executeLlmCall: async () => { throw Object.assign(new Error("quota"), { usageLimit: true }); }, loadCustomTools: async () => [] });
  await other.start();
  await other.submit("Work");
  assert.deepEqual(outcomes(ui), ["Needs attention"]);
  other.quit();
});

test("earlier tasks' tool results are sent shortened; the current task's and the saved history stay whole", async () => {
  // Within what a request carries of one result (#793).
  writeFileSync(join(workspace, "big.txt"), `START ${"x".repeat(11_000)} END`);
  const sent = [];
  let round = 0;
  const api = async (messages) => {
    sent.push(JSON.stringify(messages));
    round++;
    if (round === 1) return calls("read_file", { path: "big.txt" });
    return final("Read it.");
  };
  const agent = createAgent(mockUi(), { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("Read big.txt");
  assert.doesNotMatch(sent[1], /omitted to save tokens/, "the current task sees its own result whole");
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  await agent.submit(`/continue ${taskId} and summarize it`);
  assert.doesNotMatch(sent[2], /omitted to save tokens/, "a continued task keeps its own results whole");
  await agent.submit("Something new");
  assert.match(sent[3], /omitted to save tokens/);
  assert.ok(sent[3].length < sent[2].length - 7_000);
  assert.match(JSON.stringify(agent.conversation), /x{11000}/, "the saved history is unchanged");
  agent.quit();
});

test("shortening keeps both ends of a result and leaves other messages alone", () => {
  const items = [
    { role: "user", content: "A".repeat(10_000) },
    { role: "tool", tool_call_id: "1", content: `HEAD${"y".repeat(9_000)}TAIL` },
    { role: "user", content: "now" },
    { role: "tool", tool_call_id: "2", content: "z".repeat(9_000) },
  ];
  const lean = shortenEarlierResults(items, 2, 1_000);
  assert.equal(lean[0], items[0]);
  assert.ok(lean[1].content.startsWith("HEAD") && lean[1].content.endsWith("TAIL") && lean[1].content.length < 1_200);
  assert.equal(lean[3], items[3]);
  assert.equal(shortenEarlierResults(items, 2, 0), items);
});
