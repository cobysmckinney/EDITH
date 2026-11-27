// Core modules reach feature tools through the feature contract
// (src/features/index.js), never by name: approval text and decisions,
// subagent exclusion and direct job kinds are declared by the features.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const fixture = mkdtempSync(join(tmpdir(), "edith-feature-declarations-"));
const originalEnv = { ...process.env };
const home = join(fixture, "home");
mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home;
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

const { CONFIG_DIR } = await import("../src/constants.js");
mkdirSync(CONFIG_DIR, { recursive: true });
const pack = await import("../src/features/windows-admin.js");
const features = await import("../src/features/index.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");
const { formatToolApproval } = await import("../src/ui-helpers.js");
const { decideApproval, alwaysAllowRule, declareCommandTools } = await import("../src/approvals.js");
const { availableToSubagents, subagentDefinitions } = await import("../src/agent/subagents.js");
const schedule = await import("../src/schedule.js");

const root = fileURLToPath(new URL("../", import.meta.url));
const windows = process.platform === "win32";
const packFeatures = Object.values(await pack.importWindowsAdminFeatures());

test("the core approval, subagent, schedule and desktop modules name no Windows admin-pack tool or job kind", () => {
  const names = new Set();
  for (const feature of packFeatures) {
    for (const definition of feature.definitions ?? []) names.add(definition.function.name);
    for (const kind of Object.keys(feature.jobKinds ?? {})) names.add(kind);
  }
  assert.ok(names.has("run_remote") && names.has("script_run") && names.has("health"));
  for (const file of ["src/ui-helpers.js", "src/approvals.js", "src/agent/subagents.js", "src/schedule.js", "src/desktop/data.js"]) {
    const text = readFileSync(join(root, file), "utf8");
    for (const name of names) assert.doesNotMatch(text, new RegExp(`\\b${name}\\b`), `${file} names ${name}`);
  }
  // remote.js uses the chat's PowerShell session without importing a feature.
  assert.doesNotMatch(readFileSync(join(root, "src/remote.js"), "utf8"), /from "\.\/features\//);
});

test("the contract comment lists every definition field the dispatcher and the approval code read", () => {
  const contract = readFileSync(join(root, "src/features/index.js"), "utf8").split("\nimport ")[0];
  for (const field of ["alwaysConfirm", "elevated", "approval", "approvalDetail", "formatApproval", "shellCommand", "subagents", "effect", "evidence"]) {
    assert.match(contract, new RegExp(`\\b${field}\\b[:(]`), field);
  }
});

test("a definition with shellCommand is approved like a shell command, local or on other hosts", () => {
  declareCommandTools([
    { shellCommand: "local", function: { name: "sample_local_shell" } },
    { shellCommand: "remote", function: { name: "sample_remote_shell" } },
  ]);
  const options = { readOnly: false, confirmTools: false, rules: [], shell: "powershell", workspace: fixture };
  // A local shell command is classified like run_shell: a risky one asks.
  const risky = decideApproval({ name: "sample_local_shell", args: { command: "Remove-Item -Recurse -Force C:\\Windows\\Temp\\x" } }, options);
  assert.equal(risky.decision, "ask");
  assert.equal(risky.source, "risk");
  assert.equal(decideApproval({ name: "sample_tool", args: { command: "Remove-Item -Recurse -Force C:\\Windows\\Temp\\x" } }, options).decision, "allow");
  // A command for other hosts: Always allow saves that exact command.
  assert.deepEqual(alwaysAllowRule({ name: "sample_remote_shell", args: { command: "uptime" } }), { tool: "sample_remote_shell", command: "^uptime$", decision: "allow" });
  assert.deepEqual(alwaysAllowRule({ name: "sample_tool", args: { command: "uptime" } }), { tool: "sample_tool", decision: "allow" });
});

test("pack tools keep their approval text, now declared by their features", { skip: !windows }, () => {
  assert.equal(formatToolApproval({ name: "run_shell_elevated", args: { command: "Get-Service", cwd: "C:\\x", timeout_ms: 5000 } }),
    "$ Get-Service\n  cwd: C:\\x\n  timeout: 5000ms");
  assert.equal(formatToolApproval({ name: "run_remote", args: { hosts: ["web01", "web02"], command: "uptime", timeout_ms: 1000, parallel: 2 } }),
    "Targets: web01, web02\n\n$ uptime\n  timeout per host: 1000ms\n  parallel: 2");
  assert.equal(formatToolApproval({ name: "script_run", args: { name: "Get-Disk" }, details: { version: 2, parameters: { Drive: "C" } } }),
    "Run saved script: Get-Disk v2\n  -Drive \"C\"");
  assert.equal(formatToolApproval({ name: "script_test", args: { name: "Get-Disk" }, details: { tests_file: "Get-Disk.Tests.ps1" } }),
    "Test saved script: Get-Disk (Pester tests may run it)\n  Pester runs tests/Get-Disk.Tests.ps1; its risks are listed with the script's");
  // A save with text has no import details: the generic text.
  assert.equal(formatToolApproval({ name: "script_save", args: { name: "X", text: "Get-Date" } }), "script_save\n  name: X\n  text: Get-Date");
});

test("subagents never get the tools features mark subagents: false", () => {
  const worker = { name: "worker", tools: "all" };
  const names = subagentDefinitions(worker, TOOL_DEFINITIONS).definitions.map((definition) => definition.function.name);
  for (const definition of TOOL_DEFINITIONS) {
    if (definition.subagents === false) assert.ok(!names.includes(definition.function.name), definition.function.name);
  }
  const marked = TOOL_DEFINITIONS.filter((definition) => definition.subagents === false).map((definition) => definition.function.name);
  for (const name of ["schedule_task", "update_scheduled_task", "cancel_scheduled_task", "bot_create", "batch_export", "update_skill"]) assert.ok(marked.includes(name), name);
  if (windows) for (const name of ["shell_session", "run_shell_elevated", "admin_session", "host_credential_set", "script_save", "health_schedule"]) assert.ok(marked.includes(name), name);
  // Built-in tools are still left out by name.
  assert.equal(availableToSubagents({ function: { name: "memory_save" } }), false);
  assert.equal(availableToSubagents({ function: { name: "web_fetch" } }), true);
});

test("a direct job kind keeps its options under its own name and lists what its feature declares", () => {
  schedule.declareJobKinds({ sample: { listed: (job) => ({ last_sample: job.last_sample ?? null }) } });
  const job = schedule.addJob({ kind: "sample", sample: { checks: ["a"] }, name: "Sample", schedule: "every 1d", prompt: "Sample checks." });
  assert.deepEqual(job.sample, { checks: ["a"] });
  assert.throws(() => schedule.createJob({ kind: "sample", name: "x", schedule: "every 1d", prompt: "p" }), /need their options/);
  assert.throws(() => schedule.createJob({ kind: "prompt", prompt: { a: 1 }, name: "x", schedule: "every 1d" }), /Unknown job kind|prompt must be/);
  assert.throws(() => schedule.createJob({ kind: "Bad Kind", name: "x", schedule: "every 1d", prompt: "p" }), /Unknown job kind/);
  const listed = schedule.listScheduledTasksTool().jobs.find((entry) => entry.id === job.id);
  assert.equal(listed.kind, "sample");
  assert.equal(listed.last_sample, null);
  // Only the name and schedule of a direct job change; what it runs stays.
  const updated = schedule.updateJob(job.id, { name: "Renamed", prompt: "Something else", allowComputer: true });
  assert.equal(updated.name, "Renamed");
  assert.equal(updated.prompt, "Sample checks.");
  assert.equal(updated.allow_computer, false);
  schedule.removeJob(job.id);
});

test("the health job kind declares its listing and desktop view", { skip: !windows }, () => {
  const kind = features.featureJobKind("health");
  const job = { kind: "health", health: { checks: ["disk"], notify: "always", hosts: ["web01"] },
    last_health: { at: "x", summary: { ok: 1 }, changes: 2, change_lines: ["a"] } };
  assert.deepEqual(kind.listed(job), { last_health: { summary: { ok: 1 }, changes: 2 } });
  assert.deepEqual(kind.view(job), { health: { checks: ["disk"], notify: "always", hosts: ["web01"] }, lastHealth: job.last_health });
  assert.deepEqual(kind.view({ kind: "health" }).health, { checks: null, notify: "changes" });
});
