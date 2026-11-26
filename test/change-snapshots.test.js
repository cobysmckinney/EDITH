// Safe changes: what a snapshot records and what a rollback restores
// (src/changes.js, src/changes-powershell.js). Registry tests use throwaway
// HKCU:\Software\EDITH-Test-<random> keys. Firewall rules, services and
// scheduled tasks are never created or changed: their generated programs run
// against stand-in cmdlets, and the real system is only read.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const fixture = mkdtempSync(join(tmpdir(), "edith-change-snapshots-"));
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
const originalEnv = { ...process.env };
const originalCwd = process.cwd();
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;

const { CONFIG_DIR, CONFIG_PATH } = await import("../src/constants.js");
const changes = await import("../src/changes.js");

const windows = process.platform === "win32";
const skipWindows = windows ? false : "safe changes are Windows-only";
const run = (script) => spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
const testKeys = [];
function newKey() {
  const key = `HKCU:\\Software\\EDITH-Test-${randomBytes(4).toString("hex")}`;
  testKeys.push(key);
  return key;
}

before(() => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n");
});

after(() => {
  if (windows) for (const key of testKeys) run(`Remove-Item -LiteralPath '${key}' -Recurse -Force -ErrorAction SilentlyContinue`);
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

async function planned(plan) {
  const result = await changes.planChange(plan);
  assert.equal(result.error, undefined, JSON.stringify(result));
  return result.id;
}

const recordFile = (id, ...parts) => join(home, ".edith", "changes", id, ...parts);
const readJson = (path) => JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""));

// ---------------------------------------------------------------------------
// Stand-ins. A generated program is run with extra PowerShell placed after
// its own helpers and before its body, so a function defined there replaces
// the cmdlet (or helper) of the same name. The stand-ins keep their objects
// in memory and write one JSON line per changing call to a log.

const psString = (value) => `'${String(value).replace(/'/g, "''")}'`;
const STAND_IN_BASE = String.raw`
function Log-Call([string]$Command, $Target, $Arguments) {
  $named = [ordered]@{}
  for ($i = 0; $i -lt @($Arguments).Count; $i += 2) { $named[([string]$Arguments[$i]).Trim('-', ':')] = $Arguments[$i + 1] }
  Add-Content -LiteralPath $CallLog -Encoding UTF8 -Value (ConvertTo-Json -Compress -Depth 5 -InputObject ([ordered]@{ command = $Command; target = $Target; args = $named }))
}
`;

// Runs the program and returns { reply, calls, state }: its JSON reply, the
// calls the stand-ins logged, and the state file it wrote (snapshots).
function runWithStandIns(build, args, standIns, { elevated } = {}) {
  const tag = randomBytes(4).toString("hex");
  const callLog = join(fixture, `calls-${tag}.log`);
  const statePath = join(fixture, `state-${tag}.json`);
  const program = build({ ...args, state_path: statePath, artifact: join(fixture, `artifact-${tag}`) });
  const body = program.lastIndexOf("\ntry {\n  $Result = & {");
  assert.ok(body > 0, "the program's body was found");
  const setup = `\n$CallLog = ${psString(callLog)}\n${elevated === undefined ? "" : `$Elevated = $${elevated}\n`}${STAND_IN_BASE}${standIns}\n`;
  const file = join(fixture, `program-${tag}.ps1`);
  writeFileSync(file, `﻿${program.slice(0, body)}${setup}${program.slice(body)}`);
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], { encoding: "utf8" });
  const marker = result.stdout.lastIndexOf("@@EDITH@@");
  assert.ok(marker >= 0, `the program replied: ${result.stdout} ${result.stderr}`);
  let calls = [], state = null;
  try { calls = readFileSync(callLog, "utf8").replace(/^﻿/, "").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)); } catch { /* nothing logged */ }
  try { state = readJson(statePath); } catch { /* restore programs write none */ }
  return { reply: JSON.parse(result.stdout.slice(marker + 9)), calls, state };
}

// A before state for a restore program.
function beforeFile(state) {
  const path = join(fixture, `before-${randomBytes(4).toString("hex")}.json`);
  writeFileSync(path, JSON.stringify(state));
  return path;
}

const { snapshotProgram, restoreProgram } = await import("../src/changes-powershell.js");
const snapshotOf = (type) => (args) => snapshotProgram(type, args);
const restoreOf = (type) => (args) => restoreProgram(type, args);

// Firewall rules: -Name and -DisplayName match as wildcard patterns (-like),
// as the real cmdlets do.
const fakeRule = (name, extra = {}) => ({
  Name: name, DisplayName: name, Description: "", Group: "", Enabled: "True", Direction: "Inbound", Action: "Allow", Profile: "Any",
  EdgeTraversalPolicy: "Block", LooseSourceMapping: false, LocalOnlyMapping: false, Owner: "", Platform: [],
  Port: { Protocol: "TCP", LocalPort: ["443"], RemotePort: ["Any"], IcmpType: ["Any"], DynamicTarget: "Any" },
  Address: { LocalAddress: ["Any"], RemoteAddress: ["Any"] },
  Application: { Program: "Any", Package: "" }, Service: { Service: "Any" },
  InterfaceType: { InterfaceType: "Any" }, Interface: { InterfaceAlias: ["Any"] },
  Security: { Authentication: "NotRequired", Encryption: "NotRequired", OverrideBlockRules: false, LocalUser: "Any", RemoteUser: "Any", RemoteMachine: "Any" },
  ...extra,
});
const firewallStandIns = (rules) => String.raw`
$Rules = @(ConvertFrom-Json ${psString(JSON.stringify(rules))} | ForEach-Object { $_ })
function Get-NetFirewallRule { param([string]$Name, [string]$DisplayName, $ErrorAction)
  if ($PSBoundParameters.ContainsKey('Name')) { $Rules | Where-Object { $_.Name -like $Name } } else { $Rules | Where-Object { $_.DisplayName -like $DisplayName } }
}
function Get-NetFirewallPortFilter { process { $_.Port } }
function Get-NetFirewallAddressFilter { process { $_.Address } }
function Get-NetFirewallApplicationFilter { process { $_.Application } }
function Get-NetFirewallServiceFilter { process { $_.Service } }
function Get-NetFirewallInterfaceTypeFilter { process { $_.InterfaceType } }
function Get-NetFirewallInterfaceFilter { process { $_.Interface } }
function Get-NetFirewallSecurityFilter { process { $_.Security } }
function Remove-NetFirewallRule { Log-Call 'Remove-NetFirewallRule' @($input | ForEach-Object { $_.Name }) $args }
function Set-NetFirewallRule { Log-Call 'Set-NetFirewallRule' @($input | ForEach-Object { $_.Name }) $args }
function New-NetFirewallRule { Log-Call 'New-NetFirewallRule' @() $args }
function Set-NetFirewallPortFilter { Log-Call 'Set-NetFirewallPortFilter' @() $args }
function Set-NetFirewallAddressFilter { Log-Call 'Set-NetFirewallAddressFilter' @() $args }
function Set-NetFirewallApplicationFilter { Log-Call 'Set-NetFirewallApplicationFilter' @() $args }
function Set-NetFirewallServiceFilter { Log-Call 'Set-NetFirewallServiceFilter' @() $args }
`;

// Scheduled tasks: Get-ScheduledTask matches patterns, Export-ScheduledTask
// takes the name literally, and the changing cmdlets accept a piped task.
const fakeTask = (path, name, { enabled = true, xml } = {}) => ({
  TaskPath: path, TaskName: name, State: "Ready", Settings: { Enabled: enabled },
  Xml: xml ?? `<Task><Settings>${enabled ? "" : "<Enabled>false</Enabled>"}</Settings><Exec>${name}</Exec></Task>`,
});
const taskStandIns = (tasks) => String.raw`
$Tasks = @(ConvertFrom-Json ${psString(JSON.stringify(tasks))} | ForEach-Object { $_ })
function Get-ScheduledTask { param([string]$TaskPath, [string]$TaskName, $ErrorAction) $Tasks | Where-Object { $_.TaskPath -like $TaskPath -and $_.TaskName -like $TaskName } }
function Export-ScheduledTask { param([string]$TaskPath, [string]$TaskName) ($Tasks | Where-Object { $_.TaskPath -eq $TaskPath -and $_.TaskName -eq $TaskName }).Xml }
function Set-FakeEnabled($Task, [bool]$Enabled) {
  $Task.Settings.Enabled = $Enabled
  $Task.Xml = $Task.Xml -replace '<Settings>(<Enabled>false</Enabled>)?', $(if ($Enabled) { '<Settings>' } else { '<Settings><Enabled>false</Enabled>' })
}
function Enable-ScheduledTask { $piped = @($input); foreach ($t in $piped) { Set-FakeEnabled $t $true }; Log-Call 'Enable-ScheduledTask' @($piped | ForEach-Object { $_.TaskPath + $_.TaskName }) $args }
function Disable-ScheduledTask { $piped = @($input); foreach ($t in $piped) { Set-FakeEnabled $t $false }; Log-Call 'Disable-ScheduledTask' @($piped | ForEach-Object { $_.TaskPath + $_.TaskName }) $args }
function Unregister-ScheduledTask { Log-Call 'Unregister-ScheduledTask' @($input | ForEach-Object { $_.TaskPath + $_.TaskName }) $args }
function Register-ScheduledTask { Log-Call 'Register-ScheduledTask' @() $args }
`;

// ---------------------------------------------------------------------------
// Registry paths: "/" inside a key name

test("a registry path keeps a / that is part of a key name", () => {
  const normalize = changes.normalizeRegistryPath;
  assert.deepEqual(normalize("HKLM:\\SYSTEM\\CurrentControlSet\\Control\\SecurityProviders\\SCHANNEL\\Ciphers\\RC4 128/128"), {
    hive: "HKLM", subkey: "SYSTEM\\CurrentControlSet\\Control\\SecurityProviders\\SCHANNEL\\Ciphers\\RC4 128/128",
    reg_path: "HKLM\\SYSTEM\\CurrentControlSet\\Control\\SecurityProviders\\SCHANNEL\\Ciphers\\RC4 128/128",
  });
  assert.equal(normalize("HKEY_CLASSES_ROOT\\MIME\\Database\\Content Type\\application/json").subkey, "MIME\\Database\\Content Type\\application/json");
  assert.equal(normalize("Registry::HKEY_CURRENT_USER\\Software\\A/B\\").subkey, "Software\\A/B");
  // A path written with no backslash at all uses "/" as its separator.
  assert.equal(normalize("HKEY_LOCAL_MACHINE/SOFTWARE/Policies/X/").reg_path, "HKLM\\SOFTWARE\\Policies\\X");
  assert.equal(normalize("HKCU:/Software/X").reg_path, "HKCU\\Software\\X");
});

test("a key whose name contains / is snapshotted and restored, not a different key", { skip: skipWindows }, async () => {
  const parent = newKey();
  const subkey = `${parent.replace("HKCU:\\", "")}\\RC4 128/128`;
  const key = `${parent}\\RC4 128/128`;
  const dotnet = (body) => run(`$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${subkey}'); try { ${body} } finally { $k.Close() }`);
  assert.equal(dotnet("$k.SetValue('Enabled', 1, 'DWord')").status, 0);
  const enabled = () => dotnet("$k.GetValue('Enabled')").stdout.trim();

  const id = await planned({ title: "Disable RC4", reason: "test", targets: [{ type: "registry", path: key }],
    apply_script: `$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${subkey}'); $k.SetValue('Enabled', 0, 'DWord'); $k.Close()`,
    verify_script: `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${subkey}'); if ($k.GetValue('Enabled') -eq 0) { exit 0 } else { exit 1 }` });
  const applied = await changes.applyChange({ id });
  assert.equal(applied.status, "applied", JSON.stringify(applied));
  assert.equal(readJson(recordFile(id, "before", "t0-registry.json")).exists, true, "the before snapshot found the key");
  assert.deepEqual(applied.diff.targets[0].details, [{ field: "[(key)] Enabled", before: "DWord: 1", after: "DWord: 0" }]);
  assert.equal(enabled(), "0");

  const rolled = await changes.rollbackChange({ id });
  assert.equal(rolled.status, "rolled_back", JSON.stringify(rolled));
  assert.equal(enabled(), "1", "the value is back");
  // Read through .NET: PowerShell's registry provider cannot tell "/" from "\".
  const subkeys = run(`$p = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${parent.replace("HKCU:\\", "")}'); $p.GetSubKeyNames() -join '|'; $p.Close()`).stdout.trim();
  assert.equal(subkeys, "RC4 128/128", "no RC4 128\\128 key was made");
});

// ---------------------------------------------------------------------------
// Names with wildcard characters

test("a firewall rule or task name with [ ] * ? names itself, not a pattern", { skip: skipWindows }, () => {
  // "App [TCP]" as a pattern matches "App T" (and "App C", "App P"), never itself.
  const rules = [fakeRule("App T"), fakeRule("App [TCP]", { Description: "the real one" }), fakeRule("Star*"), fakeRule("Starlight")];
  const found = runWithStandIns(snapshotOf("firewall_rule"), { name: "App [TCP]" }, firewallStandIns(rules));
  assert.equal(found.reply.ok, true, JSON.stringify(found.reply));
  assert.deepEqual([found.state.exists, found.state.name, found.state.description], [true, "App [TCP]", "the real one"]);
  assert.equal(runWithStandIns(snapshotOf("firewall_rule"), { name: "Star*" }, firewallStandIns(rules)).state.name, "Star*");
  assert.equal(runWithStandIns(snapshotOf("firewall_rule"), { name: "Star?" }, firewallStandIns(rules)).state.exists, false);

  // Rolling back a rule the change created removes that rule only.
  const removed = runWithStandIns(restoreOf("firewall_rule"), { name: "App [TCP]", before_path: beforeFile({ type: "firewall_rule", exists: false }) }, firewallStandIns(rules));
  assert.equal(removed.reply.ok, true, JSON.stringify(removed.reply));
  assert.deepEqual(removed.calls, [{ command: "Remove-NetFirewallRule", target: ["App [TCP]"], args: {} }]);

  const tasks = [fakeTask("\\", "Backup d"), fakeTask("\\", "Backup [daily]"), fakeTask("\\Vendor [x]\\", "Sync"), fakeTask("\\Vendor x\\", "Sync")];
  const task = runWithStandIns(snapshotOf("scheduled_task"), { path: "\\Backup [daily]" }, taskStandIns(tasks));
  assert.equal(task.reply.ok, true, JSON.stringify(task.reply));
  assert.deepEqual([task.state.exists, task.state.xml], [true, "<Task><Settings></Settings><Exec>Backup [daily]</Exec></Task>"]);
  assert.equal(runWithStandIns(snapshotOf("scheduled_task"), { path: "\\Vendor [x]\\Sync" }, taskStandIns(tasks)).state.exists, true);
  assert.equal(runWithStandIns(snapshotOf("scheduled_task"), { path: "\\Vendor [y]\\Sync" }, taskStandIns(tasks)).state.exists, false);

  const unregistered = runWithStandIns(restoreOf("scheduled_task"), { path: "\\Backup [daily]", before_path: beforeFile({ type: "scheduled_task", exists: false }) }, taskStandIns(tasks));
  assert.equal(unregistered.reply.ok, true, JSON.stringify(unregistered.reply));
  assert.equal(unregistered.calls.length, 1);
  assert.deepEqual([unregistered.calls[0].command, unregistered.calls[0].target], ["Unregister-ScheduledTask", ["\\Backup [daily]"]]);
  assert.equal(unregistered.calls[0].args.TaskName, undefined, "the task is piped, not named as a pattern");
});

// Read-only against the real firewall: Windows ships rules whose display name
// holds brackets ("... [UDP]"), which a pattern lookup never finds.
test("a real firewall rule with brackets in its display name is found", { skip: skipWindows }, (t) => {
  const listed = run("$g = Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName.Contains('[') } | Group-Object DisplayName | Where-Object Count -eq 1 | Select-Object -First 1; if ($g) { $g.Name }");
  const displayName = listed.stdout.trim();
  if (listed.status !== 0 || !displayName) return t.skip("no firewall rule with a unique bracketed display name on this machine");
  const snapshot = runWithStandIns(snapshotOf("firewall_rule"), { name: displayName }, "");
  assert.equal(snapshot.reply.ok, true, JSON.stringify(snapshot.reply));
  assert.deepEqual([snapshot.state.exists, snapshot.state.display_name], [true, displayName]);
});

// ---------------------------------------------------------------------------
// Firewall rule rollback

// The state a snapshot records for a stand-in rule.
const ruleState = (rule) => runWithStandIns(snapshotOf("firewall_rule"), { name: rule.Name }, firewallStandIns([rule])).state;
const restoreRule = (beforeState, rules) => runWithStandIns(restoreOf("firewall_rule"), { name: beforeState.name ?? "Rule", before_path: beforeFile(beforeState) }, firewallStandIns(rules));
const settingsSet = (calls) => Object.assign({}, ...calls.filter((call) => call.command.startsWith("Set-")).map((call) => call.args));

test("rolling back a firewall rule clears a description the change added", { skip: skipWindows }, () => {
  const beforeState = ruleState(fakeRule("Rule"));
  assert.equal(beforeState.description, "");
  const restored = restoreRule(beforeState, [fakeRule("Rule", { Description: "added by the change" })]);
  assert.equal(restored.reply.ok, true, JSON.stringify(restored.reply));
  assert.equal(settingsSet(restored.calls).Description, "", "the description is set back to empty");

  const described = ruleState(fakeRule("Rule", { Description: "original" }));
  assert.equal(settingsSet(restoreRule(described, [fakeRule("Rule", { Description: "edited" })]).calls).Description, "original");
});

// ---------------------------------------------------------------------------
// Scheduled task rollback

test("rolling back a task that was only disabled enables it without registering it again", { skip: skipWindows }, () => {
  const enabledTask = fakeTask("\\Vendor\\", "Backup");
  const beforeState = { type: "scheduled_task", exists: true, enabled: true, state: "Ready", xml: enabledTask.Xml };
  const restore = (tasks) => runWithStandIns(restoreOf("scheduled_task"), { path: "\\Vendor\\Backup", before_path: beforeFile(beforeState) }, taskStandIns(tasks));

  // Registering from XML needs the stored password of a task that runs with one.
  const disabled = restore([fakeTask("\\Vendor\\", "Backup", { enabled: false })]);
  assert.equal(disabled.reply.ok, true, JSON.stringify(disabled.reply));
  assert.deepEqual(disabled.calls.map((call) => call.command), ["Enable-ScheduledTask"]);
  assert.deepEqual(disabled.calls[0].target, ["\\Vendor\\Backup"]);
  assert.equal(disabled.reply.result.changed, 1);

  assert.deepEqual(restore([enabledTask]).calls, [], "a task that already matches is left alone");

  // A changed definition is registered again from the saved XML.
  const edited = restore([fakeTask("\\Vendor\\", "Backup", { xml: "<Task><Settings></Settings><Exec>other.exe</Exec></Task>" })]);
  assert.deepEqual(edited.calls.map((call) => call.command), ["Register-ScheduledTask"]);
  assert.deepEqual([edited.calls[0].args.Xml, edited.calls[0].args.TaskPath, edited.calls[0].args.TaskName], [enabledTask.Xml, "\\Vendor\\", "Backup"]);
  assert.deepEqual(restore([]).calls.map((call) => call.command), ["Register-ScheduledTask"], "a deleted task is registered again");
});

// ---------------------------------------------------------------------------
// A task this user may not read is not a task that does not exist

const taskReadError = (message) => `function Get-TaskReadError { ${psString(message)} }\n`;

test("a task snapshot says when the task is hidden from this user instead of recording it as nonexistent", { skip: skipWindows }, () => {
  const snapshot = (message, elevated) => runWithStandIns(snapshotOf("scheduled_task"), { path: "\\Vendor\\Backup" }, taskStandIns([]) + taskReadError(message), { elevated });
  const hidden = snapshot("Access is denied.", false);
  assert.deepEqual(hidden.reply, { ok: true, result: { needs_admin: true } });
  assert.deepEqual(hidden.state, { type: "scheduled_task", available: false, needs_admin: true });

  const unreadable = snapshot("Access is denied.", true);
  assert.equal(unreadable.reply.ok, false);
  assert.match(unreadable.reply.error, /\\Vendor\\Backup exists but could not be read: Access is denied\./);

  assert.deepEqual(snapshot("", false).state, { type: "scheduled_task", exists: false }, "Task Scheduler says there is no such task");
});

// Read-only against the real Task Scheduler.
test("a task that does not exist is still recorded as nonexistent", { skip: skipWindows }, () => {
  for (const path of [`\\EDITH-Test-${randomBytes(4).toString("hex")}`, `\\EDITH-Test-${randomBytes(4).toString("hex")} [x]`, `\\EDITH-Test-${randomBytes(4).toString("hex")}\\Nothing`]) {
    const snapshot = runWithStandIns(snapshotOf("scheduled_task"), { path }, "");
    assert.deepEqual(snapshot.reply, { ok: true, result: { exists: false } }, path);
  }
});

test("an elevated rollback does not delete a task on the word of a snapshot taken without admin rights", { skip: skipWindows }, () => {
  const restore = (beforeElevated, elevated) => runWithStandIns(restoreOf("scheduled_task"),
    { path: "\\Vendor\\Backup", before_elevated: beforeElevated, before_path: beforeFile({ type: "scheduled_task", exists: false }) },
    taskStandIns([fakeTask("\\Vendor\\", "Backup")]), { elevated });

  const refused = restore(false, true);
  assert.equal(refused.reply.ok, false, JSON.stringify(refused.reply));
  assert.match(refused.reply.error, /without administrator rights/);
  assert.deepEqual(refused.calls, [], "nothing was unregistered");

  // Same privilege on both sides: the snapshot saw what the rollback sees.
  for (const [beforeElevated, elevated] of [[true, true], [false, false], [null, true]]) {
    assert.deepEqual(restore(beforeElevated, elevated).calls.map((call) => call.command), ["Unregister-ScheduledTask"], `${beforeElevated} ${elevated}`);
  }
});

test("a target that needs admin to read makes the change one that needs admin", { skip: skipWindows }, async () => {
  const id = await planned({ title: "Disable task", reason: "test", targets: [{ type: "scheduled_task", path: "\\GoogleUpdateTaskMachineCore" }],
    apply_script: "Disable-ScheduledTask -TaskName GoogleUpdateTaskMachineCore | Out-Null", verify_script: "exit 0" });
  changes.setElevationProbe(() => false);
  try {
    const record = changes.loadRecord(id);
    assert.deepEqual([record.requires_admin, record.targets[0].needs_admin], [false, false], "a root-folder task is assumed readable");
    assert.equal(await changes.assessChangeTool("change_snapshot", { id, phase: "before" }, { headless: false }), null, "no elevation is offered yet");

    const hiddenTask = { kind: "local", runProgram: async () => ({ stdout: '@@EDITH@@{"ok":true,"result":{"needs_admin":true}}' }) };
    const summary = await changes.takeSnapshot(record, "before", { runner: hiddenTask });
    assert.equal(summary.complete, false);
    assert.equal(summary.targets[0].needs_admin, true);

    const saved = changes.loadRecord(id);
    assert.deepEqual([saved.requires_admin, saved.targets[0].needs_admin], [true, true]);
    const offered = await changes.assessChangeTool("change_snapshot", { id, phase: "before" }, { headless: false });
    assert.equal(offered.elevated, true, "the next snapshot offers to run as Administrator");
    assert.equal((await changes.applyChange({ id })).needs_admin, true, "and apply is refused without it");
  } finally { changes.setElevationProbe(null); }
});

// The arguments a generated program was given (base64 JSON in its first lines).
const programArgs = (path) => JSON.parse(Buffer.from(readFileSync(path, "utf8").match(/FromBase64String\('([^']+)'\)/)[1], "base64").toString("utf8"));

test("apply retakes a before snapshot that was taken without the admin rights the apply has", { skip: skipWindows }, async () => {
  const key = newKey();
  const setMode = (value) => run(`New-Item -Path '${key}' -Force | Out-Null; Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value ${value} -Type DWord`);
  const plan = (extra = {}) => planned({ title: "Raise mode", reason: "test", targets: [{ type: "registry", path: key }],
    apply_script: `Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value 9 -Type DWord`, verify_script: "exit 0", ...extra });
  const beforeMode = (id) => readJson(recordFile(id, "before", "t0-registry.json")).keys[0].values.find((value) => value.name === "Mode").data;
  try {
    // Snapshot without admin rights; the system changes; the apply runs with them.
    setMode(1);
    const id = await plan();
    changes.setElevationProbe(() => false);
    assert.equal((await changes.snapshotChange({ id, phase: "before" })).elevated, false);
    setMode(2);
    changes.setElevationProbe(() => true);
    assert.equal((await changes.applyChange({ id })).status, "applied");
    assert.equal(changes.loadRecord(id).snapshots.before.elevated, true, "retaken by the elevated apply");
    assert.equal(beforeMode(id), 2, "the before state is what the apply started from");
    assert.equal((await changes.rollbackChange({ id })).status, "rolled_back");
    assert.equal(programArgs(recordFile(id, "scripts", "restore-t0-registry.ps1")).before_elevated, true, "the restore is told how the snapshot was taken");

    // Same rights for snapshot and apply: the snapshot the user saw is kept.
    setMode(1);
    const same = await plan();
    changes.setElevationProbe(() => false);
    await changes.snapshotChange({ id: same, phase: "before" });
    setMode(2);
    assert.equal((await changes.applyChange({ id: same })).status, "applied");
    assert.equal(beforeMode(same), 1);

    // A change that already ran once keeps its before snapshot whatever the rights.
    setMode(1);
    const failing = await plan({ apply_script: `Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value 5 -Type DWord; throw 'deliberate failure'` });
    assert.equal((await changes.applyChange({ id: failing })).status, "failed");
    changes.setElevationProbe(() => true);
    assert.equal((await changes.applyChange({ id: failing })).status, "failed");
    assert.equal(beforeMode(failing), 1, "not replaced by the half-applied state");
  } finally { changes.setElevationProbe(null); }
});
