import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixtureHome } from "./helpers/fixture-home.js";

const fixture = fixtureHome("policy", { workspace: true, env: {
  API_URL: "https://fixture.invalid/v1", API_KEY: "fixture", MODEL: "fixture", TOOL_MODE: "native",
} });
const { parseMachinePolicy, readMachinePolicy, toolDisabled } = await import("../src/machine-policy.js");
const { APPROVALS_PATH, CONFIG_DIR, CONFIG_PATH, TOOLS_DIR } = await import("../src/constants.js");
const { loadCustomTools } = await import("../src/extensions.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { createDesktopUI } = await import("../src/desktop/ui.js");
const { createHeadlessUI } = await import("../src/headless-ui.js");
const { createRemoteDesktop } = await import("../src/desktop/remote-desktop.js");
const { overviewView, schedulerView, jobTimingView } = await import("../src/desktop/data.js");
const { startScheduler, runDirectJobHere, runJobHere } = await import("../src/scheduler.js");
const { addJob, findJob, queueJobRun } = await import("../src/schedule.js");
const folders = { programFiles: join(fixture.root, "programs"), programData: join(fixture.root, "data") };
const options = { platform: "win32", folders };
const folder = join(folders.programFiles, "Wingman");
const file = join(folder, "policy.json");
const profile = { version: 1, disabledTools: ["fixture_block"], requireApproval: ["fixture_ask"],
  disableScheduledRuns: true, disableCustomTools: true, disableRemoteDesktop: true };
const restricted = parseMachinePolicy(profile);
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, "MODEL=fixture\nTOOL_MODE=native\nCONFIRM_TOOLS=0\nRECOVERY_ENABLED=0\n");

test("only the Windows machine folder supplies policy and it may be absent", () => {
  assert.equal(readMachinePolicy(options).managed, false);
  mkdirSync(folder, { recursive: true });
  assert.equal(readMachinePolicy(options).managed, false);
  writeFileSync(file, "\ufeff" + JSON.stringify(profile));
  assert.deepEqual(readMachinePolicy(options), restricted);
  assert.equal(readMachinePolicy({ ...options, platform: "linux" }).managed, false);
  assert.ok(Object.isFrozen(restricted) && Object.isFrozen(restricted.disabledTools));
  assert.equal(toolDisabled("open_remote_desktop", restricted), true);
  assert.equal(toolDisabled("fixture_block", restricted), true);
  assert.equal(toolDisabled("fixture_ask", restricted), false);
});

test("an invalid, linked, oversized or unreadable policy pauses managed capabilities", () => {
  for (const value of [null, [], {}, { version: 2 }, { version: 1, typo: true },
    { ...profile, disableRemoteDesktop: "false" }, { ...profile, requireApproval: ["*"] },
    { ...profile, disabledTools: [null] }, { ...profile, disabledTools: Array(257).fill("x") }]) {
    assert.equal(parseMachinePolicy(value).invalid, true);
  }
  for (const overrides of [
    { stat() { throw Object.assign(new Error("private"), { code: "EACCES" }); } },
    { stat: path => path === folder ? { isDirectory: () => true } : { isFile: () => false } },
    { read() { throw Object.assign(new Error("private"), { code: "ENOENT" }); } },
    { read: () => Buffer.from("bad-private") }, { read: () => Buffer.alloc(32769) },
  ]) {
    const broken = readMachinePolicy({ ...options, ...overrides });
    assert.ok(broken.invalid && broken.disableRemoteDesktop && broken.disableScheduledRuns && broken.disableCustomTools);
    assert.equal(toolDisabled("read_file", broken), true);
    assert.doesNotMatch(JSON.stringify(broken), /private/);
  }
});

test("disabled extensions never execute module initialization and RDP never opens a dialog or child", async () => {
  mkdirSync(TOOLS_DIR, { recursive: true });
  const marker = join(fixture.root, "loaded");
  writeFileSync(join(TOOLS_DIR, "fixture.mjs"), 'import { writeFileSync } from "node:fs"; writeFileSync(' + JSON.stringify(marker) + ', "loaded");');
  assert.deepEqual(await loadCustomTools(restricted), []);
  assert.equal(existsSync(marker), false);
  const sideEffects = [];
  const stop = () => sideEffects.push("called");
  const desktop = createRemoteDesktop({ policy: restricted, confirm: stop, launch: stop, notify: stop });
  await assert.rejects(desktop.connect("chat", "test.invalid", 3389), /administrator/);
  await assert.rejects(desktop.request("chat", "test.invalid", 3389), /administrator/);
  assert.deepEqual(sideEffects, []);
});

test("scheduled, direct and command-line jobs stay paused without claiming their slot", async () => {
  const { id } = addJob({ name: "Example", schedule: "every 30m", prompt: "Read a fixture" });
  queueJobRun(id);
  const before = findJob(id);
  let effects = 0;
  const attempt = () => { effects++; };
  const clock = startScheduler({ policy: restricted, runJob: attempt, networkReady: attempt });
  try { await clock.tick(); } finally { clock.stop(); await clock.idle(); }
  assert.equal((await runDirectJobHere(before, { policy: restricted, kind: { run: attempt } })).outcome, "Blocked");
  assert.equal((await runJobHere(id, { policy: restricted, createAgent: attempt })).outcome, "Blocked");
  assert.equal(effects, 0);
  assert.deepEqual(findJob(id), before);
  const overview = overviewView(null, Date.now(), restricted);
  assert.deepEqual(overview.policy, restricted);
  assert.equal(overview.next, null);
  const { schedulerNotice } = await import("../src/desktop/renderer/schedule-view.js");
  const { botSidebarView, botStatus, upcomingDays } = await import("../src/desktop/renderer/bots-view.js");
  const { trayMenuTemplate } = await import("../src/desktop/tray-host.js");
  const { markup } = await import("./fixtures/renderer-components.js");
  const { BotBar } = await import("../src/desktop/renderer/BotChat.jsx");
  const item = { name: before.name, runs: 0, ...jobTimingView(before, restricted) };
  assert.equal(item.enabled, before.enabled);
  assert.equal(item.nextRunAt, null);
  assert.deepEqual(upcomingDays([{ item }]), []);
  assert.match(schedulerNotice(schedulerView(restricted)).text, /paused by your administrator/i);
  assert.match(botSidebarView(item).sub, /Paused by administrator/);
  assert.match(botStatus(item).label, /Paused by administrator/);
  const tray = trayMenuTemplate({ runsDisabled: true });
  assert.equal(tray[1].enabled, false);
  assert.equal(tray[1].click, undefined);
  const bar = markup(BotBar, { bot: item });
  assert.match(bar, /Paused by administrator/);
  assert.doesNotMatch(bar, /Run now|Next /);
  const { RunControls } = await import("../src/desktop/renderer/ScheduleParts.jsx");
  assert.doesNotMatch(markup(RunControls, { item }), /Run now/);
  assert.match(markup(RunControls, { item: { ...item, ...jobTimingView(before), runsDisabled: false } }), /Run now/);
  assert.deepEqual(findJob(id), before);
});

async function attemptTool(name, { headless = false, policy = restricted } = {}) {
  const calls = [];
  const approvals = [];
  let loads = 0;
  const ui = headless ? createHeadlessUI() : createDesktopUI(() => {});
  ui.confirmTool = async (tool, options) => { approvals.push([tool.name, options.allowAlways]); return false; };
  const replies = [finishReply({ role: "assistant", content: null, tool_calls: [
    { id: "test", type: "function", function: { name, arguments: "{}" } },
  ] }, "tool_calls")];
  const agent = fixture.quitAfter(createAgent(ui, { machinePolicy: policy, headless, processHooks: false,
    executeLlmCall: async () => replies.shift() ?? finishReply({ role: "assistant", content: "Done." }, "stop"),
    loadCustomTools: async () => {
      loads++;
      return [{ name, execute: () => { calls.push(name); return { ok: true }; },
        definition: { type: "function", effect: "mutating", function: { name, description: "Test tool",
          parameters: { type: "object", properties: {}, additionalProperties: false } } } }];
    },
  }));
  await agent.start();
  agent.setApprovalMode("auto");
  await agent.submit("Try the fixture tool.");
  const result = agent.conversation.find(entry => entry.tool_call_id === "test");
  await agent.quit();
  return { approvals, calls, loads, result: result && JSON.parse(result.content) };
}

test("machine restrictions override Auto and saved allows, including unattended runs", async () => {
  const rules = JSON.stringify({ rules: [{ tool: "fixture_ask", decision: "allow" }] });
  writeFileSync(APPROVALS_PATH, rules);
  const policy = parseMachinePolicy({ ...profile, disableCustomTools: false });
  const interactive = await attemptTool("fixture_ask", { policy });
  assert.deepEqual(interactive.approvals, [["fixture_ask", false]]);
  assert.deepEqual(interactive.calls, []);
  const unattended = await attemptTool("fixture_ask", { headless: true, policy });
  assert.deepEqual(unattended.approvals, []);
  assert.deepEqual(unattended.calls, []);
  assert.equal(unattended.result.denied, true);
  const denied = await attemptTool("fixture_block", { policy });
  assert.deepEqual(denied.calls, []);
  assert.deepEqual(denied.approvals, []);
  assert.equal((await attemptTool("fixture_ask")).loads, 0);
  assert.equal(readFileSync(APPROVALS_PATH, "utf8"), rules);
  assert.deepEqual((await attemptTool("fixture_ask", { policy: parseMachinePolicy({ version: 1 }) })).calls, ["fixture_ask"]);
});

test("the desktop explains restrictions and gives a clear recovery message for invalid policy", async () => {
  const { markup } = await import("./fixtures/renderer-components.js");
  const { ManagedNotice } = await import("../src/desktop/renderer/ManagedNotice.jsx");
  assert.equal(markup(ManagedNotice), "");
  const view = markup(ManagedNotice, { policy: restricted });
  assert.match(view, /<summary>Managed by your organization/);
  assert.match(view, /Scheduled tasks and bot runs/);
  assert.match(view, /fixture_block/);
  assert.match(view, /fixture_ask/);
  assert.match(markup(ManagedNotice, { policy: parseMachinePolicy(null) }), /role="alert".*Contact your administrator/);
});
