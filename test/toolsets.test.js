// On-demand tool groups (src/toolsets.js, src/agent/tool-groups.js): grouped
// tools stay out of requests until loaded, load_tools and direct calls load
// them, and the loaded set follows the conversation (resume, /new).
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-toolsets-"));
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
const { TOOL_DEFINITIONS, providerToolDefinitions } = await import("../src/tool-definitions.js");
const { buildRequestMessages } = await import("../src/protocol.js");
const { readBuiltInSkills } = await import("../src/extensions.js");
const { BUILT_IN_SUBAGENTS } = await import("../src/subagents/profiles.js");
const toolsets = await import("../src/toolsets.js");
const { listSessions, loadSession } = await import("../src/sessions.js");
mkdirSync(CONFIG_DIR);

function config(mode) {
  writeFileSync(CONFIG_PATH, `API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=${mode}\n`);
  process.env.TOOL_MODE = mode;
}
beforeEach(() => config("native"));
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
  ui.reset = () => { ui.viewMode = "splash"; events.push(["reset"]); };
  ui.confirmTool = async () => true;
  return ui;
}
const final = (text = "done") => finishReply({ role: "assistant", content: text }, "stop");
// One tool call in the agent's current mode.
function call(mode, name, args) {
  if (mode === "bridge") return final(`edith: ${name}(${JSON.stringify(args)})`);
  return finishReply({ role: "assistant", content: null, tool_calls: [{ id: `id-${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
}
function scripted(...replies) {
  const sent = [];
  const api = async (messages, _onText, _signal, options) => { sent.push({ messages, options }); return replies[Math.min(sent.length - 1, replies.length - 1)]; };
  return { api, sent };
}
async function agentWith(api, ui = mockUi()) {
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  return { agent, ui };
}
const toolNames = (request) => (request.options.tools ?? []).map((tool) => tool.function.name);
const promptText = (request) => JSON.stringify(request.messages);
const toolResults = (agent) => agent.conversation.filter((message) => message.role === "tool" || /^WINGMAN HOST RESULT/.test(message.content ?? ""))
  .map((message) => message.content);
// These tests use the health group (Windows admin pack) as their example.
const healthGroup = toolsets.toolGroup("health");
const healthTools = healthGroup?.tools ?? [];
const needsHealthGroup = { skip: !healthGroup && "the health group is in the Windows admin pack" };

test("every group names real tools, and core tools stay in the default set", needsHealthGroup, () => {
  const names = new Set(TOOL_DEFINITIONS.map((tool) => tool.function.name));
  for (const group of toolsets.TOOL_GROUPS) {
    assert.match(group.id, /^[a-z][a-z0-9-]*$/);
    assert.ok(group.title && group.summary, group.id);
    for (const tool of group.tools) assert.ok(names.has(tool), `${group.id}: ${tool}`);
  }
  const visible = toolsets.visibleToolDefinitions(TOOL_DEFINITIONS, []).map((tool) => tool.function.name);
  for (const core of ["read_file", "edit_file", "run_shell", "web_search", "memory_search", "update_plan", "use_skill", "save_skill",
    "delegate_task", "view_image", "read_clipboard", "notify", "session_search", "shell_session", "load_tools"]) {
    assert.ok(visible.includes(core), core);
  }
  for (const grouped of ["schedule_task", "list_scheduled_tasks", "health_check_run", "change_plan", "event_log_query", "script_run", "check_script", "batch_begin"]) {
    assert.ok(!visible.includes(grouped), grouped);
  }
  assert.deepEqual(toolsets.normalizeToolGroups(["health", "nope", "health", 3]), ["health"]);
});

test("the default static prompt is much smaller than with every tool", needsHealthGroup, () => {
  const history = [{ role: "user", content: "hi" }];
  const skills = readBuiltInSkills();
  const size = (groups) => {
    const tools = providerToolDefinitions(toolsets.visibleToolDefinitions(TOOL_DEFINITIONS, groups));
    return JSON.stringify(buildRequestMessages({ history, mode: "native", guidance: "", guidanceEnabled: false, skills, toolDefinitions: TOOL_DEFINITIONS, categories: {}, promptCaching: false, turnState: { toolGroups: groups } })).length +
      JSON.stringify(tools).length;
  };
  const lean = size([]);
  const full = size(toolsets.TOOL_GROUPS.map((group) => group.id));
  // Each on-demand group costs the default prompt one catalog line. The
  // default prompt's own size is checked, per surface and protocol, by
  // test/request-budget.test.js.
  assert.ok(full - lean > 15_000, `grouped tools add ${full - lean} chars`);
});

for (const mode of ["native", "bridge"]) {
  test(`${mode}: default requests carry the catalog, and load_tools adds the group from the next round`, needsHealthGroup, async () => {
    config(mode);
    const flow = scripted(call(mode, "load_tools", { groups: ["health"] }), final("loaded"), final("second turn"));
    const { agent } = await agentWith(flow.api);
    await agent.submit("Is my disk healthy?");
    const [first, second] = flow.sent;
    assert.match(promptText(first), /TOOL GROUPS \(load on demand\)[\s\S]*- health: Health checks and monitoring/);
    assert.doesNotMatch(promptText(first), /System health: use health_check_run/);
    if (mode === "native") {
      assert.ok(toolNames(first).includes("load_tools"));
      assert.ok(!healthTools.some((name) => toolNames(first).includes(name)));
      for (const name of healthTools) assert.ok(toolNames(second).includes(name), name);
      assert.ok(!toolNames(second).includes("change_plan"));
    } else {
      assert.doesNotMatch(promptText(first), /health_check_run \[read-only\]/);
      assert.match(promptText(second), /health_check_run \[read-only\]/);
    }
    // Loaded: the catalog drops the group and its guidance line appears.
    assert.doesNotMatch(promptText(second), /- health: Health checks/);
    assert.match(promptText(second), /- changes: Safe system changes/);
    assert.match(promptText(second), /System health: use health_check_run/);
    assert.match(toolResults(agent)[0], /tools_loaded/);
    // Later turns keep the group.
    await agent.submit("And memory?");
    assert.match(promptText(flow.sent[2]), mode === "native" ? /System health/ : /health_check_run \[read-only\]/);
    if (mode === "native") assert.ok(toolNames(flow.sent[2]).includes("health_check_run"));
    agent.quit();
  });

  test(`${mode}: calling a grouped tool directly validates it, loads its group, and runs it`, needsHealthGroup, async () => {
    config(mode);
    const flow = scripted(call(mode, "health_check_list", {}), final("listed"));
    const { agent, ui } = await agentWith(flow.api);
    await agent.submit("Which health checks exist?");
    assert.equal(flow.sent.length, 2);
    const result = toolResults(agent)[0];
    assert.doesNotMatch(result, /"error"|Unknown host tool/);
    assert.match(result, /tool_group_loaded/);
    assert.ok(ui.events.some((event) => event[0] === "activity" && /Tool groups loaded: health/.test(event[1])));
    if (mode === "native") assert.ok(toolNames(flow.sent[1]).includes("health_check_run"));
    else assert.match(promptText(flow.sent[1]), /health_check_run \[read-only\]/);
    agent.quit();
  });

  test(`${mode}: a direct call with invalid arguments is rejected against the real schema and loads nothing`, needsHealthGroup, async () => {
    config(mode);
    const flow = scripted(call(mode, "change_log", { limit: "many" }), final("fixed"));
    const { agent } = await agentWith(flow.api);
    await agent.submit("What did you change?");
    assert.equal(flow.sent.length, 2);
    assert.match(promptText(flow.sent[1]), /- changes: Safe system changes/);
    if (mode === "native") {
      assert.match(toolResults(agent)[0], /not_executed/);
      assert.ok(!toolNames(flow.sent[1]).includes("change_log"));
    } else {
      assert.match(promptText(flow.sent[1]), /PROTOCOL ERROR|protocol error|change_log arguments/i);
    }
    agent.quit();
  });
}

test("loaded groups persist through save and resume, and /new resets them", needsHealthGroup, async () => {
  const flow = scripted(call("native", "load_tools", { groups: ["changes", "eventlog"] }), final("loaded"), final("resumed"), final("fresh"));
  const { agent, ui } = await agentWith(flow.api);
  await agent.submit("Prepare to change a service");
  assert.deepEqual(agent.sessionSnapshot().toolGroups, ["eventlog", "changes"]);
  await agent.submit("/save");
  const saved = loadSession(listSessions().find((entry) => !entry.recovery && entry.title.startsWith("Prepare")).id);
  assert.deepEqual(saved.toolGroups, ["eventlog", "changes"]);

  await agent.submit("/tools");
  const status = ui.events.filter((event) => event[0] === "notice" || event[0] === "message").map((event) => event.slice(1).join(" ")).join("\n");
  assert.match(status, /changes \[loaded\]/);
  assert.match(status, /health \[on demand\]/);

  await agent.submit("/new");
  assert.deepEqual(agent.sessionSnapshot().toolGroups, []);
  await agent.submit(`/resume ${saved.id}`);
  assert.deepEqual(agent.sessionSnapshot().toolGroups, ["eventlog", "changes"]);
  await agent.submit("Continue");
  const resumed = flow.sent.at(-1);
  assert.ok(toolNames(resumed).includes("change_plan"));
  assert.ok(toolNames(resumed).includes("event_log_query"));
  assert.ok(!toolNames(resumed).includes("health_check_run"));

  await agent.submit("/new");
  await agent.submit("Something else");
  const fresh = flow.sent.at(-1);
  assert.ok(!toolNames(fresh).includes("change_plan"));
  assert.match(promptText(fresh), /- changes: Safe system changes/);
  agent.quit();
});

// #828: the clipboard tools use Electron's clipboard; without it they are absent, not broken.
test("the clipboard tools are offered only where Electron's clipboard was handed over", async () => {
  const { useClipboard } = await import("../src/clipboard.js");
  const terminal = scripted(final("done"));
  const plain = (await agentWith(terminal.api)).agent;
  await plain.submit("What is on my clipboard?");
  assert.ok(!toolNames(terminal.sent[0]).some((name) => /clipboard/.test(name)));
  plain.quit();

  const board = { text: "copied" };
  useClipboard({ readText: () => board.text, writeText: (text) => { board.text = text; } });
  try {
    const flow = scripted(call("native", "write_clipboard", { text: "pasted" }), final("done"));
    const { agent } = await agentWith(flow.api);
    await agent.submit("Put 'pasted' on my clipboard");
    assert.ok(toolNames(flow.sent[0]).includes("read_clipboard") && toolNames(flow.sent[0]).includes("write_clipboard"));
    assert.equal(board.text, "pasted");
    agent.quit();
  } finally { useClipboard(null); }
});

test("a scheduled-run style agent (headless, clipboard excluded) can load groups too", needsHealthGroup, async () => {
  const flow = scripted(call("native", "load_tools", { groups: ["health"] }), final("done"));
  const agent = createAgent(mockUi(), { executeLlmCall: flow.api, loadCustomTools: async () => [], headless: true,
    excludeTools: ["read_clipboard", "write_clipboard"] });
  await agent.start();
  await agent.submit("Daily health summary");
  assert.ok(!toolNames(flow.sent[0]).includes("read_clipboard"));
  assert.ok(toolNames(flow.sent[1]).includes("health_check_run"));
  agent.quit();
});

test("unknown saved group ids are dropped on resume", needsHealthGroup, async () => {
  const { saveSession } = await import("../src/sessions.js");
  const saved = saveSession({ messages: [{ role: "user", content: "Old work" }, { role: "assistant", content: "ok" }], toolGroups: ["health", "retired-group", "BAD id"] });
  const { agent } = await agentWith(scripted(final()).api);
  await agent.submit(`/resume ${saved.id}`);
  assert.deepEqual(agent.sessionSnapshot().toolGroups, ["health"]);
  agent.quit();
});

for (const mode of ["native", "bridge"]) test(`${mode}: a researcher subagent keeps its own read-only tools, without groups or load_tools`, async () => {
  config(mode);
  const seen = [];
  const isChild = (messages) => JSON.stringify(messages).includes("WINGMAN SUBAGENT: researcher");
  const api = async (messages, _onText, _signal, options) => {
    if (isChild(messages)) {
      seen.push({ messages, options });
      return call(mode, "submit_report", { status: "complete", summary: "Nothing to add." });
    }
    return JSON.stringify(messages).includes("agent_report") ? final("ok") : call(mode, "delegate_task", { agent: "researcher", task: "Look something up" });
  };
  const { agent } = await agentWith(api);
  await agent.submit("Look this up");
  assert.equal(seen.length, 1);
  if (mode === "native") {
    assert.deepEqual(toolNames(seen[0]).sort(), [...BUILT_IN_SUBAGENTS.find((profile) => profile.name === "researcher").tools, "submit_report"].sort());
  }
  assert.doesNotMatch(promptText(seen[0]), /TOOL GROUPS|load_tools|health_check_run|update_plan\(|- Plans:/);
  assert.match(toolResults(agent).join("\n"), /agent_report/);
  agent.quit();
});
