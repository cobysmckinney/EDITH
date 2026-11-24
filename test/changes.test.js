// Safe changes (src/changes.js, src/features/changes.js). Only user-scope
// targets are touched: HKCU:\Software\EDITH-Test-<random> keys, temp files
// and (when creatable without admin) a root-folder scheduled task. HOME is a
// temp directory so change records land under <temp>/.edith/changes.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";

const fixture = mkdtempSync(join(tmpdir(), "edith-changes-"));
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
const { decideApproval } = await import("../src/approvals.js");
const { formatToolApproval } = await import("../src/ui-helpers.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");

const windows = process.platform === "win32";
const skipWindows = windows ? false : "safe changes are Windows-only";
const run = (script) => spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8" });
const testKeys = [];
const testTasks = [];
function newKey() {
  const key = `HKCU:\\Software\\EDITH-Test-${randomBytes(4).toString("hex")}`;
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

after(() => {
  if (windows) {
    for (const key of testKeys) run(`Remove-Item -LiteralPath '${key}' -Recurse -Force -ErrorAction SilentlyContinue`);
    for (const task of testTasks) run(`Unregister-ScheduledTask -TaskPath '\\' -TaskName '${task}' -Confirm:$false -ErrorAction SilentlyContinue`);
  }
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Pure validation, diff, preview classification and approval decisions

const basePlan = (extra = {}) => ({
  title: "Test", reason: "Testing", targets: [{ type: "registry", path: "HKCU:\\Software\\EDITH-Test-x" }],
  apply_script: "Set-ItemProperty -Path HKCU:\\Software\\EDITH-Test-x -Name A -Value 1", verify_script: "exit 0", ...extra,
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
    [{ host: "server01" }, /Only local changes/],
    [{ apply_script: "" }, /apply_script is required/],
    [{ verify_script: 5 }, /verify_script must be/],
    [{ timeout_seconds: 5 }, /timeout_seconds/],
  ];
  for (const [extra, pattern] of invalid) assert.throws(() => changes.validatePlan(basePlan(extra)), pattern, JSON.stringify(extra));

  const plan = changes.validatePlan(basePlan({ targets: [
    { type: "registry", path: "HKEY_LOCAL_MACHINE/SOFTWARE/Policies/X/" },
    { type: "registry", path: "HKCU:\\Software\\Y" },
    { type: "file", path: "C:\\Windows\\System32\\drivers\\etc\\hosts" },
    { type: "scheduled_task", path: "\\EDITH-Test" },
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
  const fields = Object.fromEntries(changes.diffStates("registry", beforeState, afterState).changes.map((change) => [change.field, [change.before, change.after]]));
  assert.deepEqual(fields["[(key)] Mode"], ["DWord: 1", "DWord: 3"]);
  assert.deepEqual(fields["[(key)] Gone"], ["String: x", null]);
  assert.deepEqual(fields["[(key)] (default)"], [null, "String: default"]);
  assert.deepEqual(fields["[Sub]"], [null, "present"]);
  assert.deepEqual(changes.diffStates("registry", { exists: false }, { exists: false }).changes, []);

  const file = changes.diffStates("file", { exists: true, sha256: "A", size: 1, sddl: "O:BA", copied: true }, { exists: true, sha256: "B", size: 1, sddl: "O:BA", copied: true });
  assert.deepEqual(file.changes, [{ field: "sha256", before: "A", after: "B" }]);
  const task = changes.diffStates("scheduled_task", { exists: true, enabled: true, state: "Ready", xml: "<a>\n<b>1</b>" }, { exists: true, enabled: true, state: "Running", xml: "<a>\n<b>2</b>" });
  assert.equal(task.changes.length, 1);
  assert.deepEqual([task.changes[0].removed, task.changes[0].added], [["<b>1</b>"], ["<b>2</b>"]]);
  assert.equal(changes.diffStates("file", null, { exists: false }).comparable, false);
});

test("preview classification blocks what ignores -WhatIf", () => {
  const cases = [
    [{ kind: "native", name: "reg.exe", args: ["add", "HKLM\\X"] }, true],
    [{ kind: "native", name: "reg.exe", args: ["'query'", "HKLM\\X"] }, false],
    [{ kind: "native", name: "sc.exe", args: ["config", "Spooler", "start=", "disabled"] }, true],
    [{ kind: "native", name: "sc.exe", args: ["qc", "Spooler"] }, false],
    [{ kind: "native", name: "auditpol.exe", args: ["/set", "/subcategory:Logon"] }, true],
    [{ kind: "native", name: "auditpol.exe", args: ["/get", "/category:*"] }, false],
    [{ kind: "whatif", name: "Set-ItemProperty" }, false],
    [{ kind: "whatif", name: "Set-ItemProperty", whatif_disabled: true }, true],
    [{ kind: "cmdlet", name: "Get-ChildItem" }, false],
    [{ kind: "cmdlet", name: "Write-Host" }, false],
    [{ kind: "cmdlet", name: "Invoke-Expression" }, true],
    [{ kind: "static_method", name: "WriteAllText" }, true],
    [{ kind: "static_method", name: "GetTempPath" }, false],
    [{ kind: "method", name: "SetValue" }, true],
    [{ kind: "method", name: "SetAccessRule" }, false],
    [{ kind: "method", name: "Add" }, false],
    [{ kind: "redirect", name: "" }, true],
    [{ kind: "dynamic", name: "" }, true],
    [{ kind: "unknown", name: "Set-Nothing" }, true],
  ];
  for (const [command, blocking] of cases) assert.equal(changes.classifyPreviewCommand(command).blocking, blocking, JSON.stringify(command));
});

test("change_apply and change_rollback always ask, even with CONFIRM_TOOLS off or an allow rule", () => {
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
  const id = await planned({ title: "Record layout", reason: "test", targets: [{ type: "registry", path: key }],
    apply_script: `New-Item -Path '${key}' -Force | Out-Null`, verify_script: `if (Test-Path '${key}') { exit 0 } else { exit 1 }` });
  const dir = join(home, ".edith", "changes", id);
  const record = JSON.parse(readFileSync(join(dir, "change.json"), "utf8"));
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
  assert.equal(applied.verify.passed, false);
  run(`Set-ItemProperty -LiteralPath '${key}' -Name Mode -Value 5 -Type DWord`);
  const verified = await changes.verifyChange({ id });
  assert.equal(verified.passed, true);
  assert.equal(verified.status, "applied");

  const failing = await planned({ title: "Throws", reason: "test", targets: [{ type: "registry", path: newKey() }],
    apply_script: "throw 'deliberate failure'", verify_script: "exit 0" });
  const failed = await changes.applyChange({ id: failing });
  assert.equal(failed.status, "failed");
  assert.match(failed.apply.output, /deliberate failure/);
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

test("a user-scope scheduled task is removed again on rollback", { skip: skipWindows }, async (t) => {
  const name = `EDITH-Test-${randomBytes(4).toString("hex")}`;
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

test("change_log lists and filters records", { skip: skipWindows }, async () => {
  const key = newKey();
  const id = await planned({ title: "Log me", reason: "audit trail", targets: [{ type: "registry", path: key }],
    apply_script: `New-Item -Path '${key}' -Force | Out-Null`, verify_script: "exit 0" });
  const all = await changes.changeLog({});
  assert.ok(all.changes.some((entry) => entry.id === id));
  const byTarget = await changes.changeLog({ target: key.replace("HKCU:", "HKCU").slice(-20) });
  assert.deepEqual(byTarget.changes.map((entry) => entry.id), [id]);
  assert.ok((await changes.changeLog({ status: "planned" })).changes.every((entry) => entry.status === "planned"));
  assert.equal((await changes.changeLog({ since: "2999-01-01" })).total, 0);
  assert.ok((await changes.changeLog({ since: new Date(Date.now() - 60_000).toISOString() })).changes.some((entry) => entry.id === id));
  assert.match((await changes.changeLog({ since: "last tuesday" })).error, /ISO date/);
  const shown = await changes.changeLog({ id });
  assert.equal(shown.change.reason, "audit trail");
  assert.match(shown.change.scripts.apply, /New-Item/);
  assert.match((await changes.changeLog({ id: "../../etc" })).error, /change id/);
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
    assert.equal(changes.loadRecord(id).status, "planned");
    assert.equal(changes.loadRecord(id).snapshots.before, undefined, "denied: not even a snapshot");

    answer = true;
    await agent.submit("Apply the change now");
    assert.equal(approvals.length, 2);
    assert.equal(keyExists(key), true);
    assert.equal(changes.loadRecord(id).status, "applied");
  } finally { await agent.quit?.(); }
});
