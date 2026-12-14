// Slash commands (src/agent/commands.js, src/agent/command-catalog.js).

import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const fixture = mkdtempSync(join(tmpdir(), "edith-commands-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
delete process.env.MODEL_RUNTIME;
const { CONFIG_PATH, CONFIG_DIR, APPROVALS_PATH, PROVIDERS_PATH } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
mkdirSync(CONFIG_DIR, { recursive: true });
// LEARNING=off: these tests count model calls; a background learning review would add one.
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\nLEARNING=off\n";
function config(extra = "", base = baseConfig) { writeFileSync(CONFIG_PATH, base + extra); }
beforeEach(() => {
  config(); process.env.TOOL_MODE = "native"; process.env.MODEL = "fixture"; process.env.API_KEY = "fixture-not-a-secret";
  rmSync(APPROVALS_PATH, { force: true }); rmSync(PROVIDERS_PATH, { force: true });
});
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});
function mockUi() {
  const events = [];
  const ui = { events, viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash"]) ui[name] = (...args) => { events.push([name, ...args]); };
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  ui.confirmTool = async () => true;
  return ui;
}
const final = (text = "done") => finishReply({ role: "assistant", content: text }, "stop");
async function agentWith(api, tools = [], ui = mockUi(), extra = {}) {
  const agent = createAgent(ui, { executeLlmCall: api, loadCustomTools: async () => tools, ...extra });
  await agent.start();
  return { agent, ui };
}

// 23. A corrupt schedule file is set aside and said so, never thrown at the
// caller (#778): the tasks go on from the last good copy.
test("/schedule and the desktop schedule view say when the schedule file was set aside", async () => {
  const { SCHEDULE_PATH, CONFIG_DIR } = await import("../src/constants.js");
  const { scheduleView } = await import("../src/desktop/data.js");
  const { updateJobs } = await import("../src/schedule.js");
  const kept = () => readdirSync(CONFIG_DIR).filter((name) => name.startsWith("schedule.json.unreadable-"));
  updateJobs(() => [{ id: "kept1234", name: "Kept task", schedule: "every 1h", prompt: "Report.", enabled: true }]);
  writeFileSync(SCHEDULE_PATH, '{"jobs": [ {"id": "a"');
  try {
    const view = scheduleView();
    assert.deepEqual(view.jobs.map((job) => job.id), ["kept1234"], "from the last good copy");
    assert.equal(view.error, undefined);
    assert.equal(view.scheduler.fileNotice.kept, kept()[0]);
    assert.equal(typeof view.scheduler.fileNotice.folder, "string");
    assert.equal(typeof view.scheduler.blocked, "boolean");
    const { agent, ui } = await agentWith(async () => final());
    await agent.submit("/schedule");
    const shown = ui.events.filter(([name]) => name === "notice").map((event) => event[2]).join("\n");
    assert.match(shown, /could not be read, so Wingman carried on from its last good copy/);
    assert.ok(shown.includes(kept()[0]));
    assert.match(shown, /Kept task/);
    assert.match(shown, /scheduler/i);
    agent.quit();
  } finally {
    for (const name of [...kept(), "schedule.json", "schedule.json.bak"]) rmSync(join(CONFIG_DIR, name), { force: true });
  }
});

// 24. Every catalog command has a handler; unknown commands are refused.
test("the command catalog drives /help, the picker list and unknown-command checks", async () => {
  const { COMMANDS, COMMAND_DETAILS, HELP_TEXT } = await import("../src/agent/command-catalog.js");
  for (const entry of COMMANDS) assert(HELP_TEXT.includes(entry.helpUsage ?? entry.name), entry.name);
  assert(COMMAND_DETAILS.some(({ command }) => command === "/skills run"));
  const { agent, ui } = await agentWith(async () => final());
  await agent.submit("/help");
  assert(ui.events.some(([name, title, text]) => name === "notice" && title === "Wingman help" && text === HELP_TEXT));
  await agent.submit("/definitely-not-a-command");
  assert(ui.events.some(([name, title, text]) => name === "notice" && title === "Error" && /Unknown command: \/definitely-not-a-command/.test(text)));
  agent.quit();
});
