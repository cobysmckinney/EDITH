// The agent context contract (src/agent/agent-contract.js): each module in
// AGENT_MODULES returns the functions it shares, createAgent puts them on ctx,
// and every ctx.<name>(...) call in the agent modules names one of them.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-contract-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { createAgent, AGENT_MODULES } = await import("../src/agent.js");
const { createAgentContext } = await import("../src/agent/agent-state.js");
const { installAgentModules, contextFunctionNames } = await import("../src/agent/agent-contract.js");
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

function mockUi() {
  const ui = { viewMode: "splash" };
  for (const name of ["setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "beginRun", "endRun", "setMeta"]) ui[name] = () => {};
  ui.message = () => ({});
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  return ui;
}
const dependencies = () => ({ executeLlmCall: async () => { throw new Error("no model in this test"); }, loadCustomTools: async () => [],
  processHooks: false, computerSession: { reset() {}, shutdown() {} } });
// A context with every module installed, and the contract that resulted.
function installedContext(modules = AGENT_MODULES) {
  const ctx = createAgentContext(mockUi(), dependencies());
  const contract = installAgentModules(ctx, modules);
  return { ctx, contract };
}

// The agent's sources: src/agent.js and every module in src/agent/.
function agentSources() {
  const directory = new URL("../src/agent/", import.meta.url);
  return [["agent.js", readFileSync(new URL("../src/agent.js", import.meta.url), "utf8")],
    ...readdirSync(directory).filter((file) => file.endsWith(".js")).map((file) => [file, readFileSync(new URL(file, directory), "utf8")])];
}

test("every module shares functions under its own name, and no function is shared twice", () => {
  const { ctx, contract } = installedContext();
  try {
    assert.deepEqual(Object.keys(contract), ["agent-state", ...AGENT_MODULES.map(({ name }) => name)]);
    const shared = Object.values(contract).flat();
    assert.equal(new Set(shared).size, shared.length);
    for (const [name, names] of Object.entries(contract)) assert.ok(names.length > 0, name);
    assert.deepEqual(contextFunctionNames(ctx), [...shared].sort());
  } finally { ctx.stopForegroundUpdates(); }
});

test("every ctx.<name>(...) call in the agent names a function some module shares", () => {
  const { ctx } = installedContext();
  try {
    // createAgent adds this one itself, after installing the modules.
    const provided = new Set([...contextFunctionNames(ctx), "unregisterComputerUser"]);
    const unknown = [];
    for (const [file, source] of agentSources()) {
      for (const match of source.matchAll(/\bctx\.([A-Za-z_$][\w$]*)(?:\?\.)?\(/g)) {
        if (!provided.has(match[1])) unknown.push(`${file}: ctx.${match[1]}(`);
      }
    }
    assert.deepEqual(unknown, []);
  } finally { ctx.stopForegroundUpdates(); }
});

test("installing refuses a module that shares nothing, a non-function or a name already taken", () => {
  const install = (shared) => [{ name: "fixture", install: () => shared }];
  const ctx = createAgentContext(mockUi(), dependencies());
  assert.throws(() => installAgentModules(ctx, install({})), /fixture shares no functions/);
  assert.throws(() => installAgentModules(ctx, install({ value: 1 })), /fixture shares value, which are not functions/);
  assert.throws(() => installAgentModules(ctx, install({ display: () => {} })), /fixture shares display, which ctx already has/);
  assert.throws(() => installAgentModules(ctx, [{ name: "a", install: () => ({ shared() {} }) }, { name: "b", install: () => ({ shared() {} }) }]),
    /b shares shared, which ctx already has/);
});

test("createAgent installs every module and starts complete", async () => {
  const agent = createAgent(mockUi(), dependencies());
  try {
    assert.equal(typeof agent.submit, "function");
    assert.equal(agent.busy, false);
  } finally { agent.quit(); }
});

test("agent modules call shared functions directly, never with optional chaining", () => {
  const { ctx } = installedContext();
  try {
    const shared = new Set(contextFunctionNames(ctx));
    const optional = [];
    for (const [file, source] of agentSources()) {
      for (const match of source.matchAll(/ctx\.([A-Za-z_$][\w$]*)\?\.\(/g)) {
        if (shared.has(match[1])) optional.push(`${file}: ctx.${match[1]}?.(`);
      }
    }
    assert.deepEqual(optional, []);
  } finally { ctx.stopForegroundUpdates(); }
});
