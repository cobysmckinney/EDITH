// Chats that keep working after their window closes (or Wingman restarts into
// an update), and a newer window that shows them and opens each one when it
// is done. Two chat managers stand in for the two processes: real agents,
// mock model clients, separate background registries.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-background-"));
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
const { createChatManager, createChatListStore, BACKGROUND_PHASE } = await import("../src/desktop/chats.js");
const { createBackgroundRegistry } = await import("../src/desktop/background.js");
mkdirSync(CONFIG_DIR);
writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n");
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

const final = (text) => finishReply({ role: "assistant", content: text }, "stop");
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    promise.then(resolve);
  });
}
const userSaid = (messages, text) => messages.some((message) => message.role === "user" && typeof message.content === "string" && message.content.includes(text));
async function until(condition, label = "condition") {
  for (let i = 0; i < 600; i++) { if (condition()) return; await new Promise((resolve) => setTimeout(resolve, 5)); }
  throw new Error(`Timed out waiting for ${label}`);
}

let run = 0;
// One "process": a chat manager with its own registry identity (pid).
async function processWith(reply, { pid, alive, directory, listPath, tools = [], onRun, now, store = createChatListStore(listPath) }) {
  const events = [];
  const manager = createChatManager({
    createAgent, send: (event) => events.push(event), store, backgroundPollMs: 20, onRun, now,
    background: createBackgroundRegistry({ directory, pid, startedAt: Date.now(), alive }),
    agentDependencies: { executeLlmCall: (messages, _onText, signal) => reply(messages, signal), loadCustomTools: async () => tools },
  });
  const first = manager.start();
  await until(() => manager.configured && manager.get(first).agent.ready, "first chat start");
  return { manager, events, first };
}
function setup() {
  run++;
  const directory = join(fixture, `background-${run}`);
  const live = new Set([1001, 1002]);
  return { directory, live, listPath: join(fixture, `chats-${run}.json`), alive: (pid) => live.has(pid) };
}
const summaryOf = (manager, id) => manager.list().chats.find((chat) => chat.id === id);
const conversationText = (manager, id) => JSON.stringify(manager.get(id).agent.conversation);

async function backgroundResult({ active = false } = {}) {
  const env = setup();
  const store = createChatListStore(env.listPath);
  const id = "chat-000000000041", other = "chat-000000000042";
  store.save({ activeChatId: active ? id : other, chats: [{ id, sessionId: null }, { id: other }] });
  const owner = createBackgroundRegistry({ ...env, pid: 1001, startedAt: Date.now() });
  const { saveSession } = await import("../src/sessions.js");
  const result = saveSession({ messages: [{ role: "user", content: "background result" }], model: "fixture", toolMode: "native" });
  const publish = done => owner.publish([{ id, done, sessionId: done ? result.id : null }]);
  const listed = () => store.load().chats.find(chat => chat.id === id).sessionId;
  return { env, store, id, owner, result, publish, listed };
}

test("startup records a finished background chat before removing its owner's result", async (t) => {
  const { env, result, publish, listed } = await backgroundResult();
  publish(true);
  env.live.delete(1001);
  const fresh = await processWith(async () => final("ok"), { ...env, pid: 1002 });
  t.after(() => fresh.manager.quitAll());
  assert.equal(listed(), result.id);
  assert.equal(existsSync(join(env.directory, "1001.json")), false);
});

test("an unsaved handoff survives until the open-chat list can be written", async (t) => {
  const { env, store, result, publish, listed } = await backgroundResult();
  publish(true);
  env.live.delete(1001);
  let blocked = true;
  const flaky = { load: store.load, save(data) { if (blocked) throw new Error("disk full"); store.save(data); } };
  const fresh = await processWith(async () => final("ok"), { ...env, pid: 1002, store: flaky });
  t.after(() => fresh.manager.quitAll());
  const file = join(env.directory, "1001.json");
  assert.equal(existsSync(file), true);
  blocked = false;
  await until(() => !existsSync(file), "handoff retry");
  assert.equal(listed(), result.id);
});

test("the list keeps the result while the new window is still resuming a background chat", async (t) => {
  const { env, id, owner, result, publish, listed } = await backgroundResult({ active: true });
  publish(false);
  const fresh = await processWith(async () => final("ok"), { ...env, pid: 1002 });
  const agent = fresh.manager.get(id).agent, submit = agent.submit, gate = deferred();
  t.after(async () => { gate.resolve(); await fresh.manager.quitAll(); });
  let restoring = false;
  agent.submit = async (...args) => { restoring = true; await gate.promise; return submit(...args); };
  publish(true);
  await until(() => restoring, "new window to start resuming");
  assert.equal(listed(), result.id);
  assert.deepEqual(owner.takenChats(), [id]);
  fresh.manager.create({ activate: false });
  assert.equal(listed(), result.id, "a concurrent save must not forget the chat being restored");
  gate.resolve();
  await until(() => conversationText(fresh.manager, id).includes("background result"), "result to load");
});

test("closing the window keeps a working chat going; the next window opens it when it is done", async () => {
  const env = setup();
  const gate = deferred();
  const reply = async (messages, signal) => {
    if (userSaid(messages, "long task")) { await abortable(gate.promise, signal); return final("long task finished"); }
    return final("ok");
  };
  const old = await processWith(reply, { ...env, pid: 1001 });
  const idle = old.manager.create().id;
  await old.manager.whenStarted(idle);
  old.manager.submit(old.first, "long task");
  await until(() => summaryOf(old.manager, old.first).status === "working", "task running");

  let done = 0;
  assert.equal(old.manager.drain({ onDone: () => { done++; }, pollMs: 10 }), 1, "only the working chat continues");
  assert.equal(old.manager.draining, true);
  const record = JSON.parse(readFileSyncSafe(join(env.directory, "1001.json")));
  assert.deepEqual(record.chats.map((chat) => [chat.id, chat.done]), [[old.first, false]]);
  assert.equal(JSON.stringify(record).includes("long task"), false, "the record holds ids, never conversation content");

  // The new window (an updated release) shows it as finishing in the background.
  const fresh = await processWith(reply, { ...env, pid: 1002 });
  const shown = summaryOf(fresh.manager, old.first);
  assert.equal(shown.background, true);
  assert.equal(shown.status, "working");
  assert.equal(shown.phase, BACKGROUND_PHASE);
  assert.throws(() => fresh.manager.submit(old.first, "more"), /finishing its task in the background/);
  assert.throws(() => fresh.manager.close(old.first), /finishing its task in the background/);
  assert.equal(fresh.manager.anyWorking(), false, "another process's work does not block this window's settings");

  gate.resolve();
  await until(() => done === 1, "the closed window's process finishing");
  await until(() => !summaryOf(fresh.manager, old.first).background && /long task finished/.test(conversationText(fresh.manager, old.first)),
    "the new window opening the finished conversation");
  await until(() => summaryOf(fresh.manager, old.first).status !== "working", "resume finished");
  await fresh.manager.submit(old.first, "follow-up").done;
  assert.match(conversationText(fresh.manager, old.first), /follow-up/, "the chat continues in the new window");
  env.live.delete(1001);
  await until(() => !existsSync(join(env.directory, "1001.json")), "the finished process's record removed");
  await fresh.manager.quitAll({ timeoutMs: 2000 });
});

test("Stop in the new window ends the background task, which then opens with a note", async () => {
  const env = setup();
  const reply = async (messages, signal) => {
    if (userSaid(messages, "endless")) await abortable(new Promise(() => {}), signal);
    return final("ok");
  };
  const old = await processWith(reply, { ...env, pid: 1001 });
  old.manager.submit(old.first, "endless");
  await until(() => summaryOf(old.manager, old.first).status === "working", "task running");
  let done = false;
  old.manager.drain({ onDone: () => { done = true; }, pollMs: 10 });
  const fresh = await processWith(reply, { ...env, pid: 1002 });
  assert.equal(summaryOf(fresh.manager, old.first).background, true);
  assert.equal(fresh.manager.cancel(old.first), true);
  assert.ok(existsSync(join(env.directory, "1001.stop")));
  await until(() => done, "the background task stopping");
  await until(() => !summaryOf(fresh.manager, old.first).background, "opened in the new window");
  await until(() => fresh.events.some((event) => event.chatId === old.first && event.type === "message" && /was stopped/.test(event.entry.text)), "stop note");
  await fresh.manager.quitAll({ timeoutMs: 2000 });
});

// #498: what one window took from a process still running is not applied
// again by a later window (closing window 2 and opening window 3, or Restart).
test("a later window does not apply a background result an earlier window already took", async () => {
  const env = setup();
  env.live.add(1003);
  const reply = async (messages, signal) => {
    if (userSaid(messages, "endless")) await abortable(new Promise(() => {}), signal);
    return final("ok");
  };
  const old = await processWith(reply, { ...env, pid: 1001 });
  const other = old.manager.create({ activate: false }).id;
  await old.manager.whenStarted(other);
  old.manager.submit(old.first, "endless");
  old.manager.submit(other, "endless");
  await until(() => summaryOf(old.manager, other).status === "working" && summaryOf(old.manager, old.first).status === "working", "tasks running");
  let done = false;
  assert.equal(old.manager.drain({ onDone: () => { done = true; }, pollMs: 10 }), 2);

  const second = await processWith(reply, { ...env, pid: 1002 });
  assert.equal(second.manager.cancel(other), true);
  await until(() => !summaryOf(second.manager, other).background, "window 2 opening the stopped chat");
  assert.equal(summaryOf(second.manager, other).unseen, true);
  assert.deepEqual(JSON.parse(readFileSyncSafe(join(env.directory, "1001.taken"))), [other]);
  await until(() => !JSON.parse(readFileSyncSafe(join(env.directory, "1001.json"))).chats.some((chat) => chat.id === other),
    "the owner no longer publishing the taken chat");
  second.manager.activate(other);
  await second.manager.quitAll({ timeoutMs: 2000 });

  const third = await processWith(reply, { ...env, pid: 1003 });
  const shown = summaryOf(third.manager, other);
  assert.equal(shown.background, false);
  assert.equal(shown.outcome, null);
  assert.equal(summaryOf(third.manager, old.first).background, true, "the chat still working stays in the background");
  third.manager.activate(old.first);
  assert.equal(summaryOf(third.manager, other).unseen, false, "the taken result is not marked new again");
  assert.equal(third.events.some((event) => event.chatId === other && event.type === "message" && /was stopped/.test(event.entry?.text)), false);
  assert.equal(third.manager.cancel(old.first), true);
  await until(() => done, "the background process finishing");
  await until(() => !summaryOf(third.manager, old.first).background, "window 3 opening the other chat");
  await third.manager.quitAll({ timeoutMs: 2000 });
});

test("a background task that needs an approval stops instead of waiting for a window", async () => {
  const env = setup();
  writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\nCONFIRM_TOOLS=1\n");
  const ran = [];
  const tool = { name: "fixture_write", execute: () => { ran.push(1); return { ok: true }; },
    definition: { type: "function", function: { name: "fixture_write", description: "Fixture operation", parameters: { type: "object", properties: {}, additionalProperties: false } } } };
  const gate = deferred();
  const reply = async (messages, signal) => {
    if (messages.some((message) => message.role === "tool")) return final("finished");
    if (userSaid(messages, "write it")) {
      await abortable(gate.promise, signal);
      return finishReply({ role: "assistant", content: null, tool_calls: [{ id: "call-1", type: "function", function: { name: "fixture_write", arguments: "{}" } }] }, "tool_calls");
    }
    return final("ok");
  };
  try {
    const runs = [];
    const old = await processWith(reply, { ...env, pid: 1001, tools: [tool], onRun: (event) => runs.push(event) });
    old.manager.submit(old.first, "write it");
    await until(() => summaryOf(old.manager, old.first).status === "working", "task running");
    let done = false;
    old.manager.drain({ onDone: () => { done = true; }, pollMs: 10 });
    gate.resolve();
    await until(() => done, "the task stopping at its approval");
    assert.deepEqual(ran, [], "nothing that needed approval ran");
    // The user is told once, when the stopped task has been saved: its title and why, no conversation text.
    const ended = runs.filter((event) => event.type === "finished");
    assert.equal(ended.length, 1);
    assert.deepEqual({ ...ended[0], title: typeof ended[0].title }, { type: "finished", chatId: old.first, title: "string", outcome: "Stopped", background: true, reason: "needs_answer" });
    const fresh = await processWith(reply, { ...env, pid: 1002, tools: [tool] });
    await until(() => fresh.events.some((event) => event.chatId === old.first && event.type === "message" && /needed your answer/.test(event.entry.text)), "approval note");
    await fresh.manager.quitAll({ timeoutMs: 2000 });
  } finally {
    writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n");
  }
});

test("closing with nothing working finishes at once, and a process that died mid-task is restored with a note", async () => {
  const env = setup();
  const old = await processWith(async () => final("ok"), { ...env, pid: 1001 });
  let done = false;
  assert.equal(old.manager.drain({ onDone: () => { done = true; }, pollMs: 10 }), 0);
  await until(() => done, "immediate finish");

  // A record left by a process that exited without finishing its chat.
  const crashed = await processWith(async () => final("ok"), { ...env, pid: 1002 });
  const id = crashed.first;
  await crashed.manager.submit(id, "first message").done;
  const idle = crashed.manager.create({ activate: false }).id;
  await crashed.manager.whenStarted(idle);
  const saved = summaryOf(crashed.manager, idle);
  await crashed.manager.quitAll({ timeoutMs: 2000 });
  mkdirSync(env.directory, { recursive: true });
  writeFileSync(join(env.directory, "1003.json"), JSON.stringify({ pid: 1003, startedAt: Date.now(), chats: [{ id, sessionId: null, done: false }] }));
  const later = Date.now() + 3_600_000;
  const fresh = await processWith(async () => final("ok"), { ...env, pid: 1004, now: () => later });
  assert.equal(summaryOf(fresh.manager, id).background, false, "a dead process's chat is not shown as running");
  // The other chat keeps its saved times (#666); what the task left arrives now.
  assert.deepEqual([summaryOf(fresh.manager, idle).createdAt, summaryOf(fresh.manager, idle).lastActivity], [saved.createdAt, saved.lastActivity]);
  assert.equal(summaryOf(fresh.manager, id).lastActivity, later);
  assert.equal(summaryOf(fresh.manager, id).createdAt, summaryOf(crashed.manager, id).createdAt);
  assert.equal(existsSync(join(env.directory, "1003.json")), false, "its record is consumed");
  await until(() => fresh.events.some((event) => event.chatId === id && event.type === "message" && /ended without finishing/.test(event.entry.text)), "exit note");
  assert.ok(readdirSync(env.directory).every((name) => !name.startsWith("1003")));
  await fresh.manager.quitAll({ timeoutMs: 2000 });
});

function readFileSyncSafe(path) {
  return readFileSyncImpl(path, "utf8");
}
import { readFileSync as readFileSyncImpl } from "node:fs";
