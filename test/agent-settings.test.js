// The Settings command's provider answers (src/agent/settings.js).

import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const fixture = mkdtempSync(join(tmpdir(), "edith-agent-settings-"));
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
// 12, 13, 21. Settings.
function settingsUi(choices, answer) {
  const ui = mockUi();
  ui.pickSetting = async () => choices.shift() ?? "close";
  ui.ask = async (question, secret, options = {}) => answer || options.initial || "";
  return ui;
}

test("an empty Settings API key answer keeps the current key and saves nothing", async () => {
  config("", "API_URL=https://fixture.invalid/v1\nMODEL=fixture\nTOOL_MODE=native\n");
  process.env.API_KEY = "environment-key";
  const { agent } = await agentWith(async () => final(), [], settingsUi(["api_key"], ""));
  await agent.submit("/settings");
  assert.doesNotMatch(readFileSync(CONFIG_PATH, "utf8"), /API_KEY/);
});

test("Settings model and tool-mode changes update the active saved provider", async () => {
  const { agent } = await agentWith(async () => final(), [], settingsUi(["model", "tool_mode"], "settings-model"));
  await agent.submit("/settings");
  const saved = JSON.parse(readFileSync(PROVIDERS_PATH, "utf8"));
  const active = saved.providers.find((provider) => provider.id === saved.active);
  assert.equal(active.models[0], "settings-model");
  assert.equal(active.toolMode, "bridge");
  assert.equal(agent.toolMode, "bridge");
  assert.match(readFileSync(CONFIG_PATH, "utf8"), /MODEL=settings-model/);
});

test("Settings model picker uses the injected model listing", async () => {
  const ui = settingsUi(["model_pick"], "");
  let listed = 0;
  ui.pickModel = async (models) => models[0];
  const { agent } = await agentWith(async () => final(), [], ui, { fetchAvailableModels: async () => { listed++; return ["picked-model"]; } });
  await agent.submit("/settings");
  assert.equal(listed, 1);
  assert.equal(process.env.MODEL, "picked-model");
});
