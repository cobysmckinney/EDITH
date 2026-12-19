// Feature `platforms` declarations (src/features/index.js): features made for
// one platform are neither listed in the TOOL GROUPS catalog nor callable
// elsewhere.
import test from "node:test";
import assert from "node:assert/strict";

const features = await import("../src/features/index.js");
const toolsets = await import("../src/toolsets.js");
const { TOOL_DEFINITIONS, isReservedToolName } = await import("../src/tool-definitions.js");
const pack = await import("../src/features/windows-admin.js");
const { default: shellSession } = await import("../src/features/shell-session.js");
const { default: bots } = await import("../src/features/bots.js");
// Every feature declaration, whatever this platform loads.
const allFeatures = [shellSession, bots, ...Object.values(await pack.importWindowsAdminFeatures())];

const WINDOWS_GROUPS = ["admin", "eventlog", "health", "hosts", "powershell"];

test("supportsPlatform: no platforms means every platform", () => {
  assert.equal(features.supportsPlatform({ name: "x" }, "linux"), true);
  assert.equal(features.supportsPlatform({ name: "x", platforms: ["win32"] }, "win32"), true);
  assert.equal(features.supportsPlatform({ name: "x", platforms: ["win32"] }, "linux"), false);
  assert.equal(features.supportsPlatform({ name: "x", platforms: ["win32"] }, "darwin"), false);
});

for (const platform of ["linux", "darwin"]) test(`${platform}: Windows admin groups are left out`, () => {
  const kept = features.featuresForPlatform(allFeatures, platform);
  const groups = features.collectFeatureGroups(kept).map((group) => group.id);
  for (const id of WINDOWS_GROUPS) assert.ok(!groups.includes(id), id);
  assert.ok(groups.includes("bots"));
  assert.ok(kept.some((feature) => feature.name === "shell-session"));
});

test("win32: every Windows admin group is declared", () => {
  const kept = features.featuresForPlatform(allFeatures, "win32");
  const groups = features.collectFeatureGroups(kept).map((group) => group.id);
  for (const id of WINDOWS_GROUPS) assert.ok(groups.includes(id), id);
  assert.equal(groups.includes("scripts"), false);
  assert.equal(groups.includes("changes"), false);
});

test("this platform's catalog, tools and handlers agree with the platform filter", async () => {
  const windows = process.platform === "win32";
  const ids = toolsets.TOOL_GROUPS.map((group) => group.id);
  for (const id of WINDOWS_GROUPS) assert.equal(ids.includes(id), windows, id);
  const names = new Set(TOOL_DEFINITIONS.map((definition) => definition.function.name));
  for (const tool of ["health_check_run", "check_script", "event_log_query", "run_remote", "run_shell_elevated"]) {
    assert.equal(names.has(tool), windows, tool);
  }
  const states = features.createFeatureStates("platform-test");
  const handlers = features.bindFeatureHandlers(states, "platform-test");
  assert.equal(typeof handlers.health_check_run === "function", windows);
  for (const name of ["open_remote_desktop", "script_save", "script_list", "script_show", "script_run", "script_test", "script_generate_tests", "script_delete", "script_export",
    "change_plan", "change_snapshot", "change_preview", "change_apply", "change_verify", "change_rollback", "change_log"]) {
    assert.equal(names.has(name), false, name);
    assert.equal(Object.hasOwn(handlers, name), false, name);
    assert.equal(isReservedToolName(name), true, name);
  }
  await features.disposeFeatureStates(states);
  // Saved sessions from another platform keep loading; unknown ids drop out.
  assert.deepEqual(toolsets.normalizeToolGroups(["scripts", "health", "changes", "bots"]), windows ? ["health", "bots"] : ["bots"]);
});

test("the Windows admin pack loads only on win32, and every pack feature says so", async () => {
  assert.deepEqual(await pack.loadWindowsAdminPack("linux"), {});
  assert.deepEqual(await pack.loadWindowsAdminPack("darwin"), {});
  const features = await pack.loadWindowsAdminPack("win32");
  assert.equal(Object.keys(features).length, 5);
  for (const feature of Object.values(features)) assert.deepEqual(feature.platforms, ["win32"], feature.name);
  assert.equal(pack.windowsAdminAvailable(), process.platform === "win32");
});

test("pack hooks are reached without importing the pack: actions and direct job kinds", async () => {
  const windows = process.platform === "win32";
  assert.equal(typeof features.featureJobKind("health")?.run === "function", windows);
  assert.equal(features.featureJobKind("bot"), null);
  assert.equal(features.runFeatureAction({}, "no-such-action"), undefined);
  // Nothing to close in a fresh state (and no elevation feature off Windows).
  const states = features.createFeatureStates("platform-actions");
  const closed = await features.runFeatureAction(states, "closeAdminSession");
  assert.equal(closed?.closed ?? false, false);
  await features.disposeFeatureStates(states);
});
