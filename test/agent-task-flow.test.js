// The task flow of one chat: ask_user (a question that does not end the
// task, #220), what counts as an unfinished task (#221), continuing one with
// a plain message (#222), and the request's time budget (#224).
import { askBefore } from "./helpers/approval-rules.js";
import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { agentFixture } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const { home, workspace } = agentFixture("task-flow");
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { subagentDefinitions } = await import("../src/agent/subagents.js");
const { BUILT_IN_SUBAGENTS } = await import("../src/subagents/profiles.js");
const { normalizeQuestion, ASK_USER_NAME } = await import("../src/agent/ask-user.js");
const { createRequestDeadline } = await import("../src/agent/request.js");
const { createTaskEvidence, taskOutcome, openActions, uncheckedActions, describeAction } = await import("../src/task-evidence.js");
const { validOpenTask } = await import("../src/agent/continuation.js");
const { isFailure } = await import("../src/outcomes.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { createHeadlessUI } = await import("../src/headless-ui.js");
const { saveSession, loadSession, saveRecovery } = await import("../src/sessions.js");
const { readBuiltInSkills } = await import("../src/extensions.js");
const { applyChatEvent, createChat } = await import("../src/desktop/renderer/chat-store.js");
mkdirSync(CONFIG_DIR);

const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\nRECOVERY_ENABLED=0\n";
const config = (extra = "") => writeFileSync(CONFIG_PATH, baseConfig + extra);
beforeEach(() => { config(); process.env.TOOL_MODE = "native"; });

function mockUi() {
  const ui = recordingUi({ recordReset: true, also: ["setPlan"] });
  ui.confirmTool = async (tool) => { ui.events.push(["approval", tool.name]); return true; };
  ui.endRun = (outcome) => ui.events.push(["endRun", outcome]);
  ui.setContinuation = (value) => ui.events.push(["continuation", value]);
  return ui;
}
let callSerial = 0;
function call(name, args = {}) {
  return finishReply({ role: "assistant", content: null, tool_calls: [{ id: `call-${++callSerial}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
}
function custom(name, execute, effect = "mutating") {
  return { name, execute, definition: { type: "function", effect, function: { name, description: "Fixture operation", parameters: { type: "object", properties: {}, additionalProperties: false } } } };
}
async function agentWith(api, { tools = [], ui = mockUi(), deps = {} } = {}) {
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => tools, ...deps });
  await agent.start();
  return { agent, ui };
}
const toolResult = (agent, index = -1) => JSON.parse(agent.conversation.filter((message) => message.role === "tool").at(index).content);
const endRuns = (ui) => ui.events.filter((event) => event[0] === "endRun").map((event) => event[1]);
const skillName = readBuiltInSkills()[0].name;

// ------------------------------------------------------------- ask_user --

test("ask_user is a read-only core tool kept out of subagents and task evidence", () => {
  const definition = TOOL_DEFINITIONS.find((item) => item.function.name === ASK_USER_NAME);
  assert.equal(definition.effect, "read-only");
  assert.equal(definition.evidence, false);
  for (const profile of BUILT_IN_SUBAGENTS) {
    assert(!subagentDefinitions(profile, TOOL_DEFINITIONS).definitions.some((item) => item.function?.name === ASK_USER_NAME), profile.name);
  }
  assert.deepEqual(normalizeQuestion({ question: "  Which one?  ", options: [" A ", "A", "", "B", 3, "C", "D", "E", "F", "G"] }),
    { question: "Which one?", options: ["A", "B", "C", "D", "E", "F"] });
});

test("an answered question comes back as the call's result in the same request, plan and workflow intact", async () => {
  let round = 0;
  const asked = [];
  const ui = mockUi();
  ui.askUser = async ({ question, options }) => { asked.push({ question, options }); return "The second contact"; };
  const { agent } = await agentWith(async () => {
    round++;
    if (round === 1) return call("update_plan", { items: [{ text: "Find the contact", status: "in_progress" }, { text: "Send the note", status: "pending" }] });
    if (round === 2) return call("use_skill", { name: skillName });
    if (round === 3) return call("ask_user", { question: "Which of the two contacts?", options: ["The first contact", "The second contact"] });
    return final("Using the second contact.");
  }, { ui });
  await agent.submit("Email my contact");
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  assert.deepEqual(asked, [{ question: "Which of the two contacts?", options: ["The first contact", "The second contact"] }]);
  assert.deepEqual(toolResult(agent), { action: "answered", answered: true, answer: "The second contact" });
  assert.equal(round, 4);
  // One request: one run, one outcome.
  assert.deepEqual(endRuns(ui), ["Finished"]);
  const snapshot = agent.sessionSnapshot();
  assert.equal(snapshot.taskEvidence.taskId, taskId);
  assert.deepEqual(snapshot.plan.map((item) => item.text), ["Find the contact", "Send the note"]);
  assert.deepEqual(snapshot.activeSkills, [skillName]);
  // The answer is not task evidence.
  assert.deepEqual(snapshot.taskEvidence.actions, []);
  assert(ui.events.some((event) => event[0] === "setState" && event[1] === "Waiting for your answer"));
});

test("a dismissed question and an unattended run both return a non-error 'not answered' result", async () => {
  let round = 0;
  const ui = mockUi();
  ui.askUser = async () => null;
  const { agent } = await agentWith(async () => (++round === 1 ? call("ask_user", { question: "Which folder?" }) : final("Assumed Documents.")), { ui });
  await agent.submit("Tidy a folder");
  const dismissed = toolResult(agent);
  assert.equal(dismissed.answered, false);
  assert.equal(dismissed.error, undefined);
  assert.match(dismissed.note, /closed the question/);
  assert.deepEqual(endRuns(ui), ["Finished"]);

  let headlessRound = 0;
  const headless = createHeadlessUI();
  let askedHeadless = false;
  headless.askUser = async () => { askedHeadless = true; return "never"; };
  const { agent: unattended } = await agentWith(async () => (++headlessRound === 1 ? call("ask_user", { question: "Which folder?" }) : final("Reported the gap.")),
    { ui: headless, deps: { headless: true } });
  await unattended.submit("Tidy a folder");
  const nobody = toolResult(unattended);
  assert.equal(nobody.answered, false);
  assert.equal(nobody.error, undefined);
  assert.match(nobody.note, /Nobody can answer/);
  assert.equal(askedHeadless, false);
  assert.equal(headless.outcome, "Finished");
  await unattended.quit();
});

test("the desktop shows ask_user as a 'question' prompt answered through the existing answer path", async () => {
  const sent = [];
  const ui = createDesktopUI((event) => sent.push(event));
  const answer = ui.askUser({ question: "Which one?", options: ["A", "B"] });
  const prompt = sent.find((event) => event.type === "prompt");
  assert.equal(prompt.kind, "question");
  assert.equal(prompt.label, "Which one?");
  assert.deepEqual(prompt.items, [{ key: "A", label: "A" }, { key: "B", label: "B" }]);
  assert.equal(ui.prompting, true);
  assert.equal(ui.answer(prompt.id, "B"), true);
  assert.equal(await answer, "B");

  const controller = new AbortController();
  const stopped = ui.askUser({ question: "Still there?", signal: controller.signal });
  controller.abort();
  assert.equal(await stopped, null);
  assert.equal(ui.prompting, false);
  ui.close();
});

// --------------------------------------------- the UI contract (#685) --

test("a finished tool reaches the UI through toolFinished only, and the UIs carry no method the engine never calls (#685)", async () => {
  const lookUp = () => custom("look_up", () => ({ ok: true }), "read-only");
  const run = async (ui) => {
    let round = 0;
    const { agent } = await agentWith(async () => (++round === 1 ? call("look_up") : final()), { tools: [lookUp()], ui });
    await agent.submit("Look it up");
    assert.deepEqual(toolResult(agent), { ok: true });
    return ui;
  };
  // The UI is told once, with the call and its result...
  const finished = [];
  const telling = mockUi();
  telling.toolFinished = (tool, result) => finished.push([tool.name, result]);
  await run(telling);
  assert.deepEqual(finished, [["look_up", { ok: true }]]);
  // ...and a UI without the method gets no "TOOL" message in its place.
  const plain = await run(mockUi());
  assert.deepEqual(plain.events.filter((event) => event[0] === "message").map((event) => event[1]).filter((role) => role === "TOOL"), []);

  const sent = [];
  for (const ui of [createDesktopUI((event) => sent.push(event)), createHeadlessUI()]) {
    for (const name of ["clearActivity", "hideActivity", "collapsed", "waitForClose"]) assert.equal(name in ui, false, name);
    for (const name of ["toggleActivity", "toggleCollapsed", "showStatus", "toolFinished"]) assert.equal(typeof ui[name], "function", name);
  }
  // The renderer: 'activity-visible' is the one drawer hint, and it carries no value.
  createDesktopUI((event) => sent.push(event)).toggleActivity();
  assert.deepEqual(sent.filter((event) => event.type === "activity-visible").map(({ type, visible }) => ({ type, visible })), [{ type: "activity-visible", visible: undefined }]);
  const chat = applyChatEvent({ ...createChat("chat-a"), hydrated: true }, { type: "activity", text: "Retry", seq: 1 });
  assert.equal(applyChatEvent(chat, { type: "clear-activity", seq: 2 }), chat, "not an event of the protocol");
});

// ------------------------------------------------- unfinished tasks (#221) --

function evidenceWith(...steps) {
  const evidence = createTaskEvidence("task-221", null, "objective");
  for (const [name, args, result] of steps) evidence.record(name, args, result, "mutating");
  return evidence;
}

test("changes nothing can verify finish the task; failed, unknown and unread edits keep it open", () => {
  const shell = evidenceWith(["run_shell", { command: "echo hi" }, { exit_code: 0, stdout: "hi" }], ["memory_save", { name: "x" }, { action: "memory_saved" }]);
  assert.equal(taskOutcome(shell), "Finished");
  assert.equal(openActions(shell).length, 0);
  assert.deepEqual(uncheckedActions(shell).map(describeAction), ["a shell command", "memory_save"]);

  const file = join(workspace, "report.txt");
  const edited = evidenceWith(["edit_file", { path: file }, { revision: "a".repeat(64) }]);
  assert.equal(taskOutcome(edited), "Partial");
  assert.equal(describeAction(openActions(edited)[0]), "edit_file on report.txt");

  assert.equal(taskOutcome(evidenceWith(["run_shell", { command: "x" }, { exit_code: 1 }])), "Blocked");
  assert.equal(taskOutcome(evidenceWith(["run_shell", { command: "x" }, { outcome_unknown: true }])), "Unknown");
});

test("a failed step that a later call of the same tool carried out no longer blocks the task", () => {
  const fixed = evidenceWith(["run_shell", { command: "broken" }, { exit_code: 1 }], ["run_shell", { command: "fixed" }, { exit_code: 0 }]);
  assert.equal(taskOutcome(fixed), "Finished");
  assert.equal(openActions(fixed).length, 0);
  assert.equal(fixed.unresolved().filter((action) => action.state === "failed").length, 1, "the failure stays on record");

  // Order matters, and so do the tool and the target.
  assert.equal(taskOutcome(evidenceWith(["run_shell", { command: "a" }, { exit_code: 0 }], ["run_shell", { command: "b" }, { exit_code: 1 }])), "Blocked");
  assert.equal(taskOutcome(evidenceWith(["run_shell", { command: "a" }, { exit_code: 1 }], ["memory_save", { name: "x" }, { action: "memory_saved" }])), "Blocked");
  assert.equal(taskOutcome(evidenceWith(["run_shell", { command: "a" }, { exit_code: 1 }], ["run_shell", { command: "b" }, { exit_code: 1 }])), "Blocked");
  const first = join(workspace, "first.txt");
  const second = join(workspace, "second.txt");
  assert.equal(taskOutcome(evidenceWith(["delete_path", { path: first }, { error: "busy" }], ["delete_path", { path: second }, { ok: true }])), "Blocked");
  assert.equal(taskOutcome(evidenceWith(["delete_path", { path: first }, { error: "busy" }], ["delete_path", { path: first }, { ok: true }])), "Finished");
});

test("a different request through the same tool cannot erase a denial, even after recovery", () => {
  for (const [tool, denied, other] of [
    ["graph_request", { method: "POST", path: "/me/sendMail" }, { method: "PATCH", path: "/me/messages/x" }],
    ["run_remote", { hosts: ["first"], command: "Get-Date" }, { hosts: ["second"], command: "Get-Date" }],
    ["change_apply", { id: "one" }, { id: "two" }],
    ["memory_save", { name: "first" }, { name: "second" }],
  ]) {
    const task = evidenceWith([tool, denied, { denied: true }], [tool, other, { ok: true }]);
    assert.equal(taskOutcome(task), "Blocked", tool);
    const restored = createTaskEvidence(task.taskId, task.snapshot());
    assert.equal(taskOutcome(restored), "Blocked", tool);
    restored.record(tool, denied, { ok: true }, "mutating");
    assert.equal(taskOutcome(restored), "Finished", tool);
  }
});

test("/task lists open actions by number, and /scope-drop takes a number or all", async () => {
  let round = 0;
  const ui = mockUi();
  const tools = [custom("first_change", () => ({ outcome_unknown: true })), custom("second_change", () => ({ error: "refused" }))];
  const { agent } = await agentWith(async () => (++round === 1 ? call("first_change") : round === 2 ? call("second_change") : final()), { tools, ui });
  await agent.submit("Make two changes");
  assert.deepEqual(endRuns(ui), ["Unknown"]);
  assert(ui.events.some((event) => event[0] === "message" && /^Effect unknown: first_change\./.test(String(event[2]))));
  await agent.submit("/task");
  const listing = String(ui.events.filter((event) => event[0] === "message" && event[1] === "TASK").at(-1)[2]);
  assert.match(listing, /1\. first_change \(effect unknown\)\n {2}2\. second_change \(failed\)/);
  agent.persistConversation();
  await agent.submit("/scope-drop 2");
  assert.equal(agent.sessionSnapshot().taskEvidence.excludedActionIds.length, 1);
  const reopened = agent.persistConversation({ unsavedOnly: true });
  assert.deepEqual(loadSession(reopened).taskEvidence.excludedActionIds, agent.sessionSnapshot().taskEvidence.excludedActionIds);
  assert.equal(agent.persistConversation({ unsavedOnly: true }), reopened);
  await agent.submit("/scope-drop all");
  assert.equal(agent.sessionSnapshot().taskEvidence.excludedActionIds.length, 2);
  await agent.submit("/scope-drop 9");
  assert(ui.events.some((event) => event[0] === "message" && /Nothing changed/.test(String(event[2]))));
});

// ------------------------------------------------ continuation (#222) --

test("after the round limit a plain message continues the task with its plan, workflow and id", async () => {
  config("MAX_TOOL_ROUNDS=2\n");
  let round = 0;
  const ui = mockUi();
  const { agent } = await agentWith(async (messages) => {
    round++;
    if (round === 1) return call("update_plan", { items: [{ text: "Step one", status: "in_progress" }, { text: "Step two", status: "pending" }, { text: "Step three", status: "pending" }] });
    if (round === 2) return call("use_skill", { name: skillName });
    if (round === 3) return call("task_notes", { action: "add", text: "still going" });
    return final(JSON.stringify(messages).includes("go on") ? "Carried on." : "done");
  }, { ui });
  await agent.submit("A long task");
  assert.deepEqual(endRuns(ui), ["Needs attention"]);
  const before = agent.sessionSnapshot();
  assert.deepEqual(ui.events.filter((event) => event[0] === "continuation").at(-1)[1], { objective: "A long task", outcome: "Needs attention" });
  await agent.submit("go on");
  const after = agent.sessionSnapshot();
  assert.equal(after.taskEvidence.taskId, before.taskEvidence.taskId);
  assert.equal(after.taskEvidence.objective, "A long task");
  assert.deepEqual(after.plan.map((item) => item.text), ["Step one", "Step two", "Step three"]);
  assert.deepEqual(after.activeSkills, [skillName]);
  assert.equal(endRuns(ui).at(-1), "Finished");
  // Finished: the next message starts a new task.
  assert.equal(ui.events.filter((event) => event[0] === "continuation").at(-1)[1], null);
  await agent.submit("Something else");
  assert.notEqual(agent.sessionSnapshot().taskEvidence.taskId, before.taskEvidence.taskId);
  assert.deepEqual(agent.sessionSnapshot().plan, []);
});

test("a stopped task continues with a plain message; /task new starts a new one instead", async () => {
  let started = false;
  const ui = mockUi();
  const tools = [custom("slow_step", (_args, { signal }) => new Promise((resolve) => { started = true; signal.addEventListener("abort", () => resolve({ cancelled: true })); }), "read-only")];
  let slow = true;
  const { agent } = await agentWith(async () => (slow ? call("slow_step") : final()), { tools, ui });
  async function submitAndStop(text) {
    started = false;
    const running = agent.submit(text);
    while (!started) await new Promise((resolve) => setImmediate(resolve));
    agent.cancel(false, "/stop");
    await running;
  }
  await submitAndStop("Research the vendors");
  assert.deepEqual(endRuns(ui), ["Stopped"]);
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  assert.deepEqual(agent.sessionSnapshot().openTask, { taskId, outcome: "Stopped" });
  // A plain message picks it up again, whatever its text says.
  await submitAndStop("Something unrelated-sounding");
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskId);
  assert.equal(agent.sessionSnapshot().taskEvidence.objective, "Research the vendors");
  // /task new: the next message starts a new task.
  agent.persistConversation();
  await agent.submit("/task new");
  assert.equal(agent.sessionSnapshot().openTask, null);
  assert.equal(loadSession(agent.persistConversation({ unsavedOnly: true })).openTask ?? null, null);
  slow = false;
  await agent.submit("Continue, but about something else");
  assert.notEqual(agent.sessionSnapshot().taskEvidence.taskId, taskId);
});

test("quitting retries a failed checkpoint once and reuses a current one", async () => {
  config("RECOVERY_ENABLED=1\n");
  let fail = false, writes = 0;
  const { agent } = await agentWith(async () => final(), { deps: {
    saveRecovery(...args) {
      writes++;
      if (fail) throw new Error("temporary write failure");
      return saveRecovery(...args);
    },
  } });
  await agent.submit("First turn");
  const previous = writes;
  agent.persistConversation({ unsavedOnly: true });
  assert.equal(writes, previous);
  fail = true;
  agent.updateConversation({ title: "Edited title" });
  assert.notEqual(loadSession(agent.recoveryId).title, "Edited title");
  fail = false;
  const saved = agent.persistConversation({ unsavedOnly: true });
  assert.equal(loadSession(saved).title, "Edited title");
  assert.equal(agent.persistConversation({ unsavedOnly: true }), saved);
  assert.equal(writes, previous + 2);
});

test("legacy recovery settings cannot suppress a checkpoint", async () => {
  config("RECOVERY_ENABLED=1\n");
  const { agent } = await agentWith(async () => final());
  await agent.submit("First turn");
  const id = agent.recoveryId;
  const first = loadSession(id);
  config();
  await agent.submit("Second turn");
  assert.notDeepEqual(loadSession(id).messages, first.messages);
  assert.deepEqual(loadSession(id).messages, agent.conversation);
  config("RECOVERY_ENABLED=1\n");
  assert.equal(agent.persistConversation({ unsavedOnly: true }), id);
  assert.deepEqual(loadSession(id).messages, agent.conversation);
});

for (const recovery of [false, true]) {
  test(`quitting saves an idle folder change with legacy RECOVERY_ENABLED=${Number(recovery)}`, async () => {
    if (recovery) config("RECOVERY_ENABLED=1\n");
    const { agent } = await agentWith(async () => final());
    await agent.submit("Work in this chat");
    agent.persistConversation();
    agent.setDirectory(home);
    const saved = agent.persistConversation({ unsavedOnly: true });
    assert.equal(loadSession(saved).directory, home);
    assert.equal(agent.persistConversation({ unsavedOnly: true }), saved);
  });
}

test("/continue works without an id, with the active id, and refuses another task's id", async () => {
  let round = 0;
  const seen = [];
  const { agent, ui } = await agentWith(async (messages) => { round++; seen.push(JSON.stringify(messages.at(-1))); return final(); });
  await agent.submit("First task");
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  await agent.submit("/continue keep going");
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskId);
  assert.match(seen.at(-1), /keep going/);
  await agent.submit(`/continue ${taskId} and then this`);
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskId);
  assert.match(seen.at(-1), /and then this/);
  await agent.submit("/continue");
  assert.match(seen.at(-1), /Continue\./);
  const rounds = round;
  await agent.submit("/continue 00000000-0000-4000-8000-000000000000 something");
  assert.equal(round, rounds);
  assert(ui.events.some((event) => event[0] === "message" && /not the active task's ID/.test(String(event[2]))));
});

test("the open task is saved with the session and only for its own task", () => {
  assert.deepEqual(validOpenTask({ taskId: "t1", outcome: "Stopped" }, "t1"), { taskId: "t1", outcome: "Stopped" });
  assert.equal(validOpenTask({ taskId: "t1", outcome: "Finished" }, "t1"), null);
  assert.equal(validOpenTask({ taskId: "t1", outcome: "Stopped" }, "t2"), null);
  const evidence = createTaskEvidence("open-task-session", null, "objective").snapshot();
  const saved = saveSession({ messages: [{ role: "user", content: "objective" }], toolMode: "native", taskEvidence: evidence,
    openTask: { taskId: "open-task-session", outcome: "Partial" } });
  assert.deepEqual(loadSession(saved.id).openTask, { taskId: "open-task-session", outcome: "Partial" });
  const other = saveSession({ messages: [{ role: "user", content: "objective" }], toolMode: "native", taskEvidence: evidence,
    openTask: { taskId: "someone-else", outcome: "Partial" } });
  assert.equal(loadSession(other.id).openTask, undefined);
});

for (const followUp of ["/continue", "Which invoices need a reply?", "/task new"]) {
  test(`a report leaves a blocked task available for explicit resume after restart (${followUp})`, async () => {
    const taskId = "vendor-check";
    const objective = "Check the vendor list";
    const source = saveSession({ messages: [{ role: "user", content: objective }, { role: "assistant", content: "Waiting for access." }],
      toolMode: "native", taskEvidence: createTaskEvidence(taskId, null, objective).snapshot(), openTask: { taskId, outcome: "Blocked" } });
    let fail = false;
    const { agent, ui } = await agentWith(async () => final(), { deps: { saveRecovery(...args) {
      if (fail) throw new Error("disk full");
      return saveRecovery(...args);
    } } });
    const chip = () => ui.events.findLast(([event]) => event === "continuation")?.[1];
    const post = { label: "RUN REPORT", note: "Inbox check", text: "Two invoices need a reply." };
    try {
      await agent.submit(`/resume ${source.id}`);
      assert.deepEqual(chip(), { objective, outcome: "Blocked" });
      fail = true;
      assert.equal(agent.postMessage(post), false);
      assert.deepEqual(chip(), { objective, outcome: "Blocked" });
      fail = false;
      assert.equal(agent.postMessage(post), true);
      assert.deepEqual(chip(), { objective, outcome: "Blocked", manual: true });
      const saved = agent.reopenSessionId;
      await agent.submit("/new");
      assert.equal(chip(), null);
      await agent.submit(`/resume ${saved}`);
      assert.deepEqual(chip(), { objective, outcome: "Blocked", manual: true });
      await agent.submit(followUp);
      assert.equal(chip(), null);
      if (followUp === "/continue") assert.match(agent.conversation.at(-2).content, /previous task from before the posted reports/);
      if (followUp === "/task new") assert.equal(agent.sessionSnapshot().openTask, null);
      else assert.equal(agent.sessionSnapshot().taskEvidence.taskId === taskId, followUp === "/continue");
    } finally { await agent.quit(); }
  });
}

test("the renderer keeps the continuation chip's state from its event", () => {
  const chat = applyChatEvent(createChat("c1"), { type: "continuation", continuation: { objective: "Book the trip", outcome: "Stopped" } });
  assert.deepEqual(chat.continuation, { objective: "Book the trip", outcome: "Stopped" });
  const manual = { ...chat.continuation, manual: true };
  assert.deepEqual(applyChatEvent(chat, { type: "continuation", continuation: manual }).continuation, manual);
  assert.equal(applyChatEvent(chat, { type: "continuation", continuation: null }).continuation, null);
});

// ---------------------------------------------- request deadline (#224) --

test("the deadline counts only working time, expires softly, then aborts after the grace", () => {
  let clock = 0;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const controller = new AbortController();
    const deadline = createRequestDeadline(controller, 1000, { graceMs: 500, now: () => clock });
    const advance = (ms) => { clock += ms; mock.timers.tick(ms); };
    advance(600);
    const release = deadline.hold();
    advance(10_000);
    assert.equal(deadline.expired, false, "time waiting on the user does not count");
    release();
    advance(399);
    assert.equal(deadline.expired, false);
    advance(1);
    assert.equal(deadline.expired, true);
    assert.equal(controller.signal.aborted, false, "expiry asks for a wrap-up first");
    advance(499);
    assert.equal(controller.signal.aborted, false);
    advance(1);
    assert.equal(controller.signal.aborted, true);
    assert.equal(controller.signal.reason.name, "TimeoutError");
  } finally { mock.timers.reset(); }
});

test("an approval that waits longer than the deadline does not end the request", async () => {
  config("REQUEST_DEADLINE_MS=60000\n");
  await askBefore("make_change");
  const ui = mockUi();
  let approve;
  ui.confirmTool = () => new Promise((resolve) => { approve = resolve; });
  let round = 0, ran = 0;
  const sent = [];
  const { agent } = await agentWith(async (messages) => { sent.push(JSON.stringify(messages)); return ++round === 1 ? call("make_change") : final("Changed."); },
    { tools: [custom("make_change", () => { ran++; return { ok: true }; })], ui });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const running = agent.submit("Change it");
    while (!approve) await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(40 * 60_000);
    approve(true);
    await running;
  } finally { mock.timers.reset(); }
  assert.equal(ran, 1);
  assert.deepEqual(endRuns(ui), ["Finished"]);
  assert(!sent.some((text) => text.includes("time budget")));
});

test("the /models picker left open past the deadline still applies the model picked", async () => {
  config("REQUEST_DEADLINE_MS=60000\n");
  const ui = mockUi();
  let pick;
  ui.pickModel = () => new Promise((resolve) => { pick = resolve; });
  const { agent } = await agentWith(async () => final(), { ui, deps: { fetchAvailableModels: async () => ["fixture", "picked-late"] } });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const running = agent.submit("/models");
    while (!pick) await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(40 * 60_000);
    pick("picked-late");
    await running;
  } finally { mock.timers.reset(); }
  assert.equal(process.env.MODEL, "picked-late");
  assert(!ui.events.some((event) => event[0] === "message" && event[1] === "ERROR"));
  agent.quit();
});

test("a request past its deadline between rounds wraps up with a normal final reply", async () => {
  config("REQUEST_DEADLINE_MS=60000\n");
  const ui = mockUi();
  let release;
  const sent = [];
  let round = 0;
  const tools = [custom("long_read", () => new Promise((resolve) => { release = resolve; }), "read-only")];
  const { agent } = await agentWith(async (messages, _onText, _signal, options) => {
    sent.push({ text: JSON.stringify(messages), options });
    return ++round === 1 ? call("long_read") : final("Here is what I found, and what remains.");
  }, { tools, ui });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const running = agent.submit("Research for a long time");
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(61_000);
    release({ ok: true, text: "findings" });
    await running;
  } finally { mock.timers.reset(); }
  assert.equal(round, 2);
  assert.match(sent[1].text, /used its time budget \(REQUEST_DEADLINE_MS\)/);
  assert.equal(sent[1].options.toolChoice, "none");
  // The budget, not the model, ended the work: Partial, and the next plain
  // message continues the task, as the wrap-up note told the model.
  assert.deepEqual(endRuns(ui), ["Partial"]);
  assert.equal(ui.events.filter((event) => event[0] === "continuation").at(-1)[1]?.outcome, "Partial");
  assert(!ui.events.some((event) => event[0] === "message" && /ERROR/.test(event[1])));
});

test("a malformed bridge request in the deadline wrap-up cannot start another round", async () => {
  process.env.TOOL_MODE = "bridge";
  config("REQUEST_DEADLINE_MS=60000\n");
  let requests = 0;
  const tools = [custom("probe", () => ({ ok: true }), "read-only")];
  const { agent, ui } = await agentWith(async () => {
    if (++requests === 1) {
      mock.timers.tick(61_000);
      return final("orion: probe({})");
    }
    return final("orion: missing_tool({})");
  }, { tools });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try { await agent.submit("Probe"); } finally { mock.timers.reset(); }
  assert.equal(requests, 2);
  assert.ok(ui.events.some(([event, kind, text]) => event === "message" && kind === "ERROR" && /used its .*time budget/.test(text)));
  agent.quit();
});

for (const mode of ["native", "bridge"]) {
  test(`a follow-up during the timed wrap-up stays in the chat without another ${mode} request`, async () => {
    process.env.TOOL_MODE = mode;
    config("REQUEST_DEADLINE_MS=60000\n");
    const sent = [];
    const tools = [custom("probe", () => ({ ok: true }), "read-only")];
    const { agent, ui } = await agentWith(async messages => {
      sent.push(JSON.stringify(messages));
      if (sent.length === 1) {
        mock.timers.tick(61_000);
        return mode === "native" ? call("probe") : final("orion: probe({})");
      }
      if (sent.length === 2) await agent.submit("/update Check the additional folder");
      return final("Here is what I found.");
    }, { tools });
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    try { await agent.submit("Probe"); } finally { mock.timers.reset(); }
    assert.equal(sent.length, 2);
    assert.equal(agent.conversation.at(-1).content, "Check the additional folder");
    assert.deepEqual(endRuns(ui), ["Needs attention"]);
    assert.ok(ui.events.some(([event, kind, text]) => event === "message" && kind === "ERROR" && /time budget.+continue/.test(text)));
    await agent.submit("Continue");
    assert.match(sent.at(-1), /Check the additional folder/);
    agent.quit();
  });
}

test("a request the round limit wrapped up is Partial and continues with a plain message; one that finishes in time is not", async () => {
  config("MAX_TOOL_ROUNDS=2\n");
  const ui = mockUi();
  let wrapUp = true;
  const tools = [custom("probe", () => ({ ok: true }), "read-only")];
  const { agent } = await agentWith(async (messages) => {
    const lastRound = messages.some((message) => String(message.content ?? "").includes("last reply allowed"));
    if (lastRound) return final("Read two files; the third is still to do.");
    return wrapUp ? call("probe") : final("All three read.");
  }, { tools, ui });
  await agent.submit("Read the three files");
  assert.deepEqual(endRuns(ui), ["Partial"]);
  const taskId = agent.sessionSnapshot().taskEvidence.taskId;
  assert.deepEqual(agent.sessionSnapshot().openTask, { taskId, outcome: "Partial" });
  wrapUp = false;
  await agent.submit("go on");
  assert.equal(agent.sessionSnapshot().taskEvidence.taskId, taskId, "the plain message continued the task");
  assert.deepEqual(endRuns(ui), ["Partial", "Finished"]);
  agent.quit();
});

test("a step that never returns is still ended by the hard backstop", async () => {
  config("REQUEST_DEADLINE_MS=60000\n");
  const ui = mockUi();
  let started = false;
  const tools = [custom("stuck", () => { started = true; return new Promise(() => {}); }, "read-only")];
  const { agent } = await agentWith(async () => call("stuck"), { tools, ui });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const running = agent.submit("Do the stuck thing");
    while (!started) await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(60_000);
    await running;
  } finally { mock.timers.reset(); }
  // Nobody stopped it: the run failed, and is shown and counted as failed (#645).
  assert.deepEqual(endRuns(ui), ["Needs attention"]);
  assert.equal(isFailure(endRuns(ui)[0]), true);
  assert(ui.events.some((event) => event[0] === "message" && event[1] === "ERROR" && /deadline \(REQUEST_DEADLINE_MS\)/.test(String(event[2]))));
  assert(!ui.events.some((event) => event[0] === "message" && event[1] === "CANCELLED"));
  assert.deepEqual(ui.events.filter((event) => event[0] === "continuation").at(-1)[1]?.outcome, "Needs attention", "the next message continues the task");
});

test("a request the user stops still ends Stopped, also once its deadline has passed (#645)", async () => {
  config("REQUEST_DEADLINE_MS=60000\n");
  const ui = mockUi();
  let started = false;
  const tools = [custom("stuck", () => { started = true; return new Promise(() => {}); }, "read-only")];
  const { agent } = await agentWith(async () => call("stuck"), { tools, ui });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  try {
    const running = agent.submit("Do the stuck thing");
    while (!started) await new Promise((resolve) => setImmediate(resolve));
    // Past the budget, inside the grace: the user stops it before the backstop does.
    mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    await agent.submit("/stop");
    await running;
    mock.timers.tick(60_000);
  } finally { mock.timers.reset(); }
  assert.deepEqual(endRuns(ui), ["Stopped"]);
  assert.equal(isFailure("Stopped"), false);
  assert(ui.events.some((event) => event[0] === "message" && event[1] === "CANCELLED"));
  assert(!ui.events.some((event) => event[0] === "message" && event[1] === "ERROR"));
});

test("/update during a request that is not a task turn is refused, not queued and dropped (#393)", async () => {
  const ui = mockUi();
  let pick;
  ui.pickModel = () => new Promise((resolve) => { pick = resolve; });
  const sent = [];
  const { agent } = await agentWith(async (messages) => { sent.push(JSON.stringify(messages)); return final("Done."); },
    { ui, deps: { fetchAvailableModels: async () => ["fixture", "other"] } });
  await agent.submit("Tidy the notes");
  const running = agent.submit("/models");
  while (!pick) await new Promise((resolve) => setImmediate(resolve));
  await agent.submit("/update use staging");
  pick("fixture");
  await running;
  const said = JSON.stringify(ui.events);
  assert.match(said, /Update requires a running task[^"]*Nothing queued/);
  assert.doesNotMatch(said, /Follow-up queued/);
  await agent.submit("/task");
  assert.match(JSON.stringify(ui.events.slice(-3)), /Update: none/);
  agent.quit();
});

test("the deadline stops only while every unit of work in flight waits on a prompt (#392)", () => {
  let clock = 0;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const controller = new AbortController();
    const deadline = createRequestDeadline(controller, 1000, { graceMs: 500, now: () => clock });
    const advance = (ms) => { clock += ms; mock.timers.tick(ms); };
    const asking = deadline.work();
    const sibling = deadline.work();
    const prompt = deadline.hold();
    advance(999);
    assert.equal(deadline.expired, false);
    advance(1);
    assert.equal(deadline.expired, true, "a sibling still working keeps the clock running");
    sibling();
    advance(10_000);
    assert.equal(controller.signal.aborted, false, "only the prompt's own caller is left, waiting on the user");
    prompt();
    asking();
    advance(499);
    assert.equal(controller.signal.aborted, false);
    advance(1);
    assert.equal(controller.signal.aborted, true);
  } finally { mock.timers.reset(); }
});

test("an open ask_user does not stop the clock while a subagent beside it keeps working (#392)", async () => {
  config("REQUEST_DEADLINE_MS=60000\n");
  const ui = mockUi();
  let answer, stuckSignal;
  ui.askUser = () => new Promise((resolve) => { answer = resolve; });
  const tools = [custom("slow_lookup", (_args, context) => {
    stuckSignal = context.signal;
    return new Promise((resolve) => { stuckSignal.addEventListener("abort", () => resolve({ ok: false }), { once: true }); stuckSignal.release = resolve; });
  }, "read-only")];
  const api = async (messages) => {
    const text = JSON.stringify(messages);
    if (text.includes("ORION SUBAGENT: worker")) return messages.some((message) => message.role === "tool") ? call("submit_report", { status: "complete", summary: "Looked up." }) : call("slow_lookup");
    if (messages.some((message) => message.role === "tool")) return final("Done.");
    return finishReply({ role: "assistant", content: null, tool_calls: [
      { id: `call-${++callSerial}`, type: "function", function: { name: "ask_user", arguments: JSON.stringify({ question: "Which folder?" }) } },
      { id: `call-${++callSerial}`, type: "function", function: { name: "delegate_task", arguments: JSON.stringify({ agent: "worker", task: "Look it up" }) } },
    ] }, "tool_calls");
  };
  const { agent } = await agentWith(api, { tools, ui });
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let aborted;
  try {
    const running = agent.submit("Ask me and look it up");
    while (!answer || !stuckSignal) await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    aborted = stuckSignal.aborted;
    // Let a run that was not stopped finish, so the test ends either way.
    stuckSignal.release({ ok: true });
    answer("Documents");
    await running;
  } finally { mock.timers.reset(); }
  assert.equal(aborted, true, "the subagent's hung step is ended by the backstop");
  assert.deepEqual(endRuns(ui), ["Needs attention"]);
});

test("a config that cannot be read when a request starts is set aside, its last good copy used and the problem shown (#390, #773)", async () => {
  const ui = mockUi();
  let rounds = 0;
  const { agent } = await agentWith(async () => { rounds++; return final("Answered."); }, { ui });
  writeFileSync(CONFIG_PATH, baseConfig + "oops-no-equals\n");
  await agent.submit("Hello");
  assert.equal(rounds, 1, "the request runs on the last good copy");
  assert.equal(agent.busy, false);
  assert(ui.events.some((event) => event[0] === "activity" && /Configuration warning: .*could not be read \(Invalid configuration at .*:\d+\. Expected KEY=value\.\).*config\.unreadable-/.test(String(event[1]))),
    "the hand edit's problem and where the file is kept are shown");
  assert.doesNotMatch(readFileSync(CONFIG_PATH, "utf8"), /oops-no-equals/, "the good copy is back in place");
  config();
  await agent.submit("Hello again");
  assert.equal(rounds, 2);
  assert(!ui.events.some((event) => event[0] === "message" && event[1] === "Busy"));
  assert.equal(endRuns(ui).at(-1), "Finished");
});

// The desktop lists the config's problems in Settings (#756) and the chat no
// longer shows them; the terminal still says each once in the chat.
test("a problem in the config: listed in Settings by the desktop, said once in a terminal chat", async () => {
  config("CONTEXT_TOKENS=lots\n");
  const terminal = mockUi();
  const { agent: inTerminal } = await agentWith(async () => final("Answered."), { ui: terminal });
  await inTerminal.submit("Hello");
  await inTerminal.submit("Hello again");
  const said = terminal.events.filter((event) => event[0] === "message" && event[1] === "SYSTEM" && /CONTEXT_TOKENS/.test(String(event[2])));
  assert.equal(said.length, 1, "once, not on every request");

  const desktop = mockUi();
  const lists = [];
  desktop.configWarnings = (warnings) => lists.push(warnings);
  const { agent: inDesktop } = await agentWith(async () => final("Answered."), { ui: desktop });
  await inDesktop.submit("Hello");
  assert(desktop.events.some((event) => event[0] === "activity" && /Configuration warning: .*CONTEXT_TOKENS/.test(String(event[1]))), "still in the Activity log");
  assert(!desktop.events.some((event) => event[0] === "message" && event[1] === "SYSTEM" && /CONTEXT_TOKENS/.test(String(event[2]))), "not in the chat");
  assert(lists.length >= 1 && lists.at(-1).some((warning) => /CONTEXT_TOKENS/.test(warning)));
  // Fixed: the next request sends a list without it.
  config();
  await inDesktop.submit("Hello again");
  assert(!lists.at(-1).some((warning) => /CONTEXT_TOKENS/.test(warning)), lists.at(-1).join("\n"));
});

// ------------------------------------------- a record that stays saveable --

test("a call with an over-long path does not make the rest of the task unsaveable (#644)", async () => {
  config("RECOVERY_ENABLED=1\nCONFIRM_TOOLS=0\n");
  const ui = mockUi();
  const replies = [call("edit_file", { path: "a".repeat(5000), old_str: "", new_str: "text" }), call("make_directory", { path: "made-644" }), final(),
    call("make_directory", { path: "made-644-next" }), final()];
  const { agent } = await agentWith(async () => replies.shift(), { ui });
  await agent.submit("Write the file and make the folder");
  assert.equal(toolResult(agent).not_executed, undefined, JSON.stringify(toolResult(agent)));
  assert.equal(existsSync(join(workspace, "made-644")), true);
  await agent.submit("One more folder");
  assert.equal(existsSync(join(workspace, "made-644-next")), true);
  assert(!ui.events.some((event) => event[0] === "message" && /RECOVERY ERROR/i.test(String(event[1]))), "no checkpoint failed");
  assert(!JSON.stringify(agent.conversation).includes("pre-dispatch recovery checkpoint failed"));
  agent.quit();
});

test("/author-skill with a very long description still lets the task change things (#644)", async () => {
  config("RECOVERY_ENABLED=1\nCONFIRM_TOOLS=0\nMAX_CONTEXT_CHARS=400000\n");
  const ui = mockUi();
  const replies = [call("make_directory", { path: "made-644-skill" }), final()];
  const { agent } = await agentWith(async () => replies.shift(), { ui });
  await agent.submit(`/author-skill weekly-report ${"d".repeat(49400)}`);
  assert.equal(existsSync(join(workspace, "made-644-skill")), true, JSON.stringify(toolResult(agent)));
  assert.equal(agent.sessionSnapshot().taskEvidence.objective.length, 50000);
  agent.quit();
});

// ---------------------------------------- a result too large to return --

test("a changing call whose result is too large is not run again by an identical retry (#646)", async () => {
  const ui = mockUi();
  let sent = 0;
  const invoices = custom("send_invoices", () => { sent++; return { ok: true, receipts: Array.from({ length: 2000 }, (_, id) => ({ id, sent: true, note: "x".repeat(40) })) }; });
  const replies = [call("send_invoices"), call("send_invoices"), final()];
  const { agent } = await agentWith(async () => replies.shift(), { ui, tools: [invoices] });
  await agent.submit("Send the invoices");
  assert.equal(sent, 1, "the retry is held back until the effect has been looked at");
  assert.equal(toolResult(agent, 0).outcome_unknown, true);
  assert.equal(toolResult(agent, 1).blocked_by_unknown, true);
  assert.deepEqual(agent.sessionSnapshot().taskEvidence.actions.map((action) => action.state), ["outcome_unknown"]);
  assert.deepEqual(endRuns(ui), ["Unknown"]);
});

// ------------------------------------------- an edit that changes nothing --

test("repeating an edit that leaves the file as it is does not hide the real edit (#647)", async () => {
  config("CONFIRM_TOOLS=0\n");
  const path = join(workspace, "noop-647.txt");
  const run = async (name, ...steps) => {
    writeFileSync(path, "old text\n");
    const ui = mockUi();
    const replies = [...steps, final(), final()];
    const { agent } = await agentWith(async () => replies.shift() ?? final(), { ui });
    await agent.submit(name);
    return { agent, ui };
  };
  const edit = () => call("edit_file", { path, old_str: "old", new_str: "new" });
  const noop = () => call("edit_file", { path, old_str: "new", new_str: "new" });
  const read = () => call("read_file", { path });
  const unread = await run("Edit and repeat", edit(), noop());
  assert.equal(toolResult(unread.agent).action, "unchanged");
  assert.deepEqual(endRuns(unread.ui), ["Partial"]);
  assert(unread.ui.events.some((event) => event[0] === "message" && /Not checked yet: edit_file on noop-647\.txt/.test(String(event[2]))));
  const checked = await run("Edit, repeat and read back", edit(), noop(), read());
  assert.deepEqual(endRuns(checked.ui), ["Verified"]);
});
