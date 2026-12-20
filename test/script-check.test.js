// PowerShell script checking: the shared parse worker, the run_shell syntax
// gate and AST findings, and the check_script tool. Parser tests need
// Windows (the worker runs in the host PowerShell: PowerShell 7 when it is
// installed, else Windows PowerShell 5.1) and skip elsewhere; tests that
// depend on the host's edition check scriptHost(). The PowerShell 7 worker
// tests also run wherever a pwsh is on PATH.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";
import { recordingUi } from "./helpers/agent-ui.js";

// HOME and the workspace are set before src/ is imported; after the tests
// the harness runs the teardowns below, restores the environment and
// removes the folder with retries (a child can still hold it on Windows).
const harness = fixtureHome("script-check", { workspace: true });
const { root: fixture, workspace } = harness;
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR, APPROVALS_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { callsWith, final, scripted } = await import("./helpers/model-replies.js");
const { decideApproval, preflightShell } = await import("../src/approvals.js");
const { classifyCommand, classifyParsedCommands } = await import("../src/command-safety.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { TOOL_DEFINITIONS, isReadOnlyTool } = await import("../src/tool-definitions.js");
const scriptCheck = await import("../src/script-check.js");
const { parsePowerShell, checkScript, preflightShellCommand, configureScriptCheck, scriptCheckOptions, parseWorkerInfo, disposeScriptCheck,
  scriptHost, syntaxErrorsFor, powerShellCliScript, requiredTarget, targetForEdition, hostTarget } = scriptCheck;

const WINDOWS = process.platform === "win32";
const windowsOnly = { skip: !WINDOWS && "needs Windows PowerShell" };
// The edition of the PowerShell the worker runs in on this machine.
const CORE_HOST = scriptHost().edition === "core";

mkdirSync(CONFIG_DIR);
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
const defaults = scriptCheckOptions();
beforeEach(() => {
  writeFileSync(CONFIG_PATH, baseConfig); rmSync(APPROVALS_PATH, { force: true });
  configureScriptCheck({ gateTimeoutMs: defaults.gateTimeoutMs, startGateTimeoutMs: defaults.startGateTimeoutMs, platform: defaults.platform,
    edition: defaults.edition, label: defaults.label });
});
harness.teardown(() => {
  disposeScriptCheck();
});

const marker = join(workspace, "marker.txt");
const categories = (findings) => findings.map((finding) => finding.category);
const labels = (findings) => findings.map((finding) => finding.label);

function mockUi() {
  const ui = recordingUi();
  ui.approvals = [];
  ui.confirmTool = async (tool, options) => { ui.approvals.push({ tool, options }); return false; };
  return ui;
}
async function runTool(name, args, ui = mockUi()) {
  rmSync(marker, { force: true });
  const agent = createAgent(ui, { executeLlmCall: scripted(callsWith(name, args), final()), loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("do it");
  const results = agent.conversation.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  agent.quit();
  return { ui, result: results[0] };
}

// --- Platform fallback -------------------------------------------------------

test("off Windows (or with no powershell.exe) the parser reports itself unavailable", async () => {
  configureScriptCheck({ platform: "linux" });
  assert.deepEqual(Object.keys(await parsePowerShell("Get-Item x")), ["available", "reason"]);
  assert.equal((await parsePowerShell("Get-Item x")).available, false);
  assert.equal(await preflightShell({ name: "run_shell", args: { command: "Get-Item x" } }, { shell: "powershell" }), null);
  const report = await checkScript({ text: "Stop-Process -Name chrome" });
  assert.equal(report.available, false);
  assert.ok(labels(report.risks).includes("Kills processes"), "the pattern rules still run");
});

test("a missing powershell.exe is reported as unavailable, not thrown", windowsOnly, async () => {
  configureScriptCheck({ executable: join(fixture, "no-such-powershell.exe") });
  try {
    const parsed = await parsePowerShell("Get-Item x", { timeoutMs: 10_000 });
    assert.equal(parsed.available, false);
    assert.match(parsed.reason, /unavailable/);
  } finally {
    configureScriptCheck({ executable: defaults.executable });
  }
});

test("bash commands are not sent to the PowerShell parser", async () => {
  assert.equal(await preflightShell({ name: "run_shell", args: { command: "ls &&" } }, { shell: "bash" }), null);
  assert.equal(await preflightShell({ name: "edit_file", args: { path: "x" } }, { shell: "powershell" }), null);
});

// --- Parser and worker -------------------------------------------------------

test("parse latency: cold start and warm requests", windowsOnly, async (t) => {
  disposeScriptCheck();
  let started = Date.now();
  const cold = await parsePowerShell("Get-ChildItem | Where-Object { $_.Length -gt 1kb }");
  const coldMs = Date.now() - started;
  assert.equal(cold.available, true);
  const warm = [];
  for (let i = 0; i < 10; i++) {
    started = Date.now();
    assert.equal((await parsePowerShell(`Get-Item item${i}; Remove-Item -Recurse x${i}`)).ok, true);
    warm.push(Date.now() - started);
  }
  warm.sort((a, b) => a - b);
  t.diagnostic(`parse latency: cold ${coldMs} ms, warm median ${warm[5]} ms, max ${warm[9]} ms`);
  assert.ok(warm[5] < 2_000);
});

test("aliases resolve statically: ri -r is Remove-Item -Recurse", windowsOnly, async () => {
  const parsed = await parsePowerShell("ri -r .\\build; gci | ? { $_.Name }");
  assert.equal(parsed.ok, true);
  const [remove] = parsed.commands;
  assert.equal(remove.name, "ri");
  assert.equal(remove.resolved, "Remove-Item");
  assert.equal(remove.alias, true);
  assert.deepEqual(remove.elements[0], { kind: "parameter", name: "r" });
  assert.ok(parsed.commands.some((command) => command.name === "?" && command.resolved === "Where-Object"));
  assert.ok(labels(classifyParsedCommands(parsed, { cwd: workspace, workspace }).findings).includes("Deletes files recursively"));
});

test("splatted parameters are expanded from the hashtable literal", windowsOnly, async () => {
  const command = "$p = @{ Path = '.\\build'; Recurse = $true }; Remove-Item @p";
  assert.equal(classifyCommand(command, { shell: "powershell", cwd: workspace, workspace }).risky, false, "the text scanner cannot see it");
  const parsed = await parsePowerShell(command);
  const splat = parsed.commands.find((item) => item.resolved === "Remove-Item").elements[0];
  assert.equal(splat.kind, "splat");
  assert.deepEqual(splat.entries.map((entry) => entry.name), ["Path", "Recurse"]);
  assert.ok(labels(classifyParsedCommands(parsed, { cwd: workspace, workspace }).findings).includes("Deletes files recursively"));
  const off = await parsePowerShell("$p = @{ Path = '.\\build'; Recurse = $false }; Remove-Item @p");
  assert.equal(classifyParsedCommands(off, { cwd: workspace, workspace }).risky, false);
});

test("a command line given to Start-Process is classified on the parser path too", windowsOnly, async () => {
  const context = { cwd: workspace, workspace };
  for (const [command, expected] of [
    ["Start-Process cmd -NoNewWindow -Wait -ArgumentList '/c rd /s /q C:\\Users\\me\\Documents'", "Deletes files recursively"],
    ["Start-Process cmd -NoNewWindow -ArgumentList '/c', 'rd /s /q C:\\Users\\me\\Documents'", "Deletes files recursively"],
    ["Start-Process cmd -NoNewWindow -ArgumentList @('/c', 'rd /s /q C:\\Users\\me\\Documents')", "Deletes files recursively"],
    ["$a = @{ FilePath = 'shutdown'; ArgumentList = '/r /t 0'; NoNewWindow = $true }; Start-Process @a", "Shuts down, restarts or logs off"],
  ]) {
    const found = labels(classifyParsedCommands(await parsePowerShell(command), context).findings);
    assert.ok(found.includes(expected), `${command} => ${found.join(" | ") || "nothing"}`);
  }
  const harmless = await parsePowerShell("Start-Process git -ArgumentList 'status','--short' -NoNewWindow -Wait");
  assert.deepEqual(classifyParsedCommands(harmless, context).findings, []);
});

test("dynamic invocation is reported and flagged; & $exe is reported only", windowsOnly, async () => {
  const parsed = await parsePowerShell("& (\"Remove\" + \"-Item\") x; iex $code; & $exe; iex 'Get-Date'; [scriptblock]::Create($s)");
  const kinds = parsed.dynamic.map((item) => item.kind);
  assert.deepEqual(kinds.sort(), ["call-operator", "call-operator", "invoke-expression", "invoke-expression", "scriptblock-create"].sort());
  const findings = classifyParsedCommands(parsed, { cwd: workspace, workspace }).findings;
  assert.ok(labels(findings).includes("Runs dynamically built code"));
  const variableOnly = await parsePowerShell("& $exe --version");
  assert.equal(classifyParsedCommands(variableOnly, { cwd: workspace, workspace }).risky, false);
});

test("& $v with a name the script builds, aliases, default parameters and shadowing functions are flagged (#903)", windowsOnly, async () => {
  const context = { cwd: workspace, workspace };
  const found = async (command) => labels(classifyParsedCommands(await parsePowerShell(command), context).findings);
  for (const command of ["$c = \"Stop-\" + \"Computer\"; & $c -Force", "$c = 'x'; $c += 'y'; & $c", "Set-Variable c ('Stop-' + 'Computer'); & $c",
    "function f([string]$cmd) { & $cmd }", "foreach ($t in Get-ChildItem *.exe) { & $t }", "gci *.exe | % { & $_ }", "$r = 'x'; [ref]$r | Out-Null; . $r"]) {
    assert.ok((await found(command)).includes("Runs dynamically built code"), command);
  }
  assert.ok((await found("$c = 'Stop-Computer'; & $c -Force")).includes("Shuts down, restarts or logs off"));
  // An alias in the assigned text is resolved: ri is Remove-Item.
  assert.ok((await found("$c = 'ri'; & $c C:\\Windows\\x -Recurse")).includes("Deletes files recursively"));
  for (const command of ["Set-Alias git Stop-Computer", "function Get-ChildItem { 'x' }", "function dir { 'x' }"]) {
    assert.ok((await found(command)).includes("Redefines commands or their defaults"), command);
  }
  for (const command of ["& $exe --version", "$exe = 'C:\\Program Files\\Git\\cmd\\git.exe'; & $exe status",
    "foreach ($t in 'git', 'node') { & $t --version }", "function Get-OrionFixtureSize { 1 }; Get-OrionFixtureSize",
    "$exe = 'C:\\tools\\x.exe'; if (Test-Path $exe) { & $exe }"]) {
    assert.deepEqual(await found(command), [], command);
  }
  // Across two calls of one session: the first is flagged, as the second cannot be.
  const decide = async (command) => {
    const preflight = await preflightShell({ name: "run_shell", args: { command } }, { shell: "powershell", workspace });
    return decideApproval({ name: "run_shell", args: { command } }, { readOnly: false, confirmTools: false, rules: [], shell: "powershell", workspace,
      parsedFindings: preflight?.findings }).decision;
  };
  assert.equal(await decide("$PSDefaultParameterValues['Remove-Item:Recurse'] = $true"), "ask");
  assert.equal(await decide("$c = \"Stop-\" + \"Computer\"; & $c -Force"), "ask");
  assert.equal(await decide("Set-Alias git Stop-Computer"), "ask");
});

test(".NET API use is matched against the same rule tables", windowsOnly, async () => {
  const parsed = await parsePowerShell("Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('x')");
  assert.ok(parsed.types.some((type) => type.name === "System.Windows.Forms.SendKeys" && type.member === "SendWait"));
  assert.ok(categories(classifyParsedCommands(parsed, { cwd: workspace, workspace }).findings).includes("desktop_takeover"));
});

const PS7_ONLY = ["git status && echo ok", "$a ?? 'b'", "$x ? 1 : 2", "a || b", "$a ??= 3", "Get-Date &"];

test("PowerShell 7-only syntax is a 5.1 parse error marked ps7, and valid in the 7 parser", windowsOnly, async () => {
  for (const text of PS7_ONLY) {
    const parsed = await parsePowerShell(text);
    if (CORE_HOST) {
      assert.equal(parsed.ok, true, text);
      assert.ok(parsed.ps7Syntax.length >= 1, text);
    } else {
      assert.equal(parsed.ok, false, text);
      assert.ok(parsed.errors.every((error) => error.ps7), text);
    }
    const for51 = syntaxErrorsFor(parsed, "5.1");
    assert.ok(for51.length >= 1 && for51.every((error) => error.ps7), text);
    assert.deepEqual(syntaxErrorsFor(parsed, "7"), [], text);
  }
  const plain = await parsePowerShell("if ($x { }");
  assert.equal(plain.errors.some((error) => error.ps7), false);
  assert.ok(syntaxErrorsFor(plain, "7").length >= 1);
});

test("the worker never runs what it parses (including using module and #Requires)", windowsOnly, async () => {
  const dir = mkdtempSync(join(fixture, "noexec-"));
  const ran = join(dir, "ran.txt");
  const imported = join(dir, "imported.txt");
  const module = join(dir, "Side.psm1");
  writeFileSync(module, `Set-Content -LiteralPath '${imported}' -Value 1\n`);
  const text = `using module '${module}'\n#Requires -Modules '${module}'\nImport-Module '${module}'\n`
    + `Set-Content -LiteralPath '${ran}' -Value 1\nNew-Item -ItemType File -Path '${ran}.2' | Out-Null\n`
    + `$(Set-Content -LiteralPath '${ran}.3' -Value 1)\n`;
  const parsed = await parsePowerShell(text, { resolveTypes: true });
  assert.equal(parsed.ok, true);
  await checkScript({ text });
  await preflightShellCommand(text, { cwd: dir, workspace });
  for (const path of [ran, `${ran}.2`, `${ran}.3`, imported]) assert.equal(existsSync(path), false, path);
});

test("a killed worker is restarted on the next request", windowsOnly, async () => {
  await parsePowerShell("Get-Date");
  const { pid } = parseWorkerInfo();
  assert.ok(pid);
  process.kill(pid);
  for (let i = 0; i < 50 && parseWorkerInfo().pid === pid; i++) await new Promise((resolve) => setTimeout(resolve, 100));
  const parsed = await parsePowerShell("Get-Date");
  assert.equal(parsed.available, true);
  assert.notEqual(parseWorkerInfo().pid, pid);
});

// Big enough that parsing and serializing it takes far longer than 50 ms.
const SLOW_SCRIPT = Array.from({ length: 3000 }, (_, i) => `Get-Item -Path "C:\\x${i}" -Force | Where-Object { $_.Name -like '*${i}*' }`).join("\n");

test("a request that overruns its timeout falls back and the worker recovers", windowsOnly, async () => {
  await parsePowerShell("Get-Date");
  const { pid } = parseWorkerInfo();
  const slow = await parsePowerShell(SLOW_SCRIPT, { timeoutMs: 50 });
  assert.equal(slow.available, false);
  assert.equal(slow.timeout, true);
  assert.equal((await parsePowerShell("Get-Date")).available, true);
  assert.notEqual(parseWorkerInfo().pid, pid, "the busy worker was replaced");
});

// A stand-in worker run by Node: ready at once (after READY_DELAY_MS when
// that is set), never answers a request whose text contains HANG, reports
// && as PowerShell 7-only syntax the way the PowerShell 7 worker does, and
// records the environment it was given.
const FAKE_WORKER = join(fixture, "fake-worker.mjs");
const FAKE_WORKER_ENV = join(fixture, "fake-worker-env.json");
writeFileSync(FAKE_WORKER, `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(FAKE_WORKER_ENV)}, JSON.stringify(Object.keys(process.env)));
const send = (reply) => process.stdout.write("\\u0001EDITH " + JSON.stringify(reply) + "\\n");
setTimeout(() => send({ id: 0, ok: true }), Number(process.argv[2] ?? 0));
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  const text = Buffer.from(request.textB64, "base64").toString("utf8");
  if (text.includes("HANG")) return;
  const chain = text.indexOf("&&");
  send({ id: request.id, ok: true, result: chain >= 0 ? { ps7Syntax: [{ kind: "pipeline-chain", text: "&&", line: 1, column: chain + 1 }] } : {} });
});
`);

async function withFakeWorker(run, { readyDelayMs = 0, ...changes } = {}) {
  configureScriptCheck({ executable: process.execPath, workerArguments: [FAKE_WORKER, String(readyDelayMs)], platform: "win32", ...changes });
  try { return await run(); }
  finally {
    configureScriptCheck({ executable: defaults.executable, workerArguments: undefined, platform: defaults.platform, edition: defaults.edition,
      label: defaults.label, gateTimeoutMs: defaults.gateTimeoutMs, startGateTimeoutMs: defaults.startGateTimeoutMs });
  }
}

const CORE = { edition: "core", label: "PowerShell 7 (pwsh.exe)" };
const DESKTOP = { edition: "desktop", label: "Windows PowerShell 5.1 (powershell.exe)" };

test("the run_shell gate follows the host: && runs in PowerShell 7 and is blocked, with the hint, in Windows PowerShell 5.1", async () => {
  await withFakeWorker(async () => {
    const gate = await preflightShellCommand("git status && git log -1", { cwd: workspace, workspace });
    assert.equal(gate.available, true);
    assert.equal(gate.blocked, false);
  }, CORE);
  await withFakeWorker(async () => {
    const gate = await preflightShellCommand("git status && git log -1", { cwd: workspace, workspace });
    assert.equal(gate.blocked, true);
    assert.equal(gate.errors[0].ps7, true);
    assert.equal(gate.errors[0].column, 12);
    assert.match(gate.message, /pipeline chain operator \('&&'\) needs PowerShell 7/);
    assert.match(gate.message, /run_shell runs Windows PowerShell 5\.1 \(powershell\.exe\) here/);
    assert.match(gate.message, /no &&, \|\|, \?\?/);
  }, DESKTOP);
});

test("check_script defaults to the host's PowerShell and still checks an explicit 5.1", async () => {
  await withFakeWorker(async () => {
    const report = await checkScript({ text: "git status && git log -1" });
    assert.equal(report.target_version, "7");
    assert.deepEqual(report.errors, []);
    assert.equal(report.ok, true, report.summary);
    const for51 = await checkScript({ text: "git status && git log -1", target_version: "5.1" });
    assert.equal(for51.ok, false);
    assert.equal(for51.errors.length, 1);
    assert.ok(for51.compatibility.some((issue) => issue.issue === "'&&' is PowerShell 7-only syntax" && issue.requires === "7"));
  }, CORE);
  await withFakeWorker(async () => {
    assert.equal((await checkScript({ text: "Get-Date" })).target_version, "5.1");
  }, DESKTOP);
});

test("the gate waits longer for the worker's first start, then keeps its short deadline", async () => {
  await withFakeWorker(async () => {
    disposeScriptCheck();
    const first = await preflightShellCommand("Get-Date", { cwd: workspace, workspace });
    assert.equal(first.available, true, "a slow first start is waited for");
    assert.equal(parseWorkerInfo().ready, true);
    const started = Date.now();
    const busy = await preflightShellCommand("HANG", { cwd: workspace, workspace });
    assert.equal(busy.available, false, "a running worker gets the short deadline");
    assert.ok(Date.now() - started < 3_000);
  }, { ...CORE, readyDelayMs: 600, gateTimeoutMs: 100, startGateTimeoutMs: 10_000 });
});

test("a worker that never becomes ready is replaced independently of short request timeouts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await withFakeWorker(async () => {
    const first = parsePowerShell("Get-Date", { timeoutMs: 100 });
    const { pid } = parseWorkerInfo();
    t.mock.timers.tick(100);
    assert.equal((await first).timeout, true);
    assert.equal(parseWorkerInfo().pid, pid, "a short request cannot cut off a slow startup");
    t.mock.timers.tick(60_000);
    assert.equal(parseWorkerInfo().running, false);
    const next = parsePowerShell("Get-Date", { timeoutMs: 100 });
    assert.ok(parseWorkerInfo().running);
    assert.notEqual(parseWorkerInfo().pid, pid);
    t.mock.timers.tick(100);
    assert.equal((await next).timeout, true);
  }, { readyDelayMs: 120_000 });
});

test("disposing a worker while a parse is queued does not start a replacement", async () => {
  await withFakeWorker(async () => {
    const queued = parsePowerShell("Get-Date");
    assert.equal(parseWorkerInfo().queued, 1);
    disposeScriptCheck();
    assert.equal((await queued).available, false);
    assert.equal(parseWorkerInfo().running, false);
  }, { readyDelayMs: 120_000 });
});

test("the host decides the default target; #Requires decides what a script needs", () => {
  assert.equal(targetForEdition("core"), "7");
  assert.equal(targetForEdition("desktop"), "5.1");
  configureScriptCheck(CORE);
  assert.deepEqual(scriptHost(), { ...CORE, target: "7" });
  assert.equal(hostTarget(), "7");
  configureScriptCheck(DESKTOP);
  assert.equal(hostTarget(), "5.1");
  assert.equal(requiredTarget({ editions: ["Desktop"] }), "5.1");
  assert.equal(requiredTarget({ editions: ["Core"] }), "7");
  assert.equal(requiredTarget({ editions: ["Desktop", "Core"] }), null);
  assert.equal(requiredTarget({ editions: [], version: "7.2" }), "7");
  assert.equal(requiredTarget({ editions: [], version: "5.1" }), null);
  assert.equal(requiredTarget({}), null);
});

test("syntaxErrorsFor: 7-only syntax counts in 5.1 and not in 7", () => {
  const fromSeven = { errors: [{ message: "x", line: 2, column: 1, text: "(", ps7: false }],
    ps7Syntax: [{ kind: "null-coalescing", text: "??", line: 1, column: 4 }, { kind: "background", text: "&", line: 3, column: 9 }] };
  assert.deepEqual(syntaxErrorsFor(fromSeven, "7"), fromSeven.errors);
  const for51 = syntaxErrorsFor(fromSeven, "5.1");
  assert.deepEqual(for51.map((error) => [error.line, error.text, error.ps7]), [[1, "??", true], [2, "(", false], [3, "&", true]]);
  assert.match(for51[2].message, /background operator/);
  const fromFive = { errors: [{ message: "&&", line: 1, column: 5, text: "&&", ps7: true }], ps7Syntax: [] };
  assert.deepEqual(syntaxErrorsFor(fromFive, "7"), []);
  assert.deepEqual(syntaxErrorsFor(fromFive, "5.1"), fromFive.errors);
  assert.match(scriptCheck.formatParseErrors(fromFive.errors)[0], /PowerShell 7-only syntax; Windows PowerShell 5\.1 cannot run it/);
  assert.doesNotMatch(scriptCheck.formatParseErrors(for51)[0], /\(PowerShell 7-only syntax/, "the message already says so");
});

// The elements the worker reports for a command (src/script-check-worker.ps1).
function cliCommand(name, ...args) {
  return { name, resolved: name, line: 1, elements: args.map((arg) => {
    if (typeof arg !== "string") return arg;
    const parameter = /^-([A-Za-z?][\w?]*)(?::(.+))?$/.exec(arg);
    if (parameter) return parameter[2] === undefined ? { kind: "parameter", name: parameter[1] } : { kind: "parameter", name: parameter[1], value: parameter[2], constant: true };
    return { kind: "argument", value: arg, constant: true, quoted: false };
  }) };
}

test("a script given to pwsh or powershell by position is a -File script", () => {
  const cases = [
    [["pwsh", "x.ps1"], "x.ps1"],
    [["pwsh.exe", "-NoProfile", ".\\x.ps1", "a", "b"], ".\\x.ps1"],
    [["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-nop", "-noni", "x.ps1"], "x.ps1"],
    [["pwsh", "-ExecutionPolicy", "Bypass", "-WorkingDirectory", "C:\\w", "x.ps1"], "x.ps1"],
    [["pwsh", "-ex", "Bypass", "-wd", "C:\\w", "-w", "Hidden", "-o", "Text", "-inp", "Text", "x.ps1"], "x.ps1"],
    [["pwsh", "-ep:Bypass", "x.ps1"], "x.ps1"],
    [["pwsh", "--nop", "/noni", "x.ps1"], "x.ps1"],
    [["pwsh", "-File", "x.ps1"], "x.ps1"],
    [["pwsh", "-f", "x.ps1", "-y"], "x.ps1"],
    [["pwsh", "-fi:x.ps1"], "x.ps1"],
    [["powershell", "-NoProfile", "-File", "x.ps1"], "x.ps1"],
    [["powershell.exe", "-NoProfile", ".\\x.ps1"], ".\\x.ps1"],
    [["powershell", "-Version", "2", "x.ps1"], "x.ps1"],
    [["pwsh", "-Command", "x.ps1"], null],
    [["pwsh", "-c", ".\\x.ps1"], null],
    [["pwsh", "-e", "ZQBjAGgAbwA="], null],
    [["pwsh", "-Version"], null],
    [["pwsh", "-File", "-"], null],
    [["powershell", "Get-Date"], null],
    [["powershell", "-NoProfile", "Get-ChildItem", "x.ps1"], null],
    [["pwsh"], null],
    [["pwsh", { kind: "argument", value: "$script", constant: false, quoted: false }], null],
    [["pwsh", { kind: "splat", variable: "a" }, "x.ps1"], null],
    [["cmd", "/c", "x.ps1"], null],
  ];
  for (const [[name, ...args], expected] of cases) {
    assert.equal(powerShellCliScript(cliCommand(name, ...args)), expected, [name, ...args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))].join(" "));
  }
});

// A PowerShell 7 on PATH (Linux and macOS CI images often have one) runs the
// real worker; on Windows the Windows-only tests above cover it.
const PWSH = (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, WINDOWS ? "pwsh.exe" : "pwsh")).find((path) => existsSync(path));
const withPwsh = { skip: !PWSH && "no pwsh on PATH", timeout: 120_000 };

async function withPwshWorker(run) {
  configureScriptCheck({ executable: PWSH, platform: "win32", ...CORE });
  try { return await run(); }
  finally { configureScriptCheck({ executable: defaults.executable, platform: defaults.platform, edition: defaults.edition, label: defaults.label }); }
}

test("the worker in PowerShell 7 reports 7-only syntax and says it is PowerShell 7", withPwsh, async () => {
  await withPwshWorker(async () => {
    for (const [text, kind] of [["git status && git log -1", "pipeline-chain"], ["a || b", "pipeline-chain"], ["$a ?? 'b'", "null-coalescing"],
      ["$a ??= 3", "null-coalescing-assignment"], ["$x ? 1 : 2", "ternary"], ["${o}?.Name", "null-conditional"], ["${o}?[0]", "null-conditional"],
      ["Get-Date &", "background"], ["function f { begin {} clean { 'x' } }", "clean-block"]]) {
      const parsed = await parsePowerShell(text, { timeoutMs: 60_000 });
      assert.equal(parsed.available, true, parsed.reason);
      assert.equal(parsed.parser, "7");
      assert.equal(parsed.ok, true, text);
      assert.ok(parsed.ps7Syntax.some((item) => item.kind === kind), `${text}: ${JSON.stringify(parsed.ps7Syntax)}`);
    }
    assert.deepEqual((await parsePowerShell("Get-Date | Out-String; if ($x) { 1 } else { 2 }", { timeoutMs: 60_000 })).ps7Syntax, []);
    assert.match(parseWorkerInfo().version, /^7\./);
  });
});

test("the worker itself uses no PowerShell 7-only syntax, so it also runs in Windows PowerShell 5.1", withPwsh, async () => {
  await withPwshWorker(async () => {
    const worker = readFileSync(new URL("../src/script-check-worker.ps1", import.meta.url), "utf8");
    const parsed = await parsePowerShell(worker, { timeoutMs: 60_000 });
    assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
    assert.deepEqual(parsed.ps7Syntax, []);
    assert.deepEqual(syntaxErrorsFor(parsed, "5.1"), []);
    const report = await checkScript({ text: worker, target_version: "5.1" });
    assert.deepEqual(report.compatibility.filter((issue) => issue.requires === "7"), [], "no 7-only commands or parameters");
  });
});

test("in PowerShell 7, code that runs in a job, another runspace or the background does not reach the script's own functions", withPwsh, async () => {
  await withPwshWorker(async () => {
    const kinds = async (text) => (await parsePowerShell(text, { timeoutMs: 60_000 })).commands.filter((command) => command.name === "ipconfig").map((command) => command.kind);
    assert.deepEqual(await kinds("function ipconfig {}; ipconfig /release"), ["script-function"]);
    assert.deepEqual(await kinds("function ipconfig {}; & { ipconfig /release }"), ["script-function"]);
    for (const text of ["function ipconfig {}; ipconfig /release &", "function ipconfig {}; ipconfig /release && ipconfig /renew &",
      "function ipconfig {}; Start-Job { ipconfig /release }", "function ipconfig {}; sajb { ipconfig /release }",
      "function ipconfig {}; Start-ThreadJob -ScriptBlock { ipconfig /release }", "function ipconfig {}; 1 | ForEach-Object -Parallel { ipconfig /release }",
      "function ipconfig {}; Invoke-Command -ComputerName srv { ipconfig /release }", "function ipconfig {}; Register-EngineEvent x -Action { ipconfig /release }",
      "function ipconfig {}; Some-Command -ScriptBlock { ipconfig /release }"]) {
      const found = await kinds(text);
      assert.ok(found.length >= 1 && !found.includes("script-function"), `${text}: ${found.join(",")}`);
    }
  });
});

test("in PowerShell 7, curl and wget are programs, and a 5.1 check says what they would be there", withPwsh, async () => {
  await withPwshWorker(async () => {
    const parsed = await parsePowerShell("curl https://example.invalid; wget x; gwmi Win32_BIOS; ri x", { timeoutMs: 60_000 });
    const byName = Object.fromEntries(parsed.commands.map((command) => [command.name, command]));
    assert.equal(byName.curl.alias, false);
    assert.equal(byName.curl.resolved, "curl");
    assert.equal(byName.wget.alias, false);
    assert.equal(byName.ri.resolved, "Remove-Item");
    const for51 = await checkScript({ text: "curl https://example.invalid", target_version: "5.1" });
    assert.ok(for51.compatibility.some((issue) => /alias of Invoke-WebRequest in Windows PowerShell 5\.1/.test(issue.issue)), JSON.stringify(for51.compatibility));
    const for7 = await checkScript({ text: "curl https://example.invalid; gwmi Win32_BIOS" });
    assert.equal(for7.target_version, "7");
    assert.ok(!for7.compatibility.some((issue) => /curl/.test(issue.issue)));
    assert.ok(for7.compatibility.some((issue) => /gwmi \(Get-WmiObject\) was removed in PowerShell 7/.test(issue.issue)));
  });
});

test("in PowerShell 7, a script given to pwsh by position is inspected like -File", withPwsh, async () => {
  await withPwshWorker(async () => {
    const parsed = await parsePowerShell("pwsh -NoProfile .\\cleanup.ps1 -Days 3; powershell -nop -File other.ps1", { timeoutMs: 60_000 });
    assert.deepEqual(parsed.scripts.map((script) => [script.path, script.via]), [[".\\cleanup.ps1", "-File"], ["other.ps1", "-File"]]);
  });
});

test("cancelling a parse the worker is busy with keeps its deadline, so a hung worker is replaced", async () => {
  await withFakeWorker(async () => {
    assert.equal((await parsePowerShell("Get-Date", { timeoutMs: 10_000 })).available, true);
    const { pid } = parseWorkerInfo();
    const controller = new AbortController();
    const hung = parsePowerShell("HANG", { timeoutMs: 1_500, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    await assert.rejects(hung, { name: "AbortError" });
    const started = Date.now();
    const next = await parsePowerShell("Get-Date", { timeoutMs: 8_000 });
    assert.equal(next.available, true, "the next request is answered by a new worker, not left to time out");
    assert.ok(Date.now() - started < 6_000);
    assert.notEqual(parseWorkerInfo().pid, pid, "the hung worker was killed at the cancelled request's deadline");
  });
});

test("the parse worker is started without the provider's API keys", async () => {
  process.env.SEARCH_API_KEY = "fixture-search-key";
  rmSync(FAKE_WORKER_ENV, { force: true });
  try {
    await withFakeWorker(async () => {
      assert.equal((await parsePowerShell("Get-Date", { timeoutMs: 10_000 })).available, true);
      const names = JSON.parse(readFileSync(FAKE_WORKER_ENV, "utf8")).map((name) => name.toUpperCase());
      assert.ok(names.includes("PATH"));
      assert.ok(!names.includes("API_KEY") && !names.includes("SEARCH_API_KEY"), names.join(","));
    });
  } finally { delete process.env.SEARCH_API_KEY; }
});

test("the worker describes a module's command without importing (running) the module", windowsOnly, async () => {
  const modules = join(fixture, "modules");
  const marker = join(fixture, "module-ran.txt");
  mkdirSync(join(modules, "OrionProbe"), { recursive: true });
  writeFileSync(join(modules, "OrionProbe", "OrionProbe.psm1"), [
    `Set-Content -LiteralPath '${marker}' -Value ran`,
    "function Invoke-OrionProbe { [CmdletBinding(SupportsShouldProcess)] param([string]$X) }",
    "function Get-OrionProbe { [CmdletBinding()] param() }",
    "Set-Alias -Name iwp -Value Invoke-OrionProbe",
    "Export-ModuleMember -Function Invoke-OrionProbe, Get-OrionProbe -Alias iwp",
  ].join("\r\n"));
  const savedModulePath = process.env.PSModulePath;
  process.env.PSModulePath = `${modules};${savedModulePath}`;
  // A worker an earlier test started has already looked up commands with the
  // old module path, and PowerShell keeps what it found: start a new one.
  disposeScriptCheck();
  try {
    const parsed = await parsePowerShell("Invoke-OrionProbe -X 1; iwp; Get-OrionProbe; Get-ChildItem; Set-Content x y; whoami", { resolveTypes: true, readOnly: true, timeoutMs: 60_000 });
    assert.equal(parsed.ok, true);
    const byName = Object.fromEntries(parsed.commands.map((command) => [command.name, command]));
    assert.equal(byName["Invoke-OrionProbe"].kind, "function");

    // An alias a module exports names no target until the module is imported:
    // Windows PowerShell 5.1 finds it in the .psm1 and describes it as a
    // command; PowerShell 7 does not see it at all (unknown, so refused as
    // read-only).
    assert.equal(byName.iwp.kind, parsed.parser === "7" ? "unknown" : "cmdlet");
    assert.equal(byName["Get-ChildItem"].kind, "cmdlet");
    assert.equal(byName["Set-Content"].kind, "cmdlet");
    assert.equal(byName["Get-OrionProbe"].kind, "function");
    assert.equal(byName.whoami.kind, "application");
    assert.equal(existsSync(marker), false, "the module's code never ran");
  } finally {
    process.env.PSModulePath = savedModulePath;
    disposeScriptCheck();
    // The next test finds a worker ready, as it would have without this one.
    await parsePowerShell("Get-Date", { timeoutMs: 60_000 });
  }
});

test("input over the size limit is not sent to the worker", async () => {
  const parsed = await parsePowerShell("x".repeat(scriptCheck.MAX_SCRIPT_CHARS + 1));
  assert.equal(parsed.available, false);
});

// --- run_shell gate ------------------------------------------------------------

test("a syntax error blocks run_shell before dispatch", windowsOnly, async () => {
  const command = "New-Item -ItemType File marker.txt -Force | Out-Null; if ($x { 'x' }";
  const { ui, result } = await runTool("run_shell", { command });
  assert.equal(result.not_executed, true);
  assert.match(result.error, /syntax error/);
  assert.ok(result.syntax_errors.length >= 1);
  assert.equal(result.exit_code, undefined, "the shell handler never ran");
  assert.equal(ui.approvals.length, 0, "blocked before the approval prompt");
  assert.equal(existsSync(marker), false);
  const event = diagnosticEvents().find((entry) => entry.event === "command_syntax");
  assert.ok(event);
  assert.equal(JSON.stringify(event).includes("marker"), false, "diagnostics omit the command text");
});

test("PowerShell 7 syntax in run_shell is blocked with a 5.1 hint only where run_shell runs Windows PowerShell 5.1", windowsOnly, async () => {
  const gate = await preflightShell({ name: "run_shell", args: { command: "git status && git log -1" } }, { shell: "powershell", workspace });
  if (CORE_HOST) {
    assert.notEqual(gate?.blocked, true, "&& is valid in PowerShell 7");
    return;
  }
  assert.equal(gate.blocked, true);
  assert.match(gate.message, /PowerShell 7-only syntax/);
  assert.match(gate.message, /no &&/);
  assert.match(gate.message, /Windows PowerShell 5\.1 \(powershell\.exe\)/);
});

test("AST findings make run_shell ask where the text scanner alone would not", windowsOnly, async () => {
  const command = "$p = @{ Path = './edith-risk-target'; Recurse = $true; ErrorAction = 'SilentlyContinue' }; New-Item -ItemType File marker.txt -Force | Out-Null; Remove-Item @p";
  const { ui, result } = await runTool("run_shell", { command });
  assert.equal(ui.approvals.length, 1);
  assert.ok(labels(ui.approvals[0].options.risk.findings).includes("Deletes files recursively"));
  assert.equal(result.denied, true);
  assert.equal(existsSync(marker), false);
});

test("a script run with -File is parsed and its commands flagged", windowsOnly, async () => {
  const dir = mkdtempSync(join(workspace, "scripts-"));
  writeFileSync(join(dir, "cleanup.ps1"), "$o = @{ Name = 'notepad' }\nStop-Process @o\n$p = @{ Path = '.\\old'; Recurse = $true }\nRemove-Item @p\n");
  for (const command of ["powershell -NoProfile -File .\\cleanup.ps1", "& .\\cleanup.ps1", ". .\\cleanup.ps1"]) {
    assert.equal(classifyCommand(command, { shell: "powershell", cwd: dir, workspace }).risky, false, command);
    const gate = await preflightShell({ name: "run_shell", args: { command, cwd: dir } }, { shell: "powershell", workspace });
    const found = labels(gate.findings);
    assert.ok(found.includes("Kills processes"), command);
    assert.ok(found.includes("Deletes files recursively"), command);
    assert.ok(gate.findings.every((finding) => finding.reason.startsWith("in cleanup.ps1: ")), command);
    const decision = decideApproval({ name: "run_shell", args: { command, cwd: dir } }, { readOnly: false, confirmTools: false, rules: [], shell: "powershell", workspace, parsedFindings: gate.findings });
    assert.equal(decision.decision, "ask");
  }
});

// What Windows PowerShell 5.1 writes for `"..." > clean.ps1` and Out-File.
const utf16 = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
const RISKY_SCRIPT = "Remove-Item -Recurse -Force C:\\Users\\me\\Documents\r\n";

test("a UTF-16 script a command runs is read in its own encoding", windowsOnly, async () => {
  const dir = mkdtempSync(join(workspace, "encodings-"));
  const expected = ["Deletes files recursively", "Deletes outside the workspace"];
  for (const [name, bytes] of [
    ["utf8.ps1", Buffer.from(RISKY_SCRIPT, "utf8")],
    ["utf8-bom.ps1", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(RISKY_SCRIPT, "utf8")])],
    ["utf16le.ps1", utf16(RISKY_SCRIPT)],
    ["utf16be.ps1", utf16(RISKY_SCRIPT).swap16()],
    ["ansi.ps1", Buffer.concat([Buffer.from("# caf\u00e9\r\n", "latin1"), Buffer.from(RISKY_SCRIPT, "utf8")])],
  ]) {
    writeFileSync(join(dir, name), bytes);
    const gate = await preflightShellCommand(`.\\${name}`, { cwd: dir, workspace });
    assert.deepEqual(labels(gate.findings), expected, name);
  }
  // Bytes that are not text in any of those encodings: UTF-16 with no byte
  // order mark, and a UTF-16 file cut in the middle of a character.
  for (const [name, bytes] of [["no-bom.ps1", Buffer.from(RISKY_SCRIPT, "utf16le")], ["cut.ps1", utf16(RISKY_SCRIPT).subarray(0, 21)]]) {
    writeFileSync(join(dir, name), bytes);
    const gate = await preflightShellCommand(`.\\${name}`, { cwd: dir, workspace });
    assert.ok(labels(gate.findings).includes("Could not be fully checked"), `${name}: ${labels(gate.findings).join(" | ") || "nothing"}`);
    assert.match(gate.findings.find((finding) => finding.label === "Could not be fully checked").reason, new RegExp(`^in ${name.replace(".", "\\.")}: `));
    const decision = decideApproval({ name: "run_shell", args: { command: `.\\${name}`, cwd: dir } }, { readOnly: false, confirmTools: false, rules: [], shell: "powershell", workspace, parsedFindings: gate.findings });
    assert.equal(decision.decision, "ask", name);
  }
});

test("when parsing times out the text classifier still decides (never an automatic allow)", windowsOnly, async () => {
  await parsePowerShell("Get-Date", { timeoutMs: 15_000 });
  configureScriptCheck({ gateTimeoutMs: 50 });
  // Keep the worker busy so the gate's requests wait past their deadline.
  const busy = parsePowerShell(SLOW_SCRIPT, { timeoutMs: 60_000 });
  const risky = { name: "run_shell", args: { command: "Remove-Item -Recurse -Force .\\build" } };
  assert.equal(await preflightShell(risky, { shell: "powershell", workspace }), null);
  const decision = decideApproval(risky, { readOnly: false, confirmTools: false, rules: [], shell: "powershell", workspace, parsedFindings: undefined });
  assert.equal(decision.decision, "ask");
  const broken = { name: "run_shell", args: { command: "if ($x {" } };
  assert.equal(await preflightShell(broken, { shell: "powershell", workspace }), null, "no block without a parse result");
  assert.equal((await busy).available, true, "a queued timeout does not disturb the running request");
  configureScriptCheck({ gateTimeoutMs: defaults.gateTimeoutMs });
  assert.equal((await preflightShell(broken, { shell: "powershell", workspace })).blocked, true);
});

// --- check_script --------------------------------------------------------------

test("check_script is a registered read-only tool with guidance", { skip: !WINDOWS && "the Windows admin pack is loaded only on Windows" }, () => {
  const definition = TOOL_DEFINITIONS.find((tool) => tool.function.name === "check_script");
  assert.ok(definition);
  assert.equal(isReadOnlyTool("check_script"), true);
  assert.deepEqual(definition.function.parameters.properties.target_version.enum, ["5.1", "7"]);
  assert.match(definition.function.parameters.properties.target_version.description, /Default: the one run_shell uses/);
});

test("check_script validates its input", async () => {
  await assert.rejects(checkScript({}), /exactly one of path or text/);
  await assert.rejects(checkScript({ text: "x", path: "y" }), /exactly one of path or text/);
  await assert.rejects(checkScript({ text: "x", target_version: "6" }), /target_version/);
  await assert.rejects(checkScript({ path: join(fixture, "missing.ps1") }), /not found/);
});

// Runs everywhere: without the parser, check_script still reports the text classifier's risks.
test("check_script reads a UTF-16 script in its own encoding and refuses bytes that are not text", async () => {
  const dir = mkdtempSync(join(workspace, "check-encodings-"));
  for (const [name, bytes] of [
    ["utf8.ps1", Buffer.from(RISKY_SCRIPT, "utf8")],
    ["utf16le.ps1", utf16(RISKY_SCRIPT)],
    ["utf16be.ps1", utf16(RISKY_SCRIPT).swap16()],
  ]) {
    writeFileSync(join(dir, name), bytes);
    const report = await checkScript({ path: join(dir, name) }, { cwd: dir, workspace });
    assert.ok(labels(report.risks).includes("Deletes files recursively"), `${name}: ${labels(report.risks).join(" | ") || "nothing"}`);
  }
  writeFileSync(join(dir, "no-bom.ps1"), Buffer.from(RISKY_SCRIPT, "utf16le"));
  await assert.rejects(checkScript({ path: join(dir, "no-bom.ps1") }), /is not readable text/);
});

test("check_script refuses Orion's private files and resolves relative paths in the chat's folder", async () => {
  const { PROVIDERS_PATH } = await import("../src/constants.js");
  const { runInWorkspace } = await import("../src/workspace.js");
  mkdirSync(CONFIG_DIR, { recursive: true });
  const hadConfig = existsSync(CONFIG_PATH);
  if (!hadConfig) writeFileSync(CONFIG_PATH, "API_KEY=sk-FAKE-0123456789abcdefSECRET\nMODEL=some-model\n");
  writeFileSync(PROVIDERS_PATH, JSON.stringify({ providers: [{ apiKey: "sk-FAKE-provider" }] }));
  try {
    for (const path of [CONFIG_PATH, "~/.edith/config", PROVIDERS_PATH]) {
      await assert.rejects(checkScript({ path }), /private configuration is not exposed/, path);
    }
  } finally {
    if (!hadConfig) rmSync(CONFIG_PATH);
    rmSync(PROVIDERS_PATH);
  }
  // A chat with its own folder: the name is looked up there, not where Orion was started.
  const chatFolder = join(fixture, "chat-folder");
  mkdirSync(chatFolder);
  await assert.rejects(runInWorkspace({ directory: chatFolder }, () => checkScript({ path: "deploy.ps1" })),
    (error) => error.message.includes(join(chatFolder, "deploy.ps1")));
});

test("check_script on a clean script", windowsOnly, async () => {
  const path = join(workspace, "clean.ps1");
  writeFileSync(path, "param([string]$Root = '.')\nGet-ChildItem -Path $Root -File |\n  Where-Object { $_.Length -gt 1kb } |\n  Select-Object Name, Length\n");
  const report = await checkScript({ path });
  assert.equal(report.ok, true, report.summary);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.risks, []);
  assert.deepEqual(report.commands.cmdlets, ["Get-ChildItem", "Where-Object", "Select-Object"]);
  assert.equal(report.admin.required, false);
  assert.deepEqual(report.compatibility, []);
  assert.equal(typeof report.analyzer.available, "boolean");
  assert.match(report.summary, /^Parses cleanly; 3 cmdlets/);
});

test("check_script on a messy script", windowsOnly, async () => {
  const text = [
    "#Requires -RunAsAdministrator",
    "#Requires -Modules EdithNoSuchModule",
    "function Invoke-Cleanup { param($Path) ri -r $Path }",
    "$items = Get-WmiObject Win32_Service | ForEach-Object -Parallel { $_.Name }",
    "iex $downloaded",
    "Stop-Service -Name Spooler",
    "edith-not-a-command.exe /q",
    "$x = $null ?? 'fallback'",
  ].join("\n");
  const report = await checkScript({ text, target_version: "5.1" });
  assert.equal(report.target_version, "5.1");
  assert.equal(report.ok, false);
  assert.equal(report.errors.length, 1, JSON.stringify(report.errors));
  assert.equal(report.errors[0].line, 8);
  assert.ok(report.compatibility.some((issue) => /\?\?/.test(issue.issue)));
  assert.ok(report.compatibility.some((issue) => /ForEach-Object -parallel/i.test(issue.issue)));
  assert.ok(report.commands.functions.includes("Invoke-Cleanup"));
  assert.ok(report.commands.unknown.includes("edith-not-a-command.exe"));
  assert.ok(report.aliases.some((alias) => alias.alias === "ri" && alias.command === "Remove-Item"));
  assert.deepEqual(report.modules.map((module) => [module.name, module.available]), [["EdithNoSuchModule", false]]);
  const found = labels(report.risks);
  for (const label of ["Deletes files recursively", "Runs dynamically built code", "Changes Windows services"]) assert.ok(found.includes(label), label);
  assert.equal(report.admin.required, true);
  assert.ok(report.admin.reasons.includes("#Requires -RunAsAdministrator"));
  assert.ok(report.dynamic.some((item) => item.kind === "invoke-expression"));
  assert.match(report.summary, /1 syntax error/);
  assert.match(report.summary, /missing modules: EdithNoSuchModule/);

  if (CORE_HOST) assert.match(report.note, /PowerShell 7 parser/);

  const seven = await checkScript({ text, target_version: "7" });
  assert.deepEqual(seven.errors, [], "?? is valid in PowerShell 7");
  assert.ok(seven.compatibility.some((issue) => /Get-WmiObject was removed/.test(issue.issue)));
  if (CORE_HOST) assert.equal(seven.note, undefined, "the 7 parser validated it");
  else assert.match(seven.note, /5\.1 parser/);

  const byDefault = await checkScript({ text });
  assert.equal(byDefault.target_version, CORE_HOST ? "7" : "5.1", "the default target is the host's PowerShell");
});

test("check_script runs through the agent as a read-only tool", windowsOnly, async () => {
  const { ui, result } = await runTool("check_script", { text: "Get-Date | Out-String" });
  assert.equal(ui.approvals.length, 0);
  assert.equal(result.ok, true);
  assert.equal(result.available, true);
});

test("a complete Windows PowerShell 5.1 parameter is not reported as a PowerShell 7-only one", { skip: process.platform !== "win32" }, async () => {
  const result = await checkScript({ text: "$name = Split-Path $PSCommandPath -Leaf\nGet-ChildItem -Fo", target_version: "5.1" });
  assert.deepEqual((result.compatibility ?? []).filter((issue) => /7-only/.test(issue.issue)), []);
});
