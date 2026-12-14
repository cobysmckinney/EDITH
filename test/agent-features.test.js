import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-agent-features-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR, APPROVALS_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { decideApproval, parseRules, alwaysAllowRule, globToRegExp, loadApprovalRules } = await import("../src/approvals.js");
const { canonicalPath } = await import("../src/paths.js");
// The folder an "always allow" rule for a shell command is tied to.
const ruleFolder = canonicalPath(workspace).replace(/\\/g, "/");
// The local day a rule saved now is dated with.
const today = () => { const now = new Date(); return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`; };
mkdirSync(CONFIG_DIR);
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
function config(extra = "") { writeFileSync(CONFIG_PATH, baseConfig + extra); }
beforeEach(() => { config(); process.env.TOOL_MODE = "native"; rmSync(APPROVALS_PATH, { force: true }); });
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
  ui.confirmTool = async (tool) => { events.push(["approval", tool.name]); return true; };
  return ui;
}
function custom(name, execute, effect) {
  return { name, execute, definition: { type: "function", ...(effect ? { effect } : {}), function: { name, description: "Fixture operation", parameters: { type: "object", properties: {}, additionalProperties: true } } } };
}
function callsWith(...specs) {
  return finishReply({ role: "assistant", content: null, tool_calls: specs.map(([name, args = {}], index) => ({ id: `id-${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) }, "tool_calls");
}
function final(text = "done") { return finishReply({ role: "assistant", content: text }, "stop"); }
async function agentWith(api, tools = [], ui = mockUi(), extraDeps = {}) {
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => tools, ...extraDeps });
  await agent.start();
  return { agent, ui };
}
function scripted(...replies) {
  const sent = [];
  const api = async (messages, _onText, _signal, options) => { sent.push({ messages, options }); return replies[Math.min(sent.length - 1, replies.length - 1)]; };
  return { api, sent };
}
const toolResults = (agent) => agent.conversation.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));

test("approval rules: deny wins, allow/ask refine CONFIRM_TOOLS, and internal tools skip approval", () => {
  const { rules, warnings } = parseRules({ rules: [
    { tool: "run_shell", command: "^git status$", decision: "allow" },
    { tool: "run_shell", command: "rm -rf", decision: "deny" },
    { tool: "edit_file", path: `${workspace}/**`, decision: "allow" },
    { tool: "computer", operation: "click", decision: "ask" },
    { tool: "x", decision: "maybe" },
  ] });
  assert.equal(rules.length, 4);
  assert.match(warnings[0], /rule 5 ignored/);
  const decide = (tool, options = {}) => decideApproval(tool, { readOnly: false, confirmTools: true, rules, ...options }).decision;
  assert.equal(decide({ name: "run_shell", args: { command: "git status" } }), "allow");
  assert.equal(decide({ name: "run_shell", args: { command: "rm -rf /tmp/x" } }, { confirmTools: false }), "deny");
  assert.equal(decide({ name: "run_shell", args: { command: "ls" } }), "ask");
  assert.equal(decide({ name: "edit_file", args: { path: "notes/a.md" } }), "allow");
  assert.equal(decide({ name: "edit_file", args: { path: "/etc/hosts" } }), "ask");
  assert.equal(decide({ name: "computer", args: { operation: "click" } }, { confirmTools: false }), "ask");
  assert.equal(decide({ name: "memory_save", args: {} }, { approval: "never" }), "allow");
  assert.equal(decide({ name: "save_skill", args: {} }, { confirmTools: false }), "ask");
  assert.ok(globToRegExp("/a/**/b.md").test("/a/x/y/b.md"));
  assert.ok(!globToRegExp("/a/*.md").test("/a/x/b.md"));
  assert.deepEqual(alwaysAllowRule({ name: "run_shell", args: { command: "npm test" } }),
    { tool: "run_shell", command: "^npm test$", cwd: ruleFolder, scripts: {}, decision: "allow" });
});

test("a deny rule blocks a tool even in autonomous mode, and 'always' saves a narrow allow rule", async () => {
  let ran = 0;
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "wipe", decision: "deny" }] }));
  const blocked = scripted(callsWith(["wipe"]), final());
  const { agent } = await agentWith(blocked.api, [custom("wipe", () => { ran++; return { ok: true }; })]);
  await agent.submit("clean up");
  assert.equal(ran, 0);
  assert.match(toolResults(agent)[0].error, /approval rule/);
  agent.quit();

  rmSync(APPROVALS_PATH);
  config("CONFIRM_TOOLS=1\n");
  const ui = mockUi();
  ui.confirmTool = async (tool, context) => { ui.events.push(["approval", tool.name, context.allowAlways]); return "always"; };
  const flow = scripted(callsWith(["run_shell", { command: "echo edith-approval" }]), final());
  const { agent: second } = await agentWith(flow.api, [], ui);
  await second.submit("say hi");
  assert.deepEqual(ui.events.find((event) => event[0] === "approval"), ["approval", "run_shell", true]);
  assert.equal(toolResults(second)[0].exit_code, 0);
  const saved = JSON.parse(readFileSync(APPROVALS_PATH, "utf8"));
  assert.deepEqual(saved.rules, [{ tool: "run_shell", command: "^echo edith-approval$", cwd: ruleFolder, scripts: {}, decision: "allow",
    note: `From an approval, ${today()}` }]);
  assert.equal(loadApprovalRules().rules.length, 1);
  second.quit();
});

test("a tool with several operations can say which of them never ask", async () => {
  config("CONFIRM_TOOLS=1\n");
  const ran = [];
  const shelf = custom("shelf", (args) => { ran.push(args.operation); return { ok: true }; });
  // Putting something on the shelf is the tool's own note; a faulty rule asks.
  shelf.definition.approval = (args) => { if (args.operation === "broken") throw new Error("no rule"); return args.operation === "add" ? "never" : undefined; };
  const flow = scripted(callsWith(["shelf", { operation: "add" }]), callsWith(["shelf", { operation: "clear" }]), callsWith(["shelf", { operation: "broken" }]), final());
  const { agent, ui } = await agentWith(flow.api, [shelf]);
  await agent.submit("tidy the shelf");
  assert.deepEqual(ran, ["add", "clear", "broken"]);
  assert.equal(ui.events.filter((event) => event[0] === "approval").length, 2, "add ran unasked; the other two asked");
  agent.quit();
});

test("update_plan shows a checklist, repeats it in turn context, and persists with saved sessions", async () => {
  const ui = mockUi();
  const plans = [];
  ui.setPlan = (plan) => plans.push(plan);
  const flow = scripted(
    callsWith(["update_plan", { items: [{ text: "Find flights", status: "in_progress" }, { text: "Book hotel", status: "pending" }] }]),
    final("Working on it."),
  );
  const { agent } = await agentWith(flow.api, [], ui);
  await agent.submit("Plan my trip");
  assert.deepEqual(plans.at(-1), [{ text: "Find flights", status: "in_progress" }, { text: "Book hotel", status: "pending" }]);
  assert.match(JSON.stringify(flow.sent[1].messages.at(-1)), /PLAN \(keep it current with update_plan\)[\s\S]*\[~\] Find flights/);
  assert.equal(toolResults(agent)[0].progress, "0/2 done");
  await agent.submit("/save");
  const { listSessions, loadSession } = await import("../src/sessions.js");
  const saved = loadSession(listSessions().find((entry) => !entry.recovery).id);
  assert.equal(saved.plan[0].text, "Find flights");
  await agent.submit("/new");
  assert.deepEqual(plans.at(-1), []);
  await agent.submit(`/resume ${saved.id}`);
  assert.equal(plans.at(-1)[1].text, "Book hotel");
  agent.quit();
});

// #792: the instructions go once into the conversation, after the use_skill
// result; the turn context only names the workflow.
test("use_skill brings a personal workflow into the conversation once, until the task changes", async () => {
  const { SKILLS_DIR } = await import("../src/constants.js");
  mkdirSync(SKILLS_DIR, { recursive: true });
  writeFileSync(join(SKILLS_DIR, "expense-report.md"), "# Expense report\n\nFile receipts monthly.\n\nSECRET-STEP: attach the PDF receipts.");
  const flow = scripted(callsWith(["use_skill", { name: "expense-report" }]), final("Loaded."), final("Next."), final("Other."));
  const { agent } = await agentWith(flow.api);
  await agent.submit("Help with my receipts");
  const steps = (messages) => JSON.stringify(messages).split("SECRET-STEP").length - 1;
  assert.equal(steps(flow.sent[0].messages), 0);
  const result = flow.sent[1].messages.find((message) => message.role === "tool");
  assert.match(result.content, /"action":"skill_loaded"[\s\S]*WORKFLOW expense-report[\s\S]*SECRET-STEP/);
  assert.equal(steps(flow.sent[1].messages), 1);
  assert.match(JSON.stringify(flow.sent[1].messages.at(-1)), /ACTIVE WORKFLOWS: expense-report\./);
  await agent.submit(`/continue ${agent.sessionSnapshot().taskEvidence.taskId} continue`);
  assert.equal(steps(flow.sent[2].messages), 1);
  assert.match(JSON.stringify(flow.sent[2].messages.at(-1)), /ACTIVE WORKFLOWS: expense-report\./);
  await agent.submit("What's the weather like?");
  assert.equal(steps(flow.sent[3].messages), 0);
  assert.doesNotMatch(JSON.stringify(flow.sent[3].messages.at(-1)), /ACTIVE WORKFLOWS/);
  assert.equal(toolResults(agent)[0].action, "skill_loaded");
  agent.quit();
});

test("plan and loaded method input/receipt remain bound to their task across new task and resume", async () => {
  const { SKILLS_DIR } = await import("../src/constants.js");
  mkdirSync(SKILLS_DIR, { recursive: true });
  writeFileSync(join(SKILLS_DIR, "task-method.md"), "# Task method\n\nPrivate fixture workflow.");
  const flow = scripted(
    callsWith(["update_plan", { items: [{ text: "Old task step", status: "in_progress" }] }]),
    callsWith(["use_skill", { name: "task-method" }]), final("Old task ready"), final("New task"), final("Resumed"),
  );
  const { agent } = await agentWith(flow.api);
  await agent.submit("Old objective");
  const oldId = agent.sessionSnapshot().taskEvidence.taskId;
  const bound = agent.sessionSnapshot().taskWorkspace;
  assert.equal(bound.taskId, oldId);
  assert.equal(bound.plan[0].text, "Old task step");
  assert.deepEqual(bound.methods, [{ name: "task-method", input: { name: "task-method" }, receipt: "skill_loaded" }]);
  await agent.submit("/save");
  const { listSessions, loadSession } = await import("../src/sessions.js");
  const saved = loadSession(listSessions().find(entry => !entry.recovery).id);
  assert.deepEqual(saved.taskWorkspace, bound);
  await agent.submit("Unrelated new objective");
  assert.notEqual(agent.sessionSnapshot().taskEvidence.taskId, oldId);
  assert.deepEqual(agent.sessionSnapshot().taskWorkspace.plan, []);
  assert.deepEqual(agent.sessionSnapshot().taskWorkspace.methods, []);
  assert.doesNotMatch(JSON.stringify(flow.sent[3].messages.at(-1)), /Old task step|Private fixture workflow/);
  await agent.submit(`/resume ${saved.id}`);
  assert.deepEqual(agent.sessionSnapshot().taskWorkspace, bound);
  await agent.submit(`/continue ${oldId} complete old objective`);
  assert.match(JSON.stringify(flow.sent[4].messages.at(-1)), /Old task step/);
  agent.quit();
});

test("bridge task plan and loaded method receipt do not leak to a new objective", async () => {
  process.env.TOOL_MODE = 'bridge'; config('TOOL_MODE=bridge\n');
  const { SKILLS_DIR } = await import('../src/constants.js');
  mkdirSync(SKILLS_DIR, { recursive: true });
  writeFileSync(join(SKILLS_DIR, 'bridge-method.md'), '# Bridge method\n\nBOUND-WORKFLOW');
  const flow = scripted(final('edith: update_plan({"items":[{"text":"Old bridge step","status":"pending"}]})'),
    final('edith: use_skill({"name":"bridge-method"})'), final('ready'), final('new task'));
  const { agent } = await agentWith(flow.api);
  await agent.submit('Old task');
  const prior = agent.sessionSnapshot().taskWorkspace;
  assert.equal(prior.plan[0].text, 'Old bridge step');
  assert.equal(prior.methods[0].receipt, 'skill_loaded');
  await agent.submit('New task');
  assert.deepEqual(agent.sessionSnapshot().taskWorkspace.methods, []);
  assert.deepEqual(agent.sessionSnapshot().taskWorkspace.plan, []);
  agent.quit();
});

test("view_image attaches a local PNG to the next request only", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
  writeFileSync(join(workspace, "chart.png"), Buffer.concat([png, Buffer.alloc(16)]));
  const flow = scripted(callsWith(["view_image", { path: "chart.png" }]), final("It is a chart."), final("ok"));
  const { agent } = await agentWith(flow.api);
  await agent.submit("What is in chart.png?");
  const image = flow.sent[1].messages.at(-1);
  assert.equal(image.content[1].type, "image_url");
  assert.match(image.content[1].image_url.url, /^data:image\/png;base64,/);
  await agent.submit("thanks");
  assert.doesNotMatch(JSON.stringify(flow.sent[2].messages), /image_url/);
  assert.equal(toolResults(agent)[0].action, "image_queued");
  agent.quit();
});

test("an image sent with a reply that had to be corrected is sent again with the correction round", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
  writeFileSync(join(workspace, "chart2.png"), Buffer.concat([png, Buffer.alloc(16)]));
  const malformed = finishReply({ role: "assistant", content: null,
    tool_calls: [{ id: "cut-off", type: "function", function: { name: "view_image", arguments: '{"path": ' } }] }, "tool_calls");
  const flow = scripted(callsWith(["view_image", { path: "chart2.png" }]), malformed, final("It is a chart."), final("ok"));
  const { agent } = await agentWith(flow.api);
  await agent.submit("What is in chart2.png?");
  const images = (request) => (JSON.stringify(request.messages).match(/"image_url":/g) ?? []).length;
  assert.equal(images(flow.sent[1]), 1, "the image goes with the first request after it was queued");
  assert.equal(images(flow.sent[2]), 1, "and again with the round that repeats that request");
  await agent.submit("thanks");
  assert.equal(images(flow.sent[3]), 0, "once answered, it is not sent again");
  agent.quit();
});

test("memory index is part of the stable context", async () => {
  const { saveMemory } = await import("../src/memory.js");
  saveMemory({ name: "home-city", description: "Lives in Portland", type: "user", content: "Portland, Oregon." });
  const flow = scripted(final("Hi"));
  const { agent } = await agentWith(flow.api);
  await agent.submit("hello");
  assert.match(flow.sent[0].messages[0].content, /MEMORY\nSaved memories[\s\S]*- home-city \(user\): Lives in Portland/);
  agent.quit();
});

test("bridge mode runs a sequence of state-changing operations in one round and stops at the first failure", async () => {
  process.env.TOOL_MODE = "bridge";
  const ran = [];
  const step = (name, fail = false) => custom(name, () => { ran.push(name); return fail ? { error: `${name} failed` } : { ok: true }; }, "mutating");
  const flow = scripted(final("edith: fill_name({})\nedith: fill_email({})\nedith: submit_form({})"), final("Stopped at the email field."));
  const { agent } = await agentWith(flow.api, [step("fill_name"), step("fill_email", true), step("submit_form")]);
  await agent.submit("fill the form");
  assert.deepEqual(ran, ["fill_name", "fill_email"]);
  assert.equal(flow.sent.length, 2);
  const results = agent.conversation.filter((message) => message.content?.startsWith("WINGMAN HOST RESULT")).map((message) => message.content);
  assert.equal(results.length, 3);
  assert.match(results[2], /Not executed: an earlier operation in this reply \(fill_email\) failed/);
  agent.quit();
});

test("usage is normalized across providers, priced, and kept in a daily ledger", async () => {
  const { normalizeUsage, estimateCost, createUsageTracker, usageReport, formatUsage, flushLedger } = await import("../src/usage.js");
  const { USAGE_PATH } = await import("../src/constants.js");
  assert.deepEqual(normalizeUsage({ prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 800 } }),
    { input: 1000, output: 200, cached: 800, reasoning: 0 });
  assert.deepEqual(normalizeUsage({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 4 }), { input: 10, output: 5, cached: 4, reasoning: 0 });
  assert.equal(normalizeUsage({ total_tokens: 9 }), null);
  assert.equal(estimateCost({ input: 1_000_000, cached: 500_000, output: 100_000 }, { input: 2, cachedInput: 0.5, output: 10 }), 1 + 0.25 + 1);
  assert.equal(estimateCost({ input: 1, cached: 0, output: 1 }, {}), null);
  // Replies earlier tests recorded are written first, so they go with the file.
  flushLedger();
  rmSync(USAGE_PATH, { force: true });
  const tracker = createUsageTracker();
  tracker.record({ prompt_tokens: 3000, completion_tokens: 1000 }, { prices: { input: 1, output: 2 }, requestChars: 12_000 });
  assert.equal(tracker.session.input, 3000);
  assert.equal(tracker.charsPerToken, 4);
  assert.equal(usageReport("7d").totals.output, 1000);
  assert.equal(formatUsage(tracker.session), "4.0k tokens · $0.0050");
});

test("the agent records reply usage, reports it to the UI and only asks for streamed usage when enabled", async () => {
  const { buildCompletionRequest } = await import("../src/api.js");
  assert.equal(buildCompletionRequest([], "bridge", { tuning: {} }).stream_options, undefined);
  assert.deepEqual(buildCompletionRequest([], "bridge", { tuning: { streamUsage: true } }).stream_options, { include_usage: true });
  const ui = mockUi();
  const reports = [];
  ui.setUsage = (usage) => reports.push(usage);
  const reply = { ...final("hi"), usage: { prompt_tokens: 500, completion_tokens: 20 } };
  const { agent } = await agentWith(async () => reply, [], ui);
  await agent.submit("hello");
  assert.equal(reports.at(-1).turn.input, 500);
  assert.match(reports.at(-1).text, /520 tokens/);
  await agent.submit("/usage");
  assert.ok(ui.events.some((event) => event[0] === "message" && event[1] === "USAGE" && /Conversation\s+520 tokens/.test(event[2])));
  agent.quit();
});

test("model compaction summarizes dropped turns, keeps the factual record, and falls back when summarizing fails", async () => {
  const { compactHistory, renderTranscript } = await import("../src/context.js");
  const history = [
    { role: "user", content: "Find the cheapest flight to Denver", sent_at: "2026-09-20T10:00:00Z" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "web_search", arguments: "{\"query\":\"flights denver\"}" } }] },
    { role: "tool", tool_call_id: "c1", content: JSON.stringify({ results: "x".repeat(20_000) }) },
    { role: "assistant", content: "United at $212 on Oct 3 is cheapest." },
    { role: "user", content: "Book it" },
  ];
  const build = (items) => items.map((message) => ({ role: message.role, content: String(message.content ?? "") }));
  const budget = 5_000;
  let transcript = "";
  const modeled = await compactHistory(history, build, null, budget, 1, async (dropped) => { transcript = renderTranscript(dropped); return "Goals: fly to Denver. Findings: United $212 Oct 3."; });
  assert.equal(modeled.mode, "model");
  assert.match(transcript, /USER \(2026-09-20T10:00:00Z\): Find the cheapest flight/);
  assert.match(transcript, /requested web_search/);
  assert.match(modeled.history[0].content, /^WINGMAN CONVERSATION SUMMARY[\s\S]*United \$212 Oct 3[\s\S]*Recorded facts[\s\S]*web_search flights denver/);
  assert.equal(modeled.history.at(-1).content, "Book it");
  const fallback = await compactHistory(history, build, null, budget, 1, async () => { throw new Error("provider down"); });
  assert.equal(fallback.mode, "deterministic");
  assert.equal(fallback.summaryError.message, "provider down");
});

test("the summary prompt is sized to the request budget and keeps its instructions", async () => {
  const { summaryPrompt, SUMMARY_INSTRUCTIONS } = await import("../src/context.js");
  const dropped = Array.from({ length: 40 }, (_, index) => ({ role: "user", content: `request ${index} `.repeat(500) }));
  const prompt = summaryPrompt(dropped, 32_000);
  assert.ok(prompt.startsWith(SUMMARY_INSTRUCTIONS));
  assert.ok(prompt.length <= 32_000 - 8_000, `prompt is ${prompt.length} characters`);
  assert.ok(summaryPrompt(dropped, 1_000).length < 6_000, "a tiny budget still sends a small bounded transcript");
});

test("the agent asks the model for a summary when the request budget is exceeded", async () => {
  // Full earlier results, so this exercises compaction, not OLD_RESULT_CHARS.
  config("MAX_CONTEXT_CHARS=200000\nKEEP_RECENT_MESSAGES=1\nOLD_RESULT_CHARS=0\n");
  const prompts = [];
  let count = 0;
  const { agent, ui } = await agentWith(async (messages) => {
    count++;
    prompts.push(messages);
    // Four results just under what a request carries of one (#793).
    if (count === 1) return callsWith(...Array.from({ length: 4 }, (_, part) => ["large_read", { part }]));
    if (count === 2) return final("Found the config in etc/app.conf");
    if (count === 3) return final("Goals: audit config. Findings: config lives in etc/app.conf.");
    return final("done");
  }, [custom("large_read", ({ part }) => ({ content: `${part} ${"x".repeat(10_000)}` }), "read-only")]);
  await agent.submit("Audit the app config");
  config("MAX_CONTEXT_CHARS=50000\nKEEP_RECENT_MESSAGES=1\nOLD_RESULT_CHARS=0\n");
  await agent.submit("Continue with the next check");
  assert.equal(count, 4);
  assert.match(prompts[2][0].content, /^You are compacting the earlier part/);
  assert.match(agent.conversation[0].content, /config lives in etc\/app\.conf/);
  assert.ok(ui.events.some((event) => String(event[1]).startsWith("Context compacted (model summary)")));
  agent.quit();
});

test("a large tool result is saved in the conversation's folder and the request carries a preview (#793)", async () => {
  const { TOOL_RESULTS_DIR, SENT_RESULT_CHARS } = await import("../src/constants.js");
  const page = `# Report\n\n${Array.from({ length: 60 }, (_, index) => `## Part ${index}\n${`Finding ${index}. `.repeat(50)}`).join("\n\n")}`;
  const prompts = [];
  let count = 0;
  const { agent } = await agentWith(async (messages) => {
    prompts.push(messages);
    count++;
    if (count === 1) return callsWith(["long_report", {}]);
    return final("done");
  }, [custom("long_report", () => ({ content: page }), "read-only")]);
  await agent.submit("Read the report");
  const result = prompts[1].find((message) => message.role === "tool");
  assert.ok(result.content.length <= SENT_RESULT_CHARS, `${result.content.length} characters sent`);
  const sent = JSON.parse(result.content);
  assert.equal(join(sent.full_output_path, ".."), join(TOOL_RESULTS_DIR, agent.conversationId));
  assert.equal(readFileSync(sent.full_output_path, "utf8"), page);
  assert.equal(agent.conversation.find((message) => message.role === "tool").content, result.content, "history holds what was sent");
  agent.quit();
});

// #990: results over MAX_TOOL_RESULT_CHARS were bounded before the store saw
// them, so a custom payload became "outcome unknown" and a long content
// field was saved cut to a fraction while the model was told it was whole.
test("a result over 60,000 characters outside the known fields is saved whole, and the reply's next call still runs (#990)", async () => {
  const { SENT_RESULT_CHARS } = await import("../src/constants.js");
  const text = Array.from({ length: 3_700 }, (_, line) => `line ${line} ${"y".repeat(40)}`).join("\n");
  assert.ok(text.length > 180_000);
  const prompts = [];
  let count = 0;
  let followed = false;
  const { agent } = await agentWith(async (messages) => {
    prompts.push(messages);
    count++;
    if (count === 1) return callsWith(["export_text", {}], ["export_page", {}], ["after_export", {}]);
    return final("done");
  }, [custom("export_text", () => text), custom("export_page", () => ({ page: { title: "Report", body: text } })),
    custom("after_export", () => { followed = true; return { ok: true }; })]);
  await agent.submit("Export the report");
  assert.equal(followed, true, "a large reply is not a failure that stops the rest of the reply");
  const results = prompts[1].filter((message) => message.role === "tool");
  for (const message of results.slice(0, 2)) {
    assert.ok(message.content.length <= SENT_RESULT_CHARS, `${message.content.length} characters sent`);
    const sent = JSON.parse(message.content);
    assert.equal(sent.error, undefined, message.content.slice(0, 200));
    assert.equal(readFileSync(sent.full_output_path, "utf8"), text, "the file holds the whole text");
  }
  assert.equal(JSON.parse(results[0].content).result.startsWith("line 0 "), true);
  assert.equal(JSON.parse(results[1].content).page.title, "Report");
  assert.deepEqual(JSON.parse(results[2].content), { ok: true });
  agent.quit();
});

test("a content field over 60,000 characters is saved whole, not as the bounded copy (#990)", async () => {
  const text = Array.from({ length: 3_700 }, (_, line) => `row ${line} ${"z".repeat(40)}`).join("\n");
  const prompts = [];
  let count = 0;
  const { agent } = await agentWith(async (messages) => {
    prompts.push(messages);
    count++;
    if (count === 1) return callsWith(["long_content", {}]);
    return final("done");
  }, [custom("long_content", () => ({ content: text }), "read-only")]);
  await agent.submit("Read it");
  const sent = JSON.parse(prompts[1].find((message) => message.role === "tool").content);
  assert.equal(sent.full_output_chars, text.length);
  assert.equal(readFileSync(sent.full_output_path, "utf8"), text);
  assert.equal(sent.truncated, undefined, "the bounded copy's marks are not what was sent");
  agent.quit();
});

test("Wingman's own output bound is sent to API endpoints only, never to a local sign-in runtime", async () => {
  const { cappedTuning, acceptsMaxTokens } = await import("../src/agent/output-cap.js");
  const read = () => ({ active: "a", balance: { enabled: false }, providers: [
    { id: "a", kind: "api", name: "A", apiUrl: "https://a.invalid/v1", apiKey: "a-key", toolMode: "bridge", models: ["m1"], catalog: [] },
    { id: "c", kind: "codex", name: "Codex", apiUrl: "", apiKey: "", toolMode: "bridge", models: ["gpt"], catalog: [] },
  ] });
  const api = { env: { MODEL_RUNTIME: "api", MODEL: "m1" }, read };
  assert.equal(cappedTuning({ maxTokens: null }, 1500, null, api).maxTokens, 1500);
  assert.equal(cappedTuning({ maxTokens: 800 }, 1500, null, api).maxTokens, 800, "the user's lower MAX_TOKENS stays");
  assert.equal(cappedTuning({ maxTokens: 4000 }, 1500, null, api).maxTokens, 1500);
  const tunables = { maxTokens: null, temperature: null };
  for (const runtime of ["codex", "claude"]) {
    assert.equal(cappedTuning(tunables, 1500, null, { env: { MODEL_RUNTIME: runtime }, read }), tunables, `${runtime}: sent unchanged`);
  }
  assert.equal(cappedTuning(tunables, 1500, { providerId: "c", model: "gpt" }, api), tunables, "a chat on its own Codex provider");
  assert.equal(acceptsMaxTokens({ providerId: "a", model: "m1" }, { env: { MODEL_RUNTIME: "codex" }, read }), true, "a chat on its own API provider");
  assert.equal(acceptsMaxTokens(null, { env: { MODEL_RUNTIME: "claude" }, read: () => { throw new Error("unreadable"); } }), false);
});

// A stand-in for the Codex app-server process (no Codex is installed or
// signed in): it answers every turn at once and records the prompts.
async function answeringCodex(answer) {
  const { EventEmitter } = await import("node:events");
  const { PassThrough, Writable } = await import("node:stream");
  const prompts = [];
  return { prompts, resolveCommand: () => ({ file: "codex-fixture", args: ["app-server"] }), spawnProcess() {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
    child.kill = () => { child.exitCode = 0; child.emit("exit", 0); };
    const send = (message) => child.stdout.write(JSON.stringify(message) + "\n");
    let threads = 0;
    child.stdin = new Writable({ write(chunk, _encoding, callback) {
      const message = JSON.parse(String(chunk));
      queueMicrotask(() => {
        if (message.id == null) return;
        if (message.method === "account/read") return send({ id: message.id, result: { account: { type: "chatgpt" } } });
        if (message.method === "config/read") return send({ id: message.id, result: { config: {} } });
        if (message.method === "thread/start") return send({ id: message.id, result: { thread: { id: `thread-${++threads}` } } });
        send({ id: message.id, result: message.method === "turn/start" ? { turn: { id: `turn-${threads}` } } : {} });
        if (message.method !== "turn/start") return;
        const { threadId, input } = message.params;
        prompts.push(input[0].text);
        send({ method: "item/agentMessage/delta", params: { threadId, delta: answer(input[0].text) } });
        send({ method: "turn/completed", params: { threadId, turn: { status: "completed" } } });
      });
      callback();
    } });
    return child;
  } };
}

test("on a Codex sign-in, compaction gets its model summary instead of failing on a max-token override", async () => {
  const { createRuntimeSessions } = await import("../src/model-runtimes/index.js");
  const codex = await answeringCodex((prompt) => (prompt.includes("You are compacting the earlier part")
    ? "Goals: keep the log. Findings: SUMMARY-FROM-CODEX." : "Noted."));
  const runtime = "MODEL_RUNTIME=codex\nMODEL=fixture\nTOOL_MODE=bridge\nKEEP_RECENT_MESSAGES=1\nOLD_RESULT_CHARS=0\n";
  process.env.MODEL_RUNTIME = "codex"; process.env.TOOL_MODE = "bridge";
  writeFileSync(CONFIG_PATH, `${runtime}MAX_CONTEXT_CHARS=200000\n`);
  const ui = mockUi();
  // The real model client: requests go through executeLlmCall to the runtime.
  const agent = createAgent(ui, { runtimeSessions: createRuntimeSessions({ codex }), loadCustomTools: async () => [] });
  try {
    await agent.start();
    await agent.submit(`Keep this log in mind:\n${"a line of the log\n".repeat(2_500)}`);
    writeFileSync(CONFIG_PATH, `${runtime}MAX_CONTEXT_CHARS=50000\n`);
    await agent.submit("Continue with the next check");
    const activity = ui.events.filter((event) => event[0] === "activity").map((event) => String(event[1]));
    assert.deepEqual(activity.filter((text) => /Model summary failed/.test(text)), []);
    assert.ok(activity.some((text) => text.startsWith("Context compacted (model summary)")), activity.join("\n"));
    assert.equal(codex.prompts.filter((text) => text.includes("You are compacting the earlier part")).length, 1);
    assert.match(agent.conversation[0].content, /SUMMARY-FROM-CODEX/);
  } finally {
    agent.quit();
    delete process.env.MODEL_RUNTIME;
  }
});

test("attachments are copied privately, text is inlined, and images go with the current request only", async () => {
  const { storeAttachmentFromPath, storeAttachmentFromBytes } = await import("../src/attachments.js");
  writeFileSync(join(workspace, "rows.csv"), "name,amount\nAda,12\n");
  const png = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d4948445200000002000000020806000000", "hex"), Buffer.alloc(16)]);
  const csv = storeAttachmentFromPath("rows.csv");
  const image = storeAttachmentFromBytes("screen shot.png", png);
  assert.equal(csv.kind, "text");
  assert.equal(image.kind, "image");
  assert.ok(csv.path.startsWith(join(home, ".edith", "attachments")));
  assert.equal(image.name, "screen shot.png");

  const flow = scripted(final("Two rows."), final("ok"));
  const { agent } = await agentWith(flow.api);
  await agent.submit("", { attachments: [csv, image] });
  const current = flow.sent[0].messages.find((message) => message.role === "user");
  assert.ok(Array.isArray(current.content));
  assert.match(current.content.map((part) => part.text ?? "").join(""), /Please look at the attached files\.[\s\S]*ATTACHED FILES[\s\S]*Contents of rows\.csv:\n```\nname,amount\nAda,12/);
  assert.equal(current.content.filter((part) => part.type === "image_url").length, 1);
  assert.deepEqual(agent.conversation[0].attachments.map((item) => item.kind), ["text", "image"]);
  await agent.submit("and now?");
  assert.doesNotMatch(JSON.stringify(flow.sent[1].messages), /image_url/);
  await agent.submit("/save");
  const { listSessions, loadSession } = await import("../src/sessions.js");
  const saved = loadSession(listSessions().find((entry) => !entry.recovery && entry.title.startsWith("Please look")).id);
  assert.equal(saved.messages[0].attachments[1].name, "screen shot.png");
  agent.quit();
});

test("/attach stages a file for the next message in the terminal", async () => {
  writeFileSync(join(workspace, "notes.txt"), "remember the milk");
  const flow = scripted(final("Noted."));
  const { agent, ui } = await agentWith(flow.api);
  await agent.submit("/attach notes.txt");
  assert.ok(ui.events.some((event) => /notes\.txt will be attached/.test(String(event[2] ?? event[1]))));
  await agent.submit("What does it say?");
  assert.match(flow.sent[0].messages.find((message) => message.role === "user").content, /Contents of notes\.txt:\n```\nremember the milk/);
  await agent.submit("/attach");
  assert.ok(ui.events.some((event) => /Usage: \/attach <path>/.test(String(event[2] ?? ""))));
  agent.quit();
});

test("delegate_task runs a researcher subagent in its own context and returns only its checked report", async () => {
  writeFileSync(join(workspace, "source.md"), "The launch date is March 4.");
  const seen = [];
  const isChild = (messages) => JSON.stringify(messages).includes("WINGMAN SUBAGENT: researcher");
  const api = async (messages, _onText, _signal, options) => {
    seen.push({ messages, options });
    if (isChild(messages)) {
      const childRound = seen.filter((entry) => isChild(entry.messages)).length;
      if (childRound === 1) return callsWith(["read_file", { filename: "source.md" }]);
      return callsWith(["submit_report", { status: "complete", summary: "Launch is March 4.", findings: [{ key: "launch date", value: "March 4", refs: ["source.md"] }] }]);
    }
    if (messages.some((message) => message.role === "tool")) return final("The launch is on March 4.");
    return callsWith(["delegate_task", { task: "Find the launch date in source.md" }]);
  };
  const { agent } = await agentWith(api);
  await agent.submit("When is the launch?");
  const childCalls = seen.filter((entry) => isChild(entry.messages));
  assert.equal(childCalls.length, 2);
  assert.deepEqual(childCalls[0].options.tools.map((tool) => tool.function.name).sort(),
    ["extract_document", "file_info", "find_files", "list_files", "memory_search", "read_document_excerpt", "read_file",
      "search_files", "session_search", "submit_report", "web_fetch", "web_search"]);
  const report = toolResults(agent)[0];
  assert.equal(report.action, "agent_report");
  assert.equal(report.agent, "researcher");
  assert.equal(report.status, "complete");
  assert.deepEqual(report.findings, [{ key: "launch date", value: "March 4", refs: ["source.md"] }]);
  assert.deepEqual(report.changes, []);
  assert.equal(report.tool_calls, 1);
  assert.equal(report.rounds, 2);
  // The source text stayed in the subagent's context.
  assert.doesNotMatch(JSON.stringify(agent.conversation), /The launch date is March 4\./);
  agent.quit();
});

test("a subagent cannot call tools outside its toolset", async () => {
  const isChild = (messages) => JSON.stringify(messages).includes("WINGMAN SUBAGENT: researcher");
  let childReplies = 0;
  const api = async (messages) => {
    if (isChild(messages)) {
      childReplies++;
      return childReplies === 1 ? callsWith(["run_shell", { command: "echo hi" }]) : callsWith(["submit_report", { status: "blocked", summary: "Could not run commands." }]);
    }
    if (messages.some((message) => message.role === "tool")) return final("ok");
    return callsWith(["delegate_task", { agent: "researcher", task: "try a command" }]);
  };
  const { agent, ui } = await agentWith(api);
  await agent.submit("Run something");
  const report = toolResults(agent)[0];
  assert.equal(report.status, "blocked");
  assert.equal(report.tool_calls, 0);
  assert.ok(!ui.events.some((event) => event[0] === "approval"), "nothing was offered for approval");
  agent.quit();
});

test("schedules parse cron, intervals and one-shot times and compute the next local run", async () => {
  const { parseSchedule, nextRunAfter } = await import("../src/schedule.js");
  const base = new Date(2026, 8, 25, 7, 30).getTime(); // Friday 07:30 local
  const at = (ms) => { const date = new Date(ms); return [date.getDay(), date.getHours(), date.getMinutes()]; };
  assert.deepEqual(at(nextRunAfter("0 8 * * 1-5", base)), [5, 8, 0]);
  assert.deepEqual(at(nextRunAfter("0 8 * * 1-5", new Date(2026, 8, 25, 8, 0).getTime())), [1, 8, 0]);
  assert.deepEqual(at(nextRunAfter("*/15 * * * *", base)), [5, 7, 45]);
  assert.deepEqual(at(nextRunAfter("0 9 * * sun", base)), [0, 9, 0]);
  assert.equal(nextRunAfter("every 2h", base), base + 2 * 3_600_000);
  assert.equal(nextRunAfter("at 2026-09-26 09:00", base), new Date(2026, 8, 26, 9, 0).getTime());
  assert.equal(nextRunAfter("at 2026-09-26 09:00", base, base), null);
  assert.equal(nextRunAfter("at 2026-01-01 09:00", base), null);
  assert.throws(() => parseSchedule("every 1m"), /at least 5 minutes/);
  assert.throws(() => parseSchedule("0 25 * * *"), /out of range/);
  assert.throws(() => parseSchedule("tomorrow morning"), /cron expression/);
});

test("schedule tools create, list and cancel jobs in ~/.edith/schedule.json", async () => {
  const { scheduleTaskTool, listScheduledTasksTool, cancelScheduledTaskTool } = await import("../src/schedule.js");
  const created = scheduleTaskTool({ name: "Inbox summary", schedule: "0 8 * * 1-5", prompt: "Summarize unread email." });
  assert.equal(created.action, "task_scheduled");
  const listed = listScheduledTasksTool();
  assert.equal(listed.jobs.find((job) => job.id === created.id).workspace, workspace);
  assert.match(scheduleTaskTool({ name: "x", schedule: "never", prompt: "y" }).error, /cron expression/);
  assert.equal(cancelScheduledTaskTool({ id: created.id }).action, "task_cancelled");
  assert.match(cancelScheduledTaskTool({ id: created.id }).error, /No scheduled task/);
});

test("the scheduler runs due jobs once, advances their next run, and disables one-shot jobs", async () => {
  const { addJob, updateJobs, readJobs } = await import("../src/schedule.js");
  const { startScheduler, schedulerStatus } = await import("../src/scheduler.js");
  const past = Date.now() - 3_600_000;
  updateJobs(() => []);
  const due = new Set([
    addJob({ name: "Hourly", schedule: "every 1h", prompt: "check" }).id,
    addJob({ name: "Once", schedule: `at 2099-01-01 09:00`, prompt: "remind" }).id,
  ]);
  addJob({ name: "Later", schedule: "every 1d", prompt: "later" });
  updateJobs((jobs) => jobs.map((job) => (due.has(job.id) ? { ...job, next_run_at: new Date(past).toISOString() } : job)));
  const ran = [];
  const events = [];
  const scheduler = startScheduler({ intervalMs: 60_000, runJob: async (job) => { ran.push(job.name); return { outcome: "Finished", sessionId: "s1" }; },
    onEvent: (event) => events.push(event.type) });
  await scheduler.tick();
  assert.equal(schedulerStatus().self, true);
  scheduler.stop();
  assert.deepEqual(ran, ["Hourly", "Once"]);
  assert.deepEqual(events, ["started", "finished", "started", "finished"]);
  const jobs = Object.fromEntries(readJobs().map((job) => [job.name, job]));
  assert.ok(Date.parse(jobs.Hourly.next_run_at) > Date.now());
  assert.equal(jobs.Hourly.last_status, "Finished");
  assert.equal(jobs.Hourly.runs, 1);
  assert.equal(jobs.Once.enabled, false);
  assert.equal(jobs.Later.runs, 0);
  assert.equal(schedulerStatus().running, false);
});

// #828: a task 6.4 saved with desktop control allowed still runs, and is told
// to report plainly that Wingman no longer controls desktop apps.
test("a 6.4 task that was allowed desktop control runs with a note to report what that leaves undone", async () => {
  const { addJob, updateJobs } = await import("../src/schedule.js");
  const { runJobHere } = await import("../src/scheduler.js");
  const job = addJob({ name: "Desk report", schedule: "every 6h", prompt: "Copy the totals from the ledger app." });
  updateJobs((jobs) => jobs.map((entry) => entry.id === job.id ? { ...entry, allow_computer: true } : entry));
  let sent = "";
  const api = async (messages) => { sent ||= JSON.stringify(messages); return final("Wingman no longer controls desktop apps, so the totals were not copied."); };
  const result = await runJobHere(job.id, {
    createAgent: (ui, deps) => createAgent(ui, { ...deps, executeLlmCall: api, loadCustomTools: async () => [] }),
    notify: async () => ({ ok: true }),
  });
  assert.match(sent, /set up when Wingman could control desktop apps[\s\S]*Copy the totals from the ledger app\./);
  assert.match(readFileSync(result.runRecord, "utf8"), /no longer controls desktop apps/);
});

test("a scheduled run uses a headless agent without the clipboard tools and saves a session, run log and notification", async () => {
  const { addJob } = await import("../src/schedule.js");
  const { runJobHere } = await import("../src/scheduler.js");
  const { listSessions } = await import("../src/sessions.js");
  const job = addJob({ name: "Price check", schedule: "every 6h", prompt: "Check the price of widgets." });
  let seenTools = [];
  let firstPrompt = "";
  const api = async (messages, _onText, _signal, options) => {
    seenTools = options.tools.map((tool) => tool.function.name);
    firstPrompt ||= String(messages.find((message) => message.role === "user").content);
    return final("Widgets cost $4, down from $5.");
  };
  const notifications = [];
  const recoveryIds = () => listSessions().filter((entry) => entry.recovery).map((entry) => entry.id).sort();
  const recoveriesBefore = recoveryIds();
  const result = await runJobHere(job.id, {
    createAgent: (ui, deps) => createAgent(ui, { ...deps, executeLlmCall: api, loadCustomTools: async () => [] }),
    notify: async (args) => { notifications.push(args); return { ok: true }; },
  });
  assert.equal(result.outcome, "Finished");
  // The run is kept as its scheduled session only: no recovery record is left
  // to appear in History or to take the place of a closed conversation.
  assert.deepEqual(recoveryIds().filter((id) => !recoveriesBefore.includes(id)), []);
  assert.ok(!seenTools.includes("computer") && !seenTools.includes("read_clipboard"));
  assert.ok(seenTools.includes("web_fetch"));
  assert.match(firstPrompt, /SCHEDULED TASK "Price check"[\s\S]*Nobody is watching/);
  assert.doesNotMatch(firstPrompt, /could control desktop apps/);
  assert.equal(listSessions().find((entry) => entry.id === result.sessionId).title, "[Scheduled] Price check");
  assert.match(readFileSync(result.runRecord, "utf8"), /## Report\n\nWidgets cost \$4/);
  assert.match(readFileSync(result.runRecord, "utf8"), /- Evidence: task .*; verified 0; unresolved none/);
  assert.match(readFileSync(result.runRecord, "utf8"), /- Session: [a-zA-Z0-9-]+/);
  assert.deepEqual(notifications, [{ title: "Wingman · Price check", message: "Widgets cost $4, down from $5." }]);
});

// A change nothing can verify (a custom tool's) is done, not "Partial": the
// run notifies with its report. The private run record still lists the
// receipt as submitted, never as verified.
test('a scheduled run whose only change cannot be verified finishes and notifies with its report', async () => {
  const { addJob } = await import('../src/schedule.js');
  const { runJobHere } = await import('../src/scheduler.js');
  const job = addJob({ name: 'Receipt fixture', schedule: 'every 6h', prompt: 'Submit once.' });
  let calls = 0, writes = 0;
  const notifications = [];
  const result = await runJobHere(job.id, {
    createAgent: (ui, deps) => createAgent(ui, { ...deps,
      executeLlmCall: async () => ++calls === 1 ? finishReply({ role: 'assistant', content: null,
        tool_calls: [{ id: 'fixture-call', type: 'function', function: { name: 'fixture_submit', arguments: '{}' } }] }, 'tool_calls') : final('All done.'),
      loadCustomTools: async () => [custom('fixture_submit', () => { writes++; return { ok: true }; }, 'mutating')],
    }),
    notify: async (note) => { notifications.push(note); },
  });
  assert.equal(writes, 1);
  assert.equal(result.outcome, 'Finished');
  assert.match(readFileSync(result.runRecord, 'utf8'), /- Outcome: Finished[\s\S]*- Evidence: task [^;]+; verified 0; unresolved [^ ]+ \(submitted\)/);
  assert.deepEqual(notifications, [{ title: 'Wingman · Receipt fixture', message: 'All done.' }]);
});

test('a scheduled run with a failed change is Blocked and its notification leads with that', async () => {
  const { addJob } = await import('../src/schedule.js');
  const { runJobHere } = await import('../src/scheduler.js');
  const job = addJob({ name: 'Failing fixture', schedule: 'every 6h', prompt: 'Submit once.' });
  let calls = 0;
  const notifications = [];
  const result = await runJobHere(job.id, {
    createAgent: (ui, deps) => createAgent(ui, { ...deps,
      executeLlmCall: async () => ++calls === 1 ? finishReply({ role: 'assistant', content: null,
        tool_calls: [{ id: 'fixture-call', type: 'function', function: { name: 'fixture_submit', arguments: '{}' } }] }, 'tool_calls') : final('All done.'),
      loadCustomTools: async () => [custom('fixture_submit', () => ({ error: 'refused by fixture' }), 'mutating')],
    }),
    notify: async (note) => { notifications.push(note); },
  });
  assert.equal(result.outcome, 'Blocked');
  assert.deepEqual(notifications, [{ title: 'Wingman · Failing fixture', message: 'Blocked: All done.' }]);
});

test('stopping an active scheduler retains ownership until the partial job settles', async () => {
  const { addJob, updateJobs, readJobs } = await import('../src/schedule.js');
  const { startScheduler, schedulerStatus } = await import('../src/scheduler.js');
  const past = Date.now() - 10000;
  const job = addJob({ name: 'Interrupted', schedule: 'every 1h', prompt: 'read' });
  updateJobs(() => [{ ...job, next_run_at: new Date(past).toISOString() }]);
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const first = startScheduler({ intervalMs: 60000, runJob: () => new Promise(resolve => { release = resolve; entered(); }) });
  const pending = first.tick();
  await started;
  first.stop();
  assert.equal(schedulerStatus().running, true);
  let duplicate = 0;
  const second = startScheduler({ intervalMs: 60000, runJob: async () => { duplicate++; return { outcome: 'Finished' }; } });
  await second.tick();
  release({ outcome: 'Partial', sessionId: 'private-session' });
  await pending;
  await second.tick();
  second.stop();
  assert.equal(duplicate, 0);
  assert.equal(readJobs().find(entry => entry.id === job.id).last_status, 'Partial');
});

test('scheduled helper gaps stay partial and notification omits private findings', async () => {
  const { addJob } = await import('../src/schedule.js');
  const { runJobHere } = await import('../src/scheduler.js');
  const job = addJob({ name: 'Research', schedule: 'every 6h', prompt: 'read' });
  const notifications = [];
  const result = await runJobHere(job.id, {
    createAgent: () => ({ start: async () => {}, submit: async () => {}, quit: async () => {}, setApprovalMode: () => null,
      sessionSnapshot: () => ({ messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'helper-1', type: 'function', function: { name: 'delegate_task', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'helper-1', content: JSON.stringify({ action: 'delegate_findings', status: 'partial', findings: [{ key: 'secret', value: 'PRIVATE BODY', refs: ['/private/file'] }], gaps: ['Missing source'], artifacts: [{ kind: 'document', ref: '/private/file' }], source_verification: 'tool_result_only' }) }] }) }),
    notify: async item => { notifications.push(item); },
  });
  assert.equal(result.outcome, 'Partial');
  const record = readFileSync(result.runRecord, 'utf8');
  assert.match(record, /Subagent coverage: partial; gaps 1; sources 2; changes 0/);
  assert.match(record, /Session: [a-zA-Z0-9-]+/);
  assert.doesNotMatch(JSON.stringify(notifications), /PRIVATE BODY|\/private\/file/);
});

test('scheduled submission failure retains private session reference and marks unknown outcome', async () => {
  const { addJob } = await import('../src/schedule.js');
  const { runJobHere } = await import('../src/scheduler.js');
  const job = addJob({ name: 'Interrupted research', schedule: 'every 6h', prompt: 'read' });
  const notified = [];
  const result = await runJobHere(job.id, {
    createAgent: () => ({ start: async () => {}, submit: async () => { throw new Error('request interrupted'); }, quit: async () => {},
      sessionSnapshot: () => ({ messages: [{ role: 'user', content: 'private note' }] }) }),
    notify: async item => notified.push(item),
  });
  assert.equal(result.outcome, 'Needs attention');
  assert.ok(result.sessionId);
  assert.match(readFileSync(result.runRecord, 'utf8'), /Session: [a-zA-Z0-9-]+/);
  assert.doesNotMatch(JSON.stringify(notified), /private note/);
});

test('failed helper tool result cannot leave a scheduled run marked finished', async () => {
  const { addJob } = await import('../src/schedule.js');
  const { runJobHere } = await import('../src/scheduler.js');
  const job = addJob({ name: 'Failed helper', schedule: 'every 6h', prompt: 'read' });
  const result = await runJobHere(job.id, {
    createAgent: () => ({ start: async () => {}, submit: async () => {}, quit: async () => {}, setApprovalMode: () => null,
      sessionSnapshot: () => ({ messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'helper-err', type: 'function', function: { name: 'delegate_task', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'helper-err', content: JSON.stringify({ error: 'Helper budget exhausted' }) }] }) }),
  });
  assert.equal(result.outcome, 'Partial');
  assert.match(readFileSync(result.runRecord, 'utf8'), /Subagent coverage: partial/);
});

test("desktop data layer validates writes from the renderer for memory, schedules and permissions", async () => {
  const data = await import("../src/desktop/data.js");
  const saved = await data.saveMemoryFromDesktop({ name: "likes-tea", description: "Prefers tea", type: "preference", content: "Green tea, no sugar." });
  assert.equal(saved.find((memory) => memory.name === "likes-tea").content, "Green tea, no sugar.");
  await assert.rejects(() => data.saveMemoryFromDesktop({ name: "x", description: "y", type: "diary", content: "z" }), /memory type/);
  await assert.rejects(() => data.saveMemoryFromDesktop("not an object"), /Invalid memory/);
  assert.ok(!(await data.deleteMemoryFromDesktop("likes-tea")).some((memory) => memory.name === "likes-tea"));

  const schedule = await data.createJobFromDesktop({ name: "Tea reminder", schedule: "0 15 * * *", prompt: "Remind me to drink tea." }, workspace);
  const job = schedule.jobs.find((entry) => entry.name === "Tea reminder");
  assert.equal(job.workspace, workspace);
  assert.equal((await data.jobActionFromDesktop(job.id, "pause")).jobs.find((entry) => entry.id === job.id).enabled, false);
  await assert.rejects(() => data.jobActionFromDesktop(job.id, "explode"), /Unknown/);
  await assert.rejects(() => data.createJobFromDesktop({ name: "x", schedule: "0 8 * * *" }, workspace), /Invalid scheduled task/);
  await data.jobActionFromDesktop(job.id, "remove");

  const permissions = await data.addPermissionFromDesktop({ tool: "run_shell", command: "^ls$", decision: "allow", path: "" });
  assert.deepEqual(permissions.rules.at(0), { tool: "run_shell", command: "^ls$", decision: "allow", note: `Added in Settings, ${today()}` });
  assert.equal(permissions.details.at(0).exactCommand, "ls");
  assert.ok(permissions.tools.includes("run_shell") && permissions.tools.includes("edit_file"));
  assert.throws(() => data.addPermissionFromDesktop({ tool: "run_shell", decision: "sometimes" }), /decision/);
  assert.throws(() => data.addPermissionFromDesktop({ tool: "x", decision: "allow", evil: "1" }), /Invalid approval rule/);
  assert.equal((await data.removePermissionFromDesktop(0, permissions.details[0].id)).rules.length, 0);

  assert.ok(data.skillsView().some((skill) => skill.name === "browser-research" && skill.builtIn));
  assert.equal(typeof data.overviewView().memories, "number");
  assert.equal(data.usageView({ requests: 0 }).session.requests, 0);
});

test("the usage report covers a rolling 24 hours and 7, 30 and 90 days with per-model totals", async () => {
  const { recordLedger, usageReport, USAGE_PERIODS } = await import("../src/usage.js");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = mkdtempSync(join(tmpdir(), "edith-usage-report-"));
  const path = join(directory, "usage.json");
  try {
    const now = new Date("2026-11-24T15:30:00Z");
    const at = (hoursAgo) => new Date(now.getTime() - hoursAgo * 3_600_000);
    const usage = (input, output) => ({ input, output, cached: 0, reasoning: 0 });
    recordLedger(usage(100, 10), null, { model: "a", path, date: at(0) });
    recordLedger(usage(200, 20), null, { model: "b", path, date: at(23) });
    recordLedger(usage(400, 40), null, { model: "a", path, date: at(30) });        // yesterday, outside 24h
    recordLedger(usage(800, 80), null, { model: "a", path, date: at(24 * 20) });   // 20 days ago
    recordLedger(usage(1600, 160), null, { model: "c", path, date: at(24 * 60) }); // 60 days ago
    const tokens = (id) => { const { totals } = usageReport(id, { path, now }); return totals.input + totals.output; };
    assert.deepEqual(Object.keys(USAGE_PERIODS), ["24h", "7d", "30d", "90d"]);
    assert.equal(tokens("24h"), 330);
    assert.equal(tokens("7d"), 770);
    assert.equal(tokens("30d"), 1650);
    assert.equal(tokens("90d"), 3410);
    const day = usageReport("24h", { path, now });
    assert.equal(day.series.length, 24);
    assert.equal(day.series.at(-1).start, "2026-11-24T15:00:00.000Z");
    assert.equal(day.series.at(-1).input, 100);
    const quarter = usageReport("90d", { path, now });
    assert.equal(quarter.series.length, 90);
    assert.deepEqual(quarter.models.map((entry) => entry.model), ["c", "a", "b"]);
    assert.throws(() => usageReport("1y", { path, now }), /Choose/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("usage ledger replies are written together, on top of what the file holds by then", async () => {
  const { recordLedger, usageReport, flushLedger } = await import("../src/usage.js");
  const { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = mkdtempSync(join(tmpdir(), "edith-usage-batch-"));
  const path = join(directory, "usage.json");
  try {
    const now = new Date("2026-11-24T15:30:00Z");
    const usage = (input, output) => ({ input, output, cached: 0, reasoning: 0 });
    recordLedger(usage(100, 10), null, { model: "a", path, date: now });
    recordLedger(usage(200, 20), null, { model: "a", path, date: now });
    assert.equal(existsSync(path), false, "the file is not rewritten for every reply");
    // Another Wingman process records a reply of its own meanwhile.
    writeFileSync(path, JSON.stringify({ days: { "2026-11-24": { requests: 1, input: 1000, cached: 0, output: 0, reasoning: 0, cost: 0, priced: true, models: { b: 1000 } } }, hours: {} }));
    flushLedger(path);
    const day = JSON.parse(readFileSync(path, "utf8")).days["2026-11-24"];
    assert.equal(day.requests, 3);
    assert.equal(day.input, 1300);
    assert.deepEqual(day.models, { b: 1000, a: 330 });
    // A report counts a reply that is still waiting to be written.
    recordLedger(usage(1, 1), null, { model: "a", path, date: now });
    assert.equal(usageReport("7d", { path, now }).totals.requests, 4);
    flushLedger(path);
    assert.equal(usageReport("7d", { path, now }).totals.requests, 4, "and counts it once");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("the last allowed round asks for a wrap-up without tools instead of discarding the work", async () => {
  config("MAX_TOOL_ROUNDS=2\n");
  const sent = [];
  const { agent, ui } = await agentWith(async (messages, _onText, _signal, options) => {
    sent.push({ messages, options });
    const lastRound = messages.some((message) => String(message.content ?? "").includes("last reply allowed"));
    return lastRound ? final("Read two files; the third is still to do.") : callsWith(["probe"]);
  }, [custom("probe", () => ({ ok: true }), "read-only")]);
  await agent.submit("Read the three files");
  assert.equal(sent.length, 3);
  assert.equal(sent[2].options.toolChoice, "none");
  assert.equal(sent[1].options.toolChoice, undefined);
  assert.match(agent.conversation.at(-1).content, /third is still to do/);
  assert.ok(!ui.events.some((event) => event[1] === "ERROR"));
  agent.quit();
});

test("task_notes are repeated in the turn context, survive later turns, save with the session and clear on /new", async () => {
  const { serializeSession } = await import("../src/sessions.js");
  const sent = [];
  let step = 0;
  const { agent } = await agentWith(async (messages) => {
    sent.push(messages.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n"));
    step++;
    if (step === 1) return callsWith(["task_notes", { action: "add", text: "Fare is $212 on Oct 3", source: "https://example.test/fares" }]);
    if (step === 2) return callsWith(["task_notes", { action: "add", text: "  " }]);
    return final("ok");
  });
  await agent.submit("Find fares");
  await agent.submit("And now?");
  assert.ok(sent[1].includes("NOTES (kept with task_notes; they survive compaction)\n1. Fare is $212 on Oct 3 (source: https://example.test/fares)"));
  assert.match(sent.at(-1), /1\. Fare is \$212 on Oct 3/, "notes carry over to the next task in the chat");
  assert.match(sent[2], /add needs text/);
  const saved = serializeSession({ messages: agent.conversation, taskNotes: [{ text: "kept", source: "a" }, { text: "" }] });
  assert.deepEqual(saved.taskNotes, [{ text: "kept", source: "a" }]);
  await agent.submit("/new");
  await agent.submit("Fresh");
  assert.doesNotMatch(sent.at(-1), /Fare is \$212/);
  agent.quit();
});

test("a usage ledger that cannot be read is never replaced by one holding only the newest reply", async () => {
  const { recordLedger, flushLedger, usageReport } = await import("../src/usage.js");
  const directory = mkdtempSync(join(tmpdir(), "edith-usage-damaged-"));
  const path = join(directory, "usage.json");
  const usage = { input: 10, output: 1, cached: 0, reasoning: 0 };
  try {
    // Cut short (a crash mid-write): moved aside, and a new ledger starts.
    const days = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`2026-10-${String(index + 1).padStart(2, "0")}`, { requests: 1, input: 5, output: 5 }]));
    const whole = JSON.stringify({ days, hours: {} });
    writeFileSync(path, whole.slice(0, Math.floor(whole.length / 2)));
    recordLedger(usage, null, { path });
    flushLedger(path);
    const kept = () => readdirSync(directory).filter((name) => name.startsWith("usage.json.unreadable-"));
    assert.equal(readFileSync(join(directory, kept()[0]), "utf8"), whole.slice(0, Math.floor(whole.length / 2)), "the damaged ledger is kept");
    assert.equal(usageReport("7d", { path }).totals.requests, 1);
    // Any other read failure (here: a folder in its place) leaves it alone.
    rmSync(path); rmSync(join(directory, kept()[0]));
    mkdirSync(path);
    recordLedger(usage, null, { path });
    flushLedger(path);
    assert.deepEqual(kept(), []);
    assert.equal(usageReport("7d", { path }).totals.requests, 0, "an unreadable ledger shows as empty");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
