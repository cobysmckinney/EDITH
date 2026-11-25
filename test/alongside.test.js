// Command-safety approval integration, headless refusal, approval display,
// "work alongside the user" guidance and the Cua agent cursor.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-alongside-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.env.EDITH_TEST_CUA = "1";
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR, APPROVALS_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { decideApproval, parseRules, shellCommandRisk } = await import("../src/approvals.js");
const { formatToolApproval } = await import("../src/ui-helpers.js");
const { createHeadlessUI } = await import("../src/headless-ui.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { buildRuntimeContext } = await import("../src/protocol.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { COMPUTER_SKILL_TEXT, COMPUTER_SKILL_SUMMARY } = await import("../src/computer-skill.js");
const { applyAgentCursor, agentCursorWanted, installCuaTestDriver, resetCuaSession, shutdownCua, runCuaOperation, setCuaForegroundAllowed } = await import("../src/computer/cua.js");

mkdirSync(CONFIG_DIR);
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
beforeEach(() => { writeFileSync(CONFIG_PATH, baseConfig); rmSync(APPROVALS_PATH, { force: true }); });
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

// A risky command that is harmless if it ever ran: a recursive delete of a
// folder that does not exist. "Marker" is created to prove execution.
const target = "edith-risk-target";
const RISKY = process.platform === "win32"
  ? `New-Item -ItemType File marker.txt -Force | Out-Null; if (Test-Path ./${target}) { Remove-Item -Recurse -Force ./${target} }`
  : `touch marker.txt; rm -rf ./${target}`;
const SAFE = process.platform === "win32" ? "Write-Output edith-safe" : "echo edith-safe";
const marker = join(workspace, "marker.txt");

function mockUi() {
  const events = [];
  const ui = { events, viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash"]) ui[name] = (...args) => { events.push([name, ...args]); };
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  ui.approvals = [];
  ui.confirmTool = async (tool, options) => { ui.approvals.push({ tool, options }); return false; };
  return ui;
}
function callsWith(name, args) {
  return finishReply({ role: "assistant", content: null, tool_calls: [{ id: "id-0", type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
}
const final = () => finishReply({ role: "assistant", content: "done" }, "stop");
function scripted(...replies) {
  let count = 0;
  return async () => replies[Math.min(count++, replies.length - 1)];
}
async function runShell(command, ui = mockUi(), deps = {}) {
  rmSync(marker, { force: true });
  const agent = createAgent(ui, { executeLlmCall: scripted(callsWith("run_shell", { command }), final()), loadCustomTools: async () => [], ...deps });
  await agent.start();
  await agent.submit("do it");
  const results = agent.conversation.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  agent.quit();
  return { ui, result: results[0] };
}

// --- decideApproval -------------------------------------------------------

const shellTool = (command) => ({ name: "run_shell", args: { command } });
const decide = (tool, options = {}) => decideApproval(tool, { readOnly: false, confirmTools: false, rules: [], shell: "powershell", ...options });

test("risky shell commands ask even with CONFIRM_TOOLS off; safe ones do not", () => {
  const risky = decide(shellTool("Remove-Item -Recurse -Force .\\build"));
  assert.equal(risky.decision, "ask");
  assert.equal(risky.source, "risk");
  assert.equal(risky.risk.findings[0].category, "destructive");
  assert.deepEqual(decide(shellTool("Get-ChildItem")), { decision: "allow", source: "default" });
});

test("a broad allow rule or CONFIRM_TOOLS_SKIP does not bypass a risky command", () => {
  const { rules } = parseRules({ rules: [{ tool: "run_shell", command: "^Remove-Item", decision: "allow" }, { tool: "*", decision: "allow" }] });
  assert.equal(decide(shellTool("Remove-Item -Recurse x"), { rules }).decision, "ask");
  assert.equal(decide(shellTool("Remove-Item x"), { rules }).decision, "allow");
  assert.equal(decide(shellTool("Stop-Process -Name chrome"), { confirmToolsSkip: new Set(["run_shell"]) }).decision, "ask");
});

test("only an exact allow rule skips the prompt, and deny still wins", () => {
  const command = "Remove-Item -Recurse x";
  const exact = parseRules({ rules: [{ tool: "run_shell", command: "^Remove-Item -Recurse x$", decision: "allow" }] }).rules;
  const allowed = decide(shellTool(command), { rules: exact });
  assert.equal(allowed.decision, "allow");
  assert.equal(allowed.source, "rule");
  assert.ok(allowed.risk);
  assert.equal(decide(shellTool(`${command} -Force`), { rules: exact }).decision, "ask");
  const denied = parseRules({ rules: [{ tool: "run_shell", command: "Recurse", decision: "deny" }, { tool: "run_shell", command: "^Remove-Item -Recurse x$", decision: "allow" }] }).rules;
  assert.equal(decide(shellTool(command), { rules: denied }).decision, "deny");
  const ask = parseRules({ rules: [{ tool: "run_shell", command: "Remove", decision: "ask" }, { tool: "run_shell", command: "^Remove-Item -Recurse x$", decision: "allow" }] }).rules;
  assert.equal(decide(shellTool(command), { rules: ask }).decision, "ask");
});

test("shellCommandRisk resolves the run_shell cwd and ignores other tools", () => {
  assert.equal(shellCommandRisk({ name: "edit_file", args: { path: "x" } }), null);
  assert.equal(shellCommandRisk({ name: "run_shell", args: { command: "Remove-Item a.txt" } }, { shell: "powershell", workspace }), null);
  const outside = shellCommandRisk({ name: "run_shell", args: { command: "Remove-Item a.txt", cwd: ".." } }, { shell: "powershell", workspace });
  assert.equal(outside.findings[0].label, "Deletes outside the workspace");
});

// --- approval display ------------------------------------------------------

test("approval text leads with the risk warning for desktop and REPL", () => {
  const risk = shellCommandRisk(shellTool("Start-Process notepad"), { shell: "powershell", workspace });
  const text = formatToolApproval({ ...shellTool("Start-Process notepad"), risk });
  assert.match(text, /^⚠ Risky command: Takes control of your screen\/keyboard \(launches or focuses apps \/ sends input\) — /);
  assert.match(text, /\$ Start-Process notepad/);
  assert.doesNotMatch(formatToolApproval(shellTool("npm test")), /Risky/);
});

// --- dispatch integration --------------------------------------------------

test("a risky command prompts with risk details even when CONFIRM_TOOLS is off, and denial runs nothing", async () => {
  const { ui, result } = await runShell(RISKY);
  assert.equal(ui.approvals.length, 1);
  const { tool, options } = ui.approvals[0];
  assert.equal(tool.name, "run_shell");
  assert.ok(tool.risk.findings.some((finding) => finding.category === "destructive"));
  assert.deepEqual(options.risk, tool.risk);
  assert.equal(options.allowAlways, true);
  assert.match(formatToolApproval(tool), /⚠ Risky command: /);
  assert.equal(result.denied, true);
  assert.equal(existsSync(marker), false);
});

test("a safe command runs without a prompt when CONFIRM_TOOLS is off", async () => {
  const { ui, result } = await runShell(SAFE);
  assert.equal(ui.approvals.length, 0);
  assert.equal(result.exit_code, 0);
});

test("a broad allow rule still prompts; an exact allow rule runs the command", async () => {
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "run_shell", command: ".*", decision: "allow" }] }));
  const broad = await runShell(RISKY);
  assert.equal(broad.ui.approvals.length, 1);
  assert.equal(existsSync(marker), false);

  const escaped = RISKY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "run_shell", command: `^${escaped}$`, decision: "allow" }] }));
  const exact = await runShell(RISKY);
  assert.equal(exact.ui.approvals.length, 0);
  assert.equal(exact.result.exit_code, 0);
  assert.equal(existsSync(marker), true);
});

test("headless runs refuse risky commands with an explanation and record only categories", async () => {
  const ui = createHeadlessUI();
  let asked = 0;
  ui.confirmTool = async () => { asked++; return true; };
  const { result } = await runShell(RISKY, ui, { headless: true });
  assert.equal(asked, 0);
  assert.equal(result.denied, true);
  assert.match(result.error, /flagged as risky \(Deletes files recursively/);
  assert.match(result.error, /interactive EDITH session/);
  assert.match(result.error, /exact allow rule/);
  assert.equal(existsSync(marker), false);
  const events = diagnosticEvents().filter((event) => event.event === "command_risk");
  assert.ok(events.length >= 1);
  const last = events.at(-1);
  assert.match(last.kind, /destructive/);
  assert.equal(last.tool, "run_shell");
  assert.doesNotMatch(JSON.stringify(events), new RegExp(target));
});

test("the headless UI identifies itself as headless", () => {
  assert.equal(createHeadlessUI().headless, true);
});

// --- guidance ----------------------------------------------------------------

test("base guidance and the computer skill tell the model to work alongside the user", () => {
  const context = buildRuntimeContext("native", "", false, [], TOOL_DEFINITIONS, {});
  assert.match(context, /work alongside the user/i);
  assert.match(context, /Never launch, open or focus apps/);
  assert.match(context, /stop and ask the user/);
  assert.match(context, /flags as risky/);
  assert.match(COMPUTER_SKILL_TEXT, /Work alongside the user, not instead of them/);
  assert.match(COMPUTER_SKILL_TEXT, /SendKeys/);
  assert.match(COMPUTER_SKILL_TEXT, /stop and ask the user/);
  assert.match(COMPUTER_SKILL_SUMMARY, /Never launch, focus or send input to apps through run_shell/);
});

// --- agent cursor ------------------------------------------------------------

test("the agent cursor setting defaults on and accepts off values", () => {
  assert.equal(agentCursorWanted({}), true);
  assert.equal(agentCursorWanted({ EDITH_AGENT_CURSOR: "1" }), true);
  for (const value of ["0", "false", "OFF", "no"]) assert.equal(agentCursorWanted({ EDITH_AGENT_CURSOR: value }), false);
});

test("applyAgentCursor enables the overlay for the session and degrades silently", async () => {
  const calls = [];
  const driver = { setAgentCursorEnabled: async (input) => { calls.push(input); return { isError: false }; } };
  assert.equal(await applyAgentCursor(driver, "edith_x", {}), true);
  assert.deepEqual(calls, [{ session: "edith_x", enabled: true }]);
  assert.equal(await applyAgentCursor(driver, "edith_x", { EDITH_AGENT_CURSOR: "0" }), false);
  assert.deepEqual(calls.at(-1), { session: "edith_x", enabled: false });
  assert.equal(await applyAgentCursor({}, "edith_x", {}), false);
  assert.equal(await applyAgentCursor({ setAgentCursorEnabled: async () => { throw new Error("unsupported"); } }, "edith_x", {}), false);
  assert.equal(await applyAgentCursor({ setAgentCursorEnabled: async () => ({ isError: true, errorCode: "unsupported" }) }, "edith_x", {}), false);
  const outcomes = diagnosticEvents().filter((event) => event.event === "cua_agent_cursor").map((event) => event.outcome);
  assert.ok(outcomes.includes("enabled") && outcomes.includes("unsupported") && outcomes.includes("unavailable"));
});

test("a new Cua session re-enables the agent cursor; foreground operations stay refused", async () => {
  const calls = [];
  installCuaTestDriver({
    startSession: async () => ({}), endSession: async () => ({}), shutdown: async () => {}, uniffiDestroy: () => {},
    setAgentCursorEnabled: async (input) => { calls.push(input); return {}; },
  });
  await resetCuaSession();
  assert.equal(calls.length, 1);
  assert.match(calls[0].session, /^edith_/);
  assert.equal(calls[0].enabled, true);
  setCuaForegroundAllowed(false);
  for (const [operation, args] of [["launch_app", { name: "notepad" }], ["bring_to_front", { window: "w_0123456789" }]]) {
    const result = await runCuaOperation(operation, args);
    assert.equal(result.not_executed, true);
    assert.match(result.error, /foreground control is off.*\/foreground on/);
  }
  await shutdownCua();
});
