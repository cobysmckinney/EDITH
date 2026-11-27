// The agent context contract (src/agent/agent-contract.js): createAgent
// installs every module in AGENT_MODULES and refuses to start when a
// function the modules share is missing.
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
const { AGENT_CONTRACT, REQUIRED_CTX_FUNCTIONS, assertAgentContract, missingContextFunctions } = await import("../src/agent/agent-contract.js");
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
const functionNames = (ctx) => Object.keys(ctx).filter((key) => typeof ctx[key] === "function").sort();

// A context with every module installed except the one named.
function contextWithout(skipped) {
  const ctx = createAgentContext(mockUi(), dependencies());
  for (const { name, install } of AGENT_MODULES) if (name !== skipped) install(ctx);
  return ctx;
}

test("every agent module has its contract entry, and no function is declared twice", () => {
  const modules = AGENT_MODULES.map(({ name }) => name);
  assert.deepEqual([...modules].sort(), Object.keys(AGENT_CONTRACT).filter((name) => name !== "agent-state").sort());
  assert.equal(new Set(REQUIRED_CTX_FUNCTIONS).size, REQUIRED_CTX_FUNCTIONS.length);
  for (const name of modules) assert.ok(AGENT_CONTRACT[name].length > 0, name);
});

test("the contract lists exactly the functions the modules install", () => {
  const ctx = contextWithout(null);
  try {
    assert.doesNotThrow(() => assertAgentContract(ctx));
    assert.deepEqual(functionNames(ctx), [...REQUIRED_CTX_FUNCTIONS].sort());
  } finally { ctx.stopForegroundUpdates(); }
});

test("leaving out any one module makes the agent refuse to start, naming what is missing", () => {
  for (const { name } of AGENT_MODULES) {
    const ctx = contextWithout(name);
    try {
      assert.deepEqual(missingContextFunctions(ctx), AGENT_CONTRACT[name], name);
      assert.throws(() => assertAgentContract(ctx), (error) => error.message.includes(`ctx is missing ${AGENT_CONTRACT[name].join(", ")}.`), name);
    } finally { ctx.stopForegroundUpdates?.(); }
  }
});

test("createAgent checks the contract and still starts complete", async () => {
  const agent = createAgent(mockUi(), dependencies());
  try {
    assert.equal(typeof agent.submit, "function");
    assert.equal(agent.busy, false);
  } finally { agent.quit(); }
});

test("agent modules call contract functions directly, never with optional chaining", () => {
  const directory = new URL("../src/agent/", import.meta.url);
  const sources = [["agent.js", readFileSync(new URL("../src/agent.js", import.meta.url), "utf8")],
    ...readdirSync(directory).filter((file) => file.endsWith(".js")).map((file) => [file, readFileSync(new URL(file, directory), "utf8")])];
  const optional = [];
  for (const [file, source] of sources) {
    for (const match of source.matchAll(/ctx\.([A-Za-z_$][\w$]*)\?\.\(/g)) {
      if (REQUIRED_CTX_FUNCTIONS.includes(match[1])) optional.push(`${file}: ctx.${match[1]}?.(`);
    }
  }
  assert.deepEqual(optional, []);
});
