// The agent engine's task bookkeeping: the unknown-effect retry gate and its
// release by an inspection, the task record's compaction, the saved
// conversation's own limits as a compaction trigger, follow-ups for a task
// that continued by itself, unattended approval refusals, and the feature
// flag that keeps a tool out of the task record.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-task-engine-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR, APPROVALS_PATH, MAX_SESSION_BYTES, MAX_SESSION_MESSAGES } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { createTaskEvidence, validTaskEvidence, taskOutcome } = await import("../src/task-evidence.js");
const { exceedsStorage, fitRequestHistory, shortenEarlierResults } = await import("../src/context.js");
const sessions = await import("../src/sessions.js");
const { createHeadlessUI } = await import("../src/headless-ui.js");
const { createChatManager } = await import("../src/desktop/chats.js");
const { FEATURE_UNRECORDED_TOOLS, unrecordedTools } = await import("../src/features/index.js");
mkdirSync(CONFIG_DIR, { recursive: true });
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
function config(extra = "") { writeFileSync(CONFIG_PATH, baseConfig + extra); }
beforeEach(() => { config(); rmSync(APPROVALS_PATH, { force: true }); });
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

function mockUi(extra = {}) {
  const events = [];
  const ui = { events, viewMode: "splash" };
  for (const name of ["setMeta", "setState", "focusInput", "activity", "follow", "append", "cancelModal", "notice", "close", "showSplash", "beginRun", "endRun"]) ui[name] = (...args) => { events.push([name, ...args]); };
  ui.message = (...args) => { events.push(["message", ...args]); return {}; };
  ui.enterConversation = () => { ui.viewMode = "conversation"; };
  ui.reset = () => { ui.viewMode = "splash"; };
  ui.confirmTool = async () => true;
  return Object.assign(ui, extra);
}
function custom(name, execute, effect) {
  return { name, execute, definition: { type: "function", ...(effect ? { effect } : {}), function: { name, description: "Fixture operation", parameters: { type: "object", properties: {}, additionalProperties: false } } } };
}
let callSerial = 0;
const call = (name, args = {}) => finishReply({ role: "assistant", content: null, tool_calls: [{ id: `call-${++callSerial}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
const final = (text = "done") => finishReply({ role: "assistant", content: text }, "stop");
const toolResults = (agent) => agent.conversation.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }
async function until(condition, label, ms = 8_000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// --- Tools a feature keeps out of the task record (#129) --------------------

test("a feature keeps a tool out of the task record with evidence: false; tool-dispatch names no feature tool", () => {
  assert.ok(FEATURE_UNRECORDED_TOOLS.has("bot_notebook"));
  assert.ok(!FEATURE_UNRECORDED_TOOLS.has("bot_update"));
  const definition = (name, extra = {}) => ({ type: "function", ...extra, function: { name } });
  assert.deepEqual([...unrecordedTools([{ definitions: [definition("keeps_notes", { evidence: false }), definition("acts")] }, {},
    { definitions: [definition("flagged_true", { evidence: true })] }])], ["keeps_notes"]);
  const dispatch = readFileSync(new URL("../src/agent/tool-dispatch.js", import.meta.url), "utf8");
  assert.doesNotMatch(dispatch, /bot_notebook/);
});

test("a call to a tool declared with evidence: false leaves no action in the task record", async () => {
  // The bots feature's tool, called outside any bot run: the handler refuses
  // the unknown id, and either way the task record stays empty.
  let round = 0;
  const agent = createAgent(mockUi(), { executeLlmCall: async () => (round++ === 0 ? call("bot_notebook", { id: "bot-missing", notebook: "- note" }) : final()),
    loadCustomTools: async () => [] });
  await agent.start();
  await agent.submit("Save the lesson");
  assert.equal(toolResults(agent).length, 1);
  assert.deepEqual(agent.sessionSnapshot().taskEvidence.actions, []);
  agent.quit();
});
