// Feature `platforms` declarations (src/features/index.js): features made for
// one platform are neither listed in the TOOL GROUPS catalog nor callable
// elsewhere.
import test from "node:test";
import assert from "node:assert/strict";

const features = await import("../src/features/index.js");
const toolsets = await import("../src/toolsets.js");
const { TOOL_DEFINITIONS } = await import("../src/tool-definitions.js");

const WINDOWS_GROUPS = ["admin", "changes", "eventlog", "health", "hosts", "scripts"];

test("supportsPlatform: no platforms means every platform", () => {
  assert.equal(features.supportsPlatform({ name: "x" }, "linux"), true);
  assert.equal(features.supportsPlatform({ name: "x", platforms: ["win32"] }, "win32"), true);
  assert.equal(features.supportsPlatform({ name: "x", platforms: ["win32"] }, "linux"), false);
  assert.equal(features.supportsPlatform({ name: "x", platforms: ["win32"] }, "darwin"), false);
});

for (const platform of ["linux", "darwin"]) test(`${platform}: Windows admin groups are left out`, () => {
  const kept = features.featuresForPlatform(features.allFeatures(), platform);
  const groups = features.collectFeatureGroups(kept).map((group) => group.id);
  for (const id of WINDOWS_GROUPS) assert.ok(!groups.includes(id), id);
  assert.ok(groups.includes("bots"));
  assert.ok(kept.some((feature) => feature.name === "shell-session"));
});

test("win32: every Windows admin group is declared", () => {
  const kept = features.featuresForPlatform(features.allFeatures(), "win32");
  const groups = features.collectFeatureGroups(kept).map((group) => group.id);
  for (const id of WINDOWS_GROUPS) assert.ok(groups.includes(id), id);
});

test("this platform's catalog, tools and handlers agree with the platform filter", async () => {
  const windows = process.platform === "win32";
  const ids = toolsets.TOOL_GROUPS.map((group) => group.id);
  for (const id of WINDOWS_GROUPS) assert.equal(ids.includes(id), windows, id);
  const names = new Set(TOOL_DEFINITIONS.map((definition) => definition.function.name));
  for (const tool of ["health_check_run", "change_plan", "event_log_query", "script_run", "run_remote", "run_shell_elevated"]) {
    assert.equal(names.has(tool), windows, tool);
  }
  const states = features.createFeatureStates("platform-test");
  const handlers = features.bindFeatureHandlers(states, "platform-test");
  assert.equal(typeof handlers.health_check_run === "function", windows);
  await features.disposeFeatureStates(states);
  // Saved sessions from another platform keep loading; unknown ids drop out.
  assert.deepEqual(toolsets.normalizeToolGroups(["health", "bots"]), windows ? ["health", "bots"] : ["bots"]);
});
