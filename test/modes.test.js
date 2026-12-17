// Approval modes: ask, auto and plan (src/agent/modes.js).
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-modes-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
mkdirSync(CONFIG_DIR, { recursive: true });
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
beforeEach(() => writeFileSync(CONFIG_PATH, baseConfig));
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

function mockUi({ approve = true } = {}) {
  const events = [];
  const ui = { events, viewMode: "splash" };
  for (const name of ["setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "beginRun", "endRun"]) ui[name] = (...args) => { events.push([name, ...args]); };
  ui.setMeta = (meta) => events.push(["meta", meta]);
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  ui.confirmTool = async (tool, options) => { events.push(["approval", tool.name, options.plan === true]); return typeof approve === "function" ? approve(tool) : approve; };
  return ui;
}
let id = 0;
const calls = (...specs) => finishReply({ role: "assistant", content: null, tool_calls: specs.map(([name, args = {}]) => ({ id: `c${++id}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) }, "tool_calls");
const final = (text = "done") => finishReply({ role: "assistant", content: text }, "stop");
const results = (messages) => messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
const approvals = (ui) => ui.events.filter((event) => event[0] === "approval");
const toolNames = (options) => (options.tools ?? []).map((tool) => tool.function.name);
async function agentWith(api, ui = mockUi()) {
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  return { agent, ui };
}

test("plan mode is read-only, offers propose_plan, and an approved plan runs at once in auto mode", async () => {
  writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=1\n`);
  writeFileSync(join(workspace, "notes.txt"), "todo");
  const sent = [];
  const script = [
    () => calls(["read_file", { path: "notes.txt" }], ["make_directory", { path: "early" }]),
    () => calls(["propose_plan", { plan: "## Plan\n1. Create the out folder.", steps: ["Create out folder"] }]),
    () => calls(["make_directory", { path: "out" }]),
    () => final("Done: created out."),
  ];
  const { agent, ui } = await agentWith(async (messages, _text, _signal, options) => { sent.push({ messages, options }); return script[sent.length - 1](); });
  assert.equal(agent.setApprovalMode("plan"), "");
  await agent.submit("Organize my notes");
  assert.ok(toolNames(sent[0].options).includes("propose_plan"));
  assert.match(JSON.stringify(sent[0].messages), /PLAN MODE \(read-only\)/);
  const first = results(sent[1].messages);
  assert.ok(!first[0].error, "reads run in plan mode");
  assert.match(first[1].error, /plan mode is read-only/);
  assert.ok(!existsSync(join(workspace, "early")));
  assert.deepEqual(approvals(ui), [["approval", "propose_plan", true]], "only the plan was put to the user");
  assert.equal(results(sent[2].messages).at(-1).action, "plan_approved");
  assert.equal(agent.approvalMode, "auto");
  assert.ok(!toolNames(sent[2].options).includes("propose_plan"), "propose_plan leaves with plan mode");
  assert.ok(existsSync(join(workspace, "out")), "the plan ran in auto mode without asking again");
  assert.equal(agent.conversation.at(-1).content, "Done: created out.");
  assert.ok(ui.events.some((event) => event[0] === "meta" && event[1].approvalMode === "auto"));
  agent.quit();
});

test("a plan that is not approved keeps the chat in plan mode and the model waits for feedback", async () => {
  let count = 0;
  const { agent, ui } = await agentWith(async () => (++count === 1 ? calls(["propose_plan", { plan: "Delete everything" }]) : final("Waiting for your feedback.")),
    mockUi({ approve: false }));
  agent.setApprovalMode("plan");
  await agent.submit("Clean up");
  assert.equal(agent.approvalMode, "plan");
  assert.equal(results(agent.conversation)[0].action, "plan_not_approved");
  assert.equal(approvals(ui).length, 1);
  agent.quit();
});

test("switching to Plan while an approval is open prevents the pending change", async (t) => {
  const awaiting = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const ui = mockUi({ approve: () => { awaiting.resolve(); return answer.promise; } });
  let round = 0, latest;
  const { agent } = await agentWith(async (messages) => {
    latest = messages;
    return round++ === 0 ? calls(["make_directory", { path: "pending-change" }]) : final();
  }, ui);
  t.after(() => agent.quit());
  agent.setApprovalMode("ask");
  const running = agent.submit("Create the directory");
  await awaiting.promise;
  agent.setApprovalMode("plan");
  answer.resolve(true);
  await running;
  assert.equal(agent.approvalMode, "plan");
  assert.equal(existsSync(join(workspace, "pending-change")), false);
  const result = results(latest).at(-1);
  assert.equal(result.not_executed, true);
  assert.match(result.error, /plan mode is read-only/);
});

test("auto runs changes without asking even with CONFIRM_TOOLS=1; ask asks even without it", async () => {
  writeFileSync(CONFIG_PATH, `${baseConfig}CONFIRM_TOOLS=1\n`);
  let count = 0;
  const api = async () => (++count % 2 === 1 ? calls(["make_directory", { path: `dir${count}` }]) : final());
  const { agent, ui } = await agentWith(api);
  assert.equal(agent.approvalMode, "ask", "CONFIRM_TOOLS=1 starts in ask");
  agent.setApprovalMode("auto");
  await agent.submit("Make a folder");
  assert.equal(approvals(ui).length, 0);
  writeFileSync(CONFIG_PATH, baseConfig);
  agent.setApprovalMode("ask");
  await agent.submit("Make another");
  assert.equal(approvals(ui).length, 1);
  assert.match(agent.setApprovalMode("yolo"), /Unknown mode/);
  agent.quit();
});

for (const recovery of [true, false]) {
  test(`an idle mode change survives reopening the chat with recovery ${recovery ? "on" : "off"}`, async (t) => {
    const { loadSession } = await import("../src/sessions.js");
    writeFileSync(CONFIG_PATH, `${baseConfig}RECOVERY_ENABLED=${recovery ? 1 : 0}\n`);
    const { agent } = await agentWith(async () => final());
    t.after(() => agent.quit());
    agent.setApprovalMode("auto");
    await agent.submit("Summarize");
    const previous = agent.persistConversation({ unsavedOnly: true });
    assert.equal(loadSession(previous).approvalMode, "auto");
    agent.setApprovalMode("plan");
    assert.equal(loadSession(previous).approvalMode, recovery ? "plan" : "auto");
    const reopened = agent.persistConversation({ unsavedOnly: true });
    assert.equal(loadSession(reopened).approvalMode, "plan");
    assert.equal(agent.reopenSessionId, reopened);
    assert.equal(agent.persistConversation({ unsavedOnly: true }), reopened);
    agent.quit();
    const { agent: restored } = await agentWith(async () => final());
    t.after(() => restored.quit());
    await restored.submit(`/resume ${reopened}`);
    assert.equal(restored.approvalMode, "plan");
  });
}

test("changing mode during a tool check also changes the saved conversation", async (t) => {
  const { loadSession } = await import("../src/sessions.js");
  writeFileSync(CONFIG_PATH, `${baseConfig}RECOVERY_ENABLED=1\n`);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let round = 0;
  const { agent } = await agentWith(async () => {
    if (round++ === 0) return final();
    entered.resolve();
    await release.promise;
    return final();
  });
  t.after(() => agent.quit());
  agent.setApprovalMode("auto");
  await agent.submit("Summarize");
  const running = agent.submit("/tools test");
  await entered.promise;
  agent.setApprovalMode("ask");
  release.resolve();
  await running;
  const saved = agent.persistConversation({ unsavedOnly: true });
  assert.equal(loadSession(saved).approvalMode, "ask");
});

test("plan mode refuses a subagent that can make changes; a researcher may still read", async () => {
  let count = 0;
  const api = async (messages) => {
    if (JSON.stringify(messages).includes("WINGMAN SUBAGENT")) return calls(["submit_report", { status: "complete", summary: "Read." }]);
    count++;
    if (count === 1) return calls(["delegate_task", { agent: "worker", task: "change things" }], ["delegate_task", { agent: "researcher", task: "read things" }]);
    return final("ok");
  };
  const { agent } = await agentWith(api);
  agent.setApprovalMode("plan");
  await agent.submit("Look around");
  const [worker, researcher] = results(agent.conversation);
  assert.match(worker.error, /plan mode is read-only/);
  assert.equal(researcher.action, "agent_report");
  agent.quit();
});

for (const change of ["switching to Ask", "a follow-up"]) {
  test(`an old plan approval cannot switch the chat to Auto after ${change}`, async (t) => {
    const shown = Promise.withResolvers(), answer = Promise.withResolvers();
    const ui = mockUi({ approve: () => { shown.resolve(); return answer.promise; } });
    let round = 0;
    const { agent } = await agentWith(async () => round++ === 0
      ? calls(["propose_plan", { plan: "Make a folder" }]) : final(), ui);
    t.after(() => agent.quit());
    agent.setApprovalMode("plan");
    const running = agent.submit("Organize these files");
    await shown.promise;
    if (change === "a follow-up") await agent.submit("/update Only list the files for now");
    else agent.setApprovalMode("ask");
    answer.resolve(true);
    await running;
    assert.equal(agent.approvalMode, change === "a follow-up" ? "plan" : "ask");
    assert.equal(results(agent.conversation)[0].action, "plan_not_approved");
    assert.equal(ui.events.some(event => event[0] === "message" && /Plan approved/.test(event[2])), false);
  });
}

for (const mode of ["ask", "auto"]) {
  test(`rejecting an open plan still tells the model to stop after switching to ${mode}`, async (t) => {
    const shown = Promise.withResolvers(), answer = Promise.withResolvers();
    const ui = mockUi({ approve: () => { shown.resolve(); return answer.promise; } });
    let round = 0;
    const { agent } = await agentWith(async () => round++ === 0
      ? calls(["propose_plan", { plan: "Make a folder" }]) : final(), ui);
    t.after(() => agent.quit());
    agent.setApprovalMode("plan");
    const running = agent.submit("Organize these files");
    await shown.promise;
    agent.setApprovalMode(mode);
    answer.resolve(false);
    await running;
    const [reply] = results(agent.conversation);
    assert.equal(reply.action, "plan_not_approved");
    assert.match(reply.note, /Stop here and wait for their feedback/);
    assert.doesNotMatch(reply.note, /stay in plan mode/);
    assert.equal(agent.approvalMode, mode);
  });
}

test("the mode is saved with the conversation and restored by /resume; /mode reports and changes it", async () => {
  const { agent, ui } = await agentWith(async () => final("hi"));
  await agent.submit("/mode plan");
  assert.match(ui.events.filter((event) => event[0] === "message" || event[0] === "notice").map((event) => event[2]).join("\n"), /Approval mode: Plans first \(plan\)\. Wingman only reads/);
  await agent.submit("Hello");
  assert.equal(agent.sessionSnapshot().approvalMode, "plan");
  await agent.submit("/save");
  const { listSessions } = await import("../src/sessions.js");
  const saved = listSessions().find((entry) => !entry.recovery && entry.conversationId === agent.sessionSnapshot().conversationId);
  await agent.submit("/mode auto");
  await agent.submit(`/resume ${saved.id}`);
  assert.equal(agent.approvalMode, "plan");
  agent.quit();
});

test("resuming a default-mode conversation drops the other chat's mode, while /new keeps it", async (t) => {
  writeFileSync(CONFIG_PATH, baseConfig + "CONFIRM_TOOLS=1\n");
  const { listSessions, loadSession } = await import("../src/sessions.js");
  const { agent } = await agentWith(async () => final());
  t.after(() => agent.quit());
  await agent.submit("Use the default approval mode");
  await agent.submit("/save");
  const saved = listSessions().find(entry => !entry.recovery && entry.conversationId === agent.sessionSnapshot().conversationId);
  assert.equal(loadSession(saved.id).approvalMode, undefined);
  for (const mode of ["auto", "plan"]) {
    agent.setApprovalMode(mode);
    await agent.submit("/new");
    assert.equal(agent.approvalMode, mode);
    await agent.submit("/resume " + saved.id);
    assert.equal(agent.approvalMode, "ask");
    assert.equal(agent.sessionSnapshot().approvalMode, null);
  }
});

test("a superseded tool proposal cannot save a lasting Always allow rule", async (t) => {
  const { loadApprovalRules } = await import("../src/approvals.js");
  const before = loadApprovalRules().rules;
  const shown = Promise.withResolvers(), answer = Promise.withResolvers();
  const ui = mockUi({ approve: () => { shown.resolve(); return answer.promise; } });
  let round = 0;
  const { agent } = await agentWith(async () => round++ === 0
    ? calls(["make_directory", { path: "withdrawn" }]) : final(), ui);
  t.after(() => agent.quit());
  agent.setApprovalMode("ask");
  const running = agent.submit("Make a folder");
  await shown.promise;
  await agent.submit("/update Stop creating folders");
  answer.resolve("always");
  await running;
  assert.equal(existsSync(join(workspace, "withdrawn")), false);
  assert.deepEqual(loadApprovalRules().rules, before);
});

test("a mode change while Always allow waits for the rules lock cancels the save", async (t) => {
  const { APPROVALS_PATH } = await import("../src/constants.js");
  const { loadApprovalRules } = await import("../src/approvals.js");
  const lock = `${APPROVALS_PATH}.lock`;
  const before = loadApprovalRules().rules;
  const shown = Promise.withResolvers();
  const ui = mockUi({ approve: () => {
    writeFileSync(lock, "", { flag: "wx" });
    shown.resolve();
    return "always";
  } });
  let round = 0;
  const { agent } = await agentWith(async () => round++ === 0
    ? calls(["make_directory", { path: "waiting-for-lock" }]) : final(), ui);
  t.after(() => agent.quit());
  agent.setApprovalMode("ask");
  const running = agent.submit("Make a folder");
  await shown.promise;
  await new Promise(resolve => setImmediate(resolve));
  agent.setApprovalMode("plan");
  rmSync(lock);
  await running;
  assert.equal(existsSync(join(workspace, "waiting-for-lock")), false);
  assert.deepEqual(loadApprovalRules().rules, before);
});
