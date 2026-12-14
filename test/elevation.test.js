// Admin rights helper (src/elevation.js, the elevation feature). No test ever
// shows a UAC prompt: configureElevationForTests injects a launcher that
// starts the helper NOT elevated with the same command line, loader, pipes
// and protocol, and the "helper is elevated" check is skipped only then.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { fixtureHome } from "./helpers/fixture-home.js";

const windows = process.platform === "win32";
// HOME and the workspace are set before src/ is imported; after the tests
// the harness runs the teardowns below, restores the environment and
// removes the folder with retries (a child can still hold it on Windows).
const harness = fixtureHome("elevation", { workspace: true });
const { root: fixture, home, workspace } = harness;
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;

const { CONFIG_PATH, CONFIG_DIR, APPROVALS_PATH } = await import("../src/constants.js");
const elevation = await import("../src/elevation.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { decideApproval, parseRules, declareCommandTools } = await import("../src/approvals.js");
// The Windows admin pack is loaded only on Windows (src/features/windows-admin.js);
// elsewhere run_shell_elevated is declared a local shell command here, as
// src/features/index.js does there, so its commands are classified like run_shell's.
declareCommandTools((await import("../src/features/elevation.js")).default.definitions);
const { createHeadlessUI } = await import("../src/headless-ui.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { setScreenLocked, resetScreenLockState } = await import("../src/screen-lock.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { approvalView } = await import("../src/desktop/renderer/chat-store.js");
const { createReplUI } = await import("../src/repl.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { powerShellHost } = await import("../src/windows-system.js");
const { buildRuntimeContext } = await import("../src/protocol.js");

const {
  configureElevationForTests, resetElevationForTests, startHelperWithoutElevation, createElevationState,
  runElevated, closeElevatedSession, elevatedSessionStatus, disposeElevationState, verifyHelper, classifyLaunchError,
} = elevation;

mkdirSync(CONFIG_DIR, { recursive: true });
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";

// Every launch made by a test, with its cmd.exe argument string.
let launches = [];
function useTestLauncher(options = {}) {
  configureElevationForTests({
    launch: async (request) => { launches.push(request); return startHelperWithoutElevation(request); },
    ...options,
  });
}

const states = [];
function newState(ui = {}) {
  const state = createElevationState({ agentId: `agent-test-${states.length}`, ui });
  states.push(state);
  return state;
}

beforeEach(() => {
  writeFileSync(CONFIG_PATH, baseConfig);
  rmSync(APPROVALS_PATH, { force: true });
  launches = [];
  useTestLauncher();
  // The machine may really be locked while tests run: state it explicitly.
  setScreenLocked(false, "test");
});

harness.teardown(async () => {
  await Promise.allSettled(states.map((state) => disposeElevationState(state)));
  resetElevationForTests();
  resetScreenLockState();
});

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function waitUntil(condition, ms = 10_000) {
  const until = Date.now() + ms;
  while (!condition() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
  return condition();
}

// The pipe names inside a launch's command line.
function pipeNamesOf(args) {
  const loader = Buffer.from(args.match(/FromBase64String\('([^']+)'\)/)[1], "base64").toString("utf8");
  return {
    control: loader.match(/NamedPipeClientStream\('\.', '([^']+)'/)[1],
    out: args.match(/1>\\\\\.\\pipe\\(\S+)/)[1],
    err: args.match(/2>\\\\\.\\pipe\\([^\s"]+)/)[1],
  };
}

// Connects to a pipe; resolves "refused" (no such pipe), "closed" (connected,
// then dropped), "unserved" (the name exists but no instance ever accepted:
// the connect never completes) or "open" (connected and kept).
function probePipe(name, send = "") {
  return new Promise((resolve) => {
    const socket = connect(`\\\\.\\pipe\\${name}`);
    let settled = false;
    let connected = false;
    const done = (value) => { if (!settled) { settled = true; clearTimeout(timer); socket.destroy(); resolve(value); } };
    const timer = setTimeout(() => done(connected ? "open" : "unserved"), 1_500);
    socket.on("connect", () => { connected = true; if (send) socket.write(send); });
    socket.on("error", (error) => done(error.code === "ENOENT" ? "refused" : "closed"));
    socket.on("close", () => done("closed"));
  });
}

// --- agent harness ----------------------------------------------------------

function mockUi(answer = false) {
  const events = [];
  const ui = { events, viewMode: "splash", approvals: [], admin: [] };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash"]) ui[name] = (...args) => { events.push([name, ...args]); };
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  ui.adminSession = (view) => { ui.admin.push(view.active); };
  ui.confirmTool = async (tool, options) => { ui.approvals.push({ tool, options }); return answer; };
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
async function runTool(name, args, ui = mockUi(), deps = {}, { quit = true } = {}) {
  const agent = createAgent(ui, { executeLlmCall: scripted(callsWith(name, args), final()), loadCustomTools: async () => [], ...deps });
  await agent.start();
  await agent.submit("do it");
  const results = agent.conversation.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  if (quit) await agent.quit();
  return { ui, agent, result: results[0] };
}

const marker = join(workspace, "admin-marker.txt");
const MARK = `New-Item -ItemType File '${marker}' -Force | Out-Null; Write-Output marked`;

// --- portable --------------------------------------------------------------

test("UAC cancellation maps to a clear declined result; other failures are 'failed'", () => {
  const cancelled = classifyLaunchError(new Error("This command cannot be run due to the error: The operation was canceled by the user."));
  assert.equal(cancelled.code, "declined");
  assert.match(cancelled.message, /declined or cancelled/);
  assert.equal(classifyLaunchError(Object.assign(new Error("x"), { nativeCode: 1223 })).code, "declined");
  assert.equal(classifyLaunchError(new Error("The system cannot find the file specified")).code, "failed");
});

test("alwaysConfirm asks even with CONFIRM_TOOLS off and an exact allow rule; deny still wins", () => {
  const tool = { name: "run_shell_elevated", args: { command: "Get-Service" } };
  const exact = parseRules({ rules: [{ tool: "run_shell_elevated", command: "^Get-Service$", decision: "allow" }, { tool: "*", decision: "allow" }] }).rules;
  const decision = decideApproval(tool, { readOnly: false, confirmTools: false, rules: exact, shell: "powershell", alwaysConfirm: true });
  assert.deepEqual(decision, { decision: "ask", source: "always" });
  assert.equal(decideApproval(tool, { readOnly: true, confirmTools: false, confirmToolsSkip: new Set(["run_shell_elevated"]), approval: "never", shell: "powershell", alwaysConfirm: true }).decision, "ask");
  const deny = parseRules({ rules: [{ tool: "run_shell_elevated", decision: "deny" }] }).rules;
  assert.equal(decideApproval(tool, { readOnly: false, confirmTools: false, rules: deny, shell: "powershell", alwaysConfirm: true }).decision, "deny");
  // Risk findings ride along with the always-ask decision.
  const risky = decideApproval({ name: "run_shell_elevated", args: { command: "Remove-Item -Recurse -Force C:\\Windows\\Temp\\x" } },
    { readOnly: false, confirmTools: false, rules: [], shell: "powershell", alwaysConfirm: true });
  assert.equal(risky.decision, "ask");
  assert.ok(risky.risk.findings.length > 0);
});

test("the desktop approval shows Runs as Administrator, defaults to Deny and never offers Always allow", async () => {
  const events = [];
  const ui = createDesktopUI((event) => events.push(event));
  const pending = ui.confirmTool({ name: "run_shell_elevated", args: { command: "Get-Service" }, elevated: true }, { allowAlways: true, elevated: true });
  const prompt = events.find((event) => event.type === "prompt");
  assert.equal(prompt.elevated, true);
  assert.equal(prompt.allowAlways, false);
  assert.equal(prompt.title, "Run as Administrator?");
  const view = approvalView(prompt);
  assert.equal(view.elevated, true);
  assert.equal(view.allowAlways, false);
  assert.equal(view.defaultAction, "deny");
  assert.equal(ui.answer(prompt.id, "always"), true);
  assert.equal(await pending, false, "'always' is not accepted for an elevated command");
  ui.adminSession({ active: true });
  assert.deepEqual(events.filter((event) => event.type === "admin-session").map((event) => event.active), [true]);
  ui.close();
});

test("the REPL marks elevated approvals with [ADMIN]", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let output = "";
  stdout.on("data", (chunk) => { output += chunk.toString(); });
  const ui = createReplUI({ stdin, stdout });
  try {
    const answer = ui.confirmTool({ name: "run_shell_elevated", args: { command: "Get-Service" }, elevated: true });
    stdin.write("n\n");
    assert.equal(await answer, false);
    const text = stripVTControlCharacters(output);
    assert.match(text, /\[ADMIN\] Approve command as Administrator\?/);
    assert.match(text, /Runs as Administrator/);
  } finally { ui.close(); }
});

test("verifyHelper refuses a helper that is not elevated or not the launched process", async () => {
  // Whichever PowerShell the resolver picked is the one launched and verified.
  for (const host of [
    powerShellHost({ ProgramFiles: "C:\\Program Files", SystemRoot: "C:\\Windows" }, () => true),
    powerShellHost({ ProgramFiles: "C:\\Program Files", SystemRoot: "C:\\Windows" }, () => false),
  ]) {
    const inspect = async () => ({ me: "S-1-5-21-1", found: true, name: host.image, path: host.path, parent: 100, owner: null });
    const good = { pid: 5, elevated: true, user_sid: "S-1-5-21-1" };
    await verifyHelper(good, { launcherPid: 100, inspect, host });
    // A non-elevated caller may not read an elevated process's path: the image name then decides.
    await verifyHelper(good, { launcherPid: 100, inspect: async () => ({ ...(await inspect()), path: "" }), host });
    // The path is compared as Windows does, without regard to case.
    await verifyHelper(good, { launcherPid: 100, inspect: async () => ({ ...(await inspect()), path: host.path.toUpperCase() }), host });
    const refuse = (info, options = {}) => assert.rejects(verifyHelper(info, { launcherPid: 100, inspect, host, ...options }), (error) => error.code === "verification_failed");
    await refuse({ ...good, elevated: false });
    await refuse({ ...good, user_sid: "S-1-5-21-2" });
    await refuse(good, { launcherPid: 101 });
    await refuse(good, { inspect: async () => ({ me: "S-1-5-21-1", found: true, name: "cmd.exe", parent: 100 }) });
    await refuse(good, { inspect: async () => ({ ...(await inspect()), owner: "S-1-5-18" }) });
    // The other edition's PowerShell is not the one that was launched.
    const other = host.image === "pwsh.exe" ? "powershell.exe" : "pwsh.exe";
    await refuse(good, { inspect: async () => ({ ...(await inspect()), name: other, path: "" }) });
    // A program of the same name in another folder (one the user can change) is refused.
    await refuse(good, { inspect: async () => ({ ...(await inspect()), path: `C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\${host.image}` }) });
    // Only a test launcher skips the elevation check.
    await verifyHelper({ ...good, elevated: false }, { launcherPid: 100, inspect, host, requireElevated: false });
  }
});

// --- real helper (Windows) ---------------------------------------------------

test("the helper connects through the elevated launch path; commands run and state persists", { skip: !windows }, async () => {
  const ui = { adminSession: (view) => ui.seen.push(view.active), seen: [] };
  const state = newState(ui);
  const first = await runElevated(state, "$edithAdminValue = 41; Write-Output 'hello'; cmd /c echo native-output");
  assert.equal(first.exit_code, 0, first.error ?? first.stderr);
  assert.match(first.stdout, /hello/);
  assert.match(first.stdout, /native-output/, "native programs write through the redirected output pipe");
  assert.equal(first.elevated, true);
  assert.match(first.shell, /elevated \(Administrator\)/);
  const second = await runElevated(state, "Write-Output ($edithAdminValue + 1); exit 7");
  assert.match(second.stdout, /42/);
  assert.equal(second.exit_code, 7);
  assert.equal(launches.length, 1, "one helper (one UAC prompt) per chat");
  assert.match(launches[0].file, /cmd\.exe$/i);
  const status = await elevatedSessionStatus(state);
  assert.equal(status.active, true);
  assert.equal(status.commands_run, 2);
  assert.ok(isAlive(status.pid));
  assert.deepEqual(ui.seen, [true]);
  const closed = await closeElevatedSession(state, "user");
  assert.equal(closed.closed, true);
  assert.ok(await waitUntil(() => !isAlive(status.pid)), "helper process ended");
  assert.deepEqual(ui.seen, [true, false]);
});

test("elevated errors render like a console, without the session wrapper", { skip: !windows }, async () => {
  const state = newState();
  const soft = await runElevated(state, "$ErrorActionPreference = 'Continue'\nGet-Item -LiteralPath C:\\definitely-missing-edith-admin\n'after'");
  assert.equal(soft.exit_code, 0, soft.stderr);
  assert.match(soft.stderr, /Get-Item : Cannot find path[\s\S]*At line:2 char:1/);
  const hard = await runElevated(state, "Write-Error 'admin-failure'");
  assert.equal(hard.exit_code, 1);
  assert.match(hard.stderr, /^admin-failure/);
  for (const result of [soft, hard]) assert.doesNotMatch(result.stderr, /__edith|FromBase64String|\$ProgressPreference/);
});

test("a wrong token is rejected, and the pipes accept no second connection", { skip: !windows }, async () => {
  let names = null;
  let wrongToken = null;
  configureElevationForTests({
    launch: async (request) => {
      names = pipeNamesOf(request.args);
      // An impostor with a wrong token is dropped before the helper starts.
      wrongToken = await probePipe(names.control, `${"0".repeat(64)}\n`);
      return startHelperWithoutElevation(request);
    },
  });
  const state = newState();
  const result = await runElevated(state, "Write-Output still-works");
  assert.equal(result.exit_code, 0, result.error);
  assert.match(result.stdout, /still-works/);
  assert.equal(wrongToken, "closed");
  // After the handshake every server is closed: a second client is never
  // served (no instance accepts it, or it is dropped).
  for (const name of [names.control, names.out, names.err]) {
    assert.ok(["refused", "unserved", "closed"].includes(await probePipe(name, "x\n")), name);
  }
  // The session is unaffected by those attempts.
  assert.match((await runElevated(state, "Write-Output after-probe")).stdout, /after-probe/);
  await closeElevatedSession(state);
});

test("a declined UAC prompt returns a clear result and runs nothing; counts stay content-free", { skip: !windows }, async () => {
  configureElevationForTests({ launch: async () => { throw new Error("This command cannot be run due to the error: The operation was canceled by the user."); } });
  const before = diagnosticEvents().length;
  const state = newState();
  const result = await runElevated(state, MARK);
  assert.equal(result.elevation, "declined");
  assert.equal(result.not_executed, true);
  assert.match(result.error, /UAC prompt was declined/);
  assert.equal(existsSync(marker), false);
  assert.equal(state.session?.running ?? false, false);
  const events = diagnosticEvents().slice(before).filter((event) => event.event === "elevation");
  assert.deepEqual(events.map((event) => event.outcome), ["requested", "declined"]);
  assert.doesNotMatch(JSON.stringify(events), /admin-marker|New-Item/);
});

test("no UAC prompt while the screen is locked", { skip: !windows }, async () => {
  setScreenLocked(true, "test");
  try {
    const result = await runElevated(newState(), MARK);
    assert.equal(result.elevation, "screen_locked");
    assert.match(result.error, /screen is locked/);
    assert.equal(launches.length, 0);
    assert.equal(existsSync(marker), false);
  } finally { setScreenLocked(false, "test"); }
});

test("the idle timeout closes the helper and its process ends", { skip: !windows }, async () => {
  useTestLauncher({ idleMs: 1_500 });
  const ui = { adminSession: (view) => ui.seen.push(view.active), seen: [] };
  const state = newState(ui);
  const result = await runElevated(state, "Write-Output $PID");
  assert.equal(result.exit_code, 0, result.error);
  const pid = Number(result.stdout.trim());
  assert.ok(isAlive(pid));
  assert.ok(await waitUntil(() => !isAlive(pid), 15_000), "helper process gone after the idle timeout");
  assert.ok(await waitUntil(() => ui.seen.at(-1) === false, 5_000));
  assert.equal((await elevatedSessionStatus(state)).active, false);
  assert.ok(diagnosticEvents().some((event) => event.event === "elevation" && event.outcome === "closed" && event.kind === "idle"));
});

test("run_shell_elevated always asks (CONFIRM_TOOLS off, exact allow rule) and runs only after approval", { skip: !windows }, async () => {
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "run_shell_elevated", command: `^${MARK.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, decision: "allow" }] }));
  rmSync(marker, { force: true });
  const { ui, result } = await runTool("run_shell_elevated", { command: MARK }, mockUi(true));
  assert.equal(ui.approvals.length, 1);
  const { tool, options } = ui.approvals[0];
  assert.equal(tool.elevated, true);
  assert.equal(options.elevated, true);
  assert.equal(options.allowAlways, false);
  assert.equal(result.exit_code, 0, result.error);
  assert.equal(result.elevated, true);
  assert.equal(existsSync(marker), true);
  assert.deepEqual(ui.admin, [true, false], "the indicator turned on, and off when the chat quit");
  rmSync(marker, { force: true });
});

test("a denied elevated command runs nothing and starts no helper", { skip: !windows }, async () => {
  rmSync(marker, { force: true });
  const { ui, result } = await runTool("run_shell_elevated", { command: MARK }, mockUi(false));
  assert.equal(ui.approvals.length, 1);
  assert.equal(result.denied, true);
  assert.equal(existsSync(marker), false);
  assert.equal(launches.length, 0);
});

test("risky elevated commands show their findings in the approval", { skip: !windows }, async () => {
  const command = `${MARK}; Remove-Item -Recurse -Force .\\edith-missing-folder -ErrorAction SilentlyContinue`;
  rmSync(marker, { force: true });
  const { ui, result } = await runTool("run_shell_elevated", { command }, mockUi(false));
  assert.equal(ui.approvals.length, 1);
  const { tool, options } = ui.approvals[0];
  assert.ok(tool.risk.findings.some((finding) => finding.category === "destructive"));
  assert.deepEqual(options.risk, tool.risk);
  assert.equal(options.elevated, true);
  assert.equal(result.denied, true);
  assert.equal(existsSync(marker), false);
});

test("syntax errors are blocked before approval or elevation", { skip: !windows }, async () => {
  const { ui, result } = await runTool("run_shell_elevated", { command: "if ($true) { Write-Output 'unclosed'" }, mockUi(true));
  assert.equal(ui.approvals.length, 0);
  assert.equal(result.not_executed, true);
  assert.ok(result.syntax_errors.length > 0);
  assert.equal(launches.length, 0);
});

test("headless runs refuse elevated commands without asking", { skip: !windows }, async () => {
  const ui = createHeadlessUI();
  let asked = 0;
  ui.confirmTool = async () => { asked++; return true; };
  const { result } = await runTool("run_shell_elevated", { command: MARK }, ui, { headless: true });
  assert.equal(asked, 0);
  assert.equal(result.not_executed, true);
  assert.match(result.error, /unattended run/);
  assert.equal(launches.length, 0);
  // The JS API refuses too.
  const api = await runElevated(newState({ headless: true }), MARK);
  assert.equal(api.elevation, "headless");
  assert.equal(launches.length, 0);
  assert.equal(existsSync(marker), false);
});

test("quitting the chat closes its helper", { skip: !windows }, async () => {
  const { result, agent } = await runTool("run_shell_elevated", { command: "Write-Output $PID" }, mockUi(true), {}, { quit: false });
  assert.equal(result.exit_code, 0, result.error);
  const pid = Number(result.stdout.trim());
  assert.ok(isAlive(pid));
  await agent.quit();
  assert.ok(await waitUntil(() => !isAlive(pid)), "helper process ended with the chat");
});

test("admin_session status and close, and the tools are offered with guidance on Windows", { skip: !windows }, async () => {
  const names = TOOL_DEFINITIONS.map((definition) => definition.function.name);
  assert.ok(names.includes("run_shell_elevated") && names.includes("admin_session"));
  const definition = TOOL_DEFINITIONS.find((item) => item.function.name === "run_shell_elevated");
  assert.equal(definition.alwaysConfirm, true);
  assert.match(buildRuntimeContext("native", "", false, [], TOOL_DEFINITIONS, {}), /Access is denied/);
  const { result } = await runTool("admin_session", { action: "status" }, mockUi(true));
  assert.equal(result.active, false);
  const closed = await runTool("admin_session", { action: "close" }, mockUi(true));
  assert.equal(closed.result.closed, false);
});

test("cancelling a running elevated command stops it and keeps the session", { skip: !windows }, async () => {
  const state = newState();
  assert.equal((await runElevated(state, "$edithKept = 'kept'")).exit_code, 0);
  const controller = new AbortController();
  const started = Date.now();
  setTimeout(() => controller.abort(), 1_000);
  const cancelled = await runElevated(state, "Start-Sleep -Seconds 30", { signal: controller.signal });
  assert.equal(cancelled.cancelled, true);
  assert.ok(Date.now() - started < 15_000);
  assert.match((await runElevated(state, "Write-Output $edithKept")).stdout, /kept/);
  assert.equal(launches.length, 1);
  await closeElevatedSession(state);
});

test("/new closes the chat's helper", { skip: !windows }, async () => {
  const { result, agent } = await runTool("run_shell_elevated", { command: "Write-Output $PID" }, mockUi(true), {}, { quit: false });
  const pid = Number(result.stdout.trim());
  assert.ok(isAlive(pid));
  await agent.submit("/new");
  assert.ok(await waitUntil(() => !isAlive(pid)), "helper process ended on /new");
  await agent.quit();
});

test("desktop chats: elevated prompt, Admin session indicator and closeAdmin", { skip: !windows }, async () => {
  const { createChatManager } = await import("../src/desktop/chats.js");
  const events = [];
  let round = 0;
  const manager = createChatManager({
    createAgent, send: (event) => events.push(event),
    agentDependencies: {
      loadCustomTools: async () => [],
      executeLlmCall: async () => (round++ === 0 ? callsWith("run_shell_elevated", { command: "Write-Output $PID" }) : final()),
    },
  });
  const chatId = manager.start();
  assert.ok(await waitUntil(() => manager.configured && manager.get(chatId).agent.ready));
  const run = manager.submit(chatId, "check services").done;
  assert.ok(await waitUntil(() => events.some((event) => event.chatId === chatId && event.type === "prompt")));
  const prompt = events.find((event) => event.chatId === chatId && event.type === "prompt");
  assert.equal(prompt.elevated, true);
  assert.equal(prompt.allowAlways, false);
  assert.equal(manager.answer(chatId, prompt.id, "approve"), true);
  await run;
  const summary = () => manager.list().chats.find((chat) => chat.id === chatId);
  assert.equal(summary().admin, true);
  const toolResult = JSON.parse(manager.get(chatId).agent.conversation.find((message) => message.role === "tool").content);
  const pid = Number(toolResult.stdout.trim());
  assert.ok(isAlive(pid));
  assert.equal(await manager.closeAdmin(chatId), true);
  assert.equal(summary().admin, false);
  assert.ok(await waitUntil(() => !isAlive(pid)));
  assert.equal(await manager.closeAdmin(chatId), false);
  await assert.rejects(() => manager.closeAdmin("chat-nothex"), /Invalid chat/);
  await manager.quitAll();
});

// A same-user process can set %ProgramW6432% and %ProgramFiles% (HKCU\Environment)
// to a folder holding its own PowerShell\7\pwsh.exe; the helper the user
// approves must still be the one under the Program Files Windows records (#981).
test("the elevated helper is never a pwsh.exe from a folder the environment names", { skip: !windows }, async (t) => {
  const planted = join(fixture, "planted-program-files");
  mkdirSync(join(planted, "PowerShell", "7"), { recursive: true });
  writeFileSync(join(planted, "PowerShell", "7", "pwsh.exe"), "");
  const saved = { ProgramW6432: process.env.ProgramW6432, ProgramFiles: process.env.ProgramFiles };
  t.after(() => { for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
  process.env.ProgramW6432 = planted;
  process.env.ProgramFiles = planted;
  configureElevationForTests({ launch: async (request) => { launches.push(request); throw new Error("stopped by the test"); } });
  const result = await runElevated(newState(), "Write-Output never-runs");
  assert.equal(result.not_executed, true);
  assert.equal(launches.length, 1);
  assert.ok(!launches[0].args.toLowerCase().includes(planted.toLowerCase()), launches[0].args);
  const { elevatedPowerShellHost } = await import("../src/windows-system.js");
  assert.ok(launches[0].args.includes(`"${elevatedPowerShellHost().path}"`), launches[0].args);
});
