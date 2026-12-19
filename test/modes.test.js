// Chat approval policy and superseded work.
import { askBefore } from "./helpers/approval-rules.js";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

const { workspace } = agentFixture("modes");
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { final } = await import("./helpers/model-replies.js");
mkdirSync(CONFIG_DIR, { recursive: true });
beforeEach(() => writeFileSync(CONFIG_PATH, baseConfig));

function mockUi({ approve = true } = {}) {
  const ui = recordingUi({ also: ["beginRun", "endRun"] });
  ui.setMeta = (meta) => ui.events.push(["meta", meta]);
  ui.confirmTool = async tool => { ui.events.push(["approval", tool.name]); return typeof approve === "function" ? approve(tool) : approve; };
  return ui;
}
let id = 0;
const calls = (...specs) => finishReply({ role: "assistant", content: null, tool_calls: specs.map(([name, args = {}]) => ({ id: `c${++id}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) }, "tool_calls");
const results = (messages) => messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
const approvals = (ui) => ui.events.filter((event) => event[0] === "approval");
const toolNames = (options) => (options.tools ?? []).map((tool) => tool.function.name);
async function agentWith(api, ui = mockUi()) {
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  return { agent, ui };
}

test("routine work is automatic even with old settings and retired commands", async t => {
  writeFileSync(CONFIG_PATH, baseConfig + "CONFIRM_TOOLS=1\nCONFIRM_TOOLS_SKIP=edit_file\n");
  const sent = [];
  const { agent, ui } = await agentWith(async (messages, onText, signal, options) => {
    sent.push({ messages, options });
    return sent.length === 1 ? calls(["make_directory", { path: "automatic" }]) : final();
  });
  t.after(() => agent.quit());
  assert.equal(agent.setApprovalMode, undefined);
  for (const command of ["/mode plan", "/mode ask", "/mode auto"]) await agent.submit(command);
  assert.equal(sent.length, 0);
  assert.equal(agent.approvalMode, "auto");
  await agent.submit("Create a folder");
  assert.ok(existsSync(join(workspace, "automatic")));
  assert.equal(approvals(ui).length, 0);
  assert.ok(sent.every(({ options }) => !toolNames(options).includes("propose_plan")));
  const prompt = JSON.stringify(sent.map(item => item.messages));
  assert.doesNotMatch(prompt, /PLAN MODE|ASK MODE|propose_plan/);
  assert.match(prompt, /enforces approval rules/);
  assert.ok(ui.events.some(event => event[0] === "meta" && event[1].approvalMode === "auto"));
});

test("a saved chat cannot restore a retired approval mode", async t => {
  const { loadSession, saveSession } = await import("../src/sessions.js");
  const { agent } = await agentWith(async () => final());
  t.after(() => agent.quit());
  for (const approvalMode of ["ask", "plan"]) {
    const saved = saveSession({ messages: [{ role: "user", content: "Earlier " + approvalMode }], approvalMode });
    await agent.submit("/resume " + saved.id);
    assert.ok(JSON.stringify(agent.conversation).includes("Earlier " + approvalMode));
    assert.equal(agent.approvalMode, "auto");
    assert.equal(agent.sessionSnapshot().approvalMode, "auto");
    assert.equal(loadSession(agent.recoveryId).approvalMode, "auto", "the first recovery checkpoint uses the active policy");
    await agent.submit("/new");
    assert.equal(agent.approvalMode, "auto");
  }
});

test("retired skip lists cannot bypass an ask rule", async t => {
  writeFileSync(CONFIG_PATH, baseConfig + "CONFIRM_TOOLS_SKIP=make_directory\n");
  await askBefore("make_directory");
  let round = 0;
  const { agent, ui } = await agentWith(async () => round++ ? final()
    : calls(["make_directory", { path: "denied" }]), mockUi({ approve: false }));
  t.after(() => agent.quit());
  await agent.submit("Create a folder");
  assert.equal(approvals(ui).length, 1);
  assert.equal(existsSync(join(workspace, "denied")), false);
  assert.equal(results(agent.conversation)[0].denied, true);
});

test("a superseded tool proposal cannot save a lasting Always allow rule", async (t) => {
  const { loadApprovalRules } = await import("../src/approvals.js");
  await askBefore("make_directory");
  const before = loadApprovalRules().rules;
  const shown = Promise.withResolvers(), answer = Promise.withResolvers();
  const ui = mockUi({ approve: () => { shown.resolve(); return answer.promise; } });
  let round = 0;
  const { agent } = await agentWith(async () => round++ === 0
    ? calls(["make_directory", { path: "withdrawn" }]) : final(), ui);
  t.after(() => agent.quit());
  const running = agent.submit("Make a folder");
  await shown.promise;
  await agent.submit("/update Stop creating folders");
  answer.resolve("always");
  await running;
  assert.equal(existsSync(join(workspace, "withdrawn")), false);
  assert.deepEqual(loadApprovalRules().rules, before);
});

test("a follow-up while Always allow waits for the rules lock cancels the save", async (t) => {
  const { APPROVALS_PATH } = await import("../src/constants.js");
  const { loadApprovalRules } = await import("../src/approvals.js");
  const lock = `${APPROVALS_PATH}.lock`;
  await askBefore("make_directory");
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
  const running = agent.submit("Make a folder");
  await shown.promise;
  await new Promise(resolve => setImmediate(resolve));
  await agent.submit("/update Cancel that folder");
  rmSync(lock);
  await running;
  assert.equal(existsSync(join(workspace, "waiting-for-lock")), false);
  assert.deepEqual(loadApprovalRules().rules, before);
});
