// Safe changes (src/changes.js, src/features/changes.js). Only user-scope
// targets are touched: HKCU:\Software\Wingman-Test-<random> keys, temp files
// and (when creatable without admin) a root-folder scheduled task. HOME is a
// temp directory so change records land under <temp>/.edith/changes.
import test, { before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { fixtureHome } from "./helpers/fixture-home.js";

// HOME and the workspace are set before src/ is imported; after the tests
// the harness runs the teardowns below, restores the environment and
// removes the folder with retries (a child can still hold it on Windows).
const harness = fixtureHome("changes", { workspace: true });
const { root: fixture, home, workspace } = harness;
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;

const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const changes = await import("../src/changes.js");
const records = await import("../src/change-records.js");
const runners = await import("../src/change-runners.js");
const { decideApproval } = await import("../src/approvals.js");
const { formatToolApproval } = await import("../src/ui-helpers.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
// The PowerShell Wingman itself starts (PowerShell 7 when installed).
const { powerShellPath } = await import("../src/windows-system.js");
const { disposeScriptCheck } = await import("../src/script-check.js");

const windows = process.platform === "win32";
const skipWindows = windows ? false : "safe changes are Windows-only";
const run = (script) => spawnSync(powerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
const testKeys = [];
const testTasks = [];
function newKey() {
  const key = `HKCU:\\Software\\Wingman-Test-${randomBytes(4).toString("hex")}`;
  testKeys.push(key);
  return key;
}
const regValue = (key, name) => run(`(Get-ItemProperty -LiteralPath '${key}' -ErrorAction Stop).'${name}'`).stdout.trim();
const keyExists = (key) => run(`Test-Path -LiteralPath '${key}'`).stdout.trim() === "True";
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex").toUpperCase();
const verifyValue = (key, name, value) => `if ((Get-ItemProperty -LiteralPath '${key}' -ErrorAction SilentlyContinue).'${name}' -eq ${value}) { exit 0 } else { exit 1 }`;

before(() => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n");
});

harness.teardown(() => {
  if (windows) {
    for (const key of testKeys) run(`Remove-Item -LiteralPath '${key}' -Recurse -Force -ErrorAction SilentlyContinue`);
    for (const task of testTasks) run(`Unregister-ScheduledTask -TaskPath '\\' -TaskName '${task}' -Confirm:$false -ErrorAction SilentlyContinue`);
  }
});

// ---------------------------------------------------------------------------
// Pure validation, diff, preview classification and approval decisions

const basePlan = (extra = {}) => ({
  title: "Test", reason: "Testing", targets: [{ type: "registry", path: "HKCU:\\Software\\Wingman-Test-x" }],
  apply_script: "Set-ItemProperty -Path HKCU:\\Software\\Wingman-Test-x -Name A -Value 1", verify_script: "exit 0", ...extra,
});

test("plan validation rejects incomplete or unsafe plans", () => {
  const invalid = [
    [{ title: "" }, /title is required/],
    [{ reason: " " }, /reason is required/],
    [{ targets: [] }, /at least one target/],
    [{ targets: [{ type: "registry", path: "Software\\X" }] }, /must start with a hive/],
    [{ targets: [{ type: "registry", path: "HKLM:\\SAM\\SAM" }] }, /credentials/],
    [{ targets: [{ type: "registry", path: "HKCU:\\Software\\*" }] }, /wildcards/],
    [{ targets: [{ type: "file", path: "relative\\file.txt" }] }, /absolute Windows file path/],
    [{ targets: [{ type: "service" }] }, /valid name/],
    [{ targets: [{ type: "scheduled_task", path: "NoLeadingSlash" }] }, /valid path/],
    [{ targets: [{ type: "bogus" }] }, /type must be one of/],
    [{ targets: [{ type: "custom", read_command: "Get-Date" }] }, /rollback_script/],
    [{ targets: Array.from({ length: 26 }, () => ({ type: "local_policy" })) }, /at most 25/],
    [{ host: "server01" }, /unknown host server01/],
    [{ apply_script: "" }, /apply_script is required/],
    [{ verify_script: 5 }, /verify_script must be/],
    [{ timeout_seconds: 5 }, /timeout_seconds/],
  ];
  for (const [extra, pattern] of invalid) assert.throws(() => changes.validatePlan(basePlan(extra)), pattern, JSON.stringify(extra));

  const plan = changes.validatePlan(basePlan({ targets: [
    { type: "registry", path: "HKEY_LOCAL_MACHINE/SOFTWARE/Policies/X/" },
    { type: "registry", path: "HKCU:\\Software\\Y" },
    { type: "file", path: "C:\\Windows\\System32\\drivers\\etc\\hosts" },
    { type: "scheduled_task", path: "\\Wingman-Test" },
    { type: "custom", read_command: "Get-Date", requires_admin: true },
  ], rollback_script: "exit 0" }));
  assert.equal(plan.host, "localhost");
  assert.equal(plan.targets[0].reg_path, "HKLM\\SOFTWARE\\Policies\\X");
  assert.deepEqual(plan.targets.map((target) => target.needs_admin), [true, false, true, false, true]);
});

test("diff reports registry values, created keys and file hash changes", () => {
  const beforeState = { type: "registry", exists: true, keys: [{ key: "", values: [{ name: "Mode", kind: "DWord", data: 1 }, { name: "Gone", kind: "String", data: "x" }] }] };
  const afterState = { type: "registry", exists: true, keys: [
    { key: "", values: [{ name: "Mode", kind: "DWord", data: 3 }, { name: "", kind: "String", data: "default" }] },
    { key: "Sub", values: [] },
  ] };
  const fields = Object.fromEntries(records.diffStates("registry", beforeState, afterState).changes.map((change) => [change.field, [change.before, change.after]]));
  assert.deepEqual(fields["[(key)] Mode"], ["DWord: 1", "DWord: 3"]);
  assert.deepEqual(fields["[(key)] Gone"], ["String: x", null]);
  assert.deepEqual(fields["[(key)] (default)"], [null, "String: default"]);
  assert.deepEqual(fields["[Sub]"], [null, "present"]);
  assert.deepEqual(records.diffStates("registry", { exists: false }, { exists: false }).changes, []);

  const file = records.diffStates("file", { exists: true, sha256: "A", size: 1, sddl: "O:BA", copied: true }, { exists: true, sha256: "B", size: 1, sddl: "O:BA", copied: true });
  assert.deepEqual(file.changes, [{ field: "sha256", before: "A", after: "B" }]);
  const task = records.diffStates("scheduled_task", { exists: true, enabled: true, state: "Ready", xml: "<a>\n<b>1</b>" }, { exists: true, enabled: true, state: "Running", xml: "<a>\n<b>2</b>" });
  assert.equal(task.changes.length, 1);
  assert.deepEqual([task.changes[0].removed, task.changes[0].added], [["<b>1</b>"], ["<b>2</b>"]]);
  assert.equal(records.diffStates("file", null, { exists: false }).comparable, false);
});

// An argument as PowerShell's parser reports it (src/script-check.js), from
// how it is written: "-x" is a parameter, "@x" a splat, a variable, an
// expression or an array is not a constant, and quotes and escapes are gone.
const parsedArgument = (text) => {
  if (/^-[A-Za-z]/.test(text)) return { kind: "parameter", name: text.slice(1) };
  if (text.startsWith("@")) return { kind: "splat", variable: text.slice(1) };
  if (/[$,]/.test(text)) return { kind: "argument", value: text, constant: false };
  return { kind: "argument", value: text.replace(/^'([^']*)'$/, "$1").replace(/[`"]/g, ""), constant: true };
};
const nativeItem = (name, args = []) => ({ kind: "application", name, elements: args.map(parsedArgument) });
const cmdletItem = (name, extra = {}) => ({ kind: "cmdlet", name, elements: [], ...extra });

test("preview classification blocks what ignores -WhatIf", () => {
  const cases = [
    [nativeItem("reg.exe", ["add", "HKLM\\X"]), true],
    [nativeItem("reg.exe", ["'query'", "HKLM\\X"]), false],
    [nativeItem("sc.exe", ["config", "Spooler", "start=", "disabled"]), true],
    [nativeItem("sc.exe", ["qc", "Spooler"]), false],
    [nativeItem("auditpol.exe", ["/set", "/subcategory:Logon"]), true],
    [nativeItem("auditpol.exe", ["/get", "/category:*"]), false],
    [cmdletItem("Set-ItemProperty", { whatif: true }), false],
    [cmdletItem("Set-ItemProperty", { whatif: true, whatifDisabled: true }), true],
    [cmdletItem("Get-ChildItem"), false],
    [cmdletItem("Write-Host"), false],
    [cmdletItem("Invoke-Expression"), true],
    [{ kind: "static_method", name: "WriteAllText" }, true],
    [{ kind: "static_method", name: "GetTempPath" }, false],
    [{ kind: "method", name: "SetValue" }, true],
    [{ kind: "method", name: "SetAccessRule" }, false],
    [{ kind: "method", name: "SetAccessControl" }, true],
    [{ kind: "whatif_override", name: "" }, true],
    [{ kind: "redirect", name: "", target: "C:\\out.txt" }, true],
    // Decision (src/read-only-commands.js): 2>$null writes no file.
    [{ kind: "redirect", name: "", target: "$null" }, false],
    [{ kind: "dynamic", name: "" }, true],
    [{ kind: "unknown", name: "Set-Nothing" }, true],
    [{ kind: "truncated", name: "" }, true],
  ];
  for (const [command, blocking] of cases) assert.equal(changes.classifyPreviewCommand(command).blocking, blocking, JSON.stringify(command));
});

test("preview classification: a method call blocks unless it can only read, whatever it is called on", () => {
  const blocking = (name) => changes.classifyPreviewCommand({ kind: "method", name }).blocking;
  // ([ADSI]group).Add(user), (WScript.Shell).Run/Exec/RegWrite, (Win32_Process).Terminate,
  // (WebClient).DownloadFile, (Win32_Volume).Format: the name alone does not say "in memory".
  for (const name of ["Add", "Remove", "Run", "Exec", "Terminate", "RegWrite", "DownloadFile", "Format", "Invoke", "ForEach", "Delete", "Replace", "Close"]) {
    assert.equal(blocking(name), true, name);
  }
  for (const name of ["ToString", "StartsWith", "Split", "Contains", "GetValue", "OpenSubKey", "AddDays", "Where", "GetAccessControl"]) {
    assert.equal(blocking(name), false, name);
  }
  assert.match(changes.classifyPreviewCommand({ kind: "method", name: "Add" }).reason, /does not say what \.Add\(\) is called on/);
  const stat = (name) => changes.classifyPreviewCommand({ kind: "static_method", name }).blocking;
  assert.deepEqual(["Open", "OpenWrite", "ExtractToDirectory", "Exit", "Shell"].map(stat), [true, true, true, true, true]);
  assert.deepEqual(["OpenRead", "OpenBaseKey", "Format", "Combine", "IsNullOrEmpty"].map(stat), [false, false, false, false, false]);
  // ForEach-Object asks ShouldProcess before calling a method by name; it is
  // only trusted as a command that declares -WhatIf.
  assert.equal(changes.classifyPreviewCommand(cmdletItem("ForEach-Object", { whatif: true, elements: [parsedArgument("Stop")] })).blocking, false);
  assert.equal(changes.classifyPreviewCommand(cmdletItem("ForEach-Object", { elements: [parsedArgument("Stop")] })).blocking, true);
});

test("preview classification: a native command is read-only only when its arguments can be read as written", () => {
  const blocking = (name, args) => changes.classifyPreviewCommand(nativeItem(name, args)).blocking;
  const cases = [
    ["icacls.exe", ["C:\\Data", "/t"], false],
    ["icacls.exe", ["C:\\Data", "/grant", "Everyone:F"], true],
    ["icacls.exe", ["C:\\Data", "$rights"], true],
    ["icacls.exe", ["C:\\Data", "@more"], true],
    ["icacls.exe", ["--%", "C:\\Data /grant Everyone:F"], true],
    ["icacls.exe", ["C:\\Data", "`/grant", "Everyone:F"], true],
    ["icacls.exe", ["C:\\Data", "-grant", "Everyone:F"], true],
    ["gpresult.exe", ["/r"], false],
    ["gpresult.exe", ["/h", "report.html"], true],
    ["gpresult.exe", ["$mode", "report.html"], true],
    ["gpresult.exe", ['/"h"', "report.html"], true],
    ["gpresult.exe", ["/r,/h", "report.html"], true],
    ["gpresult.exe", ["-h", "report.html"], true],
    ["netsh.exe", ["advfirewall", "firewall", "show", "rule", "name=all"], false],
    ["netsh.exe", ["advfirewall", "$verb", "show"], true],
    ["dism.exe", ["/online", "/get-features"], false],
    ["dism.exe", ["/online", "/get-features", "$(more)"], true],
    // Read-only by their first word: a variable key or service name stays a read.
    ["reg.exe", ["query", "$key", "/s"], false],
    ["reg.exe", ["$verb", "HKLM\\X"], true],
    ["reg.exe", ["--%", "add HKLM\\X /f"], true],
    ["sc.exe", ["query", "$name"], false],
    ["findstr.exe", ["$pattern", "$file"], false],
  ];
  for (const [name, args, expected] of cases) assert.equal(blocking(name, args), expected, `${name} ${args.join(" ")}`);
});

test("under PowerShell 7, commands of compatibility-layer modules block a preview unless given -WhatIf themselves", () => {
  const core = { core: true };
  const install = cmdletItem("Install-WindowsFeature", { whatif: true, elements: [parsedArgument("Web-Server")] });
  // Windows PowerShell 5.1 runs ServerManager itself: -WhatIf from the preference is honored.
  assert.equal(changes.classifyPreviewCommand(install).blocking, false);
  const blocked = changes.classifyPreviewCommand(install, core);
  assert.equal(blocked.blocking, true);
  assert.equal(blocked.compatibility, "ServerManager");
  assert.match(blocked.reason, /compatibility layer/);
  // -WhatIf given to the command itself (or abbreviated) is previewed.
  assert.equal(changes.classifyPreviewCommand({ ...install, elements: [parsedArgument("Web-Server"), parsedArgument("-WhatIf")] }, core).blocking, false);
  assert.equal(changes.classifyPreviewCommand({ ...install, elements: [parsedArgument("-wh")] }, core).blocking, false);
  // ...but not -WhatIf:$false or -WhatIf:$WhatIfPreference (whatifDisabled).
  assert.equal(changes.classifyPreviewCommand({ ...install, whatifDisabled: true, elements: [parsedArgument("-WhatIf")] }, core).blocking, true);
  for (const name of ["Uninstall-WindowsFeature", "Set-WebConfigurationProperty", "New-WebAppPool", "Install-ADDSForest", "Register-ScheduledJob", "Add-LocalGroupMember", "Set-GPRegistryValue", "Remove-RDSessionCollection"]) {
    assert.ok(changes.compatibilityLayerModule(cmdletItem(name)), name);
    assert.equal(changes.classifyPreviewCommand(cmdletItem(name, { whatif: true }), core).blocking, true, name);
  }
  // Natively supported modules, native programs and the script's own functions are not.
  for (const item of [cmdletItem("Set-NetFirewallRule"), cmdletItem("Register-ScheduledTask"), cmdletItem("Invoke-WebRequest"),
    cmdletItem("Enable-WindowsOptionalFeature"), nativeItem("dism.exe"), { kind: "script-function", name: "Install-WindowsFeature" }]) {
    assert.equal(changes.compatibilityLayerModule(item), null, item.name);
  }
  assert.equal(changes.classifyPreviewCommand(cmdletItem("Set-NetFirewallRule", { whatif: true }), core).blocking, false);
});

test("a change may run in PowerShell 7 locally when it is installed, and on a host unless its endpoint is Windows PowerShell 5.1", () => {
  const seven = { edition: "core" }, desktop = { edition: "desktop" };
  assert.equal(changes.mayRunInPowerShell7({ host: "localhost" }, { host: seven }), true);
  assert.equal(changes.mayRunInPowerShell7({ host: "localhost" }, { host: desktop }), false);
  const inventory = [{ name: "auto01" }, { name: "pin51", endpoint: "Microsoft.PowerShell" }, { name: "pin7", endpoint: "PowerShell.7" }];
  assert.equal(changes.mayRunInPowerShell7({ host: "auto01" }, { host: desktop, hosts: inventory }), true, "auto prefers PowerShell 7");
  assert.equal(changes.mayRunInPowerShell7({ host: "pin51" }, { host: seven, hosts: inventory }), false);
  assert.equal(changes.mayRunInPowerShell7({ host: "pin7" }, { host: desktop, hosts: inventory }), true);
});

test("a change script in the elevated session runs in a child of the session's own edition, and a child that cannot start is never exit 0", () => {
  const command = runners.elevatedScriptCommand("C:\\Users\\me\\.edith\\changes\\CHG-1\\scripts\\run-apply.ps1");
  assert.match(command, /Join-Path \$PSHOME \$\(if \(\$PSVersionTable\.PSEdition -eq 'Core'\) \{ 'pwsh\.exe' \} else \{ 'powershell\.exe' \}\)/);
  assert.doesNotMatch(command, /Join-Path \$PSHOME 'powershell\.exe'/, "PowerShell 7 never starts Windows PowerShell");
  assert.match(command, /if \(-not \(Test-Path -LiteralPath \$edithExe -PathType Leaf\)\) \{ throw/);
  assert.match(command, /\$global:LASTEXITCODE = \$null[\s\S]*-File 'C:\\Users\\me\\[^']*run-apply\.ps1'[\s\S]*if \(\$null -eq \$global:LASTEXITCODE\) \{ throw/);
  assert.match(command, /^& \{/, "its own scope: nothing is left in the shared session");
});

test("snapshots record the PowerShell edition that took them, and a diff says when the editions differ", () => {
  const before = { type: "custom", exists: true, output: "a", ps_edition: "Desktop", ps_version: "5.1.19041.1" };
  const after = { type: "custom", exists: true, output: "a", ps_edition: "Core", ps_version: "7.4.6" };
  assert.deepEqual(records.diffStates("custom", before, after).changes, [], "the edition is not a change of the target");
  assert.match(records.editionNote(before, after), /different PowerShell editions \(Windows PowerShell 5\.1\.19041\.1, then PowerShell 7\.4\.6\)/);
  assert.equal(records.editionNote(before, { ...after, ps_edition: "Desktop" }), null);
  assert.equal(records.editionNote({ type: "custom", exists: true }, after), null, "an older snapshot records no edition");
  const bounded = records.boundedDiff({ count: 0, targets: [{ label: "x", comparable: true, changes: [], note: "n" }] });
  assert.equal(bounded.targets[0].note, "n");
});

test("change programs read their JSON keeping text as text, print plain text and record the edition", async () => {
  const { targetsProgram, PROGRAMS } = await import("../src/changes-powershell.js");
  const program = targetsProgram("restore", [{ index: 0, type: "registry", args: { hive: "HKCU", subkey: "Software\\X", before_path: "b.json" } }]);
  assert.match(program, /function ConvertFrom-EdithJson/);
  assert.match(program, /\$A = Resolve-EdithRoot \(ConvertFrom-EdithJson \(\[System\.Text\.Encoding\]::UTF8\.GetString/);
  assert.match(program, /function Read-Json\(\[string\]\$Path\) \{ ConvertFrom-EdithJson /);
  assert.match(program, /\$PSStyle\.OutputRendering = 'PlainText'/);
  assert.doesNotMatch(program.replace(/function ConvertFrom-EdithJson\([\s\S]*?\n\}\n/, ""), /\| ConvertFrom-Json|ConvertFrom-Json -InputObject/, "no other JSON reading");
  for (const type of Object.keys(PROGRAMS)) {
    assert.doesNotMatch(PROGRAMS[type].snapshot, /Save-Json [^\n]*\$A\.state_path/, `${type}: states are saved with Save-State`);
  }
  // Windows features: ServerManager only in Windows PowerShell 5.1; DISM in-process under PowerShell 7.
  const feature = PROGRAMS.windows_feature.helpers.join("");
  assert.match(feature, /-not \$EdithCore -and \(Get-Command Get-WindowsFeature/);
  assert.match(feature, /Import-Module Dism -SkipEditionCheck/);
  assert.match(PROGRAMS.windows_feature.restore, /Get-FeatureState \$A\.name \(\[string\]\$S\.kind\)/, "restored the way the snapshot read it");
});

test("change_apply and change_rollback always ask, even with CONFIRM_TOOLS off or an allow rule", { skip: skipWindows }, () => {
  const definition = (name) => TOOL_DEFINITIONS.find((candidate) => candidate.function.name === name);
  for (const name of ["change_apply", "change_rollback"]) {
    assert.equal(definition(name).approval, "always");
    assert.equal(typeof definition(name).approvalDetail, "function");
    const tool = { name, args: { id: "CHG-20260101-001" } };
    assert.equal(decideApproval(tool, { readOnly: false, confirmTools: false, approval: "always" }).decision, "ask");
    assert.equal(decideApproval(tool, { readOnly: false, confirmTools: false, confirmToolsSkip: new Set([name]), approval: "always",
      rules: [{ tool: name, decision: "allow" }] }).decision, "ask");
    assert.equal(decideApproval(tool, { readOnly: false, confirmTools: false, approval: "always", rules: [{ tool: name, decision: "deny" }] }).decision, "deny");
  }
  assert.equal(definition("change_log").effect, "read-only");
  assert.equal(definition("change_plan").approval, "never");
  assert.equal(decideApproval({ name: "change_verify", args: {} }, { readOnly: false, confirmTools: false }).decision, "allow");
  const text = formatToolApproval({ name: "change_apply", args: { id: "x" }, approval_text: "CHG-1: Title", risk: { findings: [{ label: "Applies a recorded system change", reason: "why" }] } });
  assert.match(text, /Risk: Applies a recorded system change/);
  assert.match(text, /CHG-1: Title/);
});

test("non-Windows hosts get a clear refusal", { skip: windows ? "covered on non-Windows hosts" : false }, async () => {
  assert.match((await changes.planChange(basePlan())).error, /Windows only/);
});

test("a subagent's change never gets the elevated session, even for a call marked approved (#638)", async () => {
  const record = { id: "CHG-20261202-001", host: "localhost", requires_admin: true };
  const via = async (context) => {
    const args = { id: record.id };
    runners.approveElevation(args);
    return (await runners.runnerFor(record, { args, context })).via;
  };
  runners.setElevationProbe(() => false);
  try {
    assert.equal(await via({ headless: () => false }), "elevated-session", "the conversation's approved call");
    assert.equal(await via({ headless: () => false, subagent: false }), "elevated-session");
    assert.equal(await via({ headless: () => false, subagent: true }), "local", "a subagent's call");
    assert.equal(await via({ headless: () => true }), "local", "an unattended run");
    assert.equal((await runners.runnerFor(record, { args: { id: record.id }, context: { headless: () => false } })).via, "local", "a call nobody approved");
  } finally { runners.setElevationProbe(null); }
});

// ---------------------------------------------------------------------------
// Windows integration on user-scope targets

async function planned(extra) {
  const result = await changes.planChange(extra);
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.match(result.id, /^CHG-\d{8}-\d{3}$/);
  return result.id;
}

test("plan records the change under ~/.edith/changes and rejects syntax errors", { skip: skipWindows }, async () => {
  const key = newKey();
  const { parseWorkerInfo } = await import("../src/script-check.js");
  const parsesBefore = parseWorkerInfo().requests;
  const id = await planned({ title: "Record layout", reason: "test", targets: [{ type: "registry", path: key }],
    apply_script: `New-Item -Path '${key}' -Force | Out-Null`, verify_script: `if (Test-Path '${key}') { exit 0 } else { exit 1 }` });
  // One parse per script gives the syntax check, the dry-run verdict and the script check.
  assert.equal(parseWorkerInfo().requests - parsesBefore, 2);
  const dir = join(home, ".edith", "changes", id);
  const record = JSON.parse(readFileSync(join(dir, "change.json"), "utf8"));
  assert.deepEqual(Object.keys(record.script_check).sort(), ["apply", "verify"]);
  assert.equal(record.script_check.apply.ok, true);
  assert.equal(record.analysis.previewable, true);
  assert.equal(record.status, "planned");
  assert.equal(record.host, "localhost");
  assert.equal(readFileSync(join(dir, "scripts", "apply.ps1"), "utf8"), `New-Item -Path '${key}' -Force | Out-Null`);
  assert.equal(keyExists(key), false, "planning changes nothing");

  const broken = await changes.planChange({ title: "Broken", reason: "test", targets: [{ type: "registry", path: key }], apply_script: "if ( {", verify_script: "exit 0" });
  assert.match(broken.error, /syntax errors/);
  assert.ok(broken.parse_errors.length);
});

test("apply snapshots, verifies and diffs; rollback restores values, deletes created keys and restores files", { skip: skipWindows }, async () => {
  const key = newKey();
  run(`New-Item -Path '${key}' -Force | Out-Null; Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value 1 -Type DWord; Set-ItemProperty -LiteralPath '${key}' -Name Keep -Value 'same'`);
  const file = join(fixture, "settings.txt");
  writeFileSync(file, "original content\n");
  const originalHash = sha256(file);
  const id = await planned({
    title: "Raise mode", reason: "test", targets: [{ type: "registry", path: key }, { type: "file", path: file }],
    apply_script: [`Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value 3 -Type DWord`, `New-Item -Path '${key}\\Created' -Force | Out-Null`,
      `New-ItemProperty -LiteralPath '${key}' -Name Added -Value 'new' -PropertyType String | Out-Null`, `Set-Content -LiteralPath '${file}' -Value 'changed'`].join("\n"),
    verify_script: verifyValue(key, "Mode", 3),
  });

  const snapshot = await changes.snapshotChange({ id, phase: "before" });
  assert.equal(snapshot.complete, true, JSON.stringify(snapshot));
  const beforeDir = join(home, ".edith", "changes", id, "before");
  assert.ok(existsSync(join(beforeDir, "t0-registry.reg")), "reg export saved");
  assert.equal(readFileSync(join(beforeDir, "t1-file.bin"), "utf8"), "original content\n");
  assert.equal(JSON.parse(readFileSync(join(beforeDir, "t1-file.json"), "utf8")).sha256, originalHash);

  const preview = await changes.previewChange({ id });
  assert.equal(preview.executed, true, JSON.stringify(preview));
  assert.match(preview.output, /What if/);
  assert.equal(regValue(key, "Mode"), "1", "preview changes nothing");
  assert.equal(readFileSync(file, "utf8"), "original content\n");

  const applied = await changes.applyChange({ id });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.equal(applied.verify.passed, true);
  assert.ok(existsSync(applied.output_file));
  assert.equal(regValue(key, "Mode"), "3");
  const diff = JSON.parse(readFileSync(join(home, ".edith", "changes", id, "diff.json"), "utf8"));
  const regFields = diff.targets[0].changes.map((change) => change.field);
  assert.ok(regFields.includes("[(key)] Mode") && regFields.includes("[Created]") && regFields.includes("[(key)] Added"), regFields.join(","));
  assert.ok(!regFields.includes("[(key)] Keep"));
  assert.ok(diff.targets[1].changes.some((change) => change.field === "sha256"));

  const again = await changes.applyChange({ id });
  assert.match(again.error, /only planned/);

  const rolled = await changes.rollbackChange({ id });
  assert.equal(rolled.status, "rolled_back", JSON.stringify(rolled));
  assert.equal(rolled.restored_matches_before, true);
  assert.equal(regValue(key, "Mode"), "1");
  assert.equal(regValue(key, "Keep"), "same");
  assert.equal(regValue(key, "Added"), "");
  assert.equal(keyExists(`${key}\\Created`), false, "created subkey deleted");
  assert.equal(readFileSync(file, "utf8"), "original content\n");
  assert.equal(sha256(file), originalHash);
  assert.equal(JSON.parse(readFileSync(join(home, ".edith", "changes", id, "change.json"), "utf8")).status, "rolled_back");
});

test("rollback deletes a key the change created and a file it created", { skip: skipWindows }, async () => {
  const key = newKey();
  const file = join(fixture, `created-${randomBytes(3).toString("hex")}.txt`);
  const id = await planned({ title: "Create key", reason: "test", targets: [{ type: "registry", path: key }, { type: "file", path: file }],
    apply_script: `New-Item -Path '${key}' -Force | Out-Null; Set-ItemProperty -LiteralPath '${key}' -Name Flag -Value 1 -Type DWord; Set-Content -LiteralPath '${file}' -Value x`,
    verify_script: verifyValue(key, "Flag", 1) });
  const applied = await changes.applyChange({ id }); // takes the before snapshot itself
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.equal(keyExists(key), true);
  const rolled = await changes.rollbackChange({ id });
  assert.equal(rolled.status, "rolled_back", JSON.stringify(rolled));
  assert.equal(keyExists(key), false);
  assert.equal(existsSync(file), false);
});

test("a failing verify_script marks the change verify_failed; change_verify reruns it", { skip: skipWindows }, async () => {
  const key = newKey();
  const id = await planned({ title: "Wrong value", reason: "test", targets: [{ type: "registry", path: key }],
    apply_script: `New-Item -Path '${key}' -Force | Out-Null; Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value 2 -Type DWord`,
    verify_script: verifyValue(key, "Mode", 5) });
  const applied = await changes.applyChange({ id });
  assert.equal(applied.status, "verify_failed");
  assert.match(applied.error, /did not pass verification/);
  assert.equal(applied.verify.passed, false);
  run(`Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value 5 -Type DWord`);
  const verified = await changes.verifyChange({ id });
  assert.equal(verified.passed, true);
  assert.equal(verified.status, "applied");

  const failing = await planned({ title: "Throws", reason: "test", targets: [{ type: "registry", path: newKey() }],
    apply_script: "throw 'deliberate failure'", verify_script: "exit 0" });
  const failed = await changes.applyChange({ id: failing });
  assert.equal(failed.status, "failed");
  assert.match(failed.error, /apply script failed/);
  assert.match(failed.apply.output, /deliberate failure/);
});

// `cmd /c exit N` and findstr only set an exit code; they change nothing.
const NATIVE_PROBE_FAILS = "cmd /c exit 3";
const LAST_COMMAND_FAILS = 'cmd /c "echo RUNNING" | findstr STOPPED';

test("a script's last command decides pass or fail, for short and long scripts alike", { skip: skipWindows }, async () => {
  const key = newKey();
  const short = await planned({ title: "Last command", reason: "test", targets: [{ type: "registry", path: key }],
    apply_script: `${NATIVE_PROBE_FAILS}\r\nNew-Item -Path '${key}' -Force | Out-Null`, verify_script: LAST_COMMAND_FAILS });
  const applied = await changes.applyChange({ id: short });
  assert.equal(applied.apply.exit_code, 0, "a native command that fails earlier does not fail the script");
  assert.deepEqual([applied.status, applied.verify.passed, applied.verify.exit_code], ["verify_failed", false, 1]);

  // Past the command-line limit the script runs with -File, which exits 0
  // on its own after a failing last command.
  const other = newKey();
  const long = await planned({ title: "Long script", reason: "test", targets: [{ type: "registry", path: other }],
    apply_script: `New-Item -Path '${other}' -Force | Out-Null`, verify_script: `# ${"x".repeat(12_000)}\r\ncmd /c exit 5` });
  const longApplied = await changes.applyChange({ id: long });
  assert.deepEqual([longApplied.status, longApplied.verify.exit_code], ["verify_failed", 5], "the failing command's own exit code");
});

test("change_verify keeps the status when the verify script never ran", { skip: skipWindows }, async () => {
  const key = newKey();
  const id = await planned({ title: "Verify later", reason: "test", targets: [{ type: "registry", path: key }],
    apply_script: `New-Item -Path '${key}' -Force | Out-Null; Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value 2 -Type DWord`,
    verify_script: verifyValue(key, "Mode", 2) });
  assert.equal((await changes.applyChange({ id })).status, "applied");
  const verifiedAt = records.loadRecord(id).verify.at;

  // Cancelled before the script started: nothing was checked.
  const cancelled = new AbortController();
  cancelled.abort();
  const notRun = await changes.verifyChange({ id }, { signal: cancelled.signal });
  assert.equal(notRun.status, "applied", JSON.stringify(notRun));
  assert.equal(notRun.passed, null);
  assert.match(notRun.error, /did not run to its end .* stays applied/);
  const record = records.loadRecord(id);
  assert.equal(record.status, "applied");
  assert.deepEqual([record.verify.passed, record.verify.at], [true, verifiedAt], "the last real verification is kept");
  assert.equal(record.history.at(-1).event, "verify_not_finished");
  assert.ok(!record.history.some((event) => event.event === "verify_failed"));

  // A script that ran and failed still flips the status.
  run(`Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value 3 -Type DWord`);
  const failed = await changes.verifyChange({ id });
  assert.deepEqual([failed.passed, failed.status], [false, "verify_failed"]);
});

// Rewrites a stored record the way an earlier call left it.
function editRecord(id, edit) {
  const path = join(home, ".edith", "changes", id, "change.json");
  const record = JSON.parse(readFileSync(path, "utf8"));
  edit(record);
  writeFileSync(path, JSON.stringify(record));
}

test("an interrupted rollback is compared with its before snapshot before any repeat", { skip: skipWindows, timeout: 90000 }, async () => {
  for (const status of ["rolling_back", "rollback_failed"]) {
    const file = join(workspace, status + ".txt");
    writeFileSync(file, "original");
    const id = await planned({ title: "Check interrupted rollback", reason: "test", targets: [{ type: "file", path: file }],
      apply_script: "throw 'must not run'", verify_script: "exit 1" });
    const before = await changes.snapshotChange({ id, phase: "before" });
    assert.equal(before.complete, true);
    const differs = status === "rollback_failed";
    if (differs) writeFileSync(file, "changed");
    editRecord(id, record => {
      record.status = status;
      if (differs) record.rollback = { outcome_unknown: true };
    });
    const refusal = (await changes.assessChangeTool("change_rollback", { id })).blocked;
    assert.match(refusal.error, /change_snapshot/);
    assert.equal(refusal.not_executed, true);
    assert.deepEqual(await changes.rollbackChange({ id }), refusal);
    await changes.snapshotChange({ id, phase: "after" }, { signal: AbortSignal.abort() });
    assert.deepEqual(await changes.rollbackChange({ id }), refusal);
    assert.equal(readFileSync(file, "utf8"), differs ? "changed" : "original");
    const check = await changes.snapshotChange({ id, phase: "after" });
    assert.equal(check.restored_matches_before, !differs, JSON.stringify(check));
    assert.equal(check.status, differs ? "rollback_failed" : "rolled_back");
    assert.equal(records.loadRecord(id).rollback.outcome_unknown, false);
    if (differs) {
      assert.match(check.error, /left differences/);
      assert.equal((await changes.rollbackChange({ id })).status, "rolled_back");
      assert.equal(readFileSync(file, "utf8"), "original");
    } else assert.match((await changes.rollbackChange({ id })).error, /nothing to roll back/);
  }
});

test("after restart an uncertain apply is checked before any repeat, including an interrupted checkpoint", { skip: skipWindows }, async () => {
  for (const [status, exit] of [["failed", 0], ["applying", 1]]) {
    const id = await planned({ title: "Verify interrupted change", reason: "test", targets: [{ type: "registry", path: newKey() }],
      apply_script: "throw 'must not run'", verify_script: "exit " + exit });
    editRecord(id, record => {
      record.status = status;
      if (status === "failed") record.apply = { exit_code: null, outcome_unknown: true };
    });
    const refusal = (await changes.assessChangeTool("change_apply", { id })).blocked;
    assert.match(refusal.error, /change_verify/);
    assert.equal(refusal.not_executed, true);
    assert.deepEqual(await changes.applyChange({ id }), refusal);
    const stopped = await changes.verifyChange({ id }, { signal: AbortSignal.abort() });
    assert.equal(stopped.passed, null);
    assert.equal((await changes.applyChange({ id })).verification_required, true);
    const check = await changes.verifyChange({ id });
    assert.equal(check.passed, !exit);
    assert.equal(records.loadRecord(id).status, exit ? "verify_failed" : "applied");
    assert.equal(Boolean(check.error), Boolean(exit));
    assert.match((await changes.applyChange({ id })).error, /plan a new change/);
  }
});

test("apply refuses a before snapshot that a cancel cut short", { skip: skipWindows }, async () => {
  const first = newKey();
  const second = newKey();
  const plan = { title: "Cut short", reason: "test", targets: [{ type: "registry", path: first }, { type: "registry", path: second }],
    apply_script: `New-Item -Path '${first}' -Force | Out-Null`, verify_script: "exit 0" };
  // The cancel landed after the first target: its entry is fine, the second has none.
  // Marked as taken elevated, so an elevated test run does not take it again.
  const cutShort = (record) => {
    record.snapshots.before = { at: new Date().toISOString(), elevated: true, complete: false,
      targets: [{ index: 0, label: record.targets[0].label, ok: true, summary: { exists: false } }] };
  };
  // Once a change has run, the before snapshot is locked: an incomplete one is refused.
  const id = await planned(plan);
  editRecord(id, (record) => { cutShort(record); record.status = "failed"; });
  const refused = await changes.applyChange({ id });
  assert.equal(refused.not_executed, true, JSON.stringify(refused));
  assert.match(refused.error, /before snapshot is incomplete \(registry [^)]*: not captured\)/);
  assert.equal(keyExists(first), false, "nothing was applied");
  assert.equal(records.loadRecord(id).status, "failed");

  // While nothing has run, apply takes an incomplete snapshot again.
  const retaken = await planned(plan);
  editRecord(retaken, cutShort);
  const applied = await changes.applyChange({ id: retaken });
  assert.equal(applied.status, "applied", JSON.stringify(applied).slice(0, 2000));
  assert.equal(records.loadRecord(retaken).snapshots.before.complete, true);

  // A planned rollback_script does not depend on the snapshot.
  const scripted = await planned({ ...plan, rollback_script: `Remove-Item -LiteralPath '${first}' -Recurse -Force` });
  editRecord(scripted, cutShort);
  assert.equal((await changes.applyChange({ id: scripted })).status, "applied");
});

test("preview refuses native commands and executes nothing", { skip: skipWindows }, async () => {
  const key = newKey();
  const regPath = key.replace("HKCU:", "HKCU");
  const id = await planned({ title: "Native", reason: "test", targets: [{ type: "registry", path: key }],
    apply_script: `reg.exe add "${regPath}" /v Mode /t REG_DWORD /d 1 /f\nSet-ItemProperty -LiteralPath '${key}' -Name Other -Value 2`,
    verify_script: "exit 0" });
  const preview = await changes.previewChange({ id });
  assert.equal(preview.executed, false);
  assert.deepEqual(preview.native_commands, ["reg.exe"]);
  assert.equal(preview.blocking[0].line, 1);
  assert.equal(preview.whatif_capable.length, 1);
  assert.equal(keyExists(key), false, "nothing ran");
});

test("change_plan says whether a dry run can exist; the apply approval shows the preview and the current state", { skip: skipWindows }, async () => {
  const withMode = () => {
    const key = newKey();
    run(`New-Item -Path '${key}' -Force | Out-Null; Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value 1 -Type DWord`);
    return key;
  };

  // A native command: no dry run can exist, so the path is plan, then apply.
  const nativeKey = withMode();
  const native = await changes.planChange({ title: "Native", reason: "test", targets: [{ type: "registry", path: nativeKey }],
    apply_script: `reg.exe add "${nativeKey.replace("HKCU:", "HKCU")}" /v Mode /t REG_DWORD /d 2 /f | Out-Null`, verify_script: verifyValue(nativeKey, "Mode", 2) });
  assert.equal(native.previewable, false, JSON.stringify(native));
  assert.equal(native.preview_blockers_total, 1);
  assert.equal(native.preview_blockers[0].line, 1);
  assert.match(native.preview_blockers[0].reason, /native command/);
  assert.match(native.next, /^change_apply \{"id":"CHG-\d{8}-\d{3}"\}/);
  assert.match(native.next, /Skip change_preview/);
  assert.doesNotMatch(native.next, /change_snapshot/);
  assert.deepEqual(records.loadRecord(native.id).analysis, { previewable: false, blocking_total: 1, blocking: native.preview_blockers });
  const nativeDetail = (await changes.applyApprovalDetail({ id: native.id })).approval_text;
  assert.match(nativeDetail, /Preview: cannot be previewed: 1 part of the apply script would really run under -WhatIf\n    line 1: reg\.exe add [^\n]*\(reg\.exe is a native command/);
  assert.match(nativeDetail, /Before snapshot: will be taken first/);
  assert.doesNotMatch(nativeDetail, /Current state/);
  assert.equal((await changes.applyChange({ id: native.id })).status, "applied", "the second call applies it");
  assert.equal((await records.changeLog({ id: native.id })).change.previewable, false);

  // A cmdlet that honors -WhatIf: the approval then shows what the dry run said and the values it would replace.
  const key = withMode();
  const cmdlet = await changes.planChange({ title: "Cmdlet", reason: "test", targets: [{ type: "registry", path: key }],
    apply_script: `Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value 2 -Type DWord`, verify_script: verifyValue(key, "Mode", 2) });
  assert.equal(cmdlet.previewable, true, JSON.stringify(cmdlet));
  assert.equal(cmdlet.preview_blockers, undefined);
  assert.match(cmdlet.next, /^change_preview \{"id":"CHG-\d{8}-\d{3}"\} for a dry run with -WhatIf, then change_apply /);
  assert.match((await changes.applyApprovalDetail({ id: cmdlet.id })).approval_text, /Preview: not run \(a dry run is possible: change_preview\)\n/);
  assert.equal((await changes.previewChange({ id: cmdlet.id })).executed, true);
  assert.equal((await changes.snapshotChange({ id: cmdlet.id, phase: "before" })).complete, true);
  const detail = (await changes.applyApprovalDetail({ id: cmdlet.id })).approval_text;
  assert.match(detail, /Preview: dry run at \S+, exit code 0\n    What if: Performing the operation/);
  assert.match(detail, /Current state \(before snapshot of \S+\):\n  registry [^\n]+:\n(?:    [^\n]+\n)*    \[\(key\)\] Mode: DWord: 1\n/);
  assert.equal(regValue(key, "Mode"), "1", "neither the preview nor the approval text changed anything");

  // A record planned before change_plan analyzed the script still applies, verifies and rolls back.
  editRecord(cmdlet.id, (record) => { delete record.analysis; delete record.preview; });
  assert.match((await changes.applyApprovalDetail({ id: cmdlet.id })).approval_text, /Preview: not run\n/);
  assert.equal((await changes.applyChange({ id: cmdlet.id })).status, "applied");
  assert.equal((await changes.verifyChange({ id: cmdlet.id })).passed, true);
  assert.equal((await changes.rollbackChange({ id: cmdlet.id })).status, "rolled_back");
  assert.equal(regValue(key, "Mode"), "1");
});

test("preview refuses what could switch the dry run off, and method calls on unknown objects", { skip: skipWindows }, async () => {
  const key = newKey();
  const create = `New-Item -Path '${key}' -Force`;
  const lines = [
    "$WhatIfPreference = $false",
    `${create} -wi:$false | Out-Null`,
    `$off = $false; ${create} -WhatIf:$off | Out-Null`,
    `$p = @{ Path = '${key}'; Force = $true; WhatIf = $false }`,
    "New-Item @p | Out-Null",
    "$PSDefaultParameterValues['*:WhatIf'] = $false",
    "$list = New-Object Collections.ArrayList; [void]$list.Add(1)",
    `${create} -WhatIf:$true | Out-Null`,
    "'x'.ToUpper() | Out-Null",
  ];
  const id = await planned({ title: "Overrides", reason: "test", targets: [{ type: "registry", path: key }], apply_script: lines.join("\n"), verify_script: "exit 0" });
  const preview = await changes.previewChange({ id });
  assert.equal(preview.executed, false, JSON.stringify(preview));
  assert.deepEqual([...new Set(preview.blocking.map((item) => item.line))].sort((a, b) => a - b), [1, 2, 3, 4, 6, 7], JSON.stringify(preview.blocking));
  assert.equal(keyExists(key), false, "nothing ran");
});

test("a user-scope scheduled task is removed again on rollback", { skip: skipWindows }, async (t) => {
  const name = `Wingman-Test-${randomBytes(4).toString("hex")}`;
  testTasks.push(name);
  const probe = run(`$a = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit 0'; Register-ScheduledTask -TaskName '${name}-probe' -TaskPath '\\' -Action $a -ErrorAction Stop | Out-Null; Unregister-ScheduledTask -TaskName '${name}-probe' -TaskPath '\\' -Confirm:$false`);
  if (probe.status !== 0) return t.skip("this account cannot create scheduled tasks without admin");
  const id = await planned({ title: "Task", reason: "test", targets: [{ type: "scheduled_task", path: `\\${name}` }],
    apply_script: `$a = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit 0'; Register-ScheduledTask -TaskName '${name}' -TaskPath '\\' -Action $a | Out-Null`,
    verify_script: `if (Get-ScheduledTask -TaskName '${name}' -TaskPath '\\' -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }` });
  const applied = await changes.applyChange({ id });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.ok(applied.diff.targets[0].details.some((change) => change.field === "xml"));
  const rolled = await changes.rollbackChange({ id });
  assert.equal(rolled.status, "rolled_back", JSON.stringify(rolled));
  assert.equal(run(`[bool](Get-ScheduledTask -TaskName '${name}' -TaskPath '\\' -ErrorAction SilentlyContinue)`).stdout.trim(), "False");
});

test("a date without a time is that whole local day in change_log's range", () => {
  const when = records.parseWhen;
  assert.equal(when("2026-11-17", "since"), new Date(2026, 10, 17).getTime());
  assert.equal(when("2026-11-17", "until", { endOfDay: true }), new Date(2026, 10, 18).getTime() - 1);
  // "What changed on Nov 17": a change at any local time that day is inside the range.
  for (const at of [new Date(2026, 10, 17, 0, 0, 0), new Date(2026, 10, 17, 12, 30), new Date(2026, 10, 17, 23, 59, 59)]) {
    assert.ok(at.getTime() >= when("2026-11-17", "since") && at.getTime() <= when("2026-11-17", "until", { endOfDay: true }), at.toString());
  }
  assert.ok(new Date(2026, 10, 18, 0, 0, 0).getTime() > when("2026-11-17", "until", { endOfDay: true }));
  // A date-time is the instant it names, for either bound.
  assert.equal(when("2026-11-17T09:00", "until", { endOfDay: true }), Date.parse("2026-11-17T09:00"));
  assert.equal(when("2026-11-17T09:00:00.000Z", "since"), Date.UTC(2026, 10, 17, 9));
  assert.equal(when("", "since"), null);
  for (const bad of ["2026-02-30", "2026-13-01", "2026-00-10", "last tuesday"]) assert.throws(() => when(bad, "since"), /since must be an ISO date/, bad);
});

test("change_log lists and filters records", { skip: skipWindows }, async () => {
  const key = newKey();
  const id = await planned({ title: "Log me", reason: "audit trail", targets: [{ type: "registry", path: key }],
    apply_script: `New-Item -Path '${key}' -Force | Out-Null`, verify_script: "exit 0" });
  const all = await records.changeLog({});
  assert.ok(all.changes.some((entry) => entry.id === id));
  const byTarget = await records.changeLog({ target: key.replace("HKCU:", "HKCU").slice(-20) });
  assert.deepEqual(byTarget.changes.map((entry) => entry.id), [id]);
  assert.ok((await records.changeLog({ status: "planned" })).changes.every((entry) => entry.status === "planned"));
  assert.equal((await records.changeLog({ since: "2999-01-01" })).total, 0);
  assert.ok((await records.changeLog({ since: new Date(Date.now() - 60_000).toISOString() })).changes.some((entry) => entry.id === id));
  assert.match((await records.changeLog({ since: "last tuesday" })).error, /ISO date/);
  const shown = await records.changeLog({ id });
  assert.equal(shown.change.reason, "audit trail");
  assert.match(shown.change.scripts.apply, /New-Item/);
  assert.match((await records.changeLog({ id: "../../etc" })).error, /change id/);
});

// ---------------------------------------------------------------------------
// Through the agent: approval is always asked and a denial executes nothing.

test("the agent always asks before change_apply; denial executes nothing", { skip: skipWindows }, async () => {
  const { createAgent } = await import("../src/agent.js");
  const { finishReply } = await import("../src/api.js");
  const key = newKey();
  const id = await planned({ title: "Agent apply", reason: "approval test", targets: [{ type: "registry", path: key }],
    apply_script: `New-Item -Path '${key}' -Force | Out-Null`, verify_script: `if (Test-Path '${key}') { exit 0 } else { exit 1 }` });
  const approvals = [];
  let answer = false;
  const ui = { viewMode: "conversation" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "enterConversation", "reset"]) ui[name] = () => {};
  ui.message = () => ({});
  ui.confirmTool = async (tool, options) => { approvals.push({ tool, options }); return answer; };
  let step = 0;
  const api = async () => (step++ % 2 === 0
    ? finishReply({ role: "assistant", content: null, tool_calls: [{ id: `call-${step}`, type: "function", function: { name: "change_apply", arguments: JSON.stringify({ id }) } }] }, "tool_calls")
    : finishReply({ role: "assistant", content: "done" }, "stop"));
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  try {
    await agent.submit("Apply the change");
    assert.equal(approvals.length, 1, "asked although CONFIRM_TOOLS is off");
    assert.equal(approvals[0].options.allowAlways, false);
    assert.match(approvals[0].tool.approval_text, new RegExp(`${id}: Agent apply`));
    assert.match(approvals[0].tool.approval_text, /Reason: approval test/);
    assert.match(approvals[0].tool.approval_text, /New-Item/);
    assert.ok(approvals[0].tool.risk.findings.some((finding) => /recorded system change/.test(finding.label)));
    assert.match(formatToolApproval(approvals[0].tool), /Risk: Applies a recorded system change/);
    assert.equal(keyExists(key), false, "denied: nothing executed");
    assert.equal(records.loadRecord(id).status, "planned");
    assert.equal(records.loadRecord(id).snapshots.before, undefined, "denied: not even a snapshot");

    answer = true;
    await agent.submit("Apply the change now");
    assert.equal(approvals.length, 2);
    assert.equal(keyExists(key), true);
    assert.equal(records.loadRecord(id).status, "applied");
  } finally { await agent.quit?.(); }
});

// ---------------------------------------------------------------------------
// change_plan stores model-written PowerShell without asking; the calls that
// run it are checked like the same text in run_shell and show it. These tests
// decide and deny only. The "risky" text names a folder that never exists.

const neverCreated = join(fixture, "never-created");
const riskyText = `Remove-Item -Recurse -Force '${neverCreated}'`;

test("snapshot, preview and verify get run_shell's risk check and show the script they would run", { skip: skipWindows }, async () => {
  const definition = (name) => TOOL_DEFINITIONS.find((candidate) => candidate.function.name === name);
  const id = await planned({ title: "Risky scripts", reason: "test", targets: [{ type: "custom", read_command: `Get-Date\n${riskyText}` }],
    apply_script: riskyText, verify_script: `${riskyText}\nexit 0`, rollback_script: "exit 0" });
  const calls = [
    ["change_snapshot", { id, phase: "before" }, /Read command of custom target 1:/],
    ["change_preview", { id }, /Apply script \(run with \$WhatIfPreference = \$true\):/],
    ["change_verify", { id }, /Verify script:/],
  ];
  for (const [name, args, title] of calls) {
    const assessment = await changes.assessChangeTool(name, args, { headless: false });
    assert.ok(assessment.findings.some((finding) => finding.label === "Deletes files recursively"), name);
    // CONFIRM_TOOLS off and an allow rule for the tool: it still asks.
    const decision = decideApproval({ name, args }, { readOnly: false, confirmTools: false, rules: [{ tool: name, decision: "allow" }],
      toolFindings: assessment.findings, policy: assessment.policy });
    assert.deepEqual([decision.decision, decision.source], ["ask", "risk"], name);
    assert.ok(assessment.targets, "no always-allow for a risky script");

    const unattended = await changes.assessChangeTool(name, args, { headless: true });
    assert.match(unattended.blocked.error, new RegExp(`${name} would run for ${id} was flagged as risky \\(Deletes files recursively`));
    assert.equal(unattended.blocked.not_executed, true);

    const detail = await definition(name).approvalDetail(args);
    assert.match(detail.approval_text, /^Host: localhost \(this machine\)/);
    assert.match(detail.approval_text, title);
    assert.ok(detail.approval_text.includes(riskyText), `${name} shows the text`);
  }

  // Harmless text runs as before; a risky read_command is shown and counted when change_apply asks.
  const quiet = await planned({ title: "Quiet scripts", reason: "test", targets: [{ type: "custom", read_command: `Get-Date\n${riskyText}` }],
    apply_script: "Write-Output 'nothing'", verify_script: "exit 0", rollback_script: "exit 0" });
  assert.equal(await changes.assessChangeTool("change_verify", { id: quiet }, { headless: false }), null);
  assert.equal(await changes.assessChangeTool("change_preview", { id: quiet }, { headless: true }), null);
  assert.equal(await changes.assessChangeTool("change_apply", { id: quiet }, { headless: false }), null);
  const applyDetail = await changes.applyApprovalDetail({ id: quiet });
  assert.ok(applyDetail.approval_text.includes(`Read command of custom target 1:\n    Get-Date\n    ${riskyText}`));
  assert.ok(applyDetail.risk.findings.some((finding) => finding.label === "Deletes files recursively"));
  assert.equal(existsSync(neverCreated), false);
});

test("through the agent, a risky verify_script asks with CONFIRM_TOOLS off, shows its text, and a denial runs nothing", { skip: skipWindows }, async () => {
  const { createAgent } = await import("../src/agent.js");
  const { finishReply } = await import("../src/api.js");
  const key = newKey();
  const id = await planned({ title: "Agent verify", reason: "approval test", targets: [{ type: "registry", path: key }],
    apply_script: `New-Item -Path '${key}' -Force | Out-Null`, verify_script: `New-Item -Path '${key}' -Force | Out-Null\n${riskyText}\nexit 0` });
  editRecord(id, (record) => { record.status = "applied"; });
  const approvals = [];
  const ui = { viewMode: "conversation" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "enterConversation", "reset"]) ui[name] = () => {};
  ui.message = () => ({});
  ui.confirmTool = async (tool, options) => { approvals.push({ tool, options }); return false; };
  let step = 0;
  const api = async () => (step++ % 2 === 0
    ? finishReply({ role: "assistant", content: null, tool_calls: [{ id: `call-${step}`, type: "function", function: { name: "change_verify", arguments: JSON.stringify({ id }) } }] }, "tool_calls")
    : finishReply({ role: "assistant", content: "done" }, "stop"));
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  try {
    await agent.submit("Verify the change");
    assert.equal(approvals.length, 1, "asked although CONFIRM_TOOLS is off");
    assert.equal(approvals[0].options.allowAlways, false);
    assert.ok(approvals[0].tool.approval_text.includes(riskyText));
    assert.ok(approvals[0].tool.risk.findings.some((finding) => finding.label === "Deletes files recursively"));
    assert.match(formatToolApproval(approvals[0].tool), /Risk: Deletes files recursively/);
    assert.equal(keyExists(key), false, "denied: the verify script did not run");
    assert.equal(records.loadRecord(id).verify, undefined);
  } finally { await agent.quit?.(); }
});

// ---------------------------------------------------------------------------
// Changes that need admin run in the chat's elevated session. No UAC prompt
// ever appears: configureElevationForTests starts the helper NOT elevated
// with the real loader, pipes and protocol, and Wingman is told it is not
// elevated (setElevationProbe), so a custom target marked requires_admin
// takes the elevated path on HKCU test keys.

async function withElevationHarness(work) {
  const elevation = await import("../src/elevation.js");
  const { setScreenLocked } = await import("../src/screen-lock.js");
  mkdirSync(join(home, "AppData", "Local"), { recursive: true });
  let launches = 0;
  elevation.configureElevationForTests({ launch: async (request) => { launches++; return elevation.startHelperWithoutElevation(request); } });
  setScreenLocked(false, "test");
  runners.setElevationProbe(() => false);
  const agentId = `agent-changes-${randomBytes(3).toString("hex")}`;
  const state = elevation.createElevationState({ agentId, ui: {} });
  const context = { agentId, headless: () => false, featureStates: { elevation: state } };
  try { return await work({ elevation, context, state, agentId, launches: () => launches }); }
  finally {
    await elevation.disposeElevationState(state);
    elevation.resetElevationForTests();
    runners.setElevationProbe(null);
  }
}

const adminPlan = (key, extra = {}) => ({
  title: "Admin change", reason: "needs admin", targets: [{ type: "registry", path: key },
    { type: "custom", read_command: `(Get-ItemProperty -LiteralPath '${key}' -ErrorAction SilentlyContinue).Mode`, requires_admin: true }],
  apply_script: `New-Item -Path '${key}' -Force | Out-Null; Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value 7 -Type DWord`,
  verify_script: verifyValue(key, "Mode", 7),
  rollback_script: `Remove-Item -LiteralPath '${key}' -Recurse -Force`, ...extra,
});

test("admin changes run in the chat's elevated session only after approval; headless never elevates", { skip: skipWindows, timeout: 240_000 }, async () => {
  await withElevationHarness(async ({ elevation, context, agentId, launches }) => {
    const key = newKey();
    const id = await planned(adminPlan(key));
    assert.equal(records.loadRecord(id).requires_admin, true);

    // Without an approved elevated call nothing runs and no helper starts.
    const refused = await changes.applyChange({ id }, context);
    assert.equal(refused.needs_admin, true, JSON.stringify(refused));
    assert.equal(refused.not_executed, true);
    assert.equal(launches(), 0);
    assert.equal(keyExists(key), false);

    // Unattended: no elevation is offered.
    const headlessArgs = { id };
    assert.equal(await changes.assessChangeTool("change_apply", headlessArgs, { headless: true }), null);
    const headless = await changes.applyChange(headlessArgs, { ...context, headless: () => true });
    assert.equal(headless.needs_admin, true);
    assert.equal(launches(), 0);

    // A subagent: no elevation either, even for a call marked approved (#638).
    const delegatedArgs = { id };
    runners.approveElevation(delegatedArgs);
    const delegated = await changes.applyChange(delegatedArgs, { ...context, subagent: true });
    assert.equal(delegated.needs_admin, true);
    assert.equal(launches(), 0);
    assert.equal(keyExists(key), false);

    // The approval says it runs as Administrator and may show a UAC prompt.
    const detail = await changes.applyApprovalDetail({ id });
    assert.match(detail.approval_text, /RUNS AS ADMINISTRATOR/);
    assert.match(detail.approval_text, /UAC prompt/);
    assert.ok(detail.risk.findings.some((finding) => finding.label === "Runs as Administrator"));
    const rollbackDetail = await changes.rollbackApprovalDetail({ id });
    assert.match(rollbackDetail.approval_text, /elevated PowerShell session/);

    // A read-only phase asks before it would run elevated.
    const snapshotArgs = { id, phase: "before" };
    const snapshotAssessment = await changes.assessChangeTool("change_snapshot", snapshotArgs, { headless: false });
    assert.equal(snapshotAssessment.elevated, true);
    assert.match(snapshotAssessment.policy.reasons[0], /Administrator/);
    // ... and that prompt shows what will run as Administrator.
    const snapshotDetail = await changes.scriptApprovalDetail("change_snapshot", snapshotArgs);
    assert.match(snapshotDetail.approval_text, /RUNS AS ADMINISTRATOR/);
    assert.ok(snapshotDetail.approval_text.includes(`(Get-ItemProperty -LiteralPath '${key}' -ErrorAction SilentlyContinue).Mode`));
    const snapshot = await changes.snapshotChange(snapshotArgs, context);
    assert.equal(snapshot.complete, true, JSON.stringify(snapshot));
    assert.equal(snapshot.elevated, true);
    assert.equal(launches(), 1, "one helper (one UAC prompt) for the chat");

    // The preview's -WhatIf stays in its own process.
    const previewArgs = { id };
    await changes.assessChangeTool("change_preview", previewArgs, { headless: false });
    const preview = await changes.previewChange(previewArgs, context);
    assert.equal(preview.executed, true, JSON.stringify(preview));
    assert.equal(keyExists(key), false, "preview changes nothing");
    const leak = await elevation.runElevated(agentId, "Write-Output \"whatif=$WhatIfPreference\"");
    assert.match(leak.stdout, /whatif=False/);

    const applyArgs = { id };
    const applyAssessment = await changes.assessChangeTool("change_apply", applyArgs, { headless: false });
    assert.equal(applyAssessment.elevated, true);
    assert.equal(applyAssessment.policy, undefined, "change_apply asks anyway (approval: always)");
    const applied = await changes.applyChange(applyArgs, context);
    assert.equal(applied.status, "applied", JSON.stringify(applied).slice(0, 3000));
    assert.equal(applied.elevated, true);
    assert.equal(applied.verify.passed, true);
    assert.equal(regValue(key, "Mode"), "7");
    assert.ok(applied.diff.targets.some((target) => target.changes > 0));
    assert.ok(existsSync(join(home, ".edith", "changes", id, "scripts", "run-apply.ps1")), "what ran is recorded");
    assert.equal(launches(), 1, "the session is reused");

    const verifyArgs = { id };
    await changes.assessChangeTool("change_verify", verifyArgs, { headless: false });
    const verified = await changes.verifyChange(verifyArgs, context);
    assert.equal(verified.passed, true, JSON.stringify(verified));

    const failing = await planned(adminPlan(newKey(), { apply_script: "Write-Output 'partial'; throw 'deliberate admin failure'" }));
    const failArgs = { id: failing };
    await changes.assessChangeTool("change_apply", failArgs, { headless: false });
    const failed = await changes.applyChange(failArgs, context);
    assert.equal(failed.status, "failed");
    assert.equal(failed.apply.exit_code, 1);
    assert.match(failed.apply.output, /deliberate admin failure/);
    assert.doesNotMatch(failed.apply.output, /__edith/);

    const rollbackArgs = { id };
    await changes.assessChangeTool("change_rollback", rollbackArgs, { headless: false });
    const rolled = await changes.rollbackChange(rollbackArgs, context);
    assert.equal(rolled.status, "rolled_back", JSON.stringify(rolled).slice(0, 3000));
    assert.equal(keyExists(key), false);
  });
});

// A script module's function reads $WhatIfPreference and $ConfirmPreference
// from its module's scope and then the global scope, never from the calling
// script's scope: the same lookup as the CDXML cmdlets (Set-NetFirewallRule,
// Register-ScheduledTask, ...). This one only writes a file in the fixture.
function installProbeModule() {
  const root = join(fixture, "modules");
  mkdirSync(join(root, "EdithProbe"), { recursive: true });
  writeFileSync(join(root, "EdithProbe", "EdithProbe.psm1"), [
    "function Set-EdithProbe {",
    "  [CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')] param([string]$Path)",
    "  if ($PSCmdlet.ShouldProcess($Path, 'Write the probe file')) { [IO.File]::WriteAllText($Path, 'really ran') }",
    "}",
    "Export-ModuleMember -Function Set-EdithProbe", ""].join("\r\n"));
  const previous = process.env.PSModulePath;
  process.env.PSModulePath = `${root};${previous ?? ""}`;
  // The shared parse worker keeps the commands it found with the old module
  // path: each change of the path starts a new one.
  disposeScriptCheck();
  return () => { process.env.PSModulePath = previous; disposeScriptCheck(); };
}

test("an elevated preview is a dry run for module functions too, and elevated scripts keep their preferences to themselves", { skip: skipWindows, timeout: 240_000 }, async () => {
  const restoreModulePath = installProbeModule();
  try {
    await withElevationHarness(async ({ elevation, context, agentId }) => {
      const probe = join(fixture, `probe-${randomBytes(3).toString("hex")}.txt`);
      const id = await planned({ title: "Module function", reason: "needs admin",
        targets: [{ type: "custom", read_command: `Test-Path -LiteralPath '${probe}'`, requires_admin: true }],
        apply_script: `Set-EdithProbe -Path '${probe}'`,
        // A native probe that fails first must not fail the elevated script either.
        verify_script: `${NATIVE_PROBE_FAILS}\r\nGet-Item -LiteralPath '${probe}' | Out-Null`,
        rollback_script: `Remove-Item -LiteralPath '${probe}' -Force` });

      const previewArgs = { id };
      await changes.assessChangeTool("change_preview", previewArgs, { headless: false });
      const preview = await changes.previewChange(previewArgs, context);
      assert.equal(preview.executed, true, JSON.stringify(preview));
      assert.equal(existsSync(probe), false, "the dry run must not write the file");
      assert.match(preview.output, /What if:.*Write the probe file/);
      assert.equal(records.loadRecord(id).preview.via, "elevated");

      // Nothing of the script's preferences stays in the session run_shell_elevated shares.
      const leak = await elevation.runElevated(agentId, "Write-Output \"whatif=$WhatIfPreference confirm=$ConfirmPreference\"");
      assert.match(leak.stdout, /whatif=False confirm=High/);

      // $ConfirmPreference = 'None' reaches the function too: no confirmation prompt fails the apply.
      const applyArgs = { id };
      await changes.assessChangeTool("change_apply", applyArgs, { headless: false });
      const applied = await changes.applyChange(applyArgs, context);
      assert.equal(applied.status, "applied", JSON.stringify(applied).slice(0, 3000));
      assert.equal(readFileSync(probe, "utf8"), "really ran");
      assert.deepEqual([applied.verify.passed, applied.verify.exit_code], [true, 0]);

      // ... and a check that fails after it still fails the script.
      rmSync(probe);
      const verifyArgs = { id };
      await changes.assessChangeTool("change_verify", verifyArgs, { headless: false });
      const verified = await changes.verifyChange(verifyArgs, context);
      assert.deepEqual([verified.passed, verified.status], [false, "verify_failed"], JSON.stringify(verified));
    });
  } finally { restoreModulePath(); }
});

test("a declined UAC prompt changes nothing and says so", { skip: skipWindows, timeout: 120_000 }, async () => {
  const elevation = await import("../src/elevation.js");
  const { setScreenLocked } = await import("../src/screen-lock.js");
  elevation.configureElevationForTests({ launch: async () => { const error = new Error("The operation was canceled by the user."); error.nativeCode = 1223; throw error; } });
  setScreenLocked(false, "test");
  runners.setElevationProbe(() => false);
  const agentId = `agent-changes-declined-${randomBytes(3).toString("hex")}`;
  const state = elevation.createElevationState({ agentId, ui: {} });
  try {
    const key = newKey();
    const id = await planned(adminPlan(key));
    const args = { id };
    await changes.assessChangeTool("change_apply", args, { headless: false });
    const result = await changes.applyChange(args, { agentId, headless: () => false });
    assert.equal(result.not_executed, true, JSON.stringify(result));
    assert.match(result.error, /declined/);
    assert.equal(records.loadRecord(id).status, "planned");
    assert.equal(records.loadRecord(id).snapshots.before, undefined);
    assert.equal(keyExists(key), false);
  } finally {
    await elevation.disposeElevationState(state);
    elevation.resetElevationForTests();
    runners.setElevationProbe(null);
  }
});

test("through the agent, an admin change_apply shows the Administrator badge and runs elevated after approval", { skip: skipWindows, timeout: 240_000 }, async () => {
  const elevation = await import("../src/elevation.js");
  const { setScreenLocked } = await import("../src/screen-lock.js");
  const { createAgent } = await import("../src/agent.js");
  const { finishReply } = await import("../src/api.js");
  mkdirSync(join(home, "AppData", "Local"), { recursive: true });
  elevation.configureElevationForTests({ launch: (request) => elevation.startHelperWithoutElevation(request) });
  setScreenLocked(false, "test");
  runners.setElevationProbe(() => false);
  const key = newKey();
  const id = await planned(adminPlan(key));
  const approvals = [];
  const ui = { viewMode: "conversation" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "enterConversation", "reset", "adminSession"]) ui[name] = () => {};
  ui.message = () => ({});
  ui.confirmTool = async (tool, options) => { approvals.push({ tool, options }); return true; };
  let step = 0;
  const api = async () => (step++ % 2 === 0
    ? finishReply({ role: "assistant", content: null, tool_calls: [{ id: `call-${step}`, type: "function", function: { name: "change_apply", arguments: JSON.stringify({ id }) } }] }, "tool_calls")
    : finishReply({ role: "assistant", content: "done" }, "stop"));
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => [] });
  await agent.start();
  try {
    await agent.submit("Apply the admin change");
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].options.elevated, true);
    assert.equal(approvals[0].options.allowAlways, false);
    assert.match(approvals[0].tool.approval_text, /Runs as Administrator/);
    assert.match(formatToolApproval(approvals[0].tool), /Always asks: runs as Administrator/);
    assert.equal(records.loadRecord(id).status, "applied");
    assert.equal(regValue(key, "Mode"), "7");
  } finally {
    await agent.quit?.();
    elevation.resetElevationForTests();
    runners.setElevationProbe(null);
  }
});

// ---------------------------------------------------------------------------
// Changes on an inventory host. Stand-in remoting cmdlets (as in
// remote-hosts.test.js) run the real remote block as local jobs, so the real
// file transfer, snapshot, apply and restore paths run without WinRM.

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

async function remoteHarness() {
  const hostsModule = await import("../src/hosts.js");
  const remote = await import("../src/remote.js");
  const { PowerShellSession } = await import("../src/ps-session.js");
  for (const host of [{ name: "web-chg", address: "web-chg.corp.example" }, { name: "ro-chg", address: "ro-chg.corp.example", read_only: true },
    { name: "prod-chg", address: "prod-chg.corp.example", production: true }]) if (!hostsModule.getHost(host.name)) hostsModule.addHost(host);
  const session = new PowerShellSession({ cwd: workspace, stopGraceMs: 2_000 });
  const setup = await session.run({ command: FAKE_REMOTING });
  assert.equal(setup.exit_code, 0, setup.stderr);
  return { session, context: { winrm: remote.createWinRmTransport({ sessionFor: () => session }), shellState: {}, headless: () => false } };
}

test("a change on an inventory host snapshots there, copies artifacts back, applies and rolls back", { skip: skipWindows, timeout: 300_000 }, async () => {
  const { session, context } = await remoteHarness();
  try {
    const key = newKey();
    run(`New-Item -Path '${key}' -Force | Out-Null; Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value 1 -Type DWord`);
    const file = join(fixture, `remote-${randomBytes(3).toString("hex")}.txt`);
    writeFileSync(file, "remote original\n");
    const id = await planned({ title: "Remote change", reason: "remote test", host: "web-chg",
      targets: [{ type: "registry", path: key }, { type: "file", path: file }],
      apply_script: `Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value 9 -Type DWord; Set-Content -LiteralPath '${file}' -Value 'remote changed'; Write-Output 'applied on remote'`,
      verify_script: verifyValue(key, "Mode", 9) });
    assert.equal(records.loadRecord(id).host, "web-chg");

    const snapshot = await changes.snapshotChange({ id, phase: "before" }, context);
    assert.equal(snapshot.complete, true, JSON.stringify(snapshot));
    assert.equal(snapshot.host, "web-chg");
    const beforeDir = join(home, ".edith", "changes", id, "before");
    assert.equal(JSON.parse(readFileSync(join(beforeDir, "t0-registry.json"), "utf8")).keys[0].values[0].data, 1);
    assert.ok(existsSync(join(beforeDir, "t0-registry.reg")), "the remote reg export came back");
    assert.equal(readFileSync(join(beforeDir, "t1-file.bin"), "utf8"), "remote original\n", "the remote file copy came back");

    const applied = await changes.applyChange({ id }, context);
    assert.equal(applied.status, "applied", JSON.stringify(applied).slice(0, 3000));
    assert.equal(applied.host, "web-chg");
    assert.match(applied.apply.output, /applied on remote/);
    assert.equal(applied.verify.passed, true);
    assert.equal(regValue(key, "Mode"), "9");
    assert.ok(applied.diff.targets[0].details.some((change) => change.field === "[(key)] Mode"));

    const verified = await changes.verifyChange({ id }, context);
    assert.equal(verified.passed, true);

    const rolled = await changes.rollbackChange({ id }, context);
    assert.equal(rolled.status, "rolled_back", JSON.stringify(rolled).slice(0, 3000));
    assert.equal(regValue(key, "Mode"), "1");
    assert.equal(readFileSync(file, "utf8"), "remote original\n", "the file was pushed back");

    // The last command decides on a remote host too (-File alone exits 0 after it fails).
    const strict = await planned({ title: "Remote last command", reason: "remote test", host: "web-chg", targets: [{ type: "registry", path: key }],
      apply_script: `${NATIVE_PROBE_FAILS}\r\nSet-ItemProperty -LiteralPath '${key}' -Name Mode -Value 4 -Type DWord`, verify_script: LAST_COMMAND_FAILS });
    const strictApplied = await changes.applyChange({ id: strict }, context);
    assert.equal(strictApplied.apply.exit_code, 0, JSON.stringify(strictApplied).slice(0, 3000));
    assert.deepEqual([strictApplied.status, strictApplied.verify.passed, strictApplied.verify.exit_code], ["verify_failed", false, 1]);

    const onHost = await records.changeLog({ host: "web-chg" });
    assert.ok(onHost.changes.some((entry) => entry.id === id));
    assert.ok(onHost.changes.every((entry) => entry.host === "web-chg"));
    assert.ok(!(await records.changeLog({ host: "localhost" })).changes.some((entry) => entry.id === id));
  } finally { await session.dispose(); }
});

// A WinRM transport whose host cannot be reached; it records each call.
function unreachableTransport(calls) {
  return async ({ hosts, timeoutMs }) => {
    calls.push({ timeoutMs });
    return hosts.map((host) => ({ host: host.name, error: "Could not connect: WinRM cannot complete the operation.", connect_failed: true }));
  };
}

test("an apply that never started on an unreachable host leaves the change planned, and keeps its timeout", { skip: skipWindows, timeout: 120_000 }, async () => {
  const hostsModule = await import("../src/hosts.js");
  if (!hostsModule.getHost("down-chg")) hostsModule.addHost({ name: "down-chg", address: "down-chg.corp.example" });
  const calls = [];
  const context = { winrm: unreachableTransport(calls), shellState: {}, headless: () => false };
  const id = await planned({ title: "Unreachable", reason: "remote test", host: "down-chg", timeout_seconds: 1200,
    targets: [{ type: "registry", path: newKey() }, { type: "registry", path: newKey() }, { type: "registry", path: newKey() }],
    apply_script: "Write-Output 'apply'", verify_script: "exit 0", rollback_script: "Write-Output 'undo'" });

  const result = await changes.applyChange({ id }, context);
  assert.equal(result.not_executed, true, JSON.stringify(result).slice(0, 2000));
  assert.equal(result.status, "planned");
  assert.match(result.error, /did not start/);
  // One snapshot attempt (the other targets are not tried) and one apply attempt.
  assert.equal(calls.length, 2, JSON.stringify(calls));
  assert.equal(calls[1].timeoutMs, 1_200_000, "the apply script keeps timeout_seconds on a remote host");
  const record = records.loadRecord(id);
  assert.equal(record.status, "planned");
  assert.equal(record.history.at(-1).event, "apply_not_started");
  assert.equal(record.snapshots.before.complete, false);
  assert.match(record.snapshots.before.targets[2].error, /not attempted: down-chg: Could not connect/);
  assert.equal(record.snapshots.after, undefined, "no after snapshot of a change that never ran");

  // The before snapshot is not locked: it can be taken again.
  const again = await changes.snapshotChange({ id, phase: "before" }, context);
  assert.equal(again.error, undefined, JSON.stringify(again));
  assert.equal(again.complete, false);
});

test("a change refuses scripts edited after planning and a host that now points elsewhere", { skip: skipWindows, timeout: 120_000 }, async () => {
  const key = newKey();
  const id = await planned({ title: "Edited", reason: "test", targets: [{ type: "registry", path: key }],
    apply_script: `New-Item -Path '${key}' -Force | Out-Null`, verify_script: "exit 0" });
  assert.match(records.loadRecord(id).script_sha256.apply, /^[0-9a-f]{64}$/);
  const scriptPath = join(home, ".edith", "changes", id, "scripts", "apply.ps1");
  writeFileSync(scriptPath, `New-Item -Path '${key}-other' -Force | Out-Null`);
  for (const call of [() => changes.applyChange({ id }), () => changes.previewChange({ id })]) {
    const refused = await call();
    assert.equal(refused.not_executed, true, JSON.stringify(refused));
    assert.match(refused.error, /scripts\/apply\.ps1 of CHG-[\d-]+ changed after the change was planned/);
  }
  assert.equal(keyExists(key), false);

  // A remote record whose host was re-pointed is not rolled back onto the new machine.
  const hostsModule = await import("../src/hosts.js");
  if (!hostsModule.getHost("moved-chg")) hostsModule.addHost({ name: "moved-chg", address: "moved-new.corp.example" });
  const calls = [];
  const remoteId = await planned({ title: "Moved", reason: "test", host: "moved-chg", targets: [{ type: "registry", path: key }],
    apply_script: "Write-Output 1", verify_script: "exit 0" });
  editRecord(remoteId, (record) => {
    record.status = "applied";
    record.snapshots.before = { at: new Date().toISOString(), elevated: null, host: "moved-chg", address: "moved-old.corp.example", complete: true,
      targets: [{ index: 0, label: record.targets[0].label, ok: true, summary: { exists: false } }] };
  });
  const moved = await changes.rollbackChange({ id: remoteId }, { winrm: unreachableTransport(calls), shellState: {}, headless: () => false });
  assert.equal(moved.not_executed, true, JSON.stringify(moved));
  assert.match(moved.error, /moved-chg now points to moved-new\.corp\.example, but the before snapshot .* was taken on moved-old\.corp\.example/);
  assert.equal(calls.length, 0, "nothing ran");
  assert.equal(records.loadRecord(remoteId).status, "applied");
});

test("a program too long for the Windows command line runs from a file", { skip: skipWindows, timeout: 60_000 }, async () => {
  const { targetsProgram } = await import("../src/changes-powershell.js");
  const { fitsWindowsCommandLine, powerShellArguments, POWERSHELL_EXECUTABLE } = await import("../src/shell.js");
  const before = "C:\\Users\\Administrator\\.edith\\changes\\CHG-20261130-001\\before";
  const program = targetsProgram("restore", [{ index: 0, type: "service", args: { name: "Spooler", before_path: `${before}\\t0-service.json`, before_artifact: `${before}\\t0-service-qc.txt`, before_elevated: true } }]);
  assert.equal(fitsWindowsCommandLine(POWERSHELL_EXECUTABLE, powerShellArguments(program)), false, "the service restore is the long one");
  const sent = [];
  await runners.runLocalProgram(program, 5_000, undefined, async (script) => { sent.push(script); return { stdout: "" }; });
  assert.equal(sent.length, 1);
  assert.ok(fitsWindowsCommandLine(POWERSHELL_EXECUTABLE, powerShellArguments(sent[0])), "only a short loader is on the command line");
  assert.match(sent[0], /ReadAllText/);
  // A real long program runs and replies.
  const padded = `# ${"x".repeat(20_000)}\r\n[Console]::Out.Write([Environment]::NewLine + 'EDITH-REPLY:{"ok":true,"result":7}' + [Environment]::NewLine)`;
  const reply = await runners.runLocalProgram(padded, 30_000);
  assert.match(reply.stdout ?? "", /EDITH-REPLY:\{"ok":true,"result":7\}/, JSON.stringify(reply).slice(0, 500));
});

test("remote changes: read_only hosts refuse apply and rollback, production is shown and asks, unattended verify must be read-only", { skip: skipWindows, timeout: 240_000 }, async () => {
  const { session, context } = await remoteHarness();
  try {
    const key = newKey();
    const base = { title: "Policy test", reason: "remote policy", targets: [{ type: "registry", path: key }],
      apply_script: `New-Item -Path '${key}' -Force | Out-Null`, verify_script: `if (Test-Path '${key}') { exit 0 } else { exit 1 }` };
    const readOnlyPlan = await changes.planChange({ ...base, host: "ro-chg" });
    assert.match(readOnlyPlan.warning, /read-only/);
    const roId = readOnlyPlan.id;
    const blocked = await changes.assessChangeTool("change_apply", { id: roId }, { headless: false });
    assert.match(blocked.blocked.error, /ro-chg is marked read-only/);
    const direct = await changes.applyChange({ id: roId }, context);
    assert.equal(direct.read_only_host, true);
    assert.equal(keyExists(key), false, "nothing ran on the read-only host");
    const roSnapshot = await changes.assessChangeTool("change_snapshot", { id: roId, phase: "before" }, { headless: false });
    assert.equal(roSnapshot.blocked, undefined, "snapshots are read-only");

    const prodId = await planned({ ...base, host: "prod-chg" });
    const detail = await changes.applyApprovalDetail({ id: prodId });
    assert.match(detail.approval_text.split("\n")[0], /^Host: prod-chg \[PRODUCTION\] \(remote, WinRM\)/);
    assert.ok(detail.risk.findings.some((finding) => /Production host prod-chg/.test(finding.label)));
    const prodApply = await changes.assessChangeTool("change_apply", { id: prodId }, { headless: false });
    assert.deepEqual(prodApply.targets.hosts, [{ name: "prod-chg", production: true, read_only: false,
      destination: "prod-chg.corp.example · WinRM 5985 · current Windows identity" }]);
    assert.match(formatToolApproval({ name: "change_apply", args: { id: prodId }, approval_text: detail.approval_text, targets: prodApply.targets }), /Targets \(1 host\): prod-chg \[PRODUCTION\]/);
    const prodVerify = await changes.assessChangeTool("change_verify", { id: prodId }, { headless: false });
    assert.match(prodVerify.policy.reasons.join(" "), /production host/);

    const mutatingVerify = await planned({ ...base, host: "web-chg", verify_script: `Remove-Item -LiteralPath '${key}' -Recurse; exit 0` });
    const unattended = await changes.assessChangeTool("change_verify", { id: mutatingVerify }, { headless: true });
    assert.match(unattended.blocked.error, /unattended/);
    const roVerify = await planned({ ...base, host: "ro-chg", verify_script: `Remove-Item -LiteralPath '${key}' -Recurse; exit 0` });
    assert.match((await changes.assessChangeTool("change_verify", { id: roVerify }, { headless: false })).blocked.error, /read-only/);
  } finally { await session.dispose(); }
});

test("remote changes bind the plan to the destination and the approval to the account and policy", { skip: skipWindows }, async () => {
  const inventory = await import("../src/hosts.js");
  const name = "change-binding";
  const calls = [];
  const context = { winrm: unreachableTransport(calls), shellState: {}, headless: () => false };
  inventory.addHost({ name, address: "lab.invalid" });
  try {
    const id = await planned({ title: "Check destination", host: name, reason: "offline fixture",
      targets: [{ type: "registry", path: newKey() }], apply_script: "Write-Output 1", verify_script: "exit 0" });
    const args = { id, phase: "before" };
    await changes.assessChangeTool("change_snapshot", args);
    inventory.updateHost(name, { production: true });
    const refused = await changes.snapshotChange(args, context);
    assert.equal(refused.not_executed, true);
    assert.match(refused.error, /changed during approval/);
    inventory.updateHost(name, { port: 6000 });
    const moved = await changes.assessChangeTool("change_apply", { id });
    assert.match(moved.blocked.error, /changed since planning/);
    assert.equal((await changes.snapshotChange({ ...args }, context)).not_executed, true);
    assert.equal((await changes.applyChange({ id }, context)).not_executed, true);
    assert.equal(calls.length, 0);
    assert.equal(records.loadRecord(id).status, "planned");
  } finally { inventory.removeHost(name); }
});

// ---------------------------------------------------------------------------
// One program per phase (#529): every target of a snapshot or a restore runs
// in one program, each with its own reply line.

test("every target type has its snapshot program, and a restore program exactly when it is restorable", async () => {
  const { PROGRAMS } = await import("../src/changes-powershell.js");
  const targets = await import("../src/change-targets.js");
  assert.deepEqual(Object.keys(PROGRAMS).sort(), [...targets.TARGET_TYPES].sort());
  for (const type of targets.TARGET_TYPES) {
    assert.ok(PROGRAMS[type].snapshot, type);
    assert.equal(Boolean(PROGRAMS[type].restore), targets.targetType(type).restorable !== false, type);
  }
});

// A runner that records each program and answers with the replies `answer`
// gives for the program's arguments.
function fakeRunner(kind, answer) {
  const programs = [];
  const decode = (script) => JSON.parse(Buffer.from(script.match(/FromBase64String\('([^']+)'\)/)[1], "base64").toString("utf8"));
  return {
    programs, kind, ...(kind === "remote" ? { host: { name: "fake", address: "fake.example" } } : {}),
    async runProgram(script, options) {
      programs.push({ args: decode(script), options });
      return answer(decode(script), programs.length);
    },
  };
}
const replyLine = (value) => `\nEDITH-REPLY:${JSON.stringify(value)}\n`;

test("a snapshot runs one program for all targets; a target without a reply gets the run's error", { skip: skipWindows }, async () => {
  const id = await planned({ title: "Batch", reason: "test", targets: [{ type: "registry", path: newKey() }, { type: "registry", path: newKey() }, { type: "registry", path: newKey() }],
    apply_script: "Write-Output 1", verify_script: "exit 0", rollback_script: "Write-Output 0" });
  runners.setElevationProbe(() => false);
  try {
    const runner = fakeRunner("local", () => ({ stdout: replyLine({ index: 0, ok: true, result: { exists: false } }) + replyLine({ index: 1, ok: false, error: "boom" }),
      error: "PowerShell operation timed out.", outcome_unknown: true }));
    const summary = await changes.takeSnapshot(records.loadRecord(id), "before", { runner });
    assert.equal(runner.programs.length, 1, "one program for three targets");
    assert.deepEqual(runner.programs[0].args.items.map((item) => [item.index, item.type]), [[0, "registry"], [1, "registry"], [2, "registry"]]);
    assert.equal(runner.programs[0].options.timeoutMs, 3 * 180_000, "the program has each target's time");
    assert.deepEqual(summary.targets.map((target) => [target.ok, target.error ?? null]), [[true, null], [false, "boom"], [false, "PowerShell operation timed out."]]);
    assert.equal(summary.complete, false);
  } finally { runners.setElevationProbe(null); }
});

test("a real snapshot program keeps going after a target fails, and rollback restores every target in one program", { skip: skipWindows, timeout: 120_000 }, async () => {
  const [first, second] = [newKey(), newKey()];
  for (const key of [first, second]) run(`New-Item -Path '${key}' -Force | Out-Null; Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value 1 -Type DWord`);
  const folder = join(fixture, `folder-${randomBytes(3).toString("hex")}`);
  mkdirSync(folder);
  const id = await planned({ title: "Batch real", reason: "test", targets: [{ type: "registry", path: first }, { type: "file", path: folder }, { type: "registry", path: second }],
    apply_script: `Set-ItemProperty -LiteralPath '${first}' -Name Mode -Value 2 -Type DWord; Set-ItemProperty -LiteralPath '${second}' -Name Mode -Value 2 -Type DWord`,
    verify_script: "exit 0", rollback_script: "Write-Output 0" });
  const snapshot = await changes.snapshotChange({ id, phase: "before" });
  assert.deepEqual(snapshot.targets.map((target) => target.ok), [true, false, true], JSON.stringify(snapshot));
  assert.match(snapshot.targets[1].error, /directory/);

  // A change without the failing target, rolled back from its snapshots.
  const restorable = await planned({ title: "Batch rollback", reason: "test", targets: [{ type: "registry", path: first }, { type: "registry", path: second }],
    apply_script: `Set-ItemProperty -LiteralPath '${first}' -Name Mode -Value 3 -Type DWord; Set-ItemProperty -LiteralPath '${second}' -Name Mode -Value 3 -Type DWord`,
    verify_script: "exit 0" });
  assert.equal((await changes.applyChange({ id: restorable })).status, "applied");
  const rolled = await changes.rollbackChange({ id: restorable });
  assert.equal(rolled.status, "rolled_back", JSON.stringify(rolled).slice(0, 2000));
  assert.deepEqual(rolled.steps.map((step) => step.label), [`registry ${second.replace("HKCU:\\", "HKCU\\")}`, `registry ${first.replace("HKCU:\\", "HKCU\\")}`], "last target first");
  assert.deepEqual([regValue(first, "Mode"), regValue(second, "Mode")], ["1", "1"]);
  const restore = readFileSync(join(home, ".edith", "changes", restorable, "scripts", "restore.ps1"), "utf8");
  assert.equal((restore.match(/function Invoke-EdithTarget_registry/g) ?? []).length, 1, "one function for both registry targets");
});

test("a remote snapshot takes a target again on its own when its files did not fit beside the others", { skip: skipWindows }, async () => {
  const id = await planned({ title: "Batch remote", reason: "test", targets: [{ type: "file", path: "C:\\data\\a.txt" }, { type: "file", path: "C:\\data\\b.txt" }],
    apply_script: "Write-Output 1", verify_script: "exit 0" });
  const state = (copied) => Buffer.from(JSON.stringify({ type: "file", exists: true, sha256: "AB", size: 3, copied }));
  const runner = fakeRunner("remote", (args, call) => {
    const indexes = args.items.map((item) => item.index);
    const stdout = indexes.map((index) => replyLine({ index, ok: true, result: { exists: true, copied: true } })).join("");
    if (call === 1) {
      return { stdout, files: { "out-0-state-t0-file.json": state(true), "out-0-state-t1-file.json": state(true), "out-artifact-t0-file.bin": Buffer.from("aaa") },
        skipped: ["out-artifact-t1-file.bin"] };
    }
    return { stdout, files: { "out-0-state-t1-file.json": state(true), "out-artifact-t1-file.bin": Buffer.from("bbb") }, skipped: [] };
  });
  const summary = await changes.takeSnapshot(records.loadRecord(id), "before", { runner });
  assert.equal(summary.complete, true, JSON.stringify(summary));
  assert.deepEqual(runner.programs.map((program) => program.args.items.map((item) => item.index)), [[0, 1], [1]], "the whole change, then the target that did not fit");
  assert.equal(runner.programs[0].options.collect, "out-");
  const before = join(home, ".edith", "changes", id, "before");
  assert.equal(readFileSync(join(before, "t0-file.bin"), "utf8"), "aaa");
  assert.equal(readFileSync(join(before, "t1-file.bin"), "utf8"), "bbb");
  assert.equal(JSON.parse(readFileSync(join(before, "t1-file.json"), "utf8")).copied, true);
});
