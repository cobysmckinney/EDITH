// Regression tests for the core agent/context/protocol/runtime fixes.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-core-fixes-"));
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
const { createAgent, pathHasSymlink } = await import("../src/agent.js");
const { finishReply, streamDeadline } = await import("../src/api.js");
const { fitRequestHistory, compactHistory, measureRequest, IMAGE_ALLOWANCE_CHARS } = await import("../src/context.js");
const { extractToolInvocations, stripStoredReasoning, prepareToolCalls } = await import("../src/protocol.js");
const { isHostRequestStart } = await import("../src/host-requests.js");
const { createTaskEvidence } = await import("../src/task-evidence.js");
const { readTunables } = await import("../src/config.js");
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
const imagePart = (chars) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(chars)}`, detail: "high" } });

// 1. Images are measured as a fixed allowance, never as base64 characters.
test("image data URLs count as a fixed allowance and never force compaction", () => {
  const history = [
    { role: "user", content: "earlier" }, { role: "assistant", content: "earlier reply" },
    { role: "user", content: [{ type: "text", text: "look" }, imagePart(500_000)] },
  ];
  const measured = measureRequest(history);
  assert.equal(measured.images, 1);
  assert(measured.chars < 1_000 + IMAGE_ALLOWANCE_CHARS, `measured ${measured.chars}`);
  assert.equal(fitRequestHistory(history, (items) => items, null, 20_000, 1), null, "nothing is compacted to make room for an image");
});

// 3. An oversized active turn shortens its older tool results instead of failing.
function activeTurn(resultChars) {
  return [
    { role: "user", content: "older task" }, { role: "assistant", content: "older answer" },
    { role: "user", content: "current task" },
    { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "a", content: JSON.stringify({ content: "x".repeat(resultChars) }) },
    { role: "assistant", content: null, tool_calls: [{ id: "b", type: "function", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "b", content: JSON.stringify({ content: "y".repeat(resultChars) }) },
  ];
}
test("an oversized active turn shortens older results, keeps pairing and the latest result", () => {
  const history = activeTurn(40_000);
  const fitted = fitRequestHistory(history, (items) => items, null, 60_000, 1);
  assert(fitted.shortened >= 1);
  const tools = fitted.history.filter((message) => message.role === "tool");
  assert.deepEqual(tools.map((message) => message.tool_call_id), ["a", "b"]);
  assert.equal(JSON.parse(tools[0].content).edith_truncated, true);
  assert.match(JSON.parse(tools[0].content).note, /truncated/);
  assert.equal(tools[1].content, history[6].content, "the most recent result stays intact");
  assert(measureRequest(fitted.history).chars <= 60_000);
});
test("an active turn whose latest result alone is too large still fails without dropping it", () => {
  assert.throws(() => fitRequestHistory(activeTurn(80_000), (items) => items, null, 60_000, 1), /single active turn/);
});
test("shortening alone does not ask the model to summarize", async () => {
  let summarized = 0;
  const history = activeTurn(40_000).slice(2);
  const result = await compactHistory(history, (items) => items, null, 60_000, 1, async () => { summarized++; return "summary"; });
  assert.equal(summarized, 0);
  assert.equal(result.dropCount, 0);
  assert.equal(result.history.length, history.length);
});

// 5. Unknown untargeted actions block only the identical operation.
test("an unknown run_shell outcome blocks only the same command, across restore", () => {
  const evidence = createTaskEvidence("task-shell");
  const action = evidence.begin("run_shell", { command: "slow-command" });
  evidence.record("run_shell", { command: "slow-command" }, { timed_out: true, error: "timed out" }, "mutating", action.id);
  assert.equal(evidence.unknownFor("run_shell", { command: "other-command" }), null);
  assert.equal(evidence.unknownFor("run_shell", { command: "slow-command" })?.id, action.id);
  const restored = createTaskEvidence("task-shell", evidence.snapshot());
  assert.equal(restored.unknownFor("run_shell", { command: "other-command" }), null);
  assert.equal(restored.unknownFor("run_shell", { command: "slow-command" })?.id, action.id);
  assert(!JSON.stringify(evidence.snapshot()).includes("slow-command"), "only a digest of the arguments is stored");
});
test("legacy untargeted unknown records without a digest still block by name", () => {
  const snapshot = { version: 1, taskId: "legacy", actions: [{ id: "legacy:1", name: "run_shell", target: null, state: "outcome_unknown", expectedRevision: null, observedAt: new Date().toISOString() }], observations: [] };
  assert.equal(createTaskEvidence("legacy", snapshot).unknownFor("run_shell", { command: "anything" })?.id, "legacy:1");
});

// 14. Only "edith: NAME(" starts a bridge request.
test("prose starting with Edith: is not a host request", () => {
  assert.equal(isHostRequestStart("Edith: here is what I found"), false);
  assert.equal(isHostRequestStart("edith: read_file({})"), true);
  assert.equal(isHostRequestStart("tool: list_files ({})"), true);
  assert.deepEqual(extractToolInvocations("Edith: summary of the results\nAll done."), []);
});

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

// 8. The idle timeout restarts on progress; the overall cap still applies.
test("stream deadline restarts on each chunk and still has an overall cap", async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // Real timers: chunks come 40ms apart against a 200ms idle timeout, leaving
  // room for a busy machine (CI, or the full suite) to delay a timer.
  const active = streamDeadline(undefined, 200, 10_000);
  for (let i = 0; i < 8; i++) { await wait(40); active.touch(); }
  assert.equal(active.signal.aborted, false, "steady progress keeps the request alive past the idle timeout");
  await wait(400);
  assert.equal(active.signal.aborted, true);
  assert.equal(active.signal.reason.name, "TimeoutError");
  active.dispose();
  const capped = streamDeadline(undefined, 200, 300);
  for (let i = 0; i < 10; i++) { await wait(40); capped.touch(); }
  assert.equal(capped.signal.aborted, true);
  capped.dispose();
  const user = new AbortController();
  const cancelled = streamDeadline(user.signal, 10_000);
  user.abort(new Error("user stop"));
  assert.equal(cancelled.signal.reason.message, "user stop");
  cancelled.dispose();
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
test("collectInvalid is opt-in; the default still rejects the reply", () => {
  const reply = callsWith(["read_file", "{bad"]);
  assert.throws(() => prepareToolCalls(reply, "native"), /Invalid JSON/);
  assert.equal(prepareToolCalls(reply, "native", undefined, { collectInvalid: true })[0].invalid.includes("Invalid JSON"), true);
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

// 12, 13, 21. Settings.
function settingsUi(choices, answer) {
  const ui = mockUi();
  ui.pickSetting = async () => choices.shift() ?? "close";
  ui.ask = async (question, secret, options = {}) => answer || options.initial || "";
  return ui;
}
test("an empty Settings API key answer keeps the current key and saves nothing", async () => {
  config("", "API_URL=https://fixture.invalid/v1\nMODEL=fixture\nTOOL_MODE=native\n");
  process.env.API_KEY = "environment-key";
  const { agent } = await agentWith(async () => final(), [], settingsUi(["api_key"], ""));
  await agent.submit("/settings");
  assert.doesNotMatch(readFileSync(CONFIG_PATH, "utf8"), /API_KEY/);
});
test("Settings model and tool-mode changes update the active saved provider", async () => {
  const { agent } = await agentWith(async () => final(), [], settingsUi(["model", "tool_mode"], "settings-model"));
  await agent.submit("/settings");
  const saved = JSON.parse(readFileSync(PROVIDERS_PATH, "utf8"));
  const active = saved.providers.find((provider) => provider.id === saved.active);
  assert.equal(active.models[0], "settings-model");
  assert.equal(active.toolMode, "bridge");
  assert.equal(agent.toolMode, "bridge");
  assert.match(readFileSync(CONFIG_PATH, "utf8"), /MODEL=settings-model/);
});
test("Settings model picker uses the injected model listing", async () => {
  const ui = settingsUi(["model_pick"], "");
  let listed = 0;
  ui.pickModel = async (models) => models[0];
  const { agent } = await agentWith(async () => final(), [], ui, { fetchAvailableModels: async () => { listed++; return ["picked-model"]; } });
  await agent.submit("/settings");
  assert.equal(listed, 1);
  assert.equal(process.env.MODEL, "picked-model");
});

// 15. The request deadline is configurable.
test("REQUEST_DEADLINE_MS is a validated tunable with a 30-minute default", () => {
  assert.equal(readTunables({}).tunables.requestDeadlineMs, 30 * 60 * 1000);
  assert.equal(readTunables({ REQUEST_DEADLINE_MS: "120000" }).tunables.requestDeadlineMs, 120_000);
  const invalid = readTunables({ REQUEST_DEADLINE_MS: "5" });
  assert.equal(invalid.tunables.requestDeadlineMs, 30 * 60 * 1000);
  assert(invalid.warnings.some((warning) => warning.includes("REQUEST_DEADLINE_MS")));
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

// 22a. Symlink detection compares no strings (Windows case/8.3 names).
test("symlink detection does not flag case or short-name differences", () => {
  const path = join(workspace, "plain-output.txt");
  assert.equal(pathHasSymlink(path), false);
  if (process.platform === "win32") assert.equal(pathHasSymlink(path.toUpperCase()), false);
  const link = join(workspace, "linked-output.txt");
  try { symlinkSync(join(workspace, "real.txt"), link); } catch { return; }
  assert.equal(pathHasSymlink(link), true);
  assert.equal(existsSync(link), false);
});

// 23. A corrupt schedule file is reported, never thrown at the caller.
test("/schedule and the desktop schedule view report an unreadable schedule file", async () => {
  const { SCHEDULE_PATH } = await import("../src/constants.js");
  const { scheduleView } = await import("../src/desktop/data.js");
  writeFileSync(SCHEDULE_PATH, '{"jobs": [ {"id": "a"');
  try {
    const view = scheduleView();
    assert.deepEqual(view.jobs, []);
    assert.match(view.error, /not valid JSON/);
    assert.equal(typeof view.scheduler.blocked, "boolean");
    const { agent, ui } = await agentWith(async () => final());
    await agent.submit("/schedule");
    const shown = ui.events.filter(([name]) => name === "notice").map((event) => event[2]).join("\n");
    assert.match(shown, /Scheduled tasks could not be read: .*not valid JSON/);
    assert.match(shown, /scheduler/i);
    agent.quit();
  } finally {
    rmSync(SCHEDULE_PATH, { force: true });
  }
});

// 24. Every catalog command has a handler; unknown commands are refused.
test("the command catalog drives /help, the picker list and unknown-command checks", async () => {
  const { COMMANDS, COMMAND_DETAILS, HELP_TEXT } = await import("../src/agent/command-catalog.js");
  for (const entry of COMMANDS) assert(HELP_TEXT.includes(entry.helpUsage ?? entry.name), entry.name);
  assert(COMMAND_DETAILS.some(({ command }) => command === "/skills run"));
  const { agent, ui } = await agentWith(async () => final());
  await agent.submit("/help");
  assert(ui.events.some(([name, title, text]) => name === "notice" && title === "EDITH help" && text === HELP_TEXT));
  await agent.submit("/definitely-not-a-command");
  assert(ui.events.some(([name, title, text]) => name === "notice" && title === "Error" && /Unknown command: \/definitely-not-a-command/.test(text)));
  agent.quit();
});

// 25. Distinct files whose 64-bit file IDs round to the same Number are not
// the same file (NTFS IDs exceed Number precision).
test("file identity uses exact inodes, not rounded Numbers", async (t) => {
  const { statSync } = await import("node:fs");
  const { sameFile } = await import("../src/paths.js");
  const directory = join(workspace, "inode-probe");
  mkdirSync(directory, { recursive: true });
  const seen = new Map();
  let pair = null;
  for (let index = 0; index < 400 && !pair; index++) {
    const path = join(directory, `file-${index}.txt`);
    writeFileSync(path, "x");
    const rounded = statSync(path).ino;
    if (seen.has(rounded) && statSync(seen.get(rounded), { bigint: true }).ino !== statSync(path, { bigint: true }).ino) pair = [seen.get(rounded), path];
    seen.set(rounded, path);
  }
  try {
    if (!pair) return t.skip("this filesystem reports exact Number inodes");
    assert.equal(sameFile(pair[0], pair[1]), false);
    assert.equal(sameFile(pair[0], pair[0]), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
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
  assert.equal(ui.events.filter((event) => event[0] === "activity" && /approvals\.json must contain/.test(String(event[1]))).length, 1);
});
