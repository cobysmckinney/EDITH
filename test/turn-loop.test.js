// The agent's turn loop and tool dispatch (src/agent/turn-loop.js,
// src/agent/tool-dispatch.js): the no-progress stop, invalid and schema-
// violating native calls, verification rounds, cancelled tools, recovery
// saves and approvals asked one at a time.

import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const fixture = mkdtempSync(join(tmpdir(), "edith-turn-loop-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
delete process.env.MODEL_RUNTIME;
const { CONFIG_PATH, CONFIG_DIR, APPROVALS_PATH, PROVIDERS_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { stripStoredReasoning } = await import("../src/protocol.js");
mkdirSync(CONFIG_DIR, { recursive: true });
// LEARNING=off: these tests count model calls; a background learning review would add one.
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\nLEARNING=off\n";
function config(extra = "", base = baseConfig) { writeFileSync(CONFIG_PATH, base + extra); }
beforeEach(() => {
  config(); process.env.TOOL_MODE = "native"; process.env.MODEL = "fixture"; process.env.API_KEY = "fixture-not-a-secret";
  rmSync(APPROVALS_PATH, { force: true }); rmSync(PROVIDERS_PATH, { force: true });
});
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});
function mockUi() {
  const events = [];
  const ui = { events, viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash"]) ui[name] = (...args) => { events.push([name, ...args]); };
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  ui.confirmTool = async () => true;
  return ui;
}
function custom(name, execute, effect, parameters = { type: "object", properties: {}, additionalProperties: false }) {
  return { name, execute, definition: { type: "function", ...(effect ? { effect } : {}), function: { name, description: "Fixture operation", parameters } } };
}
function callsWith(...entries) {
  return finishReply({ role: "assistant", content: null, tool_calls: entries.map(([name, args], index) => ({
    id: `call-${Math.random().toString(36).slice(2)}-${index}`, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}) } })) }, "tool_calls");
}
const calls = (...names) => callsWith(...names.map((name) => [name, {}]));
const final = (text = "done") => finishReply({ role: "assistant", content: text }, "stop");
async function agentWith(api, tools = [], ui = mockUi(), extra = {}) {
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => tools, ...extra });
  await agent.start();
  return { agent, ui };
}
const toolMessages = (agent) => agent.conversation.filter((message) => message.role === "tool");

// 7. Reasoning is not kept in finished turns.
test("stored reasoning is stripped from finished turns", async () => {
  assert.deepEqual(stripStoredReasoning([{ role: "assistant", content: "x", reasoning_content: "r", reasoning_details: [1] }]), [{ role: "assistant", content: "x" }]);
  let round = 0;
  const reasoned = (message) => ({ ...message, message: { ...message.message, reasoning_content: "secret plan", reasoning_details: [{ index: 0, text: "detail" }] } });
  const { agent } = await agentWith(async () => (++round === 1 ? reasoned(calls("reader")) : reasoned(final())),
    [custom("reader", () => ({ ok: true }), "read-only")]);
  await agent.submit("think and read");
  assert(agent.conversation.some((message) => message.role === "assistant"));
  assert(!JSON.stringify(agent.conversation).includes("secret plan"));
  assert(!agent.conversation.some((message) => "reasoning_details" in message));
});

// #791: a provider that refuses Wingman's system message gets the
// instructions as user text: the request is built again and sent once more,
// and later requests in this process start that way.
test("a refused system message is sent again as user text, once, and remembered for the endpoint", async () => {
  config("", baseConfig.replace("MODEL=fixture", "MODEL=strict-fixture"));
  process.env.MODEL = "strict-fixture";
  const sent = [];
  const refuse = () => Object.assign(new Error("fixture.invalid refused the request (HTTP 400)."), { status: 400, failureKind: "bad_request",
    cause: new Error("400 System role not supported") });
  const { agent, ui } = await agentWith(async (messages) => {
    sent.push(messages.map((message) => message.role));
    if (messages[0].role === "system") throw refuse();
    return final("Hello.");
  });
  await agent.submit("hello");
  assert.deepEqual(sent, [["system", "user"], ["user"]]);
  assert.ok(ui.events.some(([name, text, tone]) => name === "activity" && /refused Wingman's system message/.test(text) && tone === "warning"));
  assert.equal(agent.conversation.at(-1).content, "Hello.");
  await agent.submit("again");
  assert.deepEqual(sent.at(-1), ["user", "assistant", "user"]);
  assert.equal(sent.length, 3);
});

test("a refusal that is not about the system message is not retried as user text", async () => {
  const sent = [];
  const { agent } = await agentWith(async (messages) => {
    sent.push(messages[0].role);
    throw Object.assign(new Error("fixture.invalid refused the request (HTTP 400)."), { status: 400, failureKind: "bad_request", cause: new Error("400 invalid tool schema") });
  });
  await agent.submit("hello");
  assert.deepEqual(sent, ["system"]);
});

// 2. Repetition stops apply to consecutive repeats; mutations are not "no progress".
test("alternating identical read-only calls do not trip the no-progress stop", async () => {
  let requests = 0;
  const { agent, ui } = await agentWith(async () => (++requests <= 6 ? calls(requests % 2 ? "reader_a" : "reader_b") : final()),
    [custom("reader_a", () => ({ content: "A" }), "read-only"), custom("reader_b", () => ({ content: "B" }), "read-only")]);
  await agent.submit("alternate reads");
  assert.equal(requests, 7);
  assert(!ui.events.some((event) => event[1] === "ERROR"));
});

test("repeating an identical successful mutation is not stopped as no progress", async () => {
  let requests = 0, runs = 0;
  const { agent, ui } = await agentWith(async () => (++requests <= 4 ? calls("append_row") : final()),
    [custom("append_row", () => { runs++; return { ok: true }; }, "mutating")]);
  await agent.submit("append four rows");
  assert.equal(runs, 4);
  assert(!ui.events.some((event) => event[1] === "ERROR"));
});

test("non-consecutive identical failures do not stop the request", async () => {
  let requests = 0;
  const { agent, ui } = await agentWith(async () => (++requests <= 5 ? calls(requests % 2 ? "flaky" : "reader") : final()),
    [custom("flaky", () => ({ error: "nope" }), "read-only"), custom("reader", () => ({ content: `${requests}` }), "read-only")]);
  await agent.submit("retry around");
  assert.equal(requests, 6);
  assert(!ui.events.some((event) => event[1] === "ERROR"));
});

// 6. Malformed native calls are answered, not fatal.
test("a native call with invalid JSON gets a paired error result and the model can correct it", async () => {
  let requests = 0, runs = 0;
  const { agent } = await agentWith(async () => {
    requests++;
    if (requests === 1) return callsWith(["reader", "{not json"], ["reader", {}]);
    if (requests === 2) return calls("reader");
    return final();
  }, [custom("reader", () => { runs++; return { ok: true }; }, "read-only")]);
  await agent.submit("read");
  assert.equal(requests, 3);
  assert.equal(runs, 1, "nothing in the malformed reply ran");
  const results = toolMessages(agent).map((message) => JSON.parse(message.content));
  assert.match(results[0].error, /Invalid JSON/);
  assert.match(results[1].error, /another call/);
  const assistants = agent.conversation.filter((message) => message.tool_calls);
  assert.equal(toolMessages(agent).length, assistants.reduce((total, message) => total + message.tool_calls.length, 0));
});

test("a schema violation in native mode is answered and repeated violations stop with valid pairing", async () => {
  let requests = 0;
  const { agent, ui } = await agentWith(async () => { requests++; return callsWith(["strict", { unexpected: true }]); },
    [custom("strict", () => ({ ok: true }), "read-only")]);
  await agent.submit("use strict");
  assert.equal(requests, 4);
  assert.equal(toolMessages(agent).length, 4);
  assert(ui.events.some((event) => event[1] === "ERROR" && /malformed tool calls/.test(event[2])));
});

// 9. No verification round for tools that cannot be verified.
test("a custom mutating tool without a verification path gets no follow-up round", async () => {
  let requests = 0;
  const { agent } = await agentWith(async () => (++requests === 1 ? calls("notify_team") : final("sent")),
    [custom("notify_team", () => ({ ok: true }), "mutating")]);
  await agent.submit("notify");
  assert.equal(requests, 2);
  assert(!agent.conversation.some((message) => typeof message.content === "string" && message.content.includes("unverified submitted action")));
});

// 10. Steps are always closed, also after /stop.
test("toolFinished is reported for a tool cancelled mid-flight", async () => {
  const ui = mockUi(); const finished = [];
  ui.toolFinished = (tool, result) => finished.push([tool.name, result]);
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const { agent } = await agentWith(async () => calls("slow"), [custom("slow", (args, context) => {
    entered();
    return new Promise((resolve) => context.signal.addEventListener("abort", () => resolve({ late: true }), { once: true }));
  }, "read-only")], ui);
  const run = agent.submit("slow");
  await started;
  agent.cancel();
  await run;
  assert.equal(finished.length, 1);
  assert.equal(finished[0][0], "slow");
  assert.match(finished[0][1].error, /Cancelled/);
});

test("/stop ends the request while a call's approval detail never settles, and nothing is asked or run", async () => {
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "stuck_detail", decision: "ask" }] }));
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  let runs = 0;
  const tool = custom("stuck_detail", () => { runs++; return { ok: true }; }, "mutating");
  // A detail that waits on something that stopped answering (a hung page).
  tool.definition.approvalDetail = () => { entered(); return new Promise(() => {}); };
  const ui = mockUi(); let asked = 0;
  ui.confirmTool = async () => { asked++; return true; };
  const { agent } = await agentWith(async () => calls("stuck_detail"), [tool], ui);
  const run = agent.submit("change it");
  await started;
  agent.cancel();
  const ended = await Promise.race([run.then(() => "ended"), new Promise((resolve) => setTimeout(() => resolve("still running"), 5000).unref())]);
  assert.equal(ended, "ended");
  assert.equal(asked, 0);
  assert.equal(runs, 0);
  assert.match(JSON.parse(toolMessages(agent).at(-1).content).error, /nothing executed/);
});

// 11 and 19. Recovery saves: /continue turns are saved; one save per batch.
test("/continue turns are saved to recovery when they finish", async () => {
  const saves = [];
  const { agent } = await agentWith(async () => final("ok"), [], mockUi(), { saveRecovery: (state) => saves.push(state.messages.length) });
  await agent.submit("first");
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  const before = saves.length;
  await agent.submit(`/continue ${taskId} follow up`);
  assert.equal(saves.length, before + 1);
  assert.equal(saves.at(-1), agent.conversation.length);
});

test("tool batches save recovery once before each dispatch and once after the reply", async () => {
  let saves = 0, requests = 0;
  const tools = [custom("reader", () => ({ ok: true }), "read-only"), custom("writer", () => ({ ok: true }), "mutating")];
  const { agent } = await agentWith(async () => (++requests === 1 ? calls("reader", "writer", "reader") : final()), tools, mockUi(),
    { saveRecovery: () => { saves++; } });
  await agent.submit("read, write, read");
  // Three batches: three pre-dispatch saves, one after the reply's last
  // result, one at turn end (previously a second save after every batch).
  assert.equal(saves, 5);
});

// 16. Approval prompts never overlap.
test("concurrent read-only tools that need approval are asked one at a time", async () => {
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "reader_a", decision: "ask" }, { tool: "reader_b", decision: "ask" }] }));
  const ui = mockUi();
  let open = 0, maxOpen = 0, asked = 0;
  ui.confirmTool = async () => {
    asked++; open++; maxOpen = Math.max(maxOpen, open);
    await new Promise((resolve) => setTimeout(resolve, 20));
    open--; return true;
  };
  let requests = 0, runs = 0;
  const { agent } = await agentWith(async () => (++requests === 1 ? calls("reader_a", "reader_b") : final()),
    [custom("reader_a", () => { runs++; return { ok: true }; }, "read-only"), custom("reader_b", () => { runs++; return { ok: true }; }, "read-only")], ui);
  await agent.submit("read both");
  assert.equal(asked, 2);
  assert.equal(maxOpen, 1);
  assert.equal(runs, 2);
});

test("a longer cycle of identical read-only calls and results stops the request", async () => {
  let requests = 0;
  const { agent, ui } = await agentWith(async () => (++requests <= 20 ? calls(requests % 2 ? "reader_a" : "reader_b") : final()),
    [custom("reader_a", () => ({ content: "A" }), "read-only"), custom("reader_b", () => ({ content: "B" }), "read-only")]);
  await agent.submit("alternate reads forever");
  assert.equal(requests, 9, "the fifth identical reader_a result stops the request");
  assert(ui.events.some((event) => event[1] === "ERROR" && /going in circles/.test(String(event[2]))));
});

test("an approvals.json warning is shown once per session, not on every call", async () => {
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: "not a list" }));
  let requests = 0;
  const { agent, ui } = await agentWith(async () => (++requests <= 3 ? calls(`reader_${requests}`) : final()),
    [1, 2, 3].map((index) => custom(`reader_${index}`, () => ({ content: `${index}` }), "read-only")));
  await agent.submit("read three things");
  // Rules that are not a list make a damaged file (src/core/store.js): set aside, and said once.
  assert.equal(ui.events.filter((event) => event[0] === "activity" && /approvals\.json could not be read .*kept as approvals\.json\.unreadable-/.test(String(event[1]))).length, 1);
});
