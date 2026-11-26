// The desktop app's main process: the open-chat list, what happens to chats
// when the window closes, and what the next window restores. No Electron:
// real agents, mock model clients, and everything under an isolated home.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-desktop-main-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { createChatManager, createChatListStore } = await import("../src/desktop/chats.js");
mkdirSync(CONFIG_DIR);
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
const config = (extra = "") => writeFileSync(CONFIG_PATH, baseConfig + extra);
beforeEach(() => config());
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

const final = (text) => finishReply({ role: "assistant", content: text }, "stop");
async function until(condition, label = "condition") {
  for (let i = 0; i < 600; i++) { if (condition()) return; await new Promise((resolve) => setTimeout(resolve, 5)); }
  throw new Error(`Timed out waiting for ${label}`);
}

let run = 0;
// A place for one test's open-chat list and background records.
function setup() {
  run++;
  return { listPath: join(fixture, `chats-${run}.json`), directory: join(fixture, `background-${run}`) };
}
const readList = (path) => JSON.parse(readFileSync(path, "utf8"));

// One EDITH process: a chat manager over the saved list at listPath. Not
// started: the renderer's `ready` is manager.start().
function processOver(listPath, { reply = async () => final("ok"), ...options } = {}) {
  const events = [];
  const manager = createChatManager({
    createAgent, send: (event) => events.push(event), store: createChatListStore(listPath),
    agentDependencies: { executeLlmCall: (messages, _onText, signal) => reply(messages, signal), loadCustomTools: async () => [] },
    ...options,
  });
  return { manager, events };
}
async function started(listPath, options) {
  const { manager, events } = processOver(listPath, options);
  const first = manager.start();
  await until(() => manager.configured && manager.get(first).agent.ready, "first chat start");
  return { manager, events, first };
}

test("closing the window before the renderer is ready leaves the saved chat list as it was (#102)", async () => {
  for (const leave of ["quitAll", "drain"]) {
    const { listPath } = setup();
    const saved = { activeChatId: "chat-0000000000b2", chats: [
      { id: "chat-0000000000a1", title: "Tax return", customTitle: true, sessionId: "recovery-one", settled: true, settledAt: 5, selection: null },
      { id: "chat-0000000000b2", title: "Errands", customTitle: false, sessionId: null, settled: false, settledAt: null, selection: null },
    ] };
    createChatListStore(listPath).save(saved);
    const before = readFileSync(listPath, "utf8");
    // The window closes (or Ctrl+C arrives) while the page is still loading.
    const { manager } = processOver(listPath);
    assert.equal(manager.anyWorking(), false);
    if (leave === "quitAll") await manager.quitAll({ timeoutMs: 500 });
    else await new Promise((resolve) => manager.drain({ onDone: resolve, pollMs: 5 }));
    assert.equal(readFileSync(listPath, "utf8"), before, `${leave} before ready must not rewrite the list`);
    // The next start still shows both chats.
    const next = processOver(listPath);
    next.manager.start();
    assert.deepEqual(next.manager.list().chats.map((chat) => [chat.id, chat.title, chat.settled]),
      [["chat-0000000000a1", "Tax return", true], ["chat-0000000000b2", "Errands", false]]);
    assert.equal(next.manager.activeChatId, "chat-0000000000b2");
    await next.manager.quitAll({ timeoutMs: 500 });
  }
});
