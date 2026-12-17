// The desktop app's main process: the open-chat list, what happens to chats
// when the window closes, and what the next window restores. No Electron:
// real agents, mock model clients, and everything under an isolated home.
import test, { after, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-desktop-main-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
// Finish loading before registering any tests. With a name filter, a gap
// between groups can otherwise run the fixture's after hook too early.
const { CONFIG_PATH, CONFIG_DIR, SESSION_DIR, ATTACHMENTS_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { createChatManager, createChatListStore, createReplayBuffer } = await import("../src/desktop/chats.js");
const { createBackgroundRegistry } = await import("../src/desktop/background.js");
const { createChat: createViewChat, hydrateChat, receiveChatEvent } = await import("../src/desktop/renderer/chat-store.js");
const { stageAttachmentsFromPaths, stageAttachmentFromBytes, unstageAttachment, MAX_ATTACHMENTS } = await import("../src/attachments.js");
const sessions = await import("../src/sessions.js");
const { searchSessions, refreshSessionIndex } = await import("../src/learning/session-index.js");
const { storeIncidents } = await import("../src/core/store.js");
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

// After each test every held reply is let go and every manager is quit, so a
// failed assertion cannot leave a task (and with it the test run) waiting. A
// manager finishing chats in the background only ends once their tasks have.
const managers = [], gates = [];
afterEach(async () => {
  for (const open of gates.splice(0)) open();
  for (const manager of managers.splice(0)) {
    await until(() => !manager.anyWorking(), "tasks ending").catch(() => {});
    await manager.quitAll({ timeoutMs: 500 }).catch(() => {});
  }
});

// One Wingman process: a chat manager over the saved list at listPath. Not
// started: the renderer's `ready` is manager.start().
function processOver(listPath, { reply = async () => final("ok"), ...options } = {}) {
  const events = [];
  const manager = createChatManager({
    createAgent, send: (event) => events.push(event), store: createChatListStore(listPath),
    agentDependencies: { executeLlmCall: (messages, _onText, signal) => reply(messages, signal), loadCustomTools: async () => [] },
    ...options,
  });
  managers.push(manager);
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

// --- Recovery turned off (#104) ---------------------------------------------

const sessionFiles = () => (existsSync(SESSION_DIR) ? readdirSync(SESSION_DIR).filter((name) => name.endsWith(".json")) : []);
const conversationText = (manager, id) => JSON.stringify(manager.get(id).agent.conversation);
const notFound = (events) => events.filter((event) => event.type === "message" && /could not be found/.test(event.entry.text));
// Every chat opened and done working. Only the shown chat starts at launch
// (#261): the others are opened here as a click on each would.
const settledDown = (manager) => {
  for (const chat of manager.list().chats) if (!chat.ready) manager.whenStarted(chat.id).catch(() => {});
  return manager.list().chats.every((chat) => chat.ready && chat.status !== "working");
};
// A reply held until the test lets it go.
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); gates.push(resolve); return { promise, resolve }; }
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    promise.then(resolve);
  });
}
const userSaid = (messages, text) => messages.some((message) => message.role === "user" && typeof message.content === "string" && message.content.includes(text));

test("with recovery off, quitting saves every conversation and the next start reopens them (#104)", async () => {
  config("RECOVERY_ENABLED=0\n");
  const { listPath } = setup();
  const old = await started(listPath);
  await old.manager.submit(old.first, "remember alpha").done;
  const second = old.manager.create().id;
  await old.manager.whenStarted(second);
  await old.manager.submit(second, "remember beta").done;
  old.manager.settle(old.first);
  assert.equal(sessionFiles().some((name) => name.startsWith("recovery-")), false, "recovery is off: no checkpoint is written");
  await old.manager.quitAll({ timeoutMs: 2000 });
  for (const chat of readList(listPath).chats) assert.ok(existsSync(join(SESSION_DIR, `${chat.sessionId}.json`)), `the list names a saved session for ${chat.title}`);

  const next = await started(listPath);
  await until(() => settledDown(next.manager), "every chat restored");
  assert.deepEqual(notFound(next.events), []);
  assert.match(conversationText(next.manager, old.first), /remember alpha/);
  assert.match(conversationText(next.manager, second), /remember beta/);
  assert.equal(next.manager.list().chats.find((chat) => chat.id === old.first).settled, true);
  // Nothing changed in this window: quitting does not save the same conversations again.
  const saves = sessionFiles().length;
  await next.manager.quitAll({ timeoutMs: 2000 });
  assert.equal(sessionFiles().length, saves, "an unchanged conversation is not saved twice");

  // A conversation that went on is saved again, and the list follows it.
  const third = await started(listPath);
  await until(() => settledDown(third.manager), "every chat restored again");
  await third.manager.submit(second, "and gamma").done;
  await third.manager.quitAll({ timeoutMs: 2000 });
  const last = await started(listPath);
  await until(() => settledDown(last.manager), "every chat restored a third time");
  assert.deepEqual(notFound(last.events), []);
  assert.match(conversationText(last.manager, second), /and gamma/);
  await last.manager.quitAll({ timeoutMs: 2000 });
});

test("with recovery off, a chat that finished in the background opens with its conversation (#104)", async () => {
  config("RECOVERY_ENABLED=0\n");
  const { listPath, directory } = setup();
  const live = new Set([2001, 2002]);
  const registry = (pid) => createBackgroundRegistry({ directory, pid, startedAt: Date.now(), alive: (owner) => live.has(owner) });
  const gate = deferred();
  const reply = async (messages, signal) => {
    if (userSaid(messages, "long task")) { await abortable(gate.promise, signal); return final("long task finished"); }
    return final("ok");
  };
  const old = await started(listPath, { reply, background: registry(2001), backgroundPollMs: 20 });
  const idle = old.manager.create().id;
  await old.manager.whenStarted(idle);
  await old.manager.submit(idle, "an idle conversation").done;
  old.manager.activate(old.first);
  old.manager.submit(old.first, "long task");
  await until(() => old.manager.get(old.first).agent.busy, "task running");
  let done = false;
  assert.equal(old.manager.drain({ onDone: () => { done = true; }, pollMs: 10 }), 1);
  gate.resolve();
  await until(() => done, "the closed window's process finishing");
  live.delete(2001);

  const next = await started(listPath, { reply, background: registry(2002), backgroundPollMs: 20 });
  await until(() => settledDown(next.manager), "every chat restored");
  assert.deepEqual(notFound(next.events), []);
  assert.match(conversationText(next.manager, old.first), /long task finished/, "the finished task's conversation");
  assert.match(conversationText(next.manager, idle), /an idle conversation/, "the chat that was idle when the window closed");
  await next.manager.quitAll({ timeoutMs: 2000 });
});

// --- Closing the window: what counts as work, and what the next one shows ----

const summaryOf = (manager, id) => manager.list().chats.find((chat) => chat.id === id);
const messagesOf = (events, id) => events.filter((event) => event.chatId === id && event.type === "message").map((event) => event.entry.text);
// Two processes that share a background folder: the closed window's and the next.
function twoProcesses() {
  const { listPath, directory } = setup();
  const live = new Set([3001, 3002]);
  const registry = (pid) => createBackgroundRegistry({ directory, pid, startedAt: Date.now(), alive: (owner) => live.has(owner) });
  return { listPath, directory, live, registry };
}
const holdThenFinish = (gate) => async (messages, signal) => {
  if (userSaid(messages, "long task")) { await abortable(gate.promise, signal); return final("long task finished"); }
  return final("ok");
};

test("after a restart the chat on screen is not marked unseen; the others that finished are (#33)", async () => {
  const env = twoProcesses();
  const gate = deferred();
  const old = await started(env.listPath, { reply: holdThenFinish(gate), background: env.registry(3001), backgroundPollMs: 20 });
  const other = old.manager.create({ activate: false }).id;
  await old.manager.whenStarted(other);
  for (const id of [old.first, other]) old.manager.submit(id, "long task");
  await until(() => [old.first, other].every((id) => old.manager.get(id).agent.busy), "both tasks running");
  assert.equal(old.manager.activeChatId, old.first);
  let done = false;
  assert.equal(old.manager.drain({ onDone: () => { done = true; }, pollMs: 10 }), 2);
  gate.resolve();
  await until(() => done, "the closed window's process finishing");
  env.live.delete(3001);

  const next = await started(env.listPath, { reply: holdThenFinish(gate), background: env.registry(3002), backgroundPollMs: 20 });
  assert.equal(next.manager.activeChatId, old.first);
  assert.equal(summaryOf(next.manager, old.first).unseen, false, "the window opens on this chat: it is seen");
  assert.equal(summaryOf(next.manager, other).unseen, true, "the other finished out of sight");
  await until(() => settledDown(next.manager), "every chat restored");
  assert.equal(summaryOf(next.manager, old.first).status, "idle");
  assert.equal(summaryOf(next.manager, other).status, "done");
  await next.manager.quitAll({ timeoutMs: 2000 });
});
test("a chat that only shows a picker is not background work when the window closes (#161)", async () => {
  const env = twoProcesses();
  const gate = deferred();
  const old = await started(env.listPath, { reply: holdThenFinish(gate), background: env.registry(3001), backgroundPollMs: 20 });
  // /settings in an empty chat: a picker is open, no task runs.
  old.manager.submit(old.first, "/settings");
  await until(() => summaryOf(old.manager, old.first).status === "awaiting_approval", "the settings picker");
  assert.equal(old.manager.anyWorking(), true, "an open prompt still holds back global settings changes");
  assert.equal(old.manager.anyTaskRunning(), false, "but there is no task to finish without the window");

  // Another chat does work, so the window's process stays to finish it.
  const worker = old.manager.create().id;
  await old.manager.whenStarted(worker);
  old.manager.submit(worker, "long task");
  await until(() => old.manager.get(worker).agent.busy, "task running");
  assert.equal(old.manager.anyTaskRunning(), true);
  let done = false;
  assert.equal(old.manager.drain({ onDone: () => { done = true; }, pollMs: 10 }), 1, "only the chat with a task continues");
  const record = JSON.parse(readFileSync(join(env.directory, "3001.json"), "utf8"));
  assert.deepEqual(record.chats.map((chat) => chat.id), [worker]);
  gate.resolve();
  await until(() => done, "the closed window's process finishing");
  env.live.delete(3001);

  const next = await started(env.listPath, { reply: holdThenFinish(gate), background: env.registry(3002), backgroundPollMs: 20 });
  await until(() => settledDown(next.manager), "every chat restored");
  const shown = summaryOf(next.manager, old.first);
  assert.deepEqual([shown.status, shown.outcome, shown.unseen], ["idle", null, false], "the picker's chat is an ordinary idle chat");
  assert.deepEqual(messagesOf(next.events, old.first).filter((text) => /could not be found|needed your answer/.test(text)), []);
  assert.match(conversationText(next.manager, worker), /long task finished/);
  await next.manager.quitAll({ timeoutMs: 2000 });
});


// --- A background record whose process is gone (#165) --------------------------

// --- Only the shown chat starts at launch (#261) --------------------------------

// createAgent that counts agent.start() and /resume, as a launch would run them.
function countingAgents() {
  const counts = { starts: 0, resumes: [] };
  const make = (ui, dependencies) => {
    const agent = createAgent(ui, dependencies);
    const { start, submit } = agent;
    agent.start = () => { counts.starts++; return start(); };
    agent.submit = (text, options) => { if (String(text).startsWith("/resume ")) counts.resumes.push(text); return submit(text, options); };
    return agent;
  };
  return { counts, make };
}

test("only the shown chat starts at launch; the others open their conversation when needed (#261)", async () => {
  const { listPath } = setup();
  const { sessionTitle, savedSessionInfo, loadSession } = await import("../src/sessions.js");
  const old = await started(listPath);
  await old.manager.submit(old.first, "remember alpha").done;
  const ids = [old.first];
  for (const word of ["beta", "gamma", "delta"]) {
    const id = old.manager.create().id;
    await old.manager.whenStarted(id);
    await old.manager.submit(id, `remember ${word}`).done;
    ids.push(id);
  }
  old.manager.activate(ids[1]);
  await old.manager.quitAll({ timeoutMs: 2000 });
  const saved = new Map(readList(listPath).chats.map((chat) => [chat.id, chat.sessionId]));

  const { counts, make } = countingAgents();
  const next = await started(listPath, { createAgent: make });
  assert.equal(next.first, ids[1], "the window opens on the chat it showed");
  await until(() => next.manager.get(ids[1]).agent.conversation.length > 0, "the shown chat's conversation");
  assert.equal(counts.starts, 1, "one agent.start()");
  assert.deepEqual(counts.resumes, [`/resume ${saved.get(ids[1])}`], "one /resume");
  const summaries = next.manager.list().chats;
  for (const id of [ids[0], ids[2], ids[3]]) {
    const summary = summaries.find((chat) => chat.id === id);
    assert.equal(summary.ready, false, "not opened yet");
    assert.equal(summary.status, "idle");
    assert.equal(summary.sessionId, saved.get(id), "it names the conversation it will reopen");
    assert.match(summary.title, /^remember /, "with its saved title");
  }

  // Renaming a chat not opened yet names its saved conversation at once.
  next.manager.rename(ids[3], "Q3 vendor review");
  assert.equal(savedSessionInfo(saved.get(ids[3])).title, "Q3 vendor review");
  assert.equal(counts.starts, 1);

  // History opening such a chat's conversation focuses that chat; nothing is duplicated.
  const opened = await next.manager.openSession(saved.get(ids[2]));
  assert.equal(opened.id, ids[2]);
  assert.equal(next.manager.list().chats.length, 4);
  assert.equal(next.manager.chatWithSession("not-a-session", { conversationId: savedSessionInfo(saved.get(ids[0])).conversationId })?.id, ids[0],
    "a chat not opened yet is found by its conversation too");
  await until(() => next.manager.get(ids[2]).agent.conversation.length > 0, "the opened chat's conversation");
  assert.match(conversationText(next.manager, ids[2]), /remember gamma/);
  assert.equal(counts.starts, 2);

  // Sending to a chat starts it first.
  await next.manager.whenStarted(ids[0]);
  next.manager.submit(ids[0], "and more");
  await until(() => /and more/.test(conversationText(next.manager, ids[0])) && !next.manager.get(ids[0]).agent.busy, "the reply");
  assert.match(conversationText(next.manager, ids[0]), /remember alpha/);

  // The renamed chat keeps its name when it opens, and its conversation is saved under it.
  next.manager.activate(ids[3]);
  await until(() => next.manager.get(ids[3]).agent.conversation.length > 0, "the renamed chat's conversation");
  assert.equal(next.manager.get(ids[3]).agent.conversationTitle, "Q3 vendor review");
  const { sessionId } = await next.manager.close(ids[3]);
  const record = loadSession(sessionId);
  assert.equal(record.title, "Q3 vendor review");
  assert.notEqual(record.title, sessionTitle(record.messages));
  assert.deepEqual(notFound(next.events), []);
  await next.manager.quitAll({ timeoutMs: 2000 });
});

test("a bot's chat restored at launch is given its owed run reports when it is opened (#261)", async () => {
  const { listPath } = setup();
  const botId = "abcdef12";
  // The run ends while Wingman is closed: only the next window owes its report.
  let runs = [];
  const bots = { find: (id) => (id === botId ? { id, name: "Inbox bot" } : null), session: () => null,
    reports: () => ({ runs, earlier: 0 }), post: (run) => ({ note: "Unattended run", text: run.report }), reported: () => {} };
  const old = await started(listPath, { bots });
  old.manager.openBot(botId);
  old.manager.activate(old.first);
  await old.manager.submit(old.first, "an ordinary chat").done;
  await old.manager.quitAll({ timeoutMs: 2000 });

  runs = [{ started: "2026-11-20T08:00:00.000Z", outcome: "Finished", report: "Inbox triaged: 4 replies drafted." }];
  const { counts, make } = countingAgents();
  const next = await started(listPath, { bots, createAgent: make });
  const botChat = next.manager.list().chats.find((chat) => chat.botId === botId);
  assert.equal(botChat.ready, false, "the bot's chat is not started at launch");
  assert.equal(counts.starts, 1);
  next.manager.openBot(botId);
  await until(() => /Inbox triaged/.test(conversationText(next.manager, botChat.id)), "the owed report placed in the bot's chat");
  assert.equal(counts.starts, 2);
  await next.manager.quitAll({ timeoutMs: 2000 });
});

test("a chat's name and Keep are saved with its conversation at once and survive a restart, recovery on or off (#209, #210)", async () => {
  const { loadSession, listSessions, groupSessionsByConversation } = await import("../src/sessions.js");
  for (const recovery of ["1", "0"]) {
    config(`RECOVERY_ENABLED=${recovery}\n`);
    const { listPath } = setup();
    const old = await started(listPath);
    await old.manager.submit(old.first, "can you help me with something").done;
    old.manager.rename(old.first, "Q3 vendor review");
    const named = loadSession(old.manager.get(old.first).agent.reopenSessionId);
    assert.deepEqual([named.title, named.customTitle], ["Q3 vendor review", true], `named at once (recovery ${recovery})`);
    assert.equal(old.manager.keep(old.first, true).kept, true);
    assert.equal(loadSession(old.manager.get(old.first).agent.reopenSessionId).kept, true);
    assert.throws(() => old.manager.keep(old.first, "yes"), /Invalid keep/);
    const empty = old.manager.create().id;
    await old.manager.whenStarted(empty);
    assert.throws(() => old.manager.keep(empty, true), /no conversation to keep/);
    await old.manager.close(empty);
    await old.manager.quitAll({ timeoutMs: 2000 });
    const row = groupSessionsByConversation(listSessions()).find((item) => item.ids.includes(readList(listPath).chats[0].sessionId));
    assert.deepEqual([row.title, row.kept], ["Q3 vendor review", true], "History lists it under its name, kept");

    const next = await started(listPath);
    await until(() => next.manager.get(old.first).agent.conversation.length > 0, "the conversation reopened");
    assert.equal(next.manager.get(old.first).agent.conversationTitle, "Q3 vendor review");
    const summary = next.manager.list().chats.find((chat) => chat.id === old.first);
    assert.deepEqual([summary.title, summary.kept], ["Q3 vendor review", true]);
    await next.manager.quitAll({ timeoutMs: 2000 });
  }
  config();
});

test("a background record that stops being refreshed is taken as dead although its PID answers (#165)", async () => {
  const { listPath, directory } = setup();
  const stuck = "chat-0000000000c3", old = "chat-0000000000d4";
  createChatListStore(listPath).save({ activeChatId: stuck, chats: [stuck, old].map((id) => ({ id, title: "Report", customTitle: true, sessionId: null, settled: false, settledAt: null, selection: null })) });
  // Two closed windows' processes were killed and Windows gave their PIDs to
  // long-lived programs: both PIDs answer. 4001 wrote a heartbeat that no
  // longer changes; 4003 is an older release, which wrote none.
  mkdirSync(directory, { recursive: true });
  const startedAt = Date.now();
  writeFileSync(join(directory, "4001.json"), JSON.stringify({ pid: 4001, startedAt, beat: startedAt, chats: [{ id: stuck, sessionId: null, done: false }] }));
  writeFileSync(join(directory, "4003.json"), JSON.stringify({ pid: 4003, startedAt, chats: [{ id: old, sessionId: null, done: false }] }));
  const background = createBackgroundRegistry({ directory, pid: 4002, startedAt, alive: () => true, staleAfterMs: 150 });
  const next = await started(listPath, { background, backgroundPollMs: 20 });
  assert.equal(summaryOf(next.manager, stuck).background, true, "at first sight the record looks alive");
  assert.throws(() => next.manager.close(stuck), /finishing its task in the background/);

  await until(() => !summaryOf(next.manager, stuck).background, "the stale record being given up");
  await until(() => messagesOf(next.events, stuck).some((text) => /ended without finishing/.test(text)), "the note about the lost task");
  assert.equal(existsSync(join(directory, "4001.json")), false, "the dead process's record is removed");
  assert.equal(summaryOf(next.manager, old).background, true, "a record without a heartbeat is judged by its PID alone, as before");
  await until(() => summaryOf(next.manager, stuck).ready && summaryOf(next.manager, stuck).status !== "working", "the chat opening");
  assert.equal((await next.manager.close(stuck)).closed, true, "the chat can be closed again");
});

test("a process finishing chats keeps refreshing its record, and a refreshed record stays alive (#165)", async () => {
  const { listPath, directory } = setup();
  const gate = deferred();
  const startedAt = Date.now();
  const old = await started(listPath, { reply: holdThenFinish(gate), background: createBackgroundRegistry({ directory, pid: 4011, startedAt, alive: () => true }) });
  old.manager.submit(old.first, "long task");
  await until(() => old.manager.get(old.first).agent.busy, "task running");
  let done = false;
  old.manager.drain({ onDone: () => { done = true; }, pollMs: 10, heartbeatMs: 30 });
  const beat = () => JSON.parse(readFileSync(join(directory, "4011.json"), "utf8")).beat;
  const first = beat();
  assert.equal(Number.isFinite(first), true, "the record carries a heartbeat");
  await until(() => beat() !== first, "the heartbeat being refreshed");

  // The next window gives a record up after 150 ms of reads without a new
  // heartbeat; this one is refreshed every 30 ms, so the chat stays in the
  // background.
  const background = createBackgroundRegistry({ directory, pid: 4012, startedAt, alive: () => true, staleAfterMs: 150 });
  const next = await started(listPath, { reply: holdThenFinish(gate), background, backgroundPollMs: 20 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(summaryOf(next.manager, old.first).background, true);
  gate.resolve();
  await until(() => done, "the closed window's process finishing");
  await until(() => !summaryOf(next.manager, old.first).background, "the finished chat opening");
  await until(() => /long task finished/.test(conversationText(next.manager, old.first)), "its conversation");
});

// --- The replay buffer when it trims (#34) ------------------------------------

// A buffer that keeps few events, fed like a chat feeds it (seq from 1).
function smallBuffer(events = 8) {
  const buffer = createReplayBuffer({ events, chars: 1_000_000 });
  let seq = 0;
  const push = (type, fields = {}) => buffer.push({ type, ...fields, chatId: "chat-0000000000e5", seq: ++seq });
  const say = (count, role = "EDITH") => { for (let i = 0; i < count; i++) push("message", { entry: { id: 1000 + seq, role, text: `line ${seq}` } }); };
  // The view a reloaded renderer builds from the snapshot.
  const view = () => hydrateChat(createViewChat("chat-0000000000e5"), { chatId: "chat-0000000000e5", seq, ...buffer.view() });
  return { buffer, push, say, view, seq: () => seq };
}
const COMMANDS = [{ name: "/new", description: "Start a new conversation" }];
const types = (buffer) => buffer.view().events.map((event) => event.type);

test("a trimmed snapshot still starts with the command list and the chat's meta (#34)", () => {
  const { buffer, push, say, view } = smallBuffer();
  push("initialize", { commands: COMMANDS });
  push("meta", { meta: { approvalMode: "ask" }, model: "first-model" });
  push("state", { phase: "Ready", busy: false });
  say(10);
  push("meta", { meta: { approvalMode: "auto" }, model: "second-model" });
  say(30);
  const snapshot = buffer.view();
  assert.equal(snapshot.truncated, true);
  assert.ok(snapshot.events.length <= 8 + 6, "what is kept beside the newest events is a handful of state events");
  assert.ok(snapshot.events.every((event, index) => index === 0 || event.seq > snapshot.events[index - 1].seq), "still in order");
  const chat = view();
  assert.deepEqual(chat.commands, COMMANDS, "slash commands are known, so /new typed during a task is refused, not sent as a correction");
  assert.deepEqual(chat.meta, { approvalMode: "auto" }, "the latest meta: the mode switch shows");
  assert.equal(chat.model, "second-model");
  assert.equal(chat.phase, "Ready");
  assert.equal(chat.entries[0].id, "truncated", "the view still says earlier messages are not shown");
});

test("a snapshot trimmed in the middle of a run keeps the run, its running steps and its prompt (#34)", () => {
  const { buffer, push, say, view } = smallBuffer();
  push("initialize", { commands: COMMANDS });
  push("meta", { meta: { approvalMode: "ask" }, model: "m" });
  push("run-start");
  push("state", { phase: "Delegating", busy: true });
  push("plan", { plan: [{ text: "Collect the figures", status: "in_progress" }] });
  push("step-start", { id: 1, label: "Delegate: research" });
  push("step-start", { id: 2, label: "Read a.txt", parent: 1, agent: "research" });
  push("step-finish", { id: 2, ok: true, summary: "3 lines", detail: "" });
  push("follow-up", { status: "queued", text: "also check b.txt" });
  push("prompt", { id: 77, kind: "confirm", title: "Allow this action?" });
  push("prompt", { id: 78, kind: "confirm", title: "Allow this other action?" });
  push("dismiss-prompt", { id: 77 });
  say(20, "THINKING");
  push("step-start", { id: 3, label: "Read b.txt", parent: 1, agent: "research" });
  assert.equal(buffer.view().truncated, true);
  assert.equal(types(buffer).includes("run-start"), true);

  let chat = view();
  assert.ok(chat.currentTurn, "the run in progress is a turn");
  assert.deepEqual([chat.phase, chat.busy], ["Delegating", true]);
  assert.deepEqual(chat.plan, [{ text: "Collect the figures", status: "in_progress" }]);
  assert.equal(chat.prompt?.id, 78, "the approval still waiting, not the one already answered");
  assert.deepEqual(chat.followUp, { text: "also check b.txt" });
  const steps = chat.entries.filter((entry) => entry.role === "STEP");
  assert.deepEqual(steps.map((step) => [step.id, step.label, step.status, step.parent ?? null]),
    [["step-1", "Delegate: research", "running", null], ["step-3", "Read b.txt", "running", "step-1"]],
    "the delegate step still running is there for its child to nest under; the finished child is not brought back");
  assert.ok(steps.every((step) => step.turnId === chat.currentTurn), "no step falls outside a turn (#168)");
  // The run ends after the reload: its steps settle with it.
  const seq = chat.seq + 1;
  chat = receiveChatEvent(chat, { type: "finished", outcome: "Stopped", chatId: chat.id, seq });
  assert.equal(chat.currentTurn, null);
  assert.equal(chat.entries.some((entry) => entry.status === "running"), false);
});

test("what a finished run left behind is not kept, and a reset keeps only the command list (#34)", () => {
  const { buffer, push, say, view } = smallBuffer();
  push("initialize", { commands: COMMANDS });
  push("run-start");
  push("step-start", { id: 1, label: "A step that was stopped" });
  push("follow-up", { status: "queued", text: "never read" });
  push("prompt", { id: 5, kind: "confirm" });
  push("dismiss-prompt", { id: 5 });
  push("finished", { outcome: "Stopped" });
  push("state", { phase: "Ready", busy: false });
  say(30);
  assert.deepEqual(types(buffer).filter((type) => type !== "message"), ["initialize", "state"]);
  const chat = view();
  assert.deepEqual([chat.currentTurn, chat.prompt, chat.followUp, chat.busy], [null, null, null, false]);
  assert.equal(chat.entries.some((entry) => entry.role === "STEP"), false);

  // /new after the buffer trimmed: the command list is sent once, at start.
  push("reset");
  push("meta", { meta: { approvalMode: "ask" }, model: "m" });
  assert.deepEqual(types(buffer), ["initialize", "reset", "meta"]);
  assert.equal(buffer.view().truncated, false);
  assert.deepEqual(view().commands, COMMANDS);
});

test("steps that never finish cannot make the kept state grow without limit (#34)", () => {
  const { buffer, push } = smallBuffer();
  push("initialize", { commands: COMMANDS });
  push("run-start");
  for (let id = 1; id <= 500; id++) push("step-start", { id, label: `Step ${id}` });
  const kept = buffer.view().events;
  assert.ok(kept.length <= 8 + 2 + 64, `kept ${kept.length} events`);
  assert.equal(kept.at(-1).id, 500);
});

// --- Attaching several files (#32) ---------------------------------------------

const storedCopies = () => (existsSync(ATTACHMENTS_DIR) ? readdirSync(ATTACHMENTS_DIR, { recursive: true }).filter((name) => /\.txt$/.test(String(name))).length : 0);
function sourceFiles(count, label) {
  return Array.from({ length: count }, (_, index) => {
    const path = join(fixture, `${label}-${index}.txt`);
    writeFileSync(path, `contents of ${label} ${index}`);
    return path;
  });
}

test("the file picker refuses an oversized selection before copying and ignores a closed chat", async () => {
  const { manager, first } = await started(setup().listPath);
  const files = sourceFiles(MAX_ATTACHMENTS + 1, "picked");
  const copies = storedCopies();
  await assert.rejects(manager.pickAttachments(first, async () => ({ filePaths: files })), /At most 10 attachments per message/);
  assert.equal(storedCopies(), copies);
  assert.equal(manager.get(first).staged.size, 0);
  const cancelled = await manager.pickAttachments(first, async () => ({ canceled: true, filePaths: files }));
  assert.deepEqual(cancelled, []);

  const other = manager.create().id;
  const picker = Promise.withResolvers();
  const pending = manager.pickAttachments(other, () => picker.promise);
  await manager.close(other);
  picker.resolve({ filePaths: files.slice(0, 1) });
  assert.deepEqual(await pending, []);
  assert.equal(storedCopies(), copies);

  const added = await manager.pickAttachments(first, async () => ({ filePaths: files.slice(0, MAX_ATTACHMENTS) }));
  assert.deepEqual(added.map(file => file.id), [...manager.get(first).staged.keys()]);
  assert.equal(storedCopies(), copies + MAX_ATTACHMENTS);
  const last = Promise.withResolvers();
  const closing = manager.pickAttachments(first, () => last.promise);
  await manager.quitAll({ timeoutMs: 500 });
  last.resolve({ filePaths: files.slice(0, 1) });
  assert.deepEqual(await closing, []);
  assert.equal(storedCopies(), copies);
});

for (const command of ["/skills run ticket-triage Classify this queue", "/author-skill sort-queue Sort these messages"]) {
  test(`${command.split(" ")[0]} includes the files submitted with the command`, async () => {
    let request;
    const { manager, first } = await started(setup().listPath, { reply: async messages => {
      request = JSON.stringify(messages);
      return final("Ready");
    } });
    const file = stageAttachmentFromBytes(manager.get(first).staged, "queue.txt", Buffer.from("Request number 9124"));
    await manager.submit(first, command, [file]).done;
    const [message] = manager.get(first).agent.conversation;
    assert.deepEqual(message.attachments?.map(item => item.name), ["queue.txt"]);
    assert.match(request, /Request number 9124/);
  });
}

test("only messages and commands that use files take them from the composer", async () => {
  const { acceptsAttachments } = await import("../src/message-input.js");
  for (const text of ["", "Read it", "/LEARN", "/continue now", " /Skills  RUN\tmy-skill task", "/author-skill sort-files"]) {
    assert.equal(acceptsAttachments(text), true, text);
  }
  for (const text of ["/mode plan", "/status", "/unknown", "/btw help", "/skills list", "/skills running", "/learn-more"]) {
    assert.equal(acceptsAttachments(text), false, text);
  }
});

test("an overlong draft leaves the message, held notes and attachments available for a retry", async () => {
  const { manager, first } = await started(setup().listPath);
  const chat = manager.get(first);
  const file = stageAttachmentFromBytes(chat.staged, "note.txt", Buffer.from("A note"));
  const tooLong = "x".repeat(50_001);
  await assert.rejects(manager.submitDraft(first, tooLong), /50,000/);
  await manager.handBackNote(first, "Time changed");
  await assert.rejects(manager.submitDraft(first, tooLong.slice(1), [file.id]), /50,000/);
  assert.deepEqual(chat.heldNotes, ["Time changed"]);
  assert.equal(chat.staged.get(file.id), file);
  assert.equal(chat.agent.conversation.length, 0);
  await manager.submitDraft(first, "Confirm it", [file.id]);
  await until(() => !manager.anyWorking());
  assert.match(chat.agent.conversation[0].content, /^Time changed\n\nConfirm it/);
  assert.equal(chat.agent.conversation[0].attachments[0].name, "note.txt");
  assert.equal(chat.staged.size, 0);
});

test("the desktop releases files only once the agent accepts them, before the reply arrives", async () => {
  const blocked = Promise.withResolvers();
  gates.push(() => blocked.resolve());
  const { manager, first } = await started(setup().listPath, { reply: async () => { await blocked.promise; return final("done"); } });
  const chat = manager.get(first);
  const file = stageAttachmentFromBytes(chat.staged, "brief.txt", Buffer.from("Meeting notes"));
  for (const command of ["/mode auto", "/unknown", "/continue", "/skills run no-such-workflow check", "/author-skill !"]) {
    await assert.rejects(manager.submitDraft(first, command, [file.id]), /attach|files/i);
    assert.equal(chat.staged.get(file.id), file);
    assert.equal(chat.agent.conversation.length, 0);
  }
  await assert.rejects(manager.submitDraft(first, "Read both", [file.id, file.id]), /attach/i);
  await manager.submitDraft(first, "/skills run ticket-triage Read this brief", [file.id]);
  assert.equal(chat.staged.size, 0);
  assert.equal(chat.agent.busy, true);
  assert.equal(chat.agent.conversation[0].attachments[0].name, "brief.txt");
  blocked.resolve();
  await until(() => !manager.anyWorking());
  await assert.rejects(manager.submitDraft(first, "Again", [file.id]), /no longer available/);
});

test("a file that disappears before the user message is recorded cannot take a note or draft with it", async () => {
  const { manager, first } = await started(setup().listPath);
  const chat = manager.get(first);
  await manager.submit(first, "Earlier task").done;
  const previousCount = chat.agent.conversation.length;
  assert.equal(chat.agent.sessionSnapshot().openTask, null);
  const file = stageAttachmentFromBytes(chat.staged, "late.txt", Buffer.from("Meeting notes"));
  await manager.handBackNote(first, "The schedule changed");
  rmSync(file.path);
  await assert.rejects(manager.submitDraft(first, "Read this", [file.id]), /files|attachment/i);
  assert.deepEqual(chat.heldNotes, ["The schedule changed"]);
  assert.equal(chat.staged.get(file.id), file);
  assert.equal(chat.agent.conversation.length, previousCount);
  assert.equal(chat.agent.sessionSnapshot().openTask, null, "the missing file cannot reopen a completed task");
});

test("files attached together are staged together or not at all (#32)", () => {
  const staged = new Map();
  const [kept] = stageAttachmentsFromPaths(staged, sourceFiles(1, "kept"));
  assert.deepEqual([...staged.keys()], [kept.id]);
  const copies = storedCopies();

  // Ten files dropped at once, the last of which cannot be attached (a folder).
  const folder = join(fixture, "a-folder");
  mkdirSync(folder);
  assert.throws(() => stageAttachmentsFromPaths(staged, [...sourceFiles(4, "partial"), folder]), /is not a file/);
  assert.deepEqual([...staged.keys()], [kept.id], "nothing from the failed call takes up a slot");
  assert.equal(storedCopies(), copies, "and its copies are removed");

  // More files than there is room for: refused before anything is copied.
  assert.throws(() => stageAttachmentsFromPaths(staged, sourceFiles(MAX_ATTACHMENTS, "many")), /At most 10 attachments per message/);
  assert.equal(storedCopies(), copies);
  assert.equal(staged.size, 1);

  // What fits is staged, in order, and the chat is full after it.
  const added = stageAttachmentsFromPaths(staged, sourceFiles(MAX_ATTACHMENTS - 1, "fits"));
  assert.deepEqual([...staged.keys()], [kept.id, ...added.map((attachment) => attachment.id)]);
  assert.deepEqual(added.map((attachment) => attachment.name), Array.from({ length: MAX_ATTACHMENTS - 1 }, (_, index) => `fits-${index}.txt`));
  const full = storedCopies();
  assert.throws(() => stageAttachmentFromBytes(staged, "pasted.txt", Buffer.from("pasted")), /At most 10 attachments per message/);
  assert.equal(storedCopies(), full, "a pasted file that does not fit is not stored either");
  staged.delete(kept.id);
  assert.equal(stageAttachmentFromBytes(staged, "pasted.txt", Buffer.from("pasted")).name, "pasted.txt");
  assert.equal(staged.size, MAX_ATTACHMENTS);
});

// --- The session index after a session is removed (#190) ----------------------

const indexPath = join(CONFIG_DIR, "index", "sessions.json");
const indexText = () => (existsSync(indexPath) ? readFileSync(indexPath, "utf8") : "");
const indexedIds = () => Object.keys(JSON.parse(indexText()).docs);
const conversation = (text, reply = "Done.") => ({ messages: [{ role: "user", content: text }, { role: "assistant", content: reply }] });

test("deleting a conversation removes its title and words from the session index (#190)", () => {
  for (const name of sessionFiles()) rmSync(join(SESSION_DIR, name));
  const letter = sessions.saveSession(conversation("Draft my resignation letter to Contoso", "Here is a draft about leaving.")).id;
  const plan = sessions.saveSession(conversation("Plan the quarterly offsite")).id;
  assert.equal(searchSessions("resignation Contoso").results[0].session_id, letter);
  assert.match(indexText(), /resignation/);

  sessions.deleteSession(letter);
  assert.doesNotMatch(indexText(), /resignation|contoso/i, "nothing of the deleted conversation stays on disk in the index");
  assert.deepEqual(indexedIds(), [plan], "the other session's entry is untouched");
  assert.equal(refreshSessionIndex().changed, 0, "and the index needs no repair afterwards");

  // An index this version cannot read is not left behind with the title in it.
  const secret = sessions.saveSession(conversation("Notes for the Fabrikam severance call")).id;
  writeFileSync(indexPath, JSON.stringify({ version: 1, docs: { [secret]: { title: "Notes for the Fabrikam severance call", tf: { fabrikam: 1 } } } }));
  sessions.deleteSession(secret);
  assert.doesNotMatch(indexText(), /fabrikam/i);
  // Deleting before any search ever built an index is not an error.
  rmSync(indexPath, { force: true });
  sessions.deleteSession(plan);
  assert.equal(existsSync(indexPath), false);
});

test("sessions removed by pruning leave the session index too (#190)", (t) => {
  for (const name of sessionFiles()) rmSync(join(SESSION_DIR, name));
  rmSync(indexPath, { force: true });
  // Scheduled runs: only the newest of a job are kept. A run's id carries its
  // start to the millisecond, and back-to-back saves on a fast disk share one,
  // which leaves "newest" undecided; real runs of one job are never that close.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const runs = ["first", "second", "third"].map((word) => {
    t.mock.timers.tick(1000);
    return sessions.saveSession(conversation(`Scheduled digest ${word}unique`), { scheduledJob: "job12345" }).id;
  });
  t.mock.timers.reset();
  // Conversations past History's budget (here 10): the oldest that are not kept go.
  const budget = { conversations: 10, bytes: Number.MAX_SAFE_INTEGER };
  const records = Array.from({ length: budget.conversations + 2 }, (_, index) => {
    const id = `recovery-${sessions.makeSessionId(new Date(Date.UTC(2026, 0, 1, 0, 0, index)))}`;
    sessions.saveRecovery(conversation(`Recovered topic number${index}unique`), id, "owner-token");
    sessions.releaseRecovery(id, "owner-token");
    return id;
  });
  refreshSessionIndex();
  const before = indexedIds();
  assert.ok(runs.every((id) => before.includes(id)));

  sessions.pruneScheduledSessions("job12345", 1);
  sessions.pruneRecoverySessions({ openChats: new Set(), limits: budget });
  const left = sessionFiles().map((name) => name.slice(0, -5)).sort();
  assert.ok(left.length < before.length, "pruning removed sessions");
  assert.deepEqual(indexedIds().sort(), left, "the index lists exactly the sessions still on disk");
  assert.doesNotMatch(indexText(), /firstunique|secondunique/);
  assert.equal(left.includes(runs[2]), true);
  assert.deepEqual(records.filter((id) => left.includes(id)), records.slice(2), "the two oldest went");
});

// --- A streamed reply rebuilt from the replay buffer (#394) -------------------

test("a streamed reply rebuilt from the replay buffer shows once, and the buffer's size cap holds (#394)", async () => {
  const { createDesktopUI } = await import("../src/desktop/ui.js");
  const buffer = createReplayBuffer({ events: 5000, chars: 1000 });
  let seq = 0;
  // Like chats.js forward(): a shallow copy, no clone.
  const ui = createDesktopUI((event) => buffer.push({ ...event, chatId: "chat-0000000000e5", seq: ++seq }));
  const entry = ui.message("EDITH", "");
  ui.append(entry, "Hello ");
  ui.append(entry, "world");
  ui.flush();
  const chat = hydrateChat(createViewChat("chat-0000000000e5"), { chatId: "chat-0000000000e5", seq, ...buffer.view() });
  assert.equal(chat.entries.at(-1).text, "Hello world", "not 'Hello worldHello world'");
  assert.equal(entry.text, "Hello world", "the caller's entry still grows");
  for (let i = 0; i < 40; i++) {
    const next = ui.message("EDITH", "");
    ui.append(next, "x".repeat(100));
    ui.flush();
  }
  const kept = buffer.view().events.reduce((sum, event) => sum + (event.type === "append" ? event.text.length : 0)
    + (event.type === "message" ? event.entry.text.length : 0), 0);
  assert.ok(kept <= 1000, `the buffer keeps at most its character limit (kept ${kept})`);
});

// --- An open-chat list that cannot be read (#497) -------------------------------

// The damaged lists set aside beside the list (desktop-chats.json.unreadable-<time>), oldest first.
const setAsideLists = (path) => readdirSync(dirname(path)).filter((name) => name.startsWith(`${basename(path)}.unreadable-`)).sort()
  .map((name) => readFileSync(join(dirname(path), name), "utf8"));

test("an unreadable open-chat list is set aside, not replaced by an empty one (#497)", async () => {
  for (const broken of ['{"version":1,"chats":[{"id":"chat-0000000000a1","tit', '{"version":7,"chats":"later"}']) {
    const { listPath } = setup();
    writeFileSync(listPath, broken);
    const { manager } = await started(listPath);
    manager.activate(manager.activeChatId);
    assert.deepEqual(setAsideLists(listPath), [broken], "the list is kept beside the new one");
    assert.equal(readList(listPath).chats.length, 1, "a fresh list is written for the new chat");
    await manager.quitAll({ timeoutMs: 500 });
  }
});

// #909: the list is a store (src/core/store.js).
test("a second damaged open-chat list does not replace the first one set aside, and each is reported (#909)", () => {
  const { listPath } = setup();
  const reported = () => storeIncidents().filter((incident) => incident.store === "desktop-chats").length;
  const before = reported();
  for (const broken of ["FIRST damaged list", "SECOND damaged list"]) {
    writeFileSync(listPath, broken);
    assert.equal(createChatListStore(listPath).load(), null);
  }
  assert.deepEqual(setAsideLists(listPath), ["FIRST damaged list", "SECOND damaged list"]);
  assert.equal(reported() - before, 2, "reported as store_unreadable, by the store's name");
});

test("saving the open-chat list keeps top-level fields this release does not know, as 6.4 reads it (#909)", () => {
  const { listPath } = setup();
  writeFileSync(listPath, JSON.stringify({ version: 1, activeChatId: null, chats: [], futureTopLevel: { kept: true } }));
  const store = createChatListStore(listPath);
  assert.deepEqual(store.load(), { activeChatId: null, chats: [] });
  store.save({ activeChatId: "chat-0000000000a1", chats: [{ id: "chat-0000000000a1", title: "One" }] });
  assert.deepEqual(readList(listPath), { version: 1, activeChatId: "chat-0000000000a1", chats: [{ id: "chat-0000000000a1", title: "One" }], futureTopLevel: { kept: true } });
  assert.equal(store.load().chats[0].title, "One");
});


test("an open-chat list path that is not a readable file is left alone (#497)", async () => {
  const { listPath } = setup();
  // A folder where the list should be: reading fails with EISDIR (not ENOENT),
  // and it cannot be renamed over by a file either.
  mkdirSync(listPath);
  const store = createChatListStore(listPath);
  assert.equal(store.load(), null);
  assert.throws(() => store.save({ activeChatId: null, chats: [] }), /could not be read/);
  rmSync(listPath, { recursive: true, force: true });
});

// --- Staged attachments that are removed or never sent (#501) ----------------------

test("a removed attachment's copy is deleted, and closing a chat deletes the copies it never sent (#501)", async () => {
  const staged = new Map();
  const [first, second] = stageAttachmentsFromPaths(staged, sourceFiles(2, "removed"));
  assert.equal(unstageAttachment(staged, first.id), true);
  assert.equal(existsSync(first.path), false);
  assert.deepEqual([...staged.keys()], [second.id]);
  assert.equal(unstageAttachment(staged, "not-staged"), false);

  const { listPath } = setup();
  const { manager, first: chatId } = await started(listPath);
  const other = manager.create().id;
  const chat = manager.get(other);
  const [abandoned] = stageAttachmentsFromPaths(chat.staged, sourceFiles(1, "abandoned"));
  const sent = stageAttachmentFromBytes(manager.get(chatId).staged, "kept.txt", Buffer.from("kept"));
  await manager.close(other);
  assert.equal(existsSync(abandoned.path), false, "the closed chat's unsent file is gone");
  assert.equal(existsSync(sent.path), true, "another chat's staged file stays");
  await manager.quitAll({ timeoutMs: 500 });
  assert.equal(existsSync(sent.path), false, "quitting discards what was never sent");
});
