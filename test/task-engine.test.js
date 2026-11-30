// The agent engine's task bookkeeping: the unknown-effect retry gate and its
// release by an inspection, the task record's compaction, the saved
// conversation's own limits as a compaction trigger, follow-ups for a task
// that continued by itself, unattended approval refusals, and the feature
// flag that keeps a tool out of the task record.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-task-engine-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR, APPROVALS_PATH, MAX_SESSION_BYTES, MAX_SESSION_MESSAGES } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { createTaskEvidence, validTaskEvidence, taskOutcome } = await import("../src/task-evidence.js");
const { exceedsStorage, fitRequestHistory, shortenEarlierResults } = await import("../src/context.js");
const sessions = await import("../src/sessions.js");
const { createHeadlessUI } = await import("../src/headless-ui.js");
const { createChatManager } = await import("../src/desktop/chats.js");
const { FEATURE_UNRECORDED_TOOLS, unrecordedTools } = await import("../src/features/index.js");
mkdirSync(CONFIG_DIR, { recursive: true });
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
function config(extra = "") { writeFileSync(CONFIG_PATH, baseConfig + extra); }
beforeEach(() => { config(); rmSync(APPROVALS_PATH, { force: true }); });
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

function mockUi(extra = {}) {
  const events = [];
  const ui = { events, viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "beginRun", "endRun"]) ui[name] = (...args) => { events.push([name, ...args]); };
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  ui.confirmTool = async () => true;
  return Object.assign(ui, extra);
}
function custom(name, execute, effect) {
  return { name, execute, definition: { type: "function", ...(effect ? { effect } : {}), function: { name, description: "Fixture operation", parameters: { type: "object", properties: {}, additionalProperties: false } } } };
}
let callSerial = 0;
const call = (name, args = {}) => finishReply({ role: "assistant", content: null, tool_calls: [{ id: `call-${++callSerial}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
const final = (text = "done") => finishReply({ role: "assistant", content: text }, "stop");
const toolResults = (agent) => agent.conversation.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }
async function until(condition, label, ms = 8_000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// --- An unknown effect blocks a retry until its target was inspected (#75) --

const windowCall = (operation, window, extra = {}) => ({ operation, arguments: { window, ...extra } });

test("a look at the same window releases the retry gate of an unknown computer action; the receipt stays unknown", () => {
  const ledger = createTaskEvidence("task-window");
  const click = windowCall("click", "w_abcdefgh", { x: 1, y: 2 });
  const typing = windowCall("type_text", "w_abcdefgh", { text: "hello" });
  const action = ledger.begin("computer", click);
  ledger.record("computer", click, { error: "The server did not answer.", outcome_unknown: true }, "mutating", action.id);
  assert.equal(ledger.unknownFor("computer", typing)?.id, action.id, "another action on the window is held back too");
  // Looking elsewhere, or a look that failed or was cut short, is no inspection.
  ledger.record("computer", windowCall("get_window_state", "w_other123"), { ok: true }, "read-only");
  ledger.record("computer", windowCall("get_window_state", "w_abcdefgh"), { error: "stale handle" }, "read-only");
  ledger.record("computer", windowCall("get_window_state", "w_abcdefgh"), { ok: true, complete: false }, "read-only");
  ledger.record("computer", { operation: "list_windows", arguments: {} }, { ok: true }, "read-only");
  assert.equal(ledger.unknownFor("computer", typing)?.id, action.id);
  ledger.record("computer", windowCall("get_window_state", "w_abcdefgh"), { ok: true }, "read-only");
  assert.equal(ledger.unknownFor("computer", typing), null);
  assert.equal(ledger.unknownFor("computer", click), null);
  assert.equal(action.state, "outcome_unknown");
  assert.equal(taskOutcome(ledger), "Unknown", "looking proves nothing about the effect");
  // The release is saved with the task, so /continue and a restart keep it.
  const saved = structuredClone(ledger.snapshot());
  assert.notEqual(validTaskEvidence(saved), null);
  const restored = createTaskEvidence("task-window", saved);
  assert.equal(restored.unknownFor("computer", typing), null);
  assert.equal(restored.actions[0].state, "outcome_unknown");
  // A retry that is unknown again needs its own inspection.
  const retry = restored.begin("computer", click);
  restored.record("computer", click, { outcome_unknown: true }, "mutating", retry.id);
  assert.equal(restored.unknownFor("computer", typing)?.id, retry.id);
});

test("reading the file, or learning that it is not there, releases a cancelled edit of that path", () => {
  const ledger = createTaskEvidence("task-file");
  const path = join(workspace, "report.txt");
  const edit = { path, old_str: "", new_str: "x" };
  const first = ledger.begin("edit_file", edit);
  ledger.record("edit_file", edit, { error: "Cancelled while awaiting operation.", cancelled: true }, "mutating", first.id);
  assert.equal(ledger.unknownFor("edit_file", edit)?.id, first.id);
  ledger.record("read_file", { path: join(workspace, "other.txt") }, { content: "x", revision: "a".repeat(64) }, "read-only");
  ledger.record("read_file", { path }, { error: "Wingman private configuration is not exposed to the model." }, "read-only");
  ledger.record("file_info", { path }, { path, exists: false, error: "EACCES: permission denied" }, "read-only");
  assert.equal(ledger.unknownFor("edit_file", edit)?.id, first.id);
  ledger.record("read_file", { path }, { content: "x", revision: "a".repeat(64) }, "read-only");
  assert.equal(ledger.unknownFor("edit_file", edit), null);

  const second = ledger.begin("delete_path", { path });
  ledger.record("delete_path", { path }, { timed_out: true, error: "timed out" }, "mutating", second.id);
  assert.equal(ledger.unknownFor("delete_path", { path })?.id, second.id);
  ledger.record("file_info", { path }, { path, exists: false, error: "ENOENT: no such file or directory, lstat" }, "read-only");
  assert.equal(ledger.unknownFor("delete_path", { path }), null);
  assert.deepEqual(ledger.actions.map((action) => action.state), ["outcome_unknown", "outcome_unknown"]);
});

test("an unknown action without a target is released by a successful look at anything, not by Wingman's own notes", () => {
  const ledger = createTaskEvidence("task-shell");
  const command = { command: "npm test" };
  const action = ledger.begin("run_shell", command);
  ledger.record("run_shell", command, { timed_out: true, error: "timed out" }, "mutating", action.id);
  assert.equal(ledger.unknownFor("run_shell", command)?.id, action.id);
  ledger.record("update_plan", {}, { ok: true }, "read-only");
  ledger.record("task_notes", {}, { notes: [] }, "read-only");
  ledger.record("read_file", { path: join(workspace, "missing.log") }, { error: "ENOENT" }, "read-only");
  assert.equal(ledger.unknownFor("run_shell", command)?.id, action.id);
  ledger.record("list_files", { path: workspace }, { files: [] }, "read-only");
  assert.equal(ledger.unknownFor("run_shell", command), null);
  assert(!JSON.stringify(ledger.snapshot()).includes("npm test"));
});

test("a look taken while the call was still in flight does not count for its result", () => {
  const ledger = createTaskEvidence("task-flight");
  const action = ledger.begin("submit_form", {});
  ledger.record("read_file", { path: join(workspace, "a.txt") }, { content: "x" }, "read-only");
  ledger.record("submit_form", {}, { outcome_unknown: true }, "mutating", action.id);
  assert.equal(ledger.unknownFor("submit_form", {})?.id, action.id);
  // A call that never returned (Wingman was killed): nothing is in flight after
  // the restart, so a look taken then does count.
  const crashed = createTaskEvidence("task-crash");
  const pending = crashed.begin("submit_form", {});
  crashed.record("read_file", { path: join(workspace, "a.txt") }, { content: "x" }, "read-only");
  const restarted = createTaskEvidence("task-crash", structuredClone(crashed.snapshot()));
  assert.equal(restarted.unknownFor("submit_form", {})?.id, pending.id);
  restarted.record("read_file", { path: join(workspace, "a.txt") }, { content: "x" }, "read-only");
  assert.equal(restarted.unknownFor("submit_form", {}), null);
});

test("a saved inspection mark is accepted only on an unknown action", () => {
  const ledger = createTaskEvidence("task-mark");
  const action = ledger.record("submit_form", {}, { ok: true }, "mutating");
  const saved = structuredClone(ledger.snapshot());
  assert.notEqual(validTaskEvidence(saved), null);
  saved.actions[0].inspectedAt = new Date().toISOString();
  assert.equal(validTaskEvidence(saved), null, `${action.state} actions carry no inspection mark`);
  saved.actions[0].state = "outcome_unknown";
  assert.equal(validTaskEvidence(saved).actions[0].inspectedAt, saved.actions[0].inspectedAt);
  saved.actions[0].inspectedAt = "yesterday";
  assert.equal(validTaskEvidence(saved), null);
});

test("inspect, then retry: the refused call is dispatched once the model has looked", async () => {
  let executions = 0, round = 0;
  const script = ["submit_once", "submit_once", "look", "submit_once"];
  const ui = mockUi();
  const agent = createAgent(ui, { executeLlmCall: async () => (round < script.length ? call(script[round++]) : final()),
    loadCustomTools: async () => [
      custom("submit_once", () => (++executions === 1 ? { error: "The server did not answer.", outcome_unknown: true } : { ok: true }), "mutating"),
      custom("look", () => ({ status: "nothing was submitted" }), "read-only"),
    ] });
  await agent.start();
  await agent.submit("Submit the form once");
  const results = toolResults(agent);
  assert.equal(results[0].outcome_unknown, true);
  assert.equal(results[1].blocked_by_unknown, true);
  assert.match(results[1].error, /Inspect its target before retrying/);
  assert.equal(results[3].ok, true, JSON.stringify(results));
  assert.equal(executions, 2, "the blind retry never ran; the retry after the look did");
  const evidence = agent.sessionSnapshot().taskEvidence;
  assert.deepEqual(evidence.actions.map((action) => action.state), ["outcome_unknown", "submitted"]);
  agent.quit();
});

// --- Compaction of the task record (#123) ----------------------------------

test("compaction leaves no screen observation pointing at an archived action", () => {
  const ledger = createTaskEvidence("task-archive");
  const expect = [{ window: { exists: true } }];
  const click = { ...windowCall("click", "w_abcdefgh", { x: 1, y: 1 }), expect };
  const action = ledger.begin("computer", click);
  ledger.record("computer", click, { ok: true }, "mutating", action.id);
  ledger.record("computer", windowCall("verify_state", "w_abcdefgh", { expect }), { ok: true, verified: true }, "read-only");
  assert.equal(action.state, "verified");
  // The same window is looked at again: a plain screen state naming the action.
  ledger.record("computer", windowCall("get_window_state", "w_abcdefgh"), { ok: true }, "read-only");
  assert.equal(ledger.observations.at(-1).actionId, action.id);
  assert.notEqual(validTaskEvidence(structuredClone(ledger.snapshot())), null);
  for (let index = 0; index < 91; index++) ledger.record("fixture_step", { index }, { ok: true }, "mutating");
  const saved = structuredClone(ledger.snapshot());
  assert.deepEqual(saved.archived.map((item) => item.id), [action.id], "the verified action was archived");
  assert.deepEqual(saved.observations.filter((item) => item.kind === "computer_state").map((item) => item.actionId), [null]);
  assert.notEqual(validTaskEvidence(saved), null, "the saved record still validates");
  assert.doesNotThrow(() => sessions.serializeSession({ messages: [{ role: "user", content: "go" }], toolMode: "native",
    taskEvidence: saved, taskWorkspace: { taskId: saved.taskId, plan: [], methods: [] } }));
});

// --- The saved conversation's own limits (#76) ------------------------------

const SESSION_LIMITS = { maxBytes: MAX_SESSION_BYTES, maxMessages: MAX_SESSION_MESSAGES };
// `turns` finished tasks, each with one tool result of `chars` characters.
function longHistory(turns, chars) {
  const history = [];
  for (let index = 0; index < turns; index++) {
    history.push({ role: "user", content: `Task ${index}` },
      { role: "assistant", content: null, tool_calls: [{ id: `old-${index}`, type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: `file-${index}.txt` }) } }] },
      { role: "tool", tool_call_id: `old-${index}`, content: JSON.stringify({ content: "x".repeat(chars) }) },
      { role: "assistant", content: `Finished task ${index}.` });
  }
  return history;
}
const storedBytes = (history) => Buffer.byteLength(JSON.stringify(history), "utf8");

test("exceedsStorage measures the saved size in bytes and counts messages", () => {
  const limits = { maxBytes: 1_000, maxMessages: 10 };
  assert.equal(exceedsStorage([{ role: "user", content: "x".repeat(100) }], limits), false);
  assert.equal(exceedsStorage([{ role: "user", content: "x".repeat(800) }], limits), true, "over three quarters of the byte limit");
  // 300 characters, 900 bytes of UTF-8.
  assert.equal(exceedsStorage([{ role: "user", content: "€".repeat(300) }], limits), true);
  assert.equal(exceedsStorage([{ role: "user", content: "€".repeat(300) }], limits, 1), false);
  assert.equal(exceedsStorage(Array.from({ length: 8 }, () => ({ role: "user", content: "x" })), limits), true, "over three quarters of the message limit");
  assert.equal(exceedsStorage(Array.from({ length: 7 }, () => ({ role: "user", content: "x" })), limits), false);
});

test("a history near the session limit is compacted although the request is far inside its budget", () => {
  // The issue's case: about 140 large results from earlier tasks on a model
  // with a 200k-token window. Requests send those results shortened.
  const history = [...longHistory(110, 59_000), { role: "user", content: "One more thing" }];
  const build = (items) => shortenEarlierResults(items, items.length - 1, 3_000);
  const budget = 644_000;
  assert.ok(storedBytes(history) > MAX_SESSION_BYTES * 0.75 && storedBytes(history) < MAX_SESSION_BYTES);
  assert.equal(fitRequestHistory(history, build, null, budget, 8), null, "the request alone never asked for compaction");
  const fitted = fitRequestHistory(history, build, null, budget, 8, SESSION_LIMITS);
  assert.equal(fitted.forStorage, true);
  assert.ok(fitted.dropCount > 0);
  assert.ok(storedBytes(fitted.history) < MAX_SESSION_BYTES * 0.5, `${storedBytes(fitted.history)} bytes kept`);
  assert.equal(fitted.history.at(-1).content, "One more thing");
  assert.equal(exceedsStorage(fitted.history, SESSION_LIMITS), false);
  assert.doesNotThrow(() => sessions.validateSessionMessages(fitted.history));
});

test("a history near the message limit is compacted, and one that cannot reach the target is left to the request budget", () => {
  const limits = { maxBytes: MAX_SESSION_BYTES, maxMessages: 200 };
  const history = [...longHistory(45, 10), { role: "user", content: "Next" }];
  const fitted = fitRequestHistory(history, (items) => items, null, 1_000_000, 8, limits);
  assert.equal(fitted.forStorage, true);
  assert.ok(fitted.history.length <= 100);
  // One active turn that alone is over the target: nothing can be dropped.
  const active = [{ role: "user", content: "Long task" }, ...longHistory(45, 10).filter((message) => message.role !== "user")];
  assert.equal(fitRequestHistory(active, (items) => items, null, 1_000_000, 8, limits), null);
});

test("a resumed conversation near the session limit is compacted before its next request, and still saves", async () => {
  // A large window: the request never reaches its budget.
  config("CONTEXT_TOKENS=1000000\n");
  const { id } = sessions.saveSession({ messages: longHistory(110, 59_000), toolMode: "native", model: "fixture" });
  const ui = mockUi();
  const sent = [];
  const agent = createAgent(ui, { executeLlmCall: async (messages) => { sent.push(messages); return final("Noted."); }, loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit(`/resume ${id}`);
  assert.ok(storedBytes(agent.conversation) > MAX_SESSION_BYTES * 0.75);
  await agent.submit("One more thing");
  // COMPACTION=model (the default): the dropped turns are summarized first.
  assert.equal(sent.length, 2);
  assert.match(JSON.stringify(sent[0]), /You are compacting the earlier part of a conversation/);
  assert.match(JSON.stringify(sent[1]), /One more thing/);
  assert.ok(storedBytes(agent.conversation) < MAX_SESSION_BYTES * 0.5, `${storedBytes(agent.conversation)} bytes kept`);
  assert.ok(ui.events.some((event) => event[0] === "activity" && /nearing its size limit/.test(String(event[1]))));
  assert.ok(!ui.events.some((event) => event[0] === "message" && /RECOVERY ERROR/.test(String(event[1]))), "checkpoints kept working");
  assert.doesNotThrow(() => sessions.serializeSession(agent.sessionSnapshot()));
  agent.quit();
});

// --- Follow-ups for a task that continued by itself (#160) ------------------

test("a follow-up is accepted for a task that continued by itself after a usage-limit pause", async () => {
  const entered = deferred(), release = deferred();
  let requests = 0;
  const manager = createChatManager({
    createAgent, send: () => {},
    agentDependencies: { loadCustomTools: async () => [], executeLlmCall: async () => {
      if (++requests === 1) {
        throw Object.assign(new Error("Provider A reached its usage limit."), { usageLimit: true, resumeAt: new Date(Date.now() - 59_500) });
      }
      if (requests === 2) { entered.resolve(); await release.promise; }
      return final("finished");
    } },
  });
  const chatId = manager.start();
  await until(() => manager.configured && manager.get(chatId).agent.ready, "chat start");
  await manager.submit(chatId, "Review the checklists").done;
  const chat = manager.get(chatId);
  assert.equal(chat.agent.busy, false);
  assert.throws(() => manager.updateTask(chatId, "none", "too late"), /No in-flight task update/, "an idle chat still has nothing to update");
  // The continuation is started by the agent itself, not through the manager.
  // Its timer is unref'd (a pending resume never keeps Wingman running), so
  // poll: awaiting the promise alone would leave the test an empty event loop.
  await until(() => requests >= 2, "automatic continuation");
  await entered.promise;
  assert.equal(chat.agent.busy, true);
  assert.equal(chat.submitting, false);
  const taskId = chat.agent.sessionSnapshot().taskEvidence.taskId;
  await manager.updateTask(chatId, taskId, "Also check the appendix.");
  assert.deepEqual(chat.agent.sessionSnapshot().taskUpdate, { taskId, text: "Also check the appendix.", status: "received" });
  release.resolve();
  await until(() => !chat.agent.busy, "continued task end");
  assert.equal(chat.agent.sessionSnapshot().taskUpdate.status, "applied");
  await manager.close(chatId).catch(() => {});
});

// --- Unattended runs: nobody was asked, so nobody denied (#127) -------------

async function unattendedEdit({ interactive = false } = {}) {
  const path = join(workspace, `unattended-${++callSerial}.txt`);
  const ui = interactive ? mockUi({ confirmTool: async () => { ui.asked = (ui.asked ?? 0) + 1; return false; } }) : createHeadlessUI();
  if (!interactive) { const answer = ui.confirmTool; ui.confirmTool = async (...args) => { ui.asked = (ui.asked ?? 0) + 1; return answer(...args); }; }
  let round = 0;
  const agent = createAgent(ui, { executeLlmCall: async () => (round++ === 0 ? call("edit_file", { path, old_str: "", new_str: "x" }) : final()),
    loadCustomTools: async () => [], ...(interactive ? {} : { headless: true }) });
  await agent.start();
  await agent.submit("Write the file");
  const [result] = toolResults(agent);
  const state = agent.sessionSnapshot().taskEvidence.actions[0].state;
  agent.quit();
  return { result, asked: ui.asked ?? 0, state };
}

test("an unattended run with CONFIRM_TOOLS on is told that nobody could approve, not that the user denied", async () => {
  config("CONFIRM_TOOLS=1\n");
  const { result, asked, state } = await unattendedEdit();
  assert.equal(asked, 0, "the absent user is never asked");
  assert.equal(result.denied, true);
  assert.equal(result.not_executed, true);
  assert.match(result.error, /edit_file needs the user's approval \(tool approval is on \(CONFIRM_TOOLS\)\)/);
  assert.match(result.error, /unattended run has no one to approve it\. Nobody was asked\./);
  assert.match(result.error, /allow rule in /);
  assert.doesNotMatch(result.error, /User denied/);
  assert.equal(state, "not_executed");
});

test("an unattended run names an ask rule as the reason, and an interactive denial is still the user's", async () => {
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "edit_file", decision: "ask" }] }));
  const unattended = await unattendedEdit();
  assert.equal(unattended.asked, 0);
  assert.match(unattended.result.error, /an approval rule in .*approvals\.json says to ask first/);
  assert.doesNotMatch(unattended.result.error, /User denied/);
  const interactive = await unattendedEdit({ interactive: true });
  assert.equal(interactive.asked, 1);
  assert.match(interactive.result.error, /^User denied this operation/);
});

// --- Tools a feature keeps out of the task record (#129) --------------------

test("a feature keeps a tool out of the task record with evidence: false; tool-dispatch names no feature tool", () => {
  assert.ok(FEATURE_UNRECORDED_TOOLS.has("bot_notebook"));
  assert.ok(!FEATURE_UNRECORDED_TOOLS.has("bot_update"));
  const definition = (name, extra = {}) => ({ type: "function", ...extra, function: { name } });
  assert.deepEqual([...unrecordedTools([{ definitions: [definition("keeps_notes", { evidence: false }), definition("acts")] }, {},
    { definitions: [definition("flagged_true", { evidence: true })] }])], ["keeps_notes"]);
  const dispatch = readFileSync(new URL("../src/agent/tool-dispatch.js", import.meta.url), "utf8");
  assert.doesNotMatch(dispatch, /bot_notebook/);
});

test("a call to a tool declared with evidence: false leaves no action in the task record", async () => {
  // The bots feature's tool, called outside any bot run: the handler refuses
  // the unknown id, and either way the task record stays empty.
  let round = 0;
  const agent = createAgent(mockUi(), { executeLlmCall: async () => (round++ === 0 ? call("bot_notebook", { id: "bot-missing", notebook: "- note" }) : final()),
    loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("Save the lesson");
  assert.equal(toolResults(agent).length, 1);
  assert.deepEqual(agent.sessionSnapshot().taskEvidence.actions, []);
  agent.quit();
});
