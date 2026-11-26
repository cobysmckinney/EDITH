import test, { after, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = fs.mkdtempSync(join(tmpdir(), "edith-sessions-validation-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
fs.mkdirSync(home); fs.mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
Object.assign(process.env, { API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture-current", TOOL_MODE: "native" });
const { CONFIG_DIR, CONFIG_PATH, SESSION_DIR, MAX_SESSION_BYTES, MAX_SESSION_MESSAGES, MAX_SESSION_FILES } = await import("../src/constants.js");
const sessions = await import("../src/sessions.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { readTunables } = await import("../src/config.js");
const { TOOL_REGISTRY } = await import("../src/tools.js");
fs.mkdirSync(CONFIG_DIR);
const configText = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture-current\nTOOL_MODE=native\n";
function config(extra = "") { fs.writeFileSync(CONFIG_PATH, configText + extra); }
beforeEach(() => {
  fs.rmSync(SESSION_DIR, { recursive: true, force: true });
  config(); process.env.TOOL_MODE = "native";
});
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  fs.rmSync(fixture, { recursive: true, force: true });
});
function state(messages = [{ role: "user", content: "fixture task" }]) { return { messages, model: "saved-model", toolMode: "native" }; }
function callMessage(...ids) {
  return { role: "assistant", content: null, tool_calls: ids.map((id) => ({ id, type: "function", function: { name: "fixture_tool", arguments: "{}" }, extra_content: { signature: `signed-${id}` } })) };
}
function paired() {
  return [{ role: "user", content: "fixture task" }, callMessage("a", "b"),
    { role: "tool", tool_call_id: "a", content: '{"ok":true}' },
    { role: "tool", tool_call_id: "b", content: '{"outcome_unknown":true}' }];
}
function rawSession(id, payload) {
  sessions.ensureSessionDir(); fs.writeFileSync(sessions.sessionPath(id), JSON.stringify(payload));
}
function uiFixture() {
  const events = [];
  const ui = { events, viewMode: "splash" };
  for (const method of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "restoreInput"]) ui[method] = (...args) => { events.push([method, ...args]); };
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.reset = () => { ui.viewMode = "splash"; events.push(["reset"]); };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  return ui;
}
function final(text = "done") { return finishReply({ role: "assistant", content: text }, "stop"); }
function tool(execute, effect = "mutating") {
  return { name: "fixture_tool", execute, definition: { type: "function", effect, function: { name: "fixture_tool", description: "Fixture", parameters: { type: "object", properties: {}, additionalProperties: false } } } };
}
async function agentWith(api = async () => final(), tools = [], extra = {}) {
  const ui = uiFixture();
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => tools, ...extra });
  await agent.start(); return { agent, ui };
}
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }

// Persistence tests use only isolated files; provider/TUI/tool adapters below are mocks.
test('batch ledger round-trips atomically with task evidence and rejects mismatched or corrupt progress', async () => {
  const { createBatch, interpretBatch, resumeBatch, accountBatch } = await import('../src/features/batch-accounting.js');
  const input = { taskId: 'task-1', methodVersion: 'triage-v1', parameters: { scope: 'inbox' },
    source: [{ id: 'a', content: 'one' }, { id: 'b', content: 'two' }] };
  const ledger = interpretBatch(createBatch(input), ['b'], { results: [{ id: 'b', decision: 'defer' }] });
  const taskEvidence = { version: 1, taskId: 'task-1', actions: [], observations: [] };
  const saved = sessions.saveSession({ ...state(), taskEvidence, taskBatch: ledger });
  const recovery = sessions.saveRecovery({ ...state(), taskEvidence, taskBatch: ledger }, 'recovery-batch', 'owner');
  for (const id of [saved.id, recovery.id]) {
    const restored = sessions.loadSession(id).taskBatch;
    assert.deepEqual(accountBatch(resumeBatch(restored, input)), {
      collected: 2, interpreted: 1, proposed: 0, applied: 0, verified: 0, deferred: 1, untouched: 1,
    });
    assert.throws(() => resumeBatch(restored, { ...input, source: [{ id: 'a', content: 'one' }, { id: 'b', content: 'edited' }] }), /mismatch/);
  }
  assert.throws(() => sessions.serializeSession({ ...state(), taskEvidence, taskBatch: { ...ledger, cursor: 2 } }), /cursor/);
  assert.throws(() => sessions.serializeSession({ ...state(), taskEvidence: { ...taskEvidence, taskId: 'other' }, taskBatch: ledger }), /task|batch/i);
});

test('task correction survives atomic manual and recovery snapshots with bounded metadata', () => {
  const taskEvidence = { version: 1, taskId: 'task-1', actions: [], observations: [] };
  const taskUpdate = { taskId: 'task-1', text: 'Use the corrected destination', status: 'received' };
  const saved = sessions.saveSession({ ...state(), taskEvidence, taskUpdate });
  const recovery = sessions.saveRecovery({ ...state(), taskEvidence, taskUpdate }, 'recovery-update', 'owner');
  assert.deepEqual(sessions.loadSession(saved.id).taskUpdate, taskUpdate);
  assert.deepEqual(sessions.loadSession(recovery.id).taskUpdate, taskUpdate);
  assert.equal(sessions.loadSession(sessions.saveSession(state()).id).taskUpdate, null);
  assert.throws(() => sessions.serializeSession({ ...state(), taskEvidence, taskUpdate: { ...taskUpdate, text: 'x'.repeat(50001) } }), /task update/i);
});
test('resumed received correction requires linked continuation and never replays saved proposal', async () => {
  const taskEvidence = { version: 1, taskId: 'task-1', objective: 'Original target', actions: [], observations: [] };
  const saved = sessions.saveSession({ ...state(), taskEvidence,
    taskUpdate: { taskId: 'task-1', text: 'Correct target', status: 'received' } });
  let requests = 0, effects = 0;
  const { agent } = await agentWith(async messages => {
    requests++;
    assert(JSON.stringify(messages).includes('Correct target'));
    return final('Correction acknowledged');
  }, [tool(() => { effects++; return { ok: true }; })]);
  await agent.submit(`/resume ${saved.id}`);
  assert.equal(requests, 0);
  assert.equal(agent.sessionSnapshot().taskUpdate.status, 'received');
  await agent.submit('/continue task-1 Inspect corrected target without repeating any action');
  assert.equal(requests, 1);
  assert.equal(effects, 0);
  assert.equal(agent.sessionSnapshot().taskUpdate.status, 'applied');
  const recovery = sessions.listSessions().find(entry => entry.recovery && entry.conversationId === saved.payload.conversationId);
  assert.equal(sessions.loadSession(recovery.id).taskUpdate.status, 'applied');
  agent.quit();
});

test("task workspace refuses mismatched task and forged method receipt; legacy unbound state is not active", () => {
  const evidence = { version: 1, taskId: 'task-1', actions: [], observations: [] };
  const bound = { taskId: 'task-1', plan: [{ text: 'Bound step', status: 'pending' }],
    methods: [{ name: 'file-method', input: { name: 'file-method' }, receipt: 'skill_loaded' }] };
  const saved = sessions.saveSession({ ...state(), taskEvidence: evidence, taskWorkspace: bound });
  assert.deepEqual(sessions.loadSession(saved.id).taskWorkspace, bound);
  assert.throws(() => sessions.serializeSession({ ...state(), taskEvidence: evidence,
    taskWorkspace: { ...bound, taskId: 'other-task' } }), /task workspace/i);
  assert.throws(() => sessions.serializeSession({ ...state(), taskEvidence: evidence,
    taskWorkspace: { ...bound, methods: [{ ...bound.methods[0], receipt: 'verified' }] } }), /task method/i);
  const legacy = sessions.serializeSession({ ...state(), taskEvidence: evidence,
    plan: bound.plan, activeSkills: ['file-method'] });
  assert.equal(legacy.taskWorkspace, null);
  assert.deepEqual(legacy.plan, []);
  assert.deepEqual(legacy.activeSkills, []);
});

test("task evidence round-trips without promoting legacy sessions to verified", () => {
  const evidence = { version: 1, taskId: 'task-1', actions: [{ id: 'task-1:1', name: 'edit_file', target: '/fixture/A', state: 'submitted', expectedRevision: 'a'.repeat(64), observedAt: new Date().toISOString() }], observations: [] };
  const saved = sessions.saveSession({ ...state(), taskEvidence: evidence });
  assert.deepEqual(sessions.loadSession(saved.id).taskEvidence, evidence);
  const legacy = sessions.saveSession(state());
  assert.equal(sessions.loadSession(legacy.id).taskEvidence, null);
});

test('160 verified actions archive through atomic session save and recovery without replaying an unknown', async () => {
  const { createTaskEvidence, taskReceiptReport } = await import('../src/task-evidence.js');
  const ledger = createTaskEvidence('bulk-resume', null, 'bulk work');
  const pending = ledger.begin('fixture_tool', {});
  for (let i = 0; i < 160; i++) {
    const args = { path: join(workspace, `bulk-${i}`) };
    const action = ledger.begin('edit_file', args);
    ledger.record('edit_file', args, { revision: 'a'.repeat(64) }, 'mutating', action.id);
    ledger.record('read_file', { filename: args.path }, { revision: 'a'.repeat(64) }, 'read-only');
    ledger.snapshot();
  }
  const saved = sessions.saveSession({ ...state(), taskEvidence: ledger.snapshot() });
  const loaded = sessions.loadSession(saved.id).taskEvidence;
  assert.equal(loaded.archived.length + loaded.actions.filter(a => a.state === 'verified').length, 160);
  assert.equal(loaded.actions.find(a => a.id === pending.id).state, 'outcome_unknown');
  assert.match(taskReceiptReport(loaded), /verified 160/);
  assert(!taskReceiptReport(loaded).includes(workspace));
  let dispatched = 0;
  const { agent } = await agentWith(async () => finishReply({ role: 'assistant', content: null, tool_calls: [
    { id: 'retry', type: 'function', function: { name: 'fixture_tool', arguments: '{}' } }] }, 'tool_calls'),
    [tool(() => { dispatched++; return { ok: true }; })]);
  await agent.submit(`/resume ${saved.id}`);
  await agent.submit('/continue bulk-resume inspect before retry');
  assert.equal(dispatched, 0);
  assert.equal(agent.sessionSnapshot().taskEvidence.nextSerial, 161);
  assert.equal(agent.sessionSnapshot().taskEvidence.actions.find(a => a.id === pending.id).state, 'outcome_unknown');
  await agent.quit();
});

test('Cua evidence resumes as unresolved metadata and never replays a saved native action', async () => {
  const { createTaskEvidence } = await import('../src/task-evidence.js');
  const ledger = createTaskEvidence('cua-resume');
  const action = ledger.begin('computer', { operation: 'click', arguments: { window: 'w_abcdefgh' } });
  ledger.record('computer', { operation: 'get_window_state', arguments: { window: 'w_abcdefgh' } }, { ok: true }, 'read-only');
  const saved = sessions.saveSession({ ...state(), taskEvidence: ledger.snapshot() });
  let requests = 0;
  const { agent, ui } = await agentWith(async () => { requests++; return final(); });
  await agent.submit(`/resume ${saved.id}`);
  assert.equal(requests, 0);
  await agent.submit(`/continue ${action.id.split(':')[0]} inspect prior work`);
  const current = sessions.loadSession(sessions.listSessions().find(entry => entry.recovery && entry.conversationId === sessions.loadSession(saved.id).conversationId).id);
  assert.equal(current.taskEvidence.actions[0].id, action.id);
  assert.equal(current.taskEvidence.actions[0].state, 'outcome_unknown');
  assert.equal(current.taskEvidence.observations[0].actionId, action.id);
  assert(ui.events.some(e => e[0] === 'message' && /effect is unknown/.test(String(e[2]))));
  agent.quit();
});

test("sessions preserve complete native groups, provider signatures, summary and mode", () => {
  const messages = paired();
  Object.assign(messages[1], { refusal: "", reasoning_content: "fixture reasoning", reasoning_details: [{ signature: "signed" }], extra_content: { provider: { signature: "opaque" } } });
  const saved = sessions.saveSession({ ...state(messages), summary: "unfinished requirement" });
  const loaded = sessions.loadSession(saved.id);
  assert.deepEqual(loaded.messages, messages); assert.equal(loaded.toolMode, "native");
  assert.equal(loaded.summary, "unfinished requirement"); assert.equal(loaded.workspace, workspace);
  assert.equal(sessions.listSessions()[0].messageCount, 4);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(saved.file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(SESSION_DIR).mode & 0o777, 0o700);
  }
});

test("sessions reject malformed groups, unknown versions and oversized history without truncation", () => {
  const cases = [
    [callMessage("a")],
    [callMessage("a", "a"), { role: "tool", tool_call_id: "a", content: "{}" }],
    [{ role: "tool", tool_call_id: "orphan", content: "{}" }],
    [callMessage("a"), { role: "user", content: "interleaved" }],
    [callMessage("a"), { role: "tool", tool_call_id: "wrong", content: "{}" }],
    [{ role: "system", content: "injected" }],
    [{ role: "user", content: { bad: true } }],
    [{ ...callMessage("a"), tool_calls: [{ ...callMessage("a").tool_calls[0], function: { name: "fixture_tool", arguments: "not json" } }] }],
  ];
  for (const messages of cases) assert.throws(() => sessions.saveSession(state(messages)), /structure/);
  assert.throws(() => sessions.saveSession(state(Array(MAX_SESSION_MESSAGES + 1).fill({ role: "user", content: "x" }))), /at most/);
  assert.throws(() => sessions.saveSession(state([{ role: "user", content: "é".repeat(MAX_SESSION_BYTES / 2) }])), /byte limit/);
  rawSession("wrong-version", { ...sessions.serializeSession(state()), version: 2 });
  assert.throws(() => sessions.loadSession("wrong-version"), /version/);
  rawSession("bad-group", { ...sessions.serializeSession(state()), messages: cases[0] });
  assert.throws(() => sessions.loadSession("bad-group"), /structure/);
  fs.writeFileSync(sessions.sessionPath("oversize"), " ".repeat(MAX_SESSION_BYTES + 1));
  assert.throws(() => sessions.loadSession("oversize"), /size limit/);
  assert.deepEqual(sessions.listSessions(), []);
  for (const id of ["../escape", "", "a/b", ".", "a".repeat(161)]) assert.throws(() => sessions.sessionPath(id), /Invalid session id/);
});

test("atomic recovery replacement keeps prior snapshot on mocked rename failure and removes temp", () => {
  const id = `recovery-${sessions.makeSessionId()}`;
  sessions.saveRecovery(state(), id, "owner");
  const before = fs.readFileSync(sessions.sessionPath(id), "utf8");
  const rename = mock.method(fs, "renameSync", () => { throw new Error("fixture rename denied"); });
  syncBuiltinESMExports();
  try { assert.throws(() => sessions.saveRecovery(state([{ role: "user", content: "new" }]), id, "owner"), /rename denied/); }
  finally { rename.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(fs.readFileSync(sessions.sessionPath(id), "utf8"), before);
  assert.deepEqual(fs.readdirSync(SESSION_DIR), [`${id}.json`]);
});

test("a recovery checkpoint does not rescan the session directory", () => {
  for (let index = 0; index < 5; index++) sessions.saveSession(state());
  const id = `recovery-${sessions.makeSessionId()}`;
  sessions.saveRecovery(state(), id, "owner");
  const scans = mock.method(fs, "readdirSync");
  syncBuiltinESMExports();
  try { sessions.saveRecovery(state([{ role: "user", content: "next" }]), id, "owner"); }
  finally { scans.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(scans.mock.callCount(), 0);
});

test("recovery retention caps inactive records, preserves manual and live-owner records", () => {
  const manual = sessions.saveSession(state());
  const live = sessions.saveRecovery(state(), "recovery-live", "other-owner");
  rawSession("recovery-unknown", { ...sessions.serializeSession(state()), recovery: true, owner: { unknown: true } });
  for (let index = 0; index < 14; index++) {
    rawSession(`recovery-inactive-${index}`, { ...sessions.serializeSession(state()), savedAt: new Date(2020, 0, index + 1).toISOString(), recovery: true, owner: null });
  }
  sessions.pruneRecoverySessions();
  const entries = sessions.listSessions();
  assert.equal(entries.filter((e) => e.recovery && !e.owner).length, sessions.MAX_RECOVERY_FILES);
  assert(fs.existsSync(manual.file)); assert(fs.existsSync(live.file));
  assert(fs.existsSync(sessions.sessionPath("recovery-unknown")));
  assert.throws(() => sessions.deleteSession("recovery-unknown"), /unknown ownership/);
  assert(!fs.existsSync(sessions.sessionPath("recovery-inactive-0")));
  assert.throws(() => sessions.saveRecovery(state(), live.id, "different-owner"), /running EDITH/);
  assert.throws(() => sessions.deleteSession(live.id, "different-owner"), /running EDITH/);
  sessions.releaseRecovery(live.id, "other-owner");
  assert.equal(sessions.loadSession(live.id).owner, null);
  assert.equal(sessions.listSessions().filter((e) => e.recovery && e.owner === null).length, 10);
  assert.equal(sessions.listSessions().filter((e) => e.recovery).length, 11);
});

test("recovery retention never removes the record an open desktop chat reopens from", async (t) => {
  const { OPEN_CHATS_PATH } = await import("../src/constants.js");
  t.after(() => fs.rmSync(OPEN_CHATS_PATH, { force: true }));
  const inactive = (id, day) => rawSession(id, { ...sessions.serializeSession(state()), savedAt: new Date(2020, 0, day).toISOString(), recovery: true, owner: null });
  // Three long-lived chats, untouched for a while, and 14 newer conversations closed since.
  const longLived = ["recovery-taxes", "recovery-trip", "recovery-hiring"];
  longLived.forEach((id, index) => inactive(id, index + 1));
  for (let index = 0; index < 14; index++) inactive(`recovery-closed-${index}`, index + 10);
  fs.writeFileSync(OPEN_CHATS_PATH, JSON.stringify({ version: 1, activeChatId: "a",
    chats: [...longLived.map((sessionId, index) => ({ id: `chat-${index}`, sessionId })), { id: "chat-new", sessionId: null }] }));
  sessions.pruneRecoverySessions();
  for (const id of longLived) assert.ok(fs.existsSync(sessions.sessionPath(id)), `${id} is still saved`);
  const closed = sessions.listSessions().filter((entry) => entry.id.startsWith("recovery-closed-"));
  assert.equal(closed.length, sessions.MAX_RECOVERY_FILES, "open chats do not use up the places of closed conversations");
  assert.ok(!fs.existsSync(sessions.sessionPath("recovery-closed-0")));

  // A chat the user has since closed is an ordinary record again.
  fs.writeFileSync(OPEN_CHATS_PATH, JSON.stringify({ version: 1, activeChatId: "a", chats: [{ id: "chat-0", sessionId: "recovery-taxes" }] }));
  sessions.pruneRecoverySessions();
  assert.ok(fs.existsSync(sessions.sessionPath("recovery-taxes")));
  assert.ok(!fs.existsSync(sessions.sessionPath("recovery-trip")));

  // A list that cannot be read protects everything: nothing is removed on a guess.
  for (let index = 0; index < 5; index++) inactive(`recovery-later-${index}`, index + 40);
  fs.writeFileSync(OPEN_CHATS_PATH, "{ not json");
  const before = sessions.listSessions().length;
  sessions.pruneRecoverySessions();
  assert.equal(sessions.listSessions().length, before);
});

test("manual save count is bounded without deleting earlier saves", () => {
  for (let index = 0; index < MAX_SESSION_FILES; index++) rawSession(`manual-${index}`, sessions.serializeSession(state()));
  assert.throws(() => sessions.saveSession(state()), /Manual session limit/);
  sessions.deleteSession("manual-0");
  sessions.saveSession(state());
  assert.equal(sessions.listSessions().length, MAX_SESSION_FILES);
});

test("native pre-dispatch and post-result crash snapshots pair every call and mark only unresolved outcomes unknown", async () => {
  const snapshots = []; let executions = 0; let requests = 0;
  const { agent } = await agentWith(async () => ++requests === 1 ? finishReply(callMessage("a", "b"), "tool_calls") : final(), [tool(() => {
    const saved = sessions.loadSession(sessions.listSessions()[0].id);
    snapshots.push(saved.messages);
    executions++;
    return { action: `completed-${executions}` };
  })]);
  await agent.submit("run two fixture operations");
  assert.equal(executions, 2);
  const first = snapshots[0].filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
  assert(first.every((result) => result.outcome_unknown && !result.not_executed));
  const second = snapshots[1].filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));
  assert.equal(second[0].action, "completed-1"); assert(second[1].outcome_unknown);
  const completed = sessions.loadSession(sessions.listSessions()[0].id);
  assert.equal(completed.messages.at(-1).content, "done");
  assert(!completed.messages.some((m) => String(m.content).includes("outcome_unknown")));
  agent.quit();
});

test("bridge recovery marks uncertainty without executing stored host directives on resume", async () => {
  config("TOOL_MODE=bridge\n"); process.env.TOOL_MODE = "bridge"; let requests = 0; let executions = 0;
  const { agent } = await agentWith(async () => ++requests === 1 ? final('edith: fixture_tool({})') : final(), [tool(() => {
    const saved = sessions.loadSession(sessions.listSessions()[0].id);
    assert(saved.messages.at(-1).content.includes('"outcome_unknown":true'));
    executions++; return { ok: true };
  })]);
  await agent.submit("bridge fixture");
  const saved = sessions.listSessions()[0];
  agent.newConversation();
  await agent.submit(`/resume ${saved.id}`);
  // Two requests: the tool call and the final reply. fixture_tool is a custom
  // mutating tool with no host verification path, so no read-only
  // verification follow-up round is requested (see needsVerificationFollowUp).
  assert.equal(executions, 1); assert.equal(requests, 2);
  const resumed = sessions.listSessions().find((entry) => entry.owner?.token);
  assert.notEqual(resumed.id, saved.id);
  assert.equal(resumed.conversationId, saved.conversationId);
  agent.quit();
});

test("a resumed conversation lists once and deletes as a whole", async () => {
  config("TOOL_MODE=bridge\n"); process.env.TOOL_MODE = "bridge";
  const { agent } = await agentWith(async () => final());
  await agent.submit("first task");
  await agent.submit("/save");
  const manual = sessions.listSessions().find((entry) => !entry.recovery);
  agent.newConversation();
  await agent.submit(`/resume ${manual.id}`);
  await agent.submit("continue the task");
  const records = sessions.listSessions().filter((entry) => entry.conversationId === manual.conversationId);
  assert.ok(records.length >= 2, "the manual save stays and a recovery record continues it");
  const grouped = sessions.groupSessionsByConversation(sessions.listSessions())
    .filter((entry) => entry.conversationId === manual.conversationId);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].id, records[0].id, "the newest record represents the conversation");
  assert.deepEqual(new Set(grouped[0].ids), new Set(records.map((entry) => entry.id)));
  await agent.submit(`/sessions delete ${grouped[0].ids.join(" ")}`);
  assert.equal(sessions.listSessions().filter((entry) => entry.conversationId === manual.conversationId).length, 0);
  agent.quit();
});

test("resume requires explicit workspace choice, retains model and mode metadata, and never replays native requests", async () => {
  const saved = sessions.saveSession({ ...state(paired()), workspace: join(fixture, "other-workspace"), summary: "keep this requirement" });
  let requests = 0; let outgoing;
  const { agent, ui } = await agentWith(async (messages, _delta, _signal, options) => { requests++; outgoing = messages; assert.equal(options.mode, "native"); return final(); });
  await agent.submit("/tools bridge");
  const savedConfig = fs.readFileSync(CONFIG_PATH, "utf8");
  await agent.submit(`/resume ${saved.id}`);
  assert.deepEqual(agent.conversation, []); assert.equal(requests, 0);
  assert(ui.events.some((e) => String(e[2]).includes("--here")));
  await agent.submit(`/resume ${saved.id} --here`);
  assert.equal(requests, 0); assert.equal(process.cwd(), workspace);
  assert.equal(process.env.MODEL, "fixture-current"); assert.equal(process.env.TOOL_MODE, "bridge");
  assert.equal(fs.readFileSync(CONFIG_PATH, "utf8"), savedConfig);
  assert.equal(agent.conversation.length, 5);
  assert(agent.conversation[0].content.includes("keep this requirement"));
  assert(ui.events.some((e) => e[1] === "SESSION" && e[2].includes("saved-model")));
  await agent.submit("inspect state before any retry");
  assert.equal(requests, 1);
  assert(outgoing.some((m) => m.content?.includes("never replay them automatically")));
  assert(outgoing.some((m) => m.content?.includes("Old paths/results may not apply")));
  agent.quit();
});

test("session commands guard active requests and reset prevents stale recovery writes", async () => {
  const saved = sessions.saveSession(state());
  const entered = deferred(); const done = deferred();
  const { agent, ui } = await agentWith(async () => finishReply(callMessage("a"), "tool_calls"), [tool(() => { entered.resolve(); return done.promise; })]);
  const turn = agent.submit("running operation"); await entered.promise;
  const id = sessions.listSessions().find((entry) => entry.recovery).id;
  for (const command of ["/save", "/sessions", `/resume ${saved.id}`, `/sessions delete ${saved.id}`]) await agent.submit(command);
  assert.equal(ui.events.filter((e) => String(e[2]).includes("A request is active")).length, 4);
  const recoveryBefore = sessions.loadSession(id).messages;
  agent.newConversation(); await turn;
  done.resolve({ action: "late completion" }); await new Promise(setImmediate);
  assert.deepEqual(agent.conversation, []);
  assert.deepEqual(sessions.loadSession(id).messages, recoveryBefore);
  assert.equal(sessions.loadSession(id).owner, null);
  agent.quit();
});

test("a malformed native call does not poison the conversation: later calls still checkpoint and run", async () => {
  const { storableAssistantMessage } = await import("../src/protocol.js");
  const callWith = (args) => ({ role: "assistant", content: null, tool_calls: [{ id: "x", type: "function", function: { name: "fixture_tool", arguments: args } }] });
  for (const unstorable of ['{"oops": ', "", "  ", "null", "[]", '"text"', undefined]) {
    assert.equal(storableAssistantMessage(callWith(unstorable)).tool_calls[0].function.arguments, "{}", String(unstorable));
  }
  const kept = callWith('{"a":1}');
  assert.equal(storableAssistantMessage(kept), kept, "a storable message is kept as it is");

  for (const malformed of ['{"oops": ', "null", "[]"]) {
    let executions = 0; let requests = 0;
    const broken = { role: "assistant", content: null, tool_calls: [{ id: "bad", type: "function", function: { name: "fixture_tool", arguments: malformed } }] };
    const api = async () => {
      requests++;
      if (requests === 1) return finishReply(broken, "tool_calls");
      if (requests === 3) return finishReply(callMessage("good"), "tool_calls");
      return final(requests === 2 ? "corrected" : "done");
    };
    const { agent, ui } = await agentWith(api, [tool(() => { executions++; return { ok: true }; })]);
    await agent.submit("first request");
    // A later request in the same chat: a valid call must be checkpointed and run.
    await agent.submit("second request");
    assert.equal(executions, 1, `arguments ${JSON.stringify(malformed)}`);
    assert.equal(ui.events.some((event) => event[1] === "RECOVERY ERROR"), false, JSON.stringify(ui.events.filter((event) => event[1] === "RECOVERY ERROR")));
    // The stored call has storable arguments, and its error result says what was wrong.
    const stored = agent.conversation.find((message) => message.tool_calls?.[0]?.id === "bad");
    assert.equal(stored.tool_calls[0].function.arguments, "{}");
    assert.doesNotThrow(() => sessions.validateSessionMessages(agent.conversation));
    assert.match(agent.conversation.find((message) => message.tool_call_id === "bad").content, /not_executed/);
    agent.quit();
  }
});

test("a skill named after a file with spaces, dots or non-ASCII letters is stored with the task", () => {
  const evidence = { version: 1, taskId: 'task-1', actions: [], observations: [] };
  const method = (name) => ({ name, input: { name }, receipt: 'skill_loaded' });
  const names = ['weekly report', 'inbox.v2', 'Prüfung'];
  const saved = sessions.serializeSession({ ...state(), taskEvidence: evidence, taskWorkspace: { taskId: 'task-1', plan: [], methods: names.map(method) } });
  assert.deepEqual(saved.taskWorkspace.methods.map((entry) => entry.name), names);
  assert.deepEqual(saved.activeSkills, names);
  // A name that cannot be stored is left out instead of failing every checkpoint of the task.
  const mixed = sessions.serializeSession({ ...state(), taskEvidence: evidence,
    taskWorkspace: { taskId: 'task-1', plan: [], methods: [method('x'.repeat(65)), method('a/b'), method('line\nbreak'), method('kept')] } });
  assert.deepEqual(mixed.taskWorkspace.methods.map((entry) => entry.name), ['kept']);
  // A forged receipt is still refused.
  assert.throws(() => sessions.serializeSession({ ...state(), taskEvidence: evidence,
    taskWorkspace: { taskId: 'task-1', plan: [], methods: [{ ...method('weekly report'), receipt: 'verified' }] } }), /task method/i);
});

test("checkpoint failure fails closed for mutation but permits read-only and pure chat", async () => {
  for (const effect of ["mutating", "read-only"]) {
    let executions = 0; let requests = 0;
    const { agent, ui } = await agentWith(async () => ++requests === 1 ? finishReply(callMessage("a"), "tool_calls") : final(),
      [tool(() => { executions++; return { ok: true }; }, effect)], { saveRecovery: () => { throw new Error("fixture disk full"); } });
    await agent.submit("fixture checkpoint failure");
    assert.equal(executions, effect === "mutating" ? 0 : 1);
    assert(ui.events.some((e) => e[1] === "RECOVERY ERROR" && e[2].includes("fixture disk full")));
    if (effect === "mutating") assert(JSON.parse(agent.conversation.find((m) => m.role === "tool").content).not_executed);
    assert.equal(agent.conversation.at(-1).content, "done"); agent.quit();
  }
  const { agent } = await agentWith(async () => final("pure chat"), [], { saveRecovery: () => { throw new Error("fixture disk full"); } });
  await agent.submit("chat fixture"); assert.equal(agent.conversation.at(-1).content, "pure chat"); agent.quit();
});

test("recovery opt-out skips automatic writes while explicit save/list/delete remain available", async () => {
  config("RECOVERY_ENABLED=0\n"); let executions = 0; let requests = 0;
  const { agent, ui } = await agentWith(async () => ++requests === 1 ? finishReply(callMessage("a"), "tool_calls") : final(), [tool(() => { executions++; return { ok: true }; })],
    { saveRecovery: () => { throw new Error("must not be called"); } });
  await agent.submit("sensitive fixture");
  assert.equal(executions, 1); assert.deepEqual(sessions.listSessions(), []);
  await agent.submit("/save"); const saved = sessions.listSessions()[0]; assert(saved && !saved.recovery);
  await agent.submit("/sessions"); assert(ui.events.some((e) => String(e[2]).includes(saved.id)));
  await agent.submit(`/sessions delete ${saved.id}`); assert.deepEqual(sessions.listSessions(), []);
  assert.equal(readTunables({ RECOVERY_ENABLED: "invalid" }).tunables.recoveryEnabled, true);
  assert(readTunables({ RECOVERY_ENABLED: "invalid" }).warnings.some((warning) => warning.includes("RECOVERY_ENABLED")));
  agent.quit();
});

test("saved session content is not exposed through built-in file content tools", async () => {
  const saved = sessions.saveSession(state([{ role: "user", content: "sensitive-fixture-marker" }]));
  const read = await TOOL_REGISTRY.read_file({ filename: saved.file });
  assert(read.error);
  const search = await TOOL_REGISTRY.search_files({ path: SESSION_DIR, pattern: "sensitive-fixture-marker" });
  assert(!JSON.stringify(search.matches || []).includes("sensitive-fixture-marker"));
  const info = await TOOL_REGISTRY.file_info({ path: saved.file });
  for (const field of ["lines", "characters", "crlf", "binary"]) assert.equal(info[field], undefined);
  const ordinary = join(workspace, "ordinary-info.txt");
  fs.writeFileSync(ordinary, "ordinary\r\ntext\r\n");
  const publicInfo = await TOOL_REGISTRY.file_info({ path: ordinary });
  assert.equal(publicInfo.lines, 3);
  assert.equal(publicInfo.characters, 16);
  assert.equal(publicInfo.crlf, true);
  assert.equal(publicInfo.binary, false);
});

test("session hardlink aliases are private for direct and recursive content tools", async () => {
  const marker = "private-hardlink-session-marker";
  const saved = sessions.saveSession(state([{ role: "user", content: marker }]));
  const directory = fs.mkdtempSync(join(workspace, "hardlink-aliases-"));
  try {
    const alias = join(directory, "alias.json");
    fs.linkSync(saved.file, alias);
    assert((await TOOL_REGISTRY.read_file({ filename: alias })).error);
    assert((await TOOL_REGISTRY.search_files({ path: alias, pattern: marker })).error);
    const recursive = await TOOL_REGISTRY.search_files({ path: directory, pattern: marker });
    assert.equal(recursive.matches.length, 0);
    const info = await TOOL_REGISTRY.file_info({ path: alias });
    for (const field of ["lines", "characters", "crlf", "binary"]) assert.equal(info[field], undefined);
    // Ordinary hardlinks remain inspectable; policy checks identity, not just nlink.
    const ordinary = join(directory, "ordinary.txt");
    fs.writeFileSync(ordinary, "public fixture\n");
    const publicAlias = join(directory, "public-alias.txt");
    fs.linkSync(ordinary, publicAlias);
    assert.equal((await TOOL_REGISTRY.read_file({ filename: publicAlias })).content, "public fixture\n");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test("simultaneous resume instances keep logical identity but never reclaim or overwrite a physical checkpoint", async () => {
  const source = sessions.saveRecovery(state(paired()), "recovery-source", "source-owner");
  sessions.releaseRecovery(source.id, "source-owner");
  const sourceBytes = fs.readFileSync(source.file, "utf8");
  const one = await agentWith(); const two = await agentWith();
  await Promise.all([one.agent.submit(`/resume ${source.id}`), two.agent.submit(`/resume ${source.id}`)]);
  const active = sessions.listSessions().filter((entry) => entry.owner?.token);
  assert.equal(active.length, 2);
  assert.notEqual(active[0].id, active[1].id);
  assert.equal(active[0].conversationId, active[1].conversationId);
  assert.equal(active[0].conversationId, sessions.loadSession(source.id).conversationId);
  assert.equal(fs.readFileSync(source.file, "utf8"), sourceBytes);
  assert.throws(() => sessions.saveRecovery(state(), source.id, "new-owner"), /never reclaimed/);
  await Promise.all([one.agent.submit("first instance task"), two.agent.submit("second instance task")]);
  const histories = active.map((entry) => sessions.loadSession(entry.id).messages.map((m) => m.content).join("\n"));
  assert(histories.some((text) => text.includes("first instance task") && !text.includes("second instance task")));
  assert(histories.some((text) => text.includes("second instance task") && !text.includes("first instance task")));
  one.agent.quit(); two.agent.quit();
});

test("missing workspace in legacy sessions requires explicit acknowledgment", async () => {
  const payload = sessions.serializeSession(state()); delete payload.workspace;
  rawSession("legacy-workspace", payload);
  const { agent, ui } = await agentWith();
  await agent.submit("/resume legacy-workspace");
  assert.deepEqual(agent.conversation, []);
  assert(ui.events.some((e) => String(e[2]).includes("Saved workspace: unknown")));
  await agent.submit("/resume legacy-workspace --here");
  assert.equal(agent.conversation[0].content, "fixture task");
  agent.quit();
});

test("recovery cleanup removes crashed-writer temporary files but retains live/unknown writers", () => {
  sessions.ensureSessionDir();
  const suffix = "12345678-1234-1234-1234-123456789abc";
  const stale = join(SESSION_DIR, `.session-987654321-${suffix}.tmp`);
  const live = join(SESSION_DIR, `.session-${process.pid}-${suffix}.tmp`);
  const unknown = join(SESSION_DIR, ".unrecognized.tmp");
  for (const file of [stale, live, unknown]) fs.writeFileSync(file, "partial fixture data");
  const originalKill = process.kill;
  const kill = mock.method(process, "kill", (pid, signal) => {
    if (pid === 987654321) throw Object.assign(new Error("fixture dead owner"), { code: "ESRCH" });
    return originalKill(pid, signal);
  });
  try { sessions.pruneRecoverySessions(); } finally { kill.mock.restore(); }
  assert(!fs.existsSync(stale)); assert(fs.existsSync(live)); assert(fs.existsSync(unknown));
});

// --- Checkpoints during a task: written without holding the thread ------------
const recoveryId = () => `recovery-${sessions.makeSessionId()}`;

test("an asynchronous checkpoint saves the conversation as it was at the call", async () => {
  const id = recoveryId();
  const saved = await sessions.saveRecoveryAsync(state(paired()), id, "owner");
  assert.equal(saved.id, id);
  const loaded = sessions.loadSession(id);
  assert.equal(loaded.recovery, true);
  assert.equal(loaded.owner.token, "owner");
  assert.deepEqual(loaded.messages, sessions.serializeSession(state(paired())).messages);
  assert.deepEqual(fs.readdirSync(SESSION_DIR), [`${id}.json`], "no temporary file is left");
  // Changes made while the file is being written are not part of it.
  const messages = [{ role: "user", content: "before" }];
  const pending = sessions.saveRecoveryAsync(state(messages), id, "owner");
  messages[0].content = "after";
  messages.push({ role: "assistant", content: "later" });
  await pending;
  assert.deepEqual(sessions.loadSession(id).messages.map((message) => message.content), ["before"]);
  // It is listed from what was written, like any other save.
  const { messages: stored, summary, ...rest } = sessions.loadSession(id);
  assert.deepEqual(sessions.listSessions().find((entry) => entry.id === id), { ...rest, messageCount: stored.length });
  // The same ownership and validation rules as the synchronous checkpoint.
  await assert.rejects(sessions.saveRecoveryAsync(state(), id, "other-owner"), /another instance/);
  await assert.rejects(sessions.saveRecoveryAsync(state([{ role: "tool", content: "orphan" }]), id, "owner"), /Invalid session message/);
  await assert.rejects(sessions.saveRecoveryAsync(state(), id, ""), /owner token/);
});

test("an asynchronous checkpoint that finishes after a later save, release or delete changes nothing", async () => {
  const id = recoveryId();
  const older = sessions.saveRecoveryAsync(state([{ role: "user", content: "older" }]), id, "owner");
  sessions.saveRecovery(state([{ role: "user", content: "newer" }]), id, "owner");
  assert.equal((await older).superseded, true);
  assert.equal(sessions.loadSession(id).messages[0].content, "newer");
  // Two asynchronous checkpoints: whichever is written last, the later call stays.
  const [first, second] = [sessions.saveRecoveryAsync(state([{ role: "user", content: "first" }]), id, "owner"),
    sessions.saveRecoveryAsync(state([{ role: "user", content: "second" }]), id, "owner")];
  await Promise.all([first, second]);
  assert.equal(sessions.loadSession(id).messages[0].content, "second");
  // Released while a checkpoint is being written: it stays released.
  const late = sessions.saveRecoveryAsync(state([{ role: "user", content: "late" }]), id, "owner");
  sessions.releaseRecovery(id, "owner");
  assert.equal((await late).superseded, true);
  assert.equal(sessions.loadSession(id).owner, null);
  assert.equal(sessions.loadSession(id).messages[0].content, "second");
  // Deleted while a checkpoint is being written: it stays deleted.
  const other = recoveryId();
  await sessions.saveRecoveryAsync(state(), other, "owner");
  const gone = sessions.saveRecoveryAsync(state([{ role: "user", content: "again" }]), other, "owner");
  sessions.deleteSession(other, "owner");
  assert.equal((await gone).superseded, true);
  assert.deepEqual(fs.readdirSync(SESSION_DIR), [`${id}.json`], "only the released record, and no temporary files");
});

test("a large conversation is serialized and written by the worker thread, a small one with asynchronous I/O", async () => {
  const opens = mock.method(fs.promises, "open");
  const syncOpens = mock.method(fs, "openSync");
  syncBuiltinESMExports();
  const small = recoveryId(), large = recoveryId();
  try {
    await sessions.saveRecoveryAsync(state(), small, "owner");
    assert.equal(opens.mock.callCount(), 1, "the small record is written from this thread, asynchronously");
    await sessions.saveRecoveryAsync(state([{ role: "user", content: "x".repeat(600_000) }]), large, "owner");
    assert.equal(opens.mock.callCount(), 1, "the large record is not written from this thread");
    // Only the directory entry is flushed here (POSIX); no session file is opened synchronously.
    assert.equal(syncOpens.mock.calls.filter((call) => String(call.arguments[0]).endsWith(".tmp")).length, 0);
    await assert.rejects(sessions.saveRecoveryAsync(state([{ role: "user", content: "x".repeat(MAX_SESSION_BYTES + 1) }]), recoveryId(), "owner"), /byte limit/);
  } finally { opens.mock.restore(); syncOpens.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(sessions.loadSession(large).messages[0].content.length, 600_000);
  assert.deepEqual(fs.readdirSync(SESSION_DIR).sort(), [`${small}.json`, `${large}.json`].sort());
});
