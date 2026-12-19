// Script library (src/scripts.js, src/features/scripts.js, desktop data and
// view helpers). Real powershell.exe cases run on Windows only. ~/.edith
// points at a temp home for the imports; the real profile is restored so
// powershell.exe children keep their normal environment.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { removeTree } from "./helpers/fixture-home.js";

const windows = process.platform === "win32";
const fixture = realpathSync.native(mkdtempSync(join(tmpdir(), "edith-scripts-")));
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home, { recursive: true });
mkdirSync(workspace, { recursive: true });
const realEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = home; process.env.USERPROFILE = home;
const scripts = await import("../src/scripts.js");
const feature = (await import("../src/features/scripts.js")).default;
const features = await import("../src/features/index.js");
const { CONFIG_DIR } = await import("../src/constants.js");
const { parsePowerShell, disposeScriptCheck, configureScriptCheck, scriptCheckOptions, scriptHost } = await import("../src/script-check.js");
const { decideApproval } = await import("../src/approvals.js");
const { formatToolApproval } = await import("../src/ui-helpers.js");
const { TOOL_DEFINITIONS, isReadOnlyTool } = await import("../src/tool-definitions.js");
const { validateToolSchema } = await import("../src/tool-schema.js");
const data = await import("../src/desktop/scripts-data.js");
const view = await import("../src/desktop/renderer/scripts-view.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
for (const [key, value] of Object.entries(realEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }

// The PowerShell saved scripts run in on this machine (PowerShell 7 when it is installed).
const CORE_HOST = scriptHost().edition === "core";
const CORE = { edition: "core", label: "PowerShell 7 (pwsh.exe)" };
const DESKTOP = { edition: "desktop", label: "Windows PowerShell 5.1 (powershell.exe)" };
const checkDefaults = scriptCheckOptions();
function withHost(host, run) {
  configureScriptCheck(host);
  try { return run(); } finally { configureScriptCheck({ edition: checkDefaults.edition, label: checkDefaults.label }); }
}

const states = features.createFeatureStates("agent-scripts-test");
const handlers = features.bindFeatureHandlers(states, "agent-scripts-test");

after(async () => {
  await features.disposeFeatureStates(states);
  disposeScriptCheck();
  removeTree(fixture);
});

const PARAM_SCRIPT = [
  "[CmdletBinding()]",
  "param(",
  "  [Parameter(Mandatory = $true, HelpMessage = 'Computer to query')][string]$ComputerName,",
  "  [ValidateSet('Daily', 'Weekly')][string]$Period = 'Daily',",
  "  [int]$Days = 7,",
  "  [switch]$Detailed,",
  "  [Alias('Tag')][string[]]$Labels",
  ")",
  "function Get-Report([string]$Name) { \"report for $Name\" }",
  "Get-Report -Name $ComputerName | Write-Output",
  "if ($Detailed) { Get-Date | Out-Null }",
  "",
].join("\r\n");

const commandList = (parsed) => parsed.commands.map((command) => [command.resolved ?? command.name, command.elements.map((element) => element.kind + ":" + (element.name ?? element.value ?? element.variable ?? ""))]);

test("paths live in the temp home", () => {
  assert.ok(CONFIG_DIR.startsWith(home));
  assert.ok(scripts.SCRIPTS_DIR.startsWith(home));
});

test("tool definitions are valid, registered, and only list/show are read-only", { skip: !windows && "the Windows admin pack is loaded only on Windows" }, () => {
  const names = feature.definitions.map((definition) => definition.function.name);
  assert.deepEqual(names, ["script_save", "script_list", "script_show", "script_run", "script_test", "script_generate_tests", "script_delete", "script_export"]);
  for (const definition of feature.definitions) validateToolSchema(definition.function.parameters);
  for (const name of names) assert.ok(TOOL_DEFINITIONS.some((definition) => definition.function.name === name), name);
  assert.deepEqual(names.filter((name) => isReadOnlyTool(name, TOOL_DEFINITIONS, {})), ["script_list", "script_show"]);
  assert.match(feature.guidance, /script_list/);
  assert.match(feature.guidance, /script_save/);
  assert.match(feature.guidance, /script_run/);
});

test("names and tags are validated", () => {
  for (const bad of ["", "../x", "a b", "con", "x".repeat(65), ".hidden", "a/b"]) assert.throws(() => scripts.validateScriptName(bad));
  assert.equal(scripts.validateScriptName("Get-DiskReport"), "Get-DiskReport");
  assert.deepEqual(scripts.normalizeTags([" AD ", "ad", "users"]), ["ad", "users"]);
  assert.throws(() => scripts.normalizeTags(["bad tag"]));
  assert.throws(() => scripts.normalizeTags("ad"));
});

test("parameter binding validates names, types, sets and mandatory values", () => {
  const declared = [
    { name: "ComputerName", type: "string", mandatory: true },
    { name: "Period", type: "string", validate_set: ["Daily", "Weekly"] },
    { name: "Days", type: "int" },
    { name: "Ratio", type: "double" },
    { name: "Detailed", type: "switch" },
    { name: "Labels", type: "string[]", aliases: ["Tag"] },
    { name: "Cred", type: "pscredential" },
    { name: "Level", type: "int", validate_range: [1, 5] },
  ];
  assert.deepEqual(scripts.bindScriptParameters(declared, { computername: "srv01", Period: "weekly", Days: "14", Detailed: true, Tag: "x", Ratio: "1.5" }),
    { ComputerName: "srv01", Period: "weekly", Days: 14, Detailed: true, Labels: ["x"], Ratio: 1.5 });
  assert.throws(() => scripts.bindScriptParameters(declared, { ComputerName: "a", Computer: "b" }), /Unknown parameter "Computer".*ComputerName/);
  assert.throws(() => scripts.bindScriptParameters(declared, { Days: 3 }), /Missing mandatory parameter: ComputerName/);
  assert.throws(() => scripts.bindScriptParameters(declared, { ComputerName: "a", Days: "abc" }), /-Days is an int/);
  assert.throws(() => scripts.bindScriptParameters(declared, { ComputerName: "a", Days: 1.5 }), /whole number/);
  assert.throws(() => scripts.bindScriptParameters(declared, { ComputerName: "a", Period: "Monthly" }), /one of Daily, Weekly/);
  assert.throws(() => scripts.bindScriptParameters(declared, { ComputerName: "a", Detailed: "yes" }), /true or false/);
  assert.throws(() => scripts.bindScriptParameters(declared, { ComputerName: { nested: 1 } }), /not an object/);
  assert.throws(() => scripts.bindScriptParameters(declared, { ComputerName: ["a", "b"] }), /single string/);
  assert.throws(() => scripts.bindScriptParameters(declared, { ComputerName: "a", Cred: "x" }), /credentials/);
  assert.throws(() => scripts.bindScriptParameters(declared, { ComputerName: "a", Level: 9 }), /between 1 and 5/);
  assert.throws(() => scripts.bindScriptParameters(declared, { ComputerName: null }), /no value/);
  assert.throws(() => scripts.bindScriptParameters(declared, "ComputerName=a"), /object/);
  assert.deepEqual(scripts.bindScriptParameters(declared, { ComputerName: "a", WhatIf: true }), { ComputerName: "a", WhatIf: true });
  assert.throws(() => scripts.bindScriptParameters([], { Anything: 1 }), /takes no parameters/);
});

test("the run command never contains parameter values", () => {
  const values = { Text: "'; Remove-Item C:\\ -Recurse; '", Other: "$(calc)" };
  const params = scripts.writeParamsFile(values);
  try {
    const command = scripts.buildRunCommand("C:\\x\\it's\u2019.ps1", params.path);
    assert.doesNotMatch(command, /Remove-Item|calc/);
    assert.match(command, /'C:\\x\\it''s\u2019\u2019\.ps1'/);
    assert.deepEqual(JSON.parse(readFileSync(params.path, "utf8")), values);
  } finally { params.cleanup(); }
  assert.equal(existsSync(params.path), false);
});

test("diffLines produces unified hunks", () => {
  const diff = scripts.diffLines("a\nb\nc\nd\n", "a\nB\nc\nd\ne\n", { labels: ["v1", "v2"] });
  assert.equal(diff.added, 2);
  assert.equal(diff.removed, 1);
  assert.match(diff.text, /^--- v1\n\+\+\+ v2\n@@ /);
  assert.match(diff.text, /\n-b\n\+B\n/);
  assert.match(diff.text, /\n\+e/);
  assert.equal(scripts.diffLines("x", "x").note, "No differences.");
  const separate = scripts.diffLines("a\nb\nc\nd\ne\nf\ng", "a\nx\nb\nc\nd\ne\ng", { context: 1 });
  assert.equal(separate.text, "--- before\n+++ after\n@@ -1,2 +1,3 @@\n a\n+x\n b\n@@ -5,3 +6,2 @@\n e\n-f\n g");
});

// ---- Windows: real parser and PowerShell ---------------------------------

test("save refuses scripts with syntax errors", { skip: !windows, timeout: 120_000 }, async () => {
  const result = await handlers.script_save({ name: "Broken", text: "Get-ChildItem | Where-Object { $_.Length -gt 1", description: "broken" });
  assert.equal(result.not_saved, true);
  assert.match(result.error, /syntax error/);
  assert.ok(result.syntax_errors.length >= 1);
  assert.equal(existsSync(join(scripts.SCRIPTS_DIR, "Broken")), false);
  // A script for Windows PowerShell 5.1 is checked as one, whichever PowerShell runs scripts here.
  const for51 = await handlers.script_save({ name: "Ps7-For51", text: "#Requires -PSEdition Desktop\r\nGet-Date && Get-Date\r\n", description: "ps7 syntax in a 5.1 script" });
  assert.equal(for51.not_saved, true, JSON.stringify(for51));
  assert.match(for51.error, /PowerShell 7/);
  const ps7 = await handlers.script_save({ name: "Ps7", text: "Get-Date && Get-Date", description: "ps7 only" });
  if (CORE_HOST) {
    assert.equal(ps7.action, "script_saved", "&& is valid where scripts run in PowerShell 7");
    assert.equal(scripts.readScriptMeta("Ps7").requires.target, "7");
    scripts.deleteScript({ name: "Ps7" });
  } else {
    assert.equal(ps7.not_saved, true);
  }
  // A script that names the PowerShell 7 edition is checked for 7 even where 5.1 runs scripts, and saved.
  const core = await handlers.script_save({ name: "Ps7-Core", text: "#Requires -PSEdition Core\r\nGet-Date && Get-Date\r\n", description: "ps7 script" });
  assert.equal(core.action, "script_saved", core.error);
  assert.equal(scripts.readScriptMeta("Ps7-Core").requires.target, "7");
  if (CORE_HOST) assert.equal(core.host_note, undefined);
  else assert.match(core.host_note, /PowerShell 7 is not installed/);
  scripts.deleteScript({ name: "Ps7-Core" });
});

test("save derives parameters, adds help without touching the logic, and versions", { skip: !windows, timeout: 180_000 }, async () => {
  const saved = await handlers.script_save({ name: "Get-Report", text: PARAM_SCRIPT, description: "Writes a report for one computer.\nSecond line of detail.", tags: ["Reports", "ad"] });
  assert.equal(saved.action, "script_saved", saved.error);
  assert.equal(saved.version, 1);
  assert.equal(saved.help_generated, true);
  const files = scripts.scriptFiles("Get-Report");
  const raw = readFileSync(files.script);
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], "saved with a UTF-8 BOM for Windows PowerShell 5.1");
  const text = raw.toString("utf8").slice(1);
  assert.ok(text.endsWith(PARAM_SCRIPT), "the original script follows the help unchanged");
  const before = await parsePowerShell(PARAM_SCRIPT, { scriptInfo: true, timeoutMs: 60_000 });
  const afterParse = await parsePowerShell(text, { scriptInfo: true, timeoutMs: 60_000 });
  assert.deepEqual(commandList(afterParse), commandList(before));
  assert.deepEqual(afterParse.functions, before.functions);
  assert.equal(before.help, null);
  assert.equal(afterParse.help.synopsis, "Writes a report for one computer.");
  assert.equal(afterParse.help.parameters.COMPUTERNAME, "Computer to query Required.");
  assert.ok(afterParse.help.examples >= 1);

  const meta = scripts.readScriptMeta("Get-Report");
  assert.deepEqual(meta.tags, ["reports", "ad"]);
  const byName = Object.fromEntries(meta.parameters.map((parameter) => [parameter.name, parameter]));
  assert.equal(byName.ComputerName.mandatory, true);
  assert.equal(byName.ComputerName.type, "string");
  assert.equal(byName.ComputerName.help, "Computer to query");
  assert.deepEqual(byName.Period.validate_set, ["Daily", "Weekly"]);
  assert.equal(byName.Period.default, "'Daily'");
  assert.equal(byName.Days.type, "int");
  assert.equal(byName.Days.default, "7");
  assert.equal(byName.Detailed.type, "switch");
  assert.equal(byName.Labels.type, "string[]");
  assert.deepEqual(byName.Labels.aliases, ["Tag"]);
  assert.equal(meta.origin, "edith");
  assert.equal(meta.runs, 0);

  const again = await handlers.script_save({ name: "Get-Report", text: PARAM_SCRIPT, description: "x" });
  assert.equal(again.exists, true);
  const same = await handlers.script_save({ name: "Get-Report", text: PARAM_SCRIPT, description: "Writes a report for one computer.\nSecond line of detail.", overwrite: true });
  assert.equal(same.unchanged, true);
  assert.equal(same.version, 1);

  // script.ps1 edited outside Orion: saving the recorded text puts it back, at the same version.
  const recorded = readFileSync(files.script, "utf8");
  writeFileSync(files.script, "Write-Output 'tampered'\n");
  const restored = await handlers.script_save({ name: "Get-Report", text: PARAM_SCRIPT, description: "Writes a report for one computer.\nSecond line of detail.", overwrite: true });
  assert.equal(restored.unchanged, false);
  assert.equal(restored.restored, true);
  assert.equal(restored.version, 1);
  assert.match(restored.summary, /^Restored Get-Report version 1: script\.ps1 had been changed outside Orion/);
  assert.equal(readFileSync(files.script, "utf8"), recorded);
  assert.deepEqual(readdirSync(files.versions), ["1.ps1"]);
  assert.equal(scripts.readScriptMeta("Get-Report").versions.length, 1);

  const changed = PARAM_SCRIPT.replace("Get-Date | Out-Null", "Get-Date | Out-String | Out-Null");
  const v2 = await handlers.script_save({ name: "Get-Report", text: changed, description: "Writes a report for one computer.", overwrite: true });
  assert.equal(v2.version, 2);
  assert.deepEqual(readdirSync(files.versions).sort(), ["1.ps1", "2.ps1"]);
  const shown = await handlers.script_show({ name: "Get-Report", diff: true });
  assert.equal(shown.version, 2);
  assert.equal(shown.versions.length, 2);
  assert.match(shown.diff.text, /\n-if \(\$Detailed\) \{ Get-Date \| Out-Null \}/);
  assert.match(shown.diff.text, /\n\+if \(\$Detailed\) \{ Get-Date \| Out-String \| Out-Null \}/);
  const first = await handlers.script_show({ name: "Get-Report", version: 1 });
  assert.ok(first.text.endsWith(PARAM_SCRIPT));
  assert.match((await handlers.script_show({ name: "Get-Report", version: 9 })).error, /versions 1 to 2/);

  const existingHelp = "<#\n.SYNOPSIS\nMine\n#>\nparam([string]$X)\nWrite-Output $X\n";
  const kept = await handlers.script_save({ name: "Has-Help", text: existingHelp, description: "has help", origin: "user" });
  assert.equal(kept.help_generated, false);
  assert.equal(readFileSync(scripts.scriptFiles("Has-Help").script, "utf8").slice(1), existingHelp);
  assert.equal(scripts.readScriptMeta("Has-Help").origin, "user");

  const list = await handlers.script_list({ query: "report computer" });
  assert.deepEqual(list.scripts.map((script) => script.name), ["Get-Report"]);
  assert.ok(list.scripts[0].parameters.includes("-ComputerName <string>"));
  assert.deepEqual((await handlers.script_list({ tag: "AD" })).scripts.map((script) => script.name), ["Get-Report"]);
  assert.equal((await handlers.script_list({ tag: "none" })).scripts.length, 0);
});

const ECHO_SCRIPT = [
  "param([Parameter(Mandatory)][string]$Text, [string[]]$Items, [int]$Count, [switch]$Flag)",
  "$payload = @{ text = $Text; items = @($Items); count = $Count; flag = [bool]$Flag; textType = $Text.GetType().Name }",
  "[Console]::Out.WriteLine('ECHO ' + (ConvertTo-Json -InputObject $payload -Compress))",
  "",
].join("\r\n");

function echoed(result) {
  const line = String(result.stdout).split(/\r?\n/).find((candidate) => candidate.startsWith("ECHO "));
  assert.ok(line, `no echo in ${JSON.stringify(result).slice(0, 2000)}`);
  return JSON.parse(line.slice(5));
}

test("parameter values arrive as literal strings in a real PowerShell session", { skip: !windows, timeout: 240_000 }, async () => {
  const saved = await handlers.script_save({ name: "Echo-Params", text: ECHO_SCRIPT, description: "Echo parameters as JSON." });
  assert.equal(saved.action, "script_saved", saved.error);
  const sentinel = join(fixture, "sentinel.txt");
  const created = join(fixture, "created-by-injection.txt");
  writeFileSync(sentinel, "keep");
  const nasty = [
    `'; Remove-Item -LiteralPath '${sentinel}'; '`,
    `"; Remove-Item -LiteralPath "${sentinel}"; "`,
    `'; Remove-Item ${join(fixture, "no-such-dir")} -Recurse; '`,
    `$(New-Item -ItemType File -Path '${created}')`,
    "$(calc)",
    "`$(calc)` and $env:USERNAME @{a=1} ${x}",
    "line1\r\nline2; Remove-Item x",
  ];
  for (const fresh of [false, true]) {
    for (const text of nasty) {
      const result = await handlers.script_run({ name: "Echo-Params", parameters: { Text: text, Items: [text, "b"], Count: "5", Flag: true }, ...(fresh ? { fresh: true } : {}) });
      assert.equal(result.exit_code, 0, JSON.stringify(result).slice(0, 2000));
      assert.equal(result.ok, true);
      const payload = echoed(result);
      assert.equal(payload.text, text);
      assert.equal(payload.textType, "String");
      assert.deepEqual(payload.items, [text, "b"]);
      assert.equal(payload.count, 5);
      assert.equal(payload.flag, true);
      assert.equal(result.script, "Echo-Params");
      assert.equal(result.version, 1);
      assert.equal(result.command, undefined);
      if (!fresh) assert.equal(result.session, "persistent");
    }
  }
  assert.equal(readFileSync(sentinel, "utf8"), "keep");
  assert.equal(existsSync(created), false);
  const meta = scripts.readScriptMeta("Echo-Params");
  assert.equal(meta.runs, nasty.length * 2);
  assert.equal(meta.failures, 0);
  assert.equal(meta.last_run.ok, true);
  assert.equal(meta.last_run.exit, 0);
  assert.equal(meta.last_run.version, 1);

  const unknown = await handlers.script_run({ name: "Echo-Params", parameters: { Txt: "x" } });
  assert.equal(unknown.not_executed, true);
  assert.match(unknown.error, /Unknown parameter "Txt".*Text, Items, Count, Flag/);
  const mistyped = await handlers.script_run({ name: "Echo-Params", parameters: { Text: "x", Count: "many" } });
  assert.match(mistyped.error, /-Count is an int/);
  assert.equal(scripts.readScriptMeta("Echo-Params").runs, nasty.length * 2, "rejected calls are not runs");
  assert.match((await handlers.script_run({ name: "No-Such" })).error, /No saved script named No-Such/);
});

test("exit codes and failures are recorded", { skip: !windows, timeout: 120_000 }, async () => {
  await handlers.script_save({ name: "Exit-Three", text: "param([int]$Code = 3)\r\nWrite-Output 'bye'\r\nexit $Code\r\n", description: "Exits with a code." });
  const result = await handlers.script_run({ name: "Exit-Three" });
  assert.equal(result.exit_code, 3);
  assert.equal(result.ok, false);
  const meta = scripts.readScriptMeta("Exit-Three");
  assert.equal(meta.runs, 1);
  assert.equal(meta.failures, 1);
  assert.deepEqual([meta.last_run.ok, meta.last_run.exit], [false, 3]);
  const zero = await handlers.script_run({ name: "Exit-Three", parameters: { Code: 0 } });
  assert.equal(zero.ok, true);
  assert.equal(scripts.readScriptMeta("Exit-Three").runs, 2);
});

test("script_run approval carries the script's risk findings and details", { skip: !windows, timeout: 120_000 }, async () => {
  const risky = "param([string]$Path = 'C:\\Temp\\old')\r\nRemove-Item -Path $Path -Recurse -Force\r\n";
  await handlers.script_save({ name: "Clear-Old", text: risky, description: "Removes an old folder." });
  assert.ok(scripts.readScriptMeta("Clear-Old").risks.length > 0, "risks recorded at save");
  const tool = { name: "script_run", args: { name: "Clear-Old", parameters: { Path: "C:\\Temp\\x" } } };
  const preflight = await features.featurePreflight(tool, {});
  assert.ok(preflight.findings.length > 0);
  assert.equal(preflight.details.name, "Clear-Old");
  assert.equal(preflight.details.version, 1);
  assert.deepEqual(preflight.details.parameters, { Path: "C:\\Temp\\x" });
  for (const confirmTools of [true, false]) {
    const decision = decideApproval(tool, { readOnly: false, confirmTools, rules: [{ tool: "script_run", decision: "allow" }], parsedFindings: preflight.findings });
    assert.equal(decision.decision, "ask");
    assert.ok(decision.risk.findings.length > 0);
  }
  const text = formatToolApproval({ ...tool, risk: { findings: preflight.findings }, details: preflight.details });
  assert.match(text, /⚠ Risky command/);
  assert.match(text, /Run saved script: Clear-Old v1/);
  assert.match(text, /-Path "C:\\\\Temp\\\\x"/);

  const safe = { name: "script_run", args: { name: "Echo-Params", parameters: { Text: "hi" } } };
  const safePreflight = await features.featurePreflight(safe, {});
  assert.deepEqual(safePreflight.findings, []);
  assert.equal(decideApproval(safe, { readOnly: false, confirmTools: true, parsedFindings: safePreflight.findings }).decision, "ask");
  assert.equal(decideApproval(safe, { readOnly: false, confirmTools: false, parsedFindings: safePreflight.findings }).decision, "allow");

  const bad = await features.featurePreflight({ name: "script_run", args: { name: "Clear-Old", parameters: { Nope: 1 } } }, {});
  assert.equal(bad.blocked, true);
  assert.match(bad.message, /Unknown parameter/);
  const testPreflight = await features.featurePreflight({ name: "script_test", args: { name: "Clear-Old" } }, {});
  assert.ok(testPreflight.findings.length > 0);

  // A script changed on disk after approval does not run.
  const args = { name: "Echo-Params", parameters: { Text: "x" } };
  await features.featurePreflight({ name: "script_run", args }, {});
  const files = scripts.scriptFiles("Echo-Params");
  const original = readFileSync(files.script);
  writeFileSync(files.script, Buffer.concat([original, Buffer.from("\r\nWrite-Output 'tampered'\r\n")]));
  try {
    const result = await handlers.script_run(args);
    assert.equal(result.not_executed, true);
    assert.match(result.error, /changed on disk after it was approved/);
    const modified = await features.featurePreflight({ name: "script_run", args: { name: "Echo-Params", parameters: { Text: "x" } } }, {});
    assert.equal(modified.details.modified, true);
    assert.match(formatToolApproval({ name: "script_run", args: { name: "Echo-Params" }, details: modified.details }), /changed outside Orion/);
  } finally { writeFileSync(files.script, original); }
});

// The real agent loop: a scripted model calls script_run; the dispatcher's
// preflight and approval decide.
function mockUi(answer) {
  const ui = { viewMode: "splash", approvals: [] };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "message"]) ui[name] = () => ({});
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  ui.confirmTool = async (tool, options) => { ui.approvals.push({ tool, options }); return answer; };
  return ui;
}

async function agentToolCall(name, args, answer) {
  const agentEnv = { API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" };
  const saved = Object.fromEntries(Object.keys(agentEnv).map((key) => [key, process.env[key]]));
  Object.assign(process.env, agentEnv);
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(join(CONFIG_DIR, "config"), "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n");
  const call = finishReply({ role: "assistant", content: null, tool_calls: [{ id: "id-0", type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
  const done = finishReply({ role: "assistant", content: "done" }, "stop");
  let count = 0;
  const ui = mockUi(answer);
  const agent = createAgent(ui, { executeLlmCall: async () => (count++ === 0 ? call : done), loadCustomTools: async () => [] });
  try {
    await agent.start();
    await agent.submit("run it");
    const results = agent.conversation.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
    return { ui, result: results[0] };
  } finally {
    await agent.quit();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

test("the agent asks before a risky saved script runs and shows its findings", { skip: !windows, timeout: 180_000 }, async () => {
  const runsBefore = scripts.readScriptMeta("Clear-Old").runs;
  const denied = await agentToolCall("script_run", { name: "Clear-Old", parameters: { Path: join(fixture, "nothing-here") } }, false);
  assert.equal(denied.ui.approvals.length, 1);
  const { tool, options } = denied.ui.approvals[0];
  assert.ok(tool.risk.findings.length > 0);
  assert.ok(options.risk.findings.length > 0);
  assert.equal(tool.details.name, "Clear-Old");
  assert.match(formatToolApproval(tool), /Run saved script: Clear-Old v1/);
  assert.equal(denied.result.denied, true);
  assert.equal(scripts.readScriptMeta("Clear-Old").runs, runsBefore, "a denied run is not run");

  const blocked = await agentToolCall("script_run", { name: "Clear-Old", parameters: { Pth: "x" } }, true);
  assert.equal(blocked.ui.approvals.length, 0, "an invalid call never reaches the user");
  assert.equal(blocked.result.not_executed, true);
  assert.match(blocked.result.error, /Unknown parameter "Pth"/);

  const safe = await agentToolCall("script_run", { name: "Echo-Params", parameters: { Text: "from the agent" } }, true);
  assert.equal(safe.ui.approvals.length, 0, "a script with no risky findings follows CONFIRM_TOOLS (off here)");
  assert.equal(echoed(safe.result).text, "from the agent");
});

// Stand-in remoting cmdlets (as in remote-hosts.test.js): PSSessions are
// plain objects and Invoke-Command runs the real remote block as a local job.
const FAKE_REMOTING = String.raw`
function global:New-PSSession {
  [CmdletBinding()] param([string[]]$ComputerName, [string]$ConfigurationName, $SessionOption, $ThrottleLimit, $Port, [switch]$UseSSL, $Credential)
  foreach ($c in $ComputerName) { [pscustomobject]@{ ComputerName = $c; ConfigurationName = $ConfigurationName; State = 'Opened'; Availability = 'Available' } }
}
function global:Remove-PSSession { [CmdletBinding()] param($Session) }
function global:Invoke-Command {
  [CmdletBinding()] param($Session, [scriptblock]$ScriptBlock, $ArgumentList, [switch]$AsJob)
  Start-Job -ScriptBlock $ScriptBlock -ArgumentList $ArgumentList
}
`;

test("script_run host: unknown and non-WinRM hosts are refused before approval", { skip: !windows, timeout: 60_000 }, async () => {
  const hostsModule = await import("../src/hosts.js");
  if (!hostsModule.getHost("lin-scripts")) hostsModule.addHost({ name: "lin-scripts", address: "lin.corp.example", transport: "ssh" });
  const unknown = await features.featurePreflight({ name: "script_run", args: { name: "Echo-Params", parameters: { Text: "x" }, host: "srv01" } }, {});
  assert.equal(unknown.blocked, true);
  assert.match(unknown.message, /unknown host srv01/);
  const ssh = await features.featurePreflight({ name: "script_run", args: { name: "Echo-Params", parameters: { Text: "x" }, host: "lin-scripts" } }, {});
  assert.match(ssh.message, /WinRM/);
  const direct = await handlers.script_run({ name: "Echo-Params", parameters: { Text: "x" }, host: "srv01" });
  assert.equal(direct.not_executed, true);
  assert.match(direct.error, /unknown host srv01/);
});

test("script_run host: parameters arrive as data on the host; read_only, production and unattended policies apply", { skip: !windows, timeout: 180_000 }, async () => {
  const hostsModule = await import("../src/hosts.js");
  for (const host of [{ name: "web-scripts", address: "web-scripts.corp.example" }, { name: "ro-scripts", address: "ro.corp.example", read_only: true },
    { name: "prod-scripts", address: "prod.corp.example", production: true }]) if (!hostsModule.getHost(host.name)) hostsModule.addHost(host);
  // Install the stand-ins in the very same invocation as the wrapper.
  // A restarted shell cannot lose them and try the real transport.
  const { createWinRmTransport } = await import("../src/remote.js");
  const { chatPowerShellSession } = await import("../src/ps-session.js");
  const offline = { winrm: createWinRmTransport({ sessionFor: state => ({
    run: (request, options) => chatPowerShellSession(state).run({ ...request, command: FAKE_REMOTING + "\n" + request.command }, options),
  }) }) };

  const text = "'; Remove-Item -LiteralPath 'C:\\nope'; $(calc) \"x\"";
  const result = await handlers.script_run({ name: "Echo-Params", parameters: { Text: text, Items: [text, "b"], Count: "5", Flag: true }, host: "web-scripts" }, offline);
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 2000));
  assert.equal(result.exit_code, 0);
  assert.equal(result.results.length, 1);
  const line = result.results[0].output_head.split(/\r?\n/).find((entry) => entry.startsWith("ECHO "));
  const payload = JSON.parse(line.slice(5));
  assert.equal(payload.text, text);
  assert.equal(payload.textType, "String");
  assert.deepEqual(payload.items, [text, "b"]);
  assert.equal(payload.count, 5);
  assert.equal(payload.flag, true);
  assert.equal(scripts.readScriptMeta("Echo-Params").last_run.host, "web-scripts");

  const failing = "param([int]$Code = 3)\r\nWrite-Output 'before'\r\nexit $Code\r\n";
  await handlers.script_save({ name: "Exit-Code", text: failing, description: "Exits with a code." });
  const exited = await handlers.script_run({ name: "Exit-Code", parameters: { Code: 4 }, host: "web-scripts" }, offline);
  assert.equal(exited.exit_code, 4, JSON.stringify(exited).slice(0, 1500));
  assert.equal(exited.ok, false);
  assert.match(exited.results[0].output_head, /before/);

  await handlers.script_save({ name: "Remove-Thing", text: "param([string]$Path)\r\nRemove-Item -LiteralPath $Path -Recurse\r\n", description: "Removes a path." });
  const readOnly = await features.assessFeatureTool({ name: "script_run", args: { name: "Remove-Thing", parameters: { Path: "C:\\x" }, host: "ro-scripts" } }, { headless: false });
  assert.match(readOnly.blocked.error, /ro-scripts is marked read-only, and script Remove-Thing is not read-only/);
  const unattended = await features.assessFeatureTool({ name: "script_run", args: { name: "Remove-Thing", parameters: { Path: "C:\\x" }, host: "web-scripts" } }, { headless: true });
  assert.match(unattended.blocked.error, /unattended/);
  const production = await features.assessFeatureTool({ name: "script_run", args: { name: "Echo-Params", parameters: { Text: "x" }, host: "prod-scripts" } }, { headless: false });
  assert.match(production.policy.reasons.join(" "), /production host/);
  assert.deepEqual(production.targets.hosts.map((host) => [host.name, host.production]), [["prod-scripts", true]]);
  const local = await features.assessFeatureTool({ name: "script_run", args: { name: "Echo-Params", parameters: { Text: "x" } } }, { headless: false });
  assert.equal(local, null, "local runs have no remote policy");
  const direct = await handlers.script_run({ name: "Remove-Thing", parameters: { Path: "C:\\x" }, host: "ro-scripts" });
  assert.equal(direct.not_executed, true, "the handler re-checks the policy");
});

test("starter tests and Pester commands parse for Pester 3, 4 and 5", { skip: !windows, timeout: 120_000 }, async () => {
  const parameters = scripts.readScriptMeta("Get-Report").parameters;
  for (const major of [3, 4, 5]) {
    const text = scripts.buildStarterTests({ name: "Get-Report", parameters, pesterMajor: major });
    const parsed = await parsePowerShell(text, { timeoutMs: 60_000 });
    assert.equal(parsed.ok, true, `Pester ${major}: ${JSON.stringify(parsed.errors)}`);
    assert.equal(/Should -Be/.test(text), major >= 4);
    assert.equal(/BeforeAll/.test(text), major >= 5);
    const command = await parsePowerShell(scripts.buildPesterCommand("C:\\x\\t.Tests.ps1", `${major}.0.0`), { timeoutMs: 60_000 });
    assert.equal(command.ok, true);
  }
  assert.match(scripts.buildPesterCommand("x", "5.5.0"), /-Path 'x' -PassThru -Output None/);
  assert.match(scripts.buildPesterCommand("x", "4.10.1"), /-Script 'x' -PassThru -Show None/);
  assert.match(scripts.buildPesterCommand("x", "3.4.0"), /-Script 'x' -PassThru -Quiet/);
});

test("script_test without a test framework is parse-only and installs nothing", { skip: !windows, timeout: 120_000 }, async () => {
  const result = await scripts.testScript({ name: "Echo-Params" }, { frameworks: { pester: null, analyzer: null } });
  assert.equal(result.method, "parse-only");
  assert.equal(result.ok, true);
  assert.match(result.note, /No test framework installed/);
  assert.match(result.summary, /parse-only/);
});

test("script_test with the installed Pester runs generated tests", { skip: !windows, timeout: 600_000 }, async (t) => {
  const found = await scripts.detectTestFrameworks();
  t.diagnostic(`Pester: ${found.pester ?? "not installed"}; PSScriptAnalyzer: ${found.analyzer ?? "not installed"}; host: ${scriptHost().label}`);
  if (!scripts.usablePester(found.pester)) {
    const result = await handlers.script_test({ name: "Get-Report" });
    assert.ok(["psscriptanalyzer", "parse-only"].includes(result.method));
    // PowerShell 7 lists Windows' own Pester 3.4, which does not run in it.
    if (found.pester) assert.match(result.pester_note, /does not run in PowerShell 7/);
    return;
  }
  const noTests = await handlers.script_test({ name: "Get-Report" });
  assert.match(noTests.tests_note, /script_generate_tests/);
  const generated = await handlers.script_generate_tests({ name: "Get-Report" });
  assert.equal(generated.action, "tests_written", generated.error);
  const major = Number.parseInt(found.pester, 10);
  assert.equal(generated.pester_syntax, major >= 5 ? "5" : major === 4 ? "4" : "3");
  assert.equal((await handlers.script_generate_tests({ name: "Get-Report" })).exists, true);
  const result = await handlers.script_test({ name: "Get-Report" });
  assert.equal(result.method, "pester", JSON.stringify(result).slice(0, 2000));
  assert.equal(result.pester.version, found.pester);
  assert.equal(result.pester.failed, 0, JSON.stringify(result.pester));
  assert.ok(result.pester.passed >= 7, JSON.stringify(result.pester));
  assert.equal(result.ok, true);
});

test("script_test shows the risks of the tests file Pester runs, and refuses one changed after approval", { skip: !windows, timeout: 180_000 }, async () => {
  const files = scripts.scriptFiles("Echo-Params");
  const preflightOf = (args) => features.featurePreflight({ name: "script_test", args }, {});
  // The script itself has no risks; without a tests file there is nothing more to show.
  rmSync(files.tests, { force: true });
  const plain = await preflightOf({ name: "Echo-Params" });
  assert.deepEqual(plain.findings, []);
  assert.equal(plain.details.tests_file, null);
  assert.equal(scripts.loadScriptTests("Echo-Params"), null);
  // Orion's own starter tests are not flagged, so generating them adds no prompt.
  for (const pesterMajor of [3, 4, 5]) {
    const starter = scripts.buildStarterTests({ name: "Echo-Params", parameters: scripts.readScriptMeta("Echo-Params").parameters, pesterMajor });
    assert.deepEqual(await scripts.scriptRiskFindings(starter, {}), [], `Pester ${pesterMajor}`);
  }

  // The tests file is code of its own: the user (or a plain file write) can
  // put anything in it. Its target here does not exist, and it is never run.
  mkdirSync(join(files.dir, "tests"), { recursive: true });
  writeFileSync(files.tests, `Describe 'Echo-Params' {\r\n  It 'cleans up' { Remove-Item -Path '${join(fixture, "nothing-here")}' -Recurse -Force }\r\n}\r\n`);
  try {
    const args = { name: "Echo-Params" };
    const tool = { name: "script_test", args };
    const preflight = await features.featurePreflight(tool, {});
    assert.ok(preflight.findings.length > 0, "the recursive delete in the tests file is found");
    assert.equal(preflight.details.tests_file, "Echo-Params.Tests.ps1");
    for (const confirmTools of [true, false]) {
      const decision = decideApproval(tool, { readOnly: false, confirmTools, rules: [{ tool: "script_test", decision: "allow" }], parsedFindings: preflight.findings });
      assert.equal(decision.decision, "ask");
      assert.ok(decision.risk.findings.length > 0);
    }
    const text = formatToolApproval({ ...tool, risk: { findings: preflight.findings }, details: preflight.details });
    assert.match(text, /⚠ Risky command/);
    assert.match(text, /Pester runs tests\/Echo-Params\.Tests\.ps1/);

    // Findings of the script and of its tests file are shown together, once each.
    const both = await preflightOf({ name: "Clear-Old" });
    mkdirSync(join(scripts.scriptFiles("Clear-Old").dir, "tests"), { recursive: true });
    writeFileSync(scripts.scriptFiles("Clear-Old").tests, readFileSync(files.tests));
    const merged = await preflightOf({ name: "Clear-Old" });
    assert.ok(both.findings.length > 0);
    assert.ok(merged.findings.length >= both.findings.length);
    assert.equal(new Set(merged.findings.map((finding) => `${finding.category}\0${finding.label}`)).size, merged.findings.length);
    rmSync(scripts.scriptFiles("Clear-Old").tests, { force: true });

    // What was approved is what runs: a tests file swapped afterwards does not.
    writeFileSync(files.tests, "Describe 'Echo-Params' {\r\n  It 'changed' { $true | Should Be $true }\r\n}\r\n");
    const swapped = await handlers.script_test(args);
    assert.equal(swapped.not_executed, true);
    assert.match(swapped.error, /Echo-Params\.Tests\.ps1 of Echo-Params changed on disk after the test was approved/);
    // Removing it after approval counts as a change too.
    const again = { name: "Echo-Params" };
    await preflightOf(again);
    rmSync(files.tests, { force: true });
    assert.match((await handlers.script_test(again)).error, /changed on disk after the test was approved/);
  } finally { rmSync(files.tests, { force: true }); }
  // An unchanged script with no tests file still tests as before.
  const unchanged = { name: "Echo-Params" };
  await preflightOf(unchanged);
  const result = await scripts.testScript(unchanged, { frameworks: { pester: null, analyzer: null } });
  assert.equal(result.ok, true);
});

test("delete keeps an archive copy and export writes the script", { skip: !windows, timeout: 120_000 }, async () => {
  const target = join(fixture, "exported");
  mkdirSync(target);
  const exported = await handlers.script_export({ name: "Get-Report", path: target });
  assert.equal(exported.action, "script_exported", exported.error);
  assert.equal(exported.path, join(target, "Get-Report.ps1"));
  assert.equal(readFileSync(exported.path, "utf8"), readFileSync(scripts.scriptFiles("Get-Report").script, "utf8"));
  assert.match(readFileSync(exported.path, "utf8"), /\.SYNOPSIS/);
  assert.match((await handlers.script_export({ name: "Get-Report", path: target })).error, /already exists/);
  assert.equal((await handlers.script_export({ name: "Get-Report", path: target, overwrite: true })).action, "script_exported");
  assert.match((await handlers.script_export({ name: "Get-Report", path: join(target, "x.txt") })).error, /\.ps1/);
  assert.match((await handlers.script_export({ name: "Get-Report", path: join(CONFIG_DIR, "x.ps1") })).error, /Not exported/);

  const deleted = await handlers.script_delete({ name: "Exit-Three" });
  assert.equal(deleted.action, "script_deleted");
  assert.equal(existsSync(scripts.scriptFiles("Exit-Three").dir), false);
  assert.ok(existsSync(join(deleted.archive, "meta.json")));
  assert.ok(existsSync(join(deleted.archive, "versions", "1.ps1")));
  assert.ok(!(await handlers.script_list({})).scripts.some((script) => script.name === "Exit-Three"));
  assert.match((await handlers.script_delete({ name: "Exit-Three" })).error, /No saved script/);
});

test("desktop data validates its input", { skip: !windows, timeout: 60_000 }, async () => {
  const list = data.scriptsView();
  assert.ok(list.scripts.some((script) => script.name === "Get-Report"));
  const detail = data.scriptView("Get-Report");
  assert.equal(detail.version, 2);
  assert.match(detail.diff.text, /^--- Get-Report v1/);
  assert.equal(data.scriptView("Get-Report", 1).version, 1);
  for (const bad of [null, 42, "../x", "a b", "x".repeat(200), { name: "x" }]) {
    assert.throws(() => data.scriptView(bad), /Invalid script name/);
    assert.throws(() => data.deleteScriptFromDesktop(bad), /Invalid script name/);
    assert.throws(() => data.exportScriptFromDesktop(bad, join(fixture, "a.ps1")), /Invalid script name/);
  }
  for (const badVersion of [0, -1, 1.5, "2", {}]) assert.throws(() => data.scriptView("Get-Report", badVersion), /Invalid version/);
  assert.throws(() => data.exportScriptFromDesktop("Get-Report", 42), /Invalid export path/);
  const path = join(fixture, "desktop-export.ps1");
  assert.equal(data.exportScriptFromDesktop("Get-Report", path).path, path);
  const after = data.deleteScriptFromDesktop("Has-Help");
  assert.ok(!after.scripts.some((script) => script.name === "Has-Help"));
});

// ---- renderer view helpers (portable) ------------------------------------

test("scripts view helpers filter, badge and phrase run requests", () => {
  const list = [
    { name: "Get-Report", description: "Report on a computer", tags: ["ad", "reports"], parameters: ["-ComputerName <string>", "[-Days <int>]"], admin: true, risks: ["Recursive delete"], runs: 3, failures: 1, last_run: { at: "2026-11-24T10:00:00Z", ok: false, exit: 2 }, has_tests: true },
    { name: "Echo", description: "Echo", tags: [], parameters: [], admin: false, risks: [], runs: 0, failures: 0, last_run: null, has_tests: false },
  ];
  assert.deepEqual(view.filterScripts(list, "report").map((script) => script.name), ["Get-Report"]);
  assert.deepEqual(view.filterScripts(list, "", "ad").map((script) => script.name), ["Get-Report"]);
  assert.deepEqual(view.filterScripts(list, "").map((script) => script.name), ["Get-Report", "Echo"]);
  assert.deepEqual(view.allTags(list), ["ad", "reports"]);
  const badges = view.scriptBadges(list[0]);
  assert.ok(badges.some((badge) => badge.label === "Admin" && badge.tone === "warning"));
  assert.ok(badges.some((badge) => /Recursive delete/.test(badge.label) && badge.tone === "danger"));
  assert.ok(badges.some((badge) => badge.label === "Tests"));
  assert.deepEqual(view.scriptBadges(list[1]), []);
  const request = view.runRequestText({ name: "Get-Report", parameters: [{ name: "ComputerName", mandatory: true }, { name: "Days", mandatory: false }] });
  assert.match(request, /script_run/);
  assert.match(request, /Get-Report/);
  assert.match(request, /ComputerName/);
  assert.match(view.runStatsText(list[0]), /3 runs/);
  assert.match(view.runStatsText(list[0]), /1 failed/);
  assert.match(view.runStatsText(list[1]), /Never run/);
  assert.deepEqual(["--- a", "+++ b", "@@ -1 +1 @@", "+x", "-y", " z"].map(view.diffLineKind), ["meta", "meta", "hunk", "add", "remove", "context"]);
});

test("a script is the one its folder names, whatever meta.json says", (t) => {
  const folders = ["Identity-Original", "Identity-Copy", "Identity-Nameless"];
  t.after(() => { for (const folder of folders) removeTree(join(scripts.SCRIPTS_DIR, folder)); });
  const write = (folder, meta) => {
    mkdirSync(join(scripts.SCRIPTS_DIR, folder), { recursive: true });
    writeFileSync(join(scripts.SCRIPTS_DIR, folder, "script.ps1"), `Write-Output '${folder}'\n`);
    writeFileSync(join(scripts.SCRIPTS_DIR, folder, "meta.json"), JSON.stringify(meta));
  };
  const meta = { name: "Identity-Original", description: "demo", version: 1, sha256: "0".repeat(64) };
  write("Identity-Original", meta);
  // A folder copied in Explorer still says "Identity-Original" inside.
  write("Identity-Copy", meta);
  // One meta.json without a name used to make the whole list fail.
  write("Identity-Nameless", { description: "no name", version: 1 });
  const listed = scripts.listScripts({ query: "Identity-" }).scripts.map((script) => script.name);
  assert.deepEqual(listed, ["Identity-Copy", "Identity-Nameless", "Identity-Original"]);
  // The approval and the run statistics name the script whose file runs.
  const copy = scripts.loadSavedScript("Identity-Copy");
  assert.equal(copy.name, "Identity-Copy");
  assert.match(copy.text, /Identity-Copy/);
  assert.equal(scripts.readScriptMeta("Identity-Nameless").name, "Identity-Nameless");
  // The capitalisation the script was saved with is kept when the folder is asked for in another case.
  assert.equal(scripts.readScriptMeta("Identity-Original").name, "Identity-Original");
});

test("a script is checked for the PowerShell its #Requires names, else the one scripts run in here", () => {
  assert.deepEqual(scripts.scriptRequirements("#Requires -PSEdition Desktop\r\nGet-Date"), { editions: ["Desktop"], version: null });
  assert.deepEqual(scripts.scriptRequirements("  #requires -Version 7.2 -RunAsAdministrator\n#REQUIRES -pse Core\n# requires -PSEdition Desktop"), { editions: ["Core"], version: "7.2" });
  assert.deepEqual(scripts.scriptRequirements("Write-Output '#Requires -PSEdition Desktop'"), { editions: [], version: null }, "only a #Requires line counts");
  assert.deepEqual(scripts.scriptRequirements("#Requires -Modules @{ ModuleName = 'x'; ModuleVersion = '1.0' }"), { editions: [], version: null });
  assert.equal(scripts.libraryTarget({ editions: ["Desktop"] }, { ...CORE, target: "7" }), "5.1");
  assert.equal(scripts.libraryTarget({ editions: ["Core"] }, { ...DESKTOP, target: "5.1" }), "7");
  assert.equal(scripts.libraryTarget({ editions: [], version: "7.0" }, { ...DESKTOP, target: "5.1" }), "7");
  assert.equal(scripts.libraryTarget({ editions: [], version: "5.1" }, { ...CORE, target: "7" }), "7");
  assert.equal(scripts.libraryTarget({}, { ...DESKTOP, target: "5.1" }), "5.1");
});

test("a script that needs the other PowerShell is refused here, with what to do instead", () => {
  const core = { ...CORE, target: "7" }, desktop = { ...DESKTOP, target: "5.1" };
  assert.equal(scripts.hostRequirementProblem({ editions: [] }, core), null);
  assert.equal(scripts.hostRequirementProblem({ editions: ["Core"] }, core), null);
  assert.equal(scripts.hostRequirementProblem({ editions: ["Desktop"] }, desktop), null);
  assert.equal(scripts.hostRequirementProblem({ editions: [], version: "5.1" }, core), null);
  const needs51 = scripts.hostRequirementProblem({ editions: ["Desktop"] }, core);
  assert.match(needs51, /requires Windows PowerShell 5\.1 \(#Requires -PSEdition Desktop\)/);
  assert.match(needs51, /run in PowerShell 7 \(pwsh\.exe\)/);
  assert.match(needs51, /does not start Windows PowerShell 5\.1/);
  assert.match(needs51, /WinRM host/);
  const needs7 = scripts.hostRequirementProblem({ editions: [], version: "7.2" }, desktop);
  assert.match(needs7, /requires PowerShell 7 \(#Requires -Version 7\.2\)/);
  assert.match(needs7, /PowerShell 7 is not installed/);
});

test("script_run refuses, before anything runs, a script for the PowerShell this computer does not run", (t) => {
  const write = (folder, text, requires) => {
    mkdirSync(join(scripts.SCRIPTS_DIR, folder), { recursive: true });
    writeFileSync(join(scripts.SCRIPTS_DIR, folder, "script.ps1"), text);
    const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
    writeFileSync(join(scripts.SCRIPTS_DIR, folder, "meta.json"), JSON.stringify({ name: folder, description: "demo", version: 1, sha256, parameters: [], requires }));
  };
  t.after(() => { for (const folder of ["Host-Desktop", "Host-Edited"]) removeTree(join(scripts.SCRIPTS_DIR, folder)); });
  write("Host-Desktop", "#Requires -PSEdition Desktop\nGet-WmiObject Win32_BIOS\n", { editions: ["Desktop"], ps_version: null });
  withHost(CORE, () => {
    assert.throws(() => scripts.prepareScriptRun({ name: "Host-Desktop" }), /Host-Desktop cannot run on this computer: it requires Windows PowerShell 5\.1/);
    assert.equal(scripts.prepareScriptRun({ name: "Host-Desktop", host: "srv01" }).name, "Host-Desktop", "a WinRM host runs its own PowerShell");
  });
  withHost(DESKTOP, () => assert.equal(scripts.prepareScriptRun({ name: "Host-Desktop" }).name, "Host-Desktop"));
  // Changed on disk since it was saved: what the file says now decides.
  write("Host-Edited", "Get-Date\n", { editions: [], ps_version: null });
  writeFileSync(join(scripts.SCRIPTS_DIR, "Host-Edited", "script.ps1"), "#Requires -Version 7.4\nGet-Date\n");
  withHost(DESKTOP, () => assert.throws(() => scripts.prepareScriptRun({ name: "Host-Edited" }), /requires PowerShell 7 \(#Requires -Version 7\.4\)/));
  withHost(CORE, () => assert.equal(scripts.prepareScriptRun({ name: "Host-Edited" }).modified, true));
});

test("PowerShell 7 needs Pester 4 or later; Windows' own Pester 3.4 is reported, not run", async (t) => {
  const core = { ...CORE, target: "7" }, desktop = { ...DESKTOP, target: "5.1" };
  assert.equal(scripts.usablePester("3.4.0", core), null);
  assert.equal(scripts.usablePester("4.10.1", core), "4.10.1");
  assert.equal(scripts.usablePester("5.6.1", core), "5.6.1");
  assert.equal(scripts.usablePester("3.4.0", desktop), "3.4.0");
  assert.equal(scripts.usablePester(null, core), null);
  const folder = "Pester-Host";
  t.after(() => removeTree(join(scripts.SCRIPTS_DIR, folder)));
  mkdirSync(join(scripts.SCRIPTS_DIR, folder, "tests"), { recursive: true });
  writeFileSync(join(scripts.SCRIPTS_DIR, folder, "script.ps1"), "Get-Date\n");
  writeFileSync(join(scripts.SCRIPTS_DIR, folder, "tests", `${folder}.Tests.ps1`), "Describe 'x' { It 'y' { 1 | Should -Be 1 } }\n");
  writeFileSync(join(scripts.SCRIPTS_DIR, folder, "meta.json"), JSON.stringify({ name: folder, description: "demo", version: 1, parameters: [] }));
  let ran = 0;
  const runShell = async () => { ran++; return { stdout: "" }; };
  configureScriptCheck(CORE);
  try {
    const result = await scripts.testScript({ name: folder }, { frameworks: { pester: "3.4.0", analyzer: null }, runShell });
    assert.equal(ran, 0, "Pester 3.4 is never started in PowerShell 7");
    assert.equal(result.method, "parse-only");
    assert.equal(result.frameworks.pester, "3.4.0");
    assert.match(result.pester_note, /Pester 3\.4\.0 .* does not run in PowerShell 7 \(pwsh\.exe\)/);
    assert.match(result.note, /Install-Module Pester/);
    removeTree(join(scripts.SCRIPTS_DIR, folder, "tests"));
    const written = await scripts.generateTests({ name: folder }, { frameworks: { pester: "3.4.0", analyzer: null } }).catch((error) => ({ error: error.message }));
    // Writing needs the parser (Windows); off Windows it is refused for that reason.
    if (written.error) assert.match(written.error, /could not be parse-checked/);
    else { assert.equal(written.pester_syntax, "5"); assert.match(written.note, /does not run in PowerShell 7/); }
  } finally { configureScriptCheck({ edition: checkDefaults.edition, label: checkDefaults.label }); }
});
