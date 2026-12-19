// The chat manager's parts outside src/desktop/chats.js (#264): the replay
// buffer and open-chat list store, bot run reports, the background handoff,
// the session rules main.js's handlers call (resumeInto,
// deleteConversation) and the provider rules (providers-controller.js).
// No Electron: fakes, or real agents with mock model replies in an isolated home.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-chats-split-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR, SESSION_DIR } = await import("../src/constants.js");
mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { listSessions, groupSessionsByConversation } = await import("../src/sessions.js");
const chats = await import("../src/desktop/chats.js");
const { createReplayBuffer } = await import("../src/desktop/chats/replay-buffer.js");
const { createChatListStore, validSelection } = await import("../src/desktop/chats/chat-list-store.js");
const { createBotReports } = await import("../src/desktop/chats/bot-reports.js");
const { createBackgroundHandoff, BACKGROUND_NOTES } = await import("../src/desktop/chats/background-handoff.js");
const { createProvidersController } = await import("../src/desktop/providers-controller.js");
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  removeTreeSync(fixture);
});

const final = (text) => finishReply({ role: "assistant", content: text }, "stop");
async function until(condition, label = "condition") {
  for (let i = 0; i < 600; i++) { if (condition()) return; await new Promise((resolve) => setTimeout(resolve, 5)); }
  throw new Error(`Timed out waiting for ${label}`);
}

// --- The modules moved out of chats.js -------------------------------------------

test("the replay buffer and list store are their own modules, still exported by chats.js", () => {
  assert.equal(chats.createReplayBuffer, createReplayBuffer);
  assert.equal(chats.createChatListStore, createChatListStore);
  assert.equal(chats.validSelection, validSelection);
  const buffer = createReplayBuffer({ events: 2, chars: 1000 });
  for (let seq = 1; seq <= 3; seq++) buffer.push({ type: "message", seq, entry: { id: seq, text: `m${seq}` } });
  const view = buffer.view();
  assert.equal(view.truncated, true);
  assert.deepEqual(view.events.map((event) => event.seq), [2, 3]);
  const path = join(fixture, "list.json");
  const store = createChatListStore(path);
  assert.equal(store.load(), null);
  store.save({ activeChatId: "chat-0123456789ab", chats: [{ id: "chat-0123456789ab", title: "One", selection: { providerId: "local", model: " m " } }, { id: "bad" }] });
  assert.deepEqual(store.load().chats.map((chat) => [chat.id, chat.title, chat.selection]), [["chat-0123456789ab", "One", { providerId: "local", model: "m" }]]);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).version, 1);
});

test("extra bot sessions survive an earlier desktop rewriting the list without doubling up", () => {
  const path = join(fixture, "extra.json");
  const row = i => ({ id: "chat-" + String(i).padStart(12, "0"), botId: String(i).padStart(8, "0") });
  const common = row(1), active = row(2), first = { ...row(3), sessionId: "first" };
  writeFileSync(path, JSON.stringify({ version: 1, activeChatId: active.id, chats: [common, first],
    moreChats: [common, { ...row(4), botId: common.botId }, active, { ...row(5), sessionId: "first" }, null] }));
  const restored = createChatListStore(path).load();
  assert.equal(restored.activeChatId, active.id);
  assert.deepEqual(restored.chats.map(chat => chat.id), [common.id, first.id, active.id]);
});

// A chat as the bot reports and background handoff see it.
function fakeChat(id, fields = {}) {
  const messages = [], posts = [], quits = [];
  return {
    id, botId: null, closing: null, background: null, starting: false, restoreSessionId: null, unseen: false, lastOutcome: null, lastActivity: 0,
    unrecordedRuns: [], reportedRuns: new Set(), posts, messages, quits,
    ui: { prompting: false, message: (role, text) => messages.push([role, text]), cancelModal() {} },
    agent: { ready: true, busy: false, conversation: [{}], recoveryId: `rec-${id}`, postMessage: (post) => { posts.push(post); return true; },
      quit: async () => { quits.push(id); }, persistConversation: () => `saved-${id}`, cancel() {} },
    ...fields,
  };
}

test("bot run reports are placed in an idle bot chat, oldest first, and wait while it works", () => {
  const chat = fakeChat("chat-aaaaaaaaaaaa", { botId: "0123abcd" });
  const open = new Map([[chat.id, chat]]);
  let working = true, persisted = 0, statuses = 0;
  const reported = [];
  const bots = {
    reports: () => ({ runs: [{ started: "2026-01-01T00:00:00Z", outcome: "Finished", report: "one" }, { started: "2026-01-02T00:00:00Z", outcome: "Failed", report: "two" }], earlier: 0 }),
    post: (run) => ({ note: run.started, text: run.report }),
    reported: (id, started) => reported.push([id, started]),
  };
  const reports = createBotReports({ chats: open, bots, botChat: (id) => [...open.values()].find((item) => item.botId === id) ?? null,
    isWorking: () => working, isQuitting: () => false, activeChatId: () => "chat-bbbbbbbbbbbb", now: () => 42,
    persistList: () => { persisted++; return true; }, emitStatus: () => { statuses++; } });
  assert.equal(reports.deliverRunReports(chat), 0, "nothing while the chat works");
  working = false;
  assert.equal(reports.deliverBotReports(), 2);
  assert.deepEqual(chat.posts.map((post) => [post.label, post.text]), [["RUN REPORT", "one"], ["RUN REPORT", "two"]]);
  assert.deepEqual(reported.map(([, started]) => started), ["2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z"]);
  assert.equal(chat.lastOutcome, "Needs attention", "the newest run did not finish");
  assert.equal(chat.unseen, true);
  assert.equal(reports.deliverRunReports(chat), 0, "each run is reported once");
  assert.ok(persisted >= 1 && statuses >= 1);
  // A run that left no record is kept for the open chat; a closed chat waits.
  assert.equal(reports.botRunFinished("0123abcd", { outcome: "Timed out", report: "late", recorded: false }), true);
  assert.equal(chat.posts.at(-1).text, "late");
  assert.equal(reports.botRunFinished("ffffffff", { outcome: "Finished" }), false);
});

test("the background handoff finishes idle chats at once and tells the next window what happened", async () => {
  const idle = fakeChat("chat-aaaaaaaaaaaa");
  const busy = fakeChat("chat-bbbbbbbbbbbb");
  const open = new Map([[idle.id, idle], [busy.id, busy]]);
  const published = [], recorded = [];
  let quitting = false, done = 0, kept = 0;
  const handoffs = createBackgroundHandoff({
    chats: open, background: { publish: (entries) => published.push(entries), stopRequests: () => [], others: () => [], remove() {} },
    pollMs: 1000, now: () => 1, loadSession: () => ({}), isWorking: (chat) => chat.agent.busy, hasTask: (chat) => chat.agent.busy,
    titleOf: (chat) => chat.id, reportRun: () => {}, recordChat: (action) => recorded.push(action), persistList: () => {}, emitStatus: () => {},
    keepIdleConversations: () => { kept++; }, shutdownComputer: async () => {}, ensureStarted: async () => {}, run: async () => {}, restoreConversation: async () => {},
    isConfigured: () => true, activeChatId: () => idle.id, markQuitting: () => { quitting = true; },
  });
  busy.agent.busy = true;
  assert.equal(handoffs.drain({ onDone: () => { done++; }, pollMs: 5 }), 1);
  assert.equal(quitting, true);
  assert.equal(kept, 1);
  assert.equal(handoffs.draining, true);
  assert.equal(handoffs.drainingChat(busy.id), true);
  assert.equal(handoffs.drainingChat(idle.id), false);
  await until(() => idle.quits.length === 1, "the idle chat quits");
  busy.agent.busy = false;
  await until(() => done === 1, "draining ends");
  assert.deepEqual(published.at(-1), [{ id: busy.id, sessionId: `saved-${busy.id}`, done: true, reason: null }]);
  assert.deepEqual(recorded, ["background_start", "background_done"]);
  // The next window's notes.
  const next = fakeChat("chat-cccccccccccc");
  handoffs.noteHandoff(next, { done: false });
  assert.equal(next.backgroundNote, "exited");
  assert.equal(next.lastOutcome, "Needs attention");
  assert.match(BACKGROUND_NOTES.exited, /ended without finishing/);
  assert.equal(handoffs.handoffSession({ sessionId: "later" }, "listed"), "later", "the session the other process saved last");
});

// --- Save, Resume and Delete (main.js's handlers call these) ---------------------------

const conversations = {
  all: () => groupSessionsByConversation(listSessions()).map(({ id, ids }) => ({ id, ids })),
  history: () => groupSessionsByConversation(listSessions()).map(({ id, ids }) => ({ id, ids })),
};

async function managerWithSessions() {
  let sessionsChanged = 0;
  const manager = chats.createChatManager({
    createAgent, send: () => {}, conversations, onSessionsChanged: () => { sessionsChanged++; },
    agentDependencies: { executeLlmCall: async () => final("ok"), loadCustomTools: async () => [] },
  });
  const first = manager.start();
  await until(() => manager.configured && manager.get(first).agent.ready, "first chat start");
  return { manager, first, changes: () => sessionsChanged };
}

test("Save, Resume and Delete keep their rules in the chat manager", async () => {
  const { manager, first, changes } = await managerWithSessions();
  await manager.submit(first, "remember the blue folder").done;
  const before = changes();
  const listed = new Set(conversations.all().map((item) => item.id));
  await manager.command(first, "/save", { housekeeping: true });
  const savedId = conversations.all().find((item) => !listed.has(item.id))?.id;
  assert.ok(savedId, "the new save is listed");
  assert.ok(changes() > before, "History hears of it");

  // Resuming a session another chat shows activates that chat instead.
  const { id: second } = manager.create();
  await manager.whenStarted(second);
  const recovery = manager.get(first).agent.recoveryId;
  assert.deepEqual(await manager.resumeInto(second, recovery), { chatId: first });
  assert.equal(manager.activeChatId, first);

  // Bad requests are refused before anything runs.
  await assert.rejects(manager.resumeInto(second, "../outside"), /Invalid session ID\./);
  await assert.rejects(manager.resumeInto(second, savedId, { here: "yes" }), /Invalid resume option\./);
  await assert.rejects(manager.deleteConversation(second, "a b"), /Invalid session ID\./);

  // A session from another workspace needs Resume here, in Resume and Open alike.
  const file = join(SESSION_DIR, `${savedId}.json`);
  const saved = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...saved, workspace: join(fixture, "elsewhere"), conversationId: `${saved.conversationId}-moved` }));
  await assert.rejects(manager.resumeInto(second, savedId), /belongs to a different workspace/);
  await assert.rejects(manager.openSession(savedId), /belongs to a different workspace/);
  assert.deepEqual(await manager.resumeInto(second, savedId, { here: true }), { chatId: second });
  assert.ok(manager.get(second).agent.conversation.some((message) => message.content === "remember the blue folder"));

  // Delete removes every record of the conversation from History.
  const { id: third } = manager.create();
  await manager.whenStarted(third);
  const target = conversations.history().find((item) => item.ids.includes(recovery));
  assert.ok(target);
  await manager.close(first);
  assert.equal(await manager.deleteConversation(third, recovery), true);
  assert.ok(!conversations.history().some((item) => item.ids.some((id) => target.ids.includes(id))));
  await manager.quitAll({ timeoutMs: 2000 });
});

// --- Providers ------------------------------------------------------------------------

// A fake provider store (src/providers.js) and chat manager.
// inUse: what working chats use ({ ids, usesDefault }, see providersInUse).
function providerFixture({ working = false, configured = true, inUse = { ids: [], usesDefault: false } } = {}) {
  const providers = new Map([
    ["local", { id: "local", name: "Local", kind: "api", apiUrl: "http://127.0.0.1:1/v1", apiKey: "k" }],
    ["keyless", { id: "keyless", name: "Keyless", kind: "api", apiUrl: "http://127.0.0.1:2/v1", apiKey: "" }],
  ]);
  const calls = [];
  let active = "local";
  const store = {
    providersView: () => ({ active, providers: [...providers.keys()] }),
    findProvider: (id) => { const found = providers.get(id); if (!found) throw new Error("Unknown provider."); return found; },
    saveProviderAsync: async (fields) => { calls.push(["save", fields.id]); const saved = { ...providers.get(fields.id), ...fields }; providers.set(saved.id, saved); return saved; },
    deleteProviderAsync: async (id) => { calls.push(["delete", id]); providers.delete(id); },
    enableProviderAsync: async (id) => calls.push(["enable", id]),
    activateProviderAsync: async (id, model) => { active = id; calls.push(["activate", id, model]); return { ...providers.get(id), model }; },
    providerConfigValues: (provider) => ({ API_URL: provider.apiUrl, MODEL: provider.model }),
    readProviders: () => ({ providers: [...providers.values()] }),
    setProviderCatalogAsync: async (id, models) => calls.push(["catalog", id, models]),
    setBalancingAsync: async (enabled) => calls.push(["balance", enabled]),
    setProviderWindowAsync: async (id, model, tokens) => calls.push(["window", id, model, tokens]),
  };
  const used = [];
  const settingsChat = { id: "chat-aaaaaaaaaaaa", agent: { useProvider: (provider) => used.push(provider) } };
  const chats = {
    configured,
    assertNoneWorking: () => { if (working) throw new Error("Finish or stop the tasks in every chat first."); },
    providersInUse: ({ except = null } = {}) => ({ ids: new Set(inUse.ids), usesDefault: inUse.usesDefault && except !== inUse.defaultChat }),
    settingsChat: () => settingsChat,
    setModel: (chatId, selection) => calls.push(["setModel", chatId, selection]),
    afterSettingsChange: () => calls.push(["after"]),
  };
  const saved = [], env = { MODEL: "m1" };
  const controller = createProvidersController({ chats, store, env, saveConfig: async (values) => { saved.push(values); },
    listModels: async (_client, apiUrl) => (apiUrl.endsWith(":1/v1") ? ["m1", "m2", 7] : Promise.reject(new Error("down"))),
    checkFields: (fields, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
      setTimeout(() => resolve({ ok: true, fields }), 20);
    }) });
  return { controller, calls, used, saved, env };
}

test("provider rules: validation, idle checks and keys", async () => {
  const { controller, calls } = providerFixture();
  await assert.rejects(() => controller.save({ id: "Bad Id" }), /Invalid provider\./);
  await assert.rejects(() => controller.save({ id: "local", secret: "x" }), /Invalid provider\./);
  await assert.rejects(() => controller.save({ id: "local", kind: "claude" }), /Choose a model when changing the active provider’s connection type\./);
  await assert.rejects(() => controller.useModel("local", " "), /Choose a model\./);
  await assert.rejects(() => controller.useModel("keyless", "m1"), /Keyless has no saved API key/);
  await assert.rejects(() => controller.remove("../x"), /Invalid provider\./);
  assert.deepEqual(await controller.enable("local"), { active: "local", providers: ["local", "keyless"] });
  assert.deepEqual(calls, [["enable", "local"], ["after"]]);
  // The provider in use changes only while no chat works; another one any time.
  const busy = providerFixture({ working: true });
  await assert.rejects(() => busy.controller.save({ id: "local", apiUrl: "http://127.0.0.1:3/v1" }), /Finish or stop the tasks in every chat first\./);
  await busy.controller.save({ id: "keyless", apiKey: "new" });
  assert.deepEqual(busy.calls, [["save", "keyless"], ["after"]]);
  await assert.rejects(() => busy.controller.useModel("local", "m2"), /Finish or stop the tasks/, "the default changes only while idle");
});

test("saving the provider in use applies it at once", async () => {
  const { controller, used } = providerFixture();
  await controller.save({ id: "local", apiUrl: "http://127.0.0.1:9/v1" });
  assert.deepEqual(used, [{ id: "local", name: "Local", kind: "api", apiUrl: "http://127.0.0.1:9/v1", apiKey: "k", model: "m1" }]);
});

test("use-model: a chat's model saves the default too; without a chat the default changes", async () => {
  const perChat = providerFixture({ working: true });
  await perChat.controller.useModel("local", " m2 ", "chat-bbbbbbbbbbbb");
  assert.deepEqual(perChat.calls, [["setModel", "chat-bbbbbbbbbbbb", { providerId: "local", model: "m2" }], ["activate", "local", "m2"], ["after"]]);
  assert.deepEqual(perChat.saved, [{ API_URL: "http://127.0.0.1:1/v1", MODEL: "m2" }]);
  assert.equal(perChat.env.MODEL, "m2");
  const global = providerFixture();
  await global.controller.useModel("local", "m2");
  assert.deepEqual(global.used.map((provider) => provider.model), ["m2"]);
  assert.deepEqual(global.saved, [], "the default is saved by activateProvider");
  // Before setup finishes there is no chat model: the default changes.
  const setup = providerFixture({ configured: false });
  await setup.controller.useModel("local", "m2", "chat-bbbbbbbbbbbb");
  assert.ok(!setup.calls.some(([name]) => name === "setModel"));
});

test("a provider a working chat chose is neither edited nor deleted until that chat is idle (#901)", async () => {
  const busy = providerFixture({ inUse: { ids: ["keyless"], usesDefault: false } });
  await assert.rejects(busy.controller.remove("keyless"), /A chat is working with Keyless. Finish or stop its task/);
  await assert.rejects(busy.controller.save({ id: "keyless", apiUrl: "http://127.0.0.1:7/v1" }), /A chat is working with Keyless/);
  assert.deepEqual(busy.calls, [], "nothing was saved or deleted");
  // Another provider, and a new one, are still saved while that chat works.
  await busy.controller.save({ name: "New", apiUrl: "http://127.0.0.1:8/v1" });
  await busy.controller.remove("local");
  assert.deepEqual(busy.calls.filter(([name]) => name !== "after"), [["save", undefined], ["delete", "local"]]);
});

test("a chat's own model leaves the default alone while another chat works on the default (#901)", async () => {
  const { controller, calls, saved, env } = providerFixture({ inUse: { ids: [], usesDefault: true, defaultChat: "chat-cccccccccccc" } });
  await controller.useModel("local", "m2", "chat-bbbbbbbbbbbb");
  assert.deepEqual(calls, [["setModel", "chat-bbbbbbbbbbbb", { providerId: "local", model: "m2" }], ["after"]]);
  assert.deepEqual(saved, []);
  assert.equal(env.MODEL, "m1", "the working chat's next round keeps its endpoint and model");
  // The chat that works on the default itself may switch it.
  const own = providerFixture({ inUse: { ids: [], usesDefault: true, defaultChat: "chat-bbbbbbbbbbbb" } });
  await own.controller.useModel("local", "m2", "chat-bbbbbbbbbbbb");
  assert.equal(own.env.MODEL, "m2");
});

test("Settings, AI model sets one model's context window, checked first (#742)", async () => {
  const { controller, calls } = providerFixture();
  assert.deepEqual(await controller.setWindow("local", "m1", 131_072), { active: "local", providers: ["local", "keyless"] });
  assert.deepEqual(await controller.setWindow("local", "m1", null), { active: "local", providers: ["local", "keyless"] });
  assert.deepEqual(calls, [["window", "local", "m1", 131_072], ["after"], ["window", "local", "m1", null], ["after"]]);
  await assert.rejects(controller.setWindow("local", "m1", "131072"), /Enter the window in tokens\./);
  await assert.rejects(controller.setWindow("local", "m1", 1.5), /Enter the window in tokens\./);
  assert.equal(calls.length, 4, "nothing saved for a refused value");
});

test("model lists, load balancing and connection checks", async () => {
  const { controller, calls } = providerFixture();
  assert.deepEqual(await controller.models("local"), ["m1", "m2"]);
  await assert.rejects(controller.setBalancing("on"), /Invalid setting\./);
  assert.deepEqual((await controller.setBalancing(true)).failed, [], "only providers with a key are listed");
  assert.deepEqual(calls.filter(([name]) => name === "balance"), [["balance", true]]);
  assert.deepEqual(await controller.setBalancing(false), { view: { active: "local", providers: ["local", "keyless"] }, failed: [] });
  await assert.rejects(controller.check({ id: "local", toolMode: "native" }), /Invalid provider\./);
  const older = controller.check({ apiUrl: "http://127.0.0.1:1/v1" });
  const newer = controller.check({ apiUrl: "http://127.0.0.1:2/v1" });
  await assert.rejects(older, /A newer connection check started\./);
  assert.deepEqual((await newer).fields, { apiUrl: "http://127.0.0.1:2/v1" });
});
