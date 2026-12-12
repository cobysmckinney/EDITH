// Several chats (agents) running at once in one process, as the desktop app
// runs them: no Electron, real agents, mock model clients.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = mkdtempSync(join(tmpdir(), "edith-multi-chat-"));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
mkdirSync(home); mkdirSync(workspace);
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR, SESSION_DIR, SCHEDULE_RUNS_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { createChatManager, normalizeMaxWorking, CHAT_ID_PATTERN } = await import("../src/desktop/chats.js");
const { withComputerLease, authorizeComputerRequest } = await import("../src/agent/computer-lease.js");
mkdirSync(CONFIG_DIR);
const baseConfig = "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n";
const config = (extra = "") => writeFileSync(CONFIG_PATH, baseConfig + extra);
beforeEach(() => { config(); process.env.MODEL = "fixture"; process.env.TOOL_MODE = "native"; });
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

const final = (text) => finishReply({ role: "assistant", content: text }, "stop");
const call = (name, id = "call-1") => finishReply({ role: "assistant", content: null,
  tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }] }, "tool_calls");
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }
function custom(name, execute) {
  return { name, execute, definition: { type: "function", function: { name, description: "Fixture operation", parameters: { type: "object", properties: {}, additionalProperties: false } } } };
}
// Waits for the promise unless the request is cancelled first.
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    promise.then(resolve);
  });
}
// The text the user typed in this chat (the request also carries client context).
const userSaid = (messages, text) => messages.some((message) => message.role === "user" && typeof message.content === "string" && message.content.includes(text));
// By the clock, not a count of turns: Windows timers tick every ~15 ms and a
// busy CI runner is slower still at restoring a conversation from disk.
async function until(condition, label = "condition", timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// A manager whose model replies through `reply(messages, signal)`; every
// event the renderer would receive is kept in `events`.
// `more` is passed to the manager as it is (now, onExitRequest, ...).
async function managerWith(reply, { tools = [], maxWorking = 4, store = null, resetComputer = async () => {}, bots = null, ...more } = {}) {
  const events = [];
  const manager = createChatManager({
    createAgent, send: (event) => events.push(event), store, maxWorking, resetComputer, bots, ...more,
    agentDependencies: { executeLlmCall: (messages, _onText, signal) => reply(messages, signal), loadCustomTools: async () => tools },
  });
  const first = manager.start();
  await until(() => manager.configured && manager.get(first).agent.ready, "first chat start");
  return { manager, events, first };
}
async function newChat(manager) {
  const { id } = manager.create();
  await manager.whenStarted(id);
  return id;
}
const statusOf = (manager, id) => manager.list().chats.find((chat) => chat.id === id)?.status;
// A bot's run record, as the scheduler writes it.
function writeBotRun(botId, started, outcome, report) {
  const directory = join(SCHEDULE_RUNS_DIR, botId);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${started.replace(/[:.]/g, "-")}.md`),
    `# Bot\n\n- Started: ${started}\n- Finished: ${started}\n- Outcome: ${outcome}\n- Session: not saved\n\n## Report\n\n${report}\n`);
}
const chatEvents = (events, id) => events.filter((event) => event.chatId === id);

test("two chats run at once with independent conversations, events and recovery records", async () => {
  const gate = deferred();
  const { manager, events, first } = await managerWith(async (messages, signal) => {
    if (userSaid(messages, "alpha task")) { await abortable(gate.promise, signal); return final("alpha done"); }
    return final("beta done");
  });
  const second = await newChat(manager);
  assert.match(first, CHAT_ID_PATTERN); assert.notEqual(first, second);
  const alpha = manager.submit(first, "alpha task").done;
  await until(() => statusOf(manager, first) === "working", "first chat working");
  await manager.submit(second, "beta task").done;
  assert.equal(statusOf(manager, first), "working", "the first chat keeps working while the second finishes");
  assert.equal(statusOf(manager, second), "idle", "the shown chat finishing is not unseen");
  gate.resolve();
  await alpha;
  const a = manager.get(first).agent, b = manager.get(second).agent;
  assert.ok(a.conversation.some((m) => m.content === "alpha done"));
  assert.ok(!a.conversation.some((m) => String(m.content).includes("beta")), "no cross-talk into the first conversation");
  assert.ok(!b.conversation.some((m) => String(m.content).includes("alpha")), "no cross-talk into the second conversation");
  assert.notEqual(a.recoveryId, b.recoveryId);
  assert.ok(existsSync(join(SESSION_DIR, `${a.recoveryId}.json`)) && existsSync(join(SESSION_DIR, `${b.recoveryId}.json`)));
  // Every chat event is tagged, and each chat's sequence is strictly increasing.
  for (const id of [first, second]) {
    const seqs = chatEvents(events, id).map((event) => event.seq);
    assert.ok(seqs.length > 3);
    assert.deepEqual(seqs, seqs.slice().sort((x, y) => x - y));
    assert.equal(new Set(seqs).size, seqs.length);
  }
  assert.ok(!chatEvents(events, first).some((event) => event.type === "message" && event.entry.text.includes("beta")));
  // The first chat finished while not shown: done (unseen) until shown.
  assert.equal(statusOf(manager, first), "done");
  const snapshot = manager.activate(first);
  assert.equal(statusOf(manager, first), "idle");
  assert.equal(snapshot.seq, chatEvents(events, first).at(-1).seq);
  assert.ok(snapshot.events.some((event) => event.type === "message" && event.entry.text.includes("alpha task")));
  await manager.quitAll({ timeoutMs: 2000 });
});

test("approvals are per chat: answering or cancelling one never touches the other", async () => {
  config("CONFIRM_TOOLS=1\n");
  const ran = [];
  let count = 0;
  const tool = custom("fixture_write", () => { ran.push(++count); return { ok: true }; });
  const { manager, events, first } = await managerWith(async (messages) => {
    if (messages.some((message) => message.role === "tool")) return final("finished");
    return call("fixture_write");
  }, { tools: [tool] });
  const second = await newChat(manager);
  const runA = manager.submit(first, "write in a").done;
  const runB = manager.submit(second, "write in b").done;
  await until(() => statusOf(manager, first) === "awaiting_approval" && statusOf(manager, second) === "awaiting_approval", "two pending approvals");
  assert.equal(manager.list().awaitingApproval, 2);
  const promptA = chatEvents(events, first).findLast((event) => event.type === "prompt");
  const promptB = chatEvents(events, second).findLast((event) => event.type === "prompt");
  assert.equal(promptA.kind, "confirm"); assert.equal(promptB.kind, "confirm");
  const status = events.findLast((event) => event.type === "chats:status");
  assert.equal(status.awaitingApproval, 2);
  // Prompt ids are per chat; an answer is routed only by (chatId, requestId).
  if (promptA.id !== promptB.id) assert.equal(manager.answer(second, promptA.id, "approve"), false);
  assert.equal(manager.answer(second, promptB.id, "approve"), true);
  await runB;
  assert.deepEqual(ran, [1]);
  assert.equal(statusOf(manager, first), "awaiting_approval", "chat A is still waiting after chat B was answered");
  manager.cancel(first);
  await runA;
  assert.deepEqual(ran, [1], "the cancelled chat's tool never ran");
  assert.ok(manager.get(second).agent.conversation.some((m) => m.content === "finished"));
  assert.ok(chatEvents(events, first).some((event) => event.type === "dismiss-prompt" && event.id === promptA.id));
  // Chat B saw exactly one dismissal (its own answer), none from cancelling chat A.
  assert.equal(chatEvents(events, second).filter((event) => event.type === "dismiss-prompt" && event.id === promptB.id).length, 1);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("cancelling one chat leaves the other running", async () => {
  const gates = { a: deferred(), b: deferred() };
  const { manager, events, first } = await managerWith(async (messages, signal) => {
    const key = userSaid(messages, "first long task") ? "a" : "b";
    await abortable(gates[key].promise, signal);
    return final(`${key} done`);
  });
  const second = await newChat(manager);
  const runA = manager.submit(first, "first long task").done;
  const runB = manager.submit(second, "second long task").done;
  await until(() => manager.get(first).agent.busy && manager.get(second).agent.busy, "both busy");
  manager.cancel(first);
  await runA;
  assert.equal(manager.get(first).agent.busy, false);
  assert.equal(manager.get(second).agent.busy, true, "the other chat is still working");
  assert.equal(chatEvents(events, first).findLast((event) => event.type === "finished").outcome, "Stopped");
  gates.b.resolve();
  await runB;
  assert.equal(chatEvents(events, second).findLast((event) => event.type === "finished").outcome, "Finished");
  assert.ok(manager.get(second).agent.conversation.some((m) => m.content === "b done"));
  await manager.quitAll({ timeoutMs: 2000 });
});

test("the working-chat limit is enforced and global settings wait for every chat", async () => {
  const gate = deferred();
  const { manager, first } = await managerWith(async (messages, signal) => {
    if (userSaid(messages, "hold")) await abortable(gate.promise, signal);
    return final("ok");
  }, { maxWorking: 2 });
  const second = await newChat(manager);
  const third = await newChat(manager);
  const runs = [manager.submit(first, "hold one").done, manager.submit(second, "hold two").done];
  await until(() => manager.list().working === 2, "two working");
  assert.throws(() => manager.submit(third, "one more"), /2 chats are already working.*Settings, General changes the limit/);
  // The question asked on close names the chats with a task, by title only.
  assert.deepEqual(manager.runningTasks().map(({ id, waiting }) => [id, waiting]), [[first, false], [second, false]]);
  assert.throws(() => manager.submit(first, "again"), /Finish or stop the current task in this chat/);
  assert.throws(() => manager.assertNoneWorking(), /every chat/);
  // A model change typed in an idle chat is refused while others work.
  await manager.command(third, "/model other-model");
  assert.equal(process.env.MODEL, "fixture");
  assert.ok(manager.snapshot(third).events.some((event) => event.type === "message" && /Another chat is working/.test(event.entry.text)));
  gate.resolve();
  await Promise.all(runs);
  manager.assertNoneWorking();
  await manager.command(third, "/model other-model");
  assert.equal(process.env.MODEL, "other-model");
  assert.equal(normalizeMaxWorking("3"), 3); assert.equal(normalizeMaxWorking("0"), 4); assert.equal(normalizeMaxWorking(99), 16);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("the Cua session is reset only when no other chat is working", async () => {
  const gate = deferred();
  let resets = 0;
  const { manager, first } = await managerWith(async (messages, signal) => {
    if (userSaid(messages, "hold the computer")) await abortable(gate.promise, signal);
    return final("ok");
  }, { resetComputer: async () => { resets++; } });
  const second = await newChat(manager);
  const run = manager.submit(first, "hold the computer").done;
  await until(() => manager.get(first).agent.busy, "first busy");
  await manager.command(second, "/new");
  assert.equal(resets, 0, "the reset is skipped while the first chat works");
  gate.resolve();
  await run;
  await manager.command(second, "/new");
  assert.equal(resets, 1);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("closing a working chat stops only it, and the open-chat list is restored on restart", async () => {
  let saved = null;
  const store = { load: () => saved && structuredClone(saved), save: (data) => { saved = structuredClone(data); } };
  const gate = deferred();
  const { manager, first } = await managerWith(async (messages, signal) => {
    if (userSaid(messages, "hold forever")) await abortable(gate.promise, signal);
    return final("reply");
  }, { store });
  await manager.submit(first, "remember this conversation").done;
  const second = await newChat(manager);
  manager.rename(second, "Errands");
  const third = await newChat(manager);
  const run = manager.submit(third, "hold forever").done;
  await until(() => manager.get(third).agent.busy, "third busy");
  const closed = await manager.close(third, { timeoutMs: 2000 });
  await run;
  assert.equal(closed.closed, true);
  assert.throws(() => manager.get(third), /closed/);
  assert.equal(manager.list().chats.length, 2);
  assert.deepEqual(saved.chats.map((chat) => chat.id), [first, second]);
  assert.equal(saved.chats[1].title, "Errands");
  assert.ok(saved.chats[0].sessionId, "the conversation's recovery record is remembered");
  await manager.quitAll({ timeoutMs: 2000 });

  // A new process: the same chats come back, with the conversation resumed.
  const restarted = await managerWith(async () => final("after restart"), { store });
  const view = restarted.manager.list();
  assert.deepEqual(view.chats.map((chat) => chat.id), [first, second]);
  // Only the shown chat starts at launch. Which one is shown depends on
  // whether the first chat's reply and the second's creation fell in the same
  // millisecond, so the first is opened as the user would.
  restarted.manager.activate(first);
  await until(() => restarted.manager.get(first).agent.conversation.length > 0 && !restarted.manager.list().chats.some((chat) => chat.status === "working"), "restored conversation");
  assert.ok(restarted.manager.get(first).agent.conversation.some((m) => m.content === "remember this conversation"));
  assert.equal(view.chats[1].title, "Errands");
  await restarted.manager.quitAll({ timeoutMs: 2000 });
});

test("chat input is validated and the replay buffer is ordered and bounded", async () => {
  const { manager, first } = await managerWith(async () => final("hello"));
  assert.throws(() => manager.get("../etc"), /Invalid chat/);
  assert.throws(() => manager.get("chat-000000000000"), /closed/);
  assert.throws(() => manager.rename(first, ""), /chat name/);
  assert.throws(() => manager.rename(first, "x".repeat(200)), /chat name/);
  assert.equal(manager.answer(first, "1", "approve"), false);
  assert.equal(manager.answer(first, 1, 42), false);
  await manager.submit(first, "say hello").done;
  const { events, seq } = manager.snapshot(first);
  assert.ok(events.every((event, index) => index === 0 || event.seq > events[index - 1].seq));
  assert.ok(events.at(-1).seq <= seq);
  assert.ok(!events.some((event) => event.type === "focus" || event.type === "restore-input"), "one-off nudges are not replayed");
  await manager.command(first, "/new");
  // The command list is sent once, at start: it survives the reset so a view
  // that hydrates afterwards still has its slash commands.
  assert.deepEqual(manager.snapshot(first).events.slice(0, 2).map((event) => event.type), ["initialize", "reset"],
    "a reset starts the buffer again, keeping only the command list");
  await manager.quitAll({ timeoutMs: 2000 });
});

test("the Foreground switch reaches the host's setter", async () => {
  const calls = [];
  const manager = createChatManager({ createAgent, send: () => {}, setForeground: (allowed) => { calls.push(allowed); return allowed; },
    agentDependencies: { executeLlmCall: async () => final("ok"), loadCustomTools: async () => [] } });
  const first = manager.start();
  await until(() => manager.configured && manager.get(first).agent.ready, "first chat start");
  assert.equal(manager.setForeground(true), true);
  assert.equal(manager.setForeground(false), false);
  assert.deepEqual(calls, [true, false]);
  assert.throws(() => manager.setForeground("on"), /Invalid foreground/);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("closing the shown chat shows the next one at once", async () => {
  const { manager, first } = await managerWith(async () => final("hello"));
  const second = await newChat(manager);
  manager.activate(second);
  const closing = manager.close(second);
  assert.equal(manager.list().activeChatId, first, "the successor is chosen before the close finishes");
  assert.equal((await closing).activeChatId, first);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("computer calls from different chats never overlap, and Cua authorization reaches the chat holding the lease", async () => {
  const asked = [];
  const agentCtx = (name) => ({ name, closed: false, ui: { confirmTool: () => {} },
    confirmSerially: async (tool) => { asked.push([name, tool.args.summary]); return true; } });
  const a = agentCtx("a"), b = agentCtx("b");
  const order = [];
  const release = deferred();
  const first = withComputerLease(a, undefined, async () => {
    order.push("a start");
    assert.equal(await authorizeComputerRequest("click in a", undefined), true);
    await release.promise;
    order.push("a end");
  });
  const second = withComputerLease(b, undefined, async () => {
    order.push("b start");
    await authorizeComputerRequest("click in b", undefined);
    order.push("b end");
  });
  await until(() => order.length === 1, "first call");
  release.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["a start", "a end", "b start", "b end"]);
  assert.deepEqual(asked, [["a", "click in a"], ["b", "click in b"]]);
  // A waiting call can be cancelled without running.
  const hold = deferred();
  const holding = withComputerLease(a, undefined, () => hold.promise);
  const controller = new AbortController();
  let ran = false;
  const waiting = withComputerLease(b, controller.signal, async () => { ran = true; });
  controller.abort(new DOMException("Cancelled.", "AbortError"));
  await assert.rejects(waiting, /Cancelled/);
  hold.resolve(); await holding;
  assert.equal(ran, false);
});

test("settling a chat saves it, shows the most recent open chat without creating one, persists, and a new message reopens it", async () => {
  let saved = null;
  const store = { load: () => null, save: (data) => { saved = data; } };
  const gate = deferred();
  const { manager, first } = await managerWith(async (messages, signal) => {
    if (userSaid(messages, "slow task")) { await abortable(gate.promise, signal); return final("slow done"); }
    return final("done");
  }, { store });
  assert.throws(() => manager.settle(first), /no conversation to settle/);
  await manager.submit(first, "first task").done;
  const result = manager.settle(first);
  assert.equal(result.settled, true);
  assert.equal(result.activeChatId, first, "with no other open chat, the settled chat stays shown");
  assert.equal(manager.list().chats.length, 1, "no chat is opened automatically");
  const summary = manager.list().chats.find((chat) => chat.id === first);
  assert.equal(summary.settled, true); assert.ok(Number.isFinite(summary.settledAt));
  assert.ok(existsSync(join(SESSION_DIR, `${manager.get(first).agent.recoveryId}.json`)), "the conversation is in History");
  assert.equal(saved.chats.find((chat) => chat.id === first).settled, true, "the open-chat list keeps the flag");
  // New chats come from the New chat button.
  const next = manager.create({ activate: false }).id;
  await manager.whenStarted(next);
  const slow = manager.submit(next, "slow task").done;
  await until(() => statusOf(manager, next) === "working", "second chat working");
  assert.throws(() => manager.settle(next), /Finish or stop/);
  gate.resolve(); await slow;
  // Writing in a settled chat reopens it.
  await manager.submit(first, "follow-up").done;
  assert.equal(manager.list().chats.find((chat) => chat.id === first).settled, false);
  manager.activate(first);
  manager.settle(first);
  assert.equal(manager.activeChatId, next, "settling the shown chat moves to the most recent open chat");
  manager.settle(next);
  assert.equal(await manager.clearSettled(), 2);
  assert.ok(manager.list().chats.every((chat) => !chat.settled));
  assert.throws(() => manager.settle(manager.activeChatId, "yes"), /Invalid settle/);
});

test("each bot has one chat: bound to the bot, reported to by its runs, and reopened with its conversation", async () => {
  const botStore = await import("../src/bots.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const bot = botStore.createBot({ name: "Inbox triage", mission: "Sort my inbox." });
  let saved = null;
  const store = { load: () => saved && structuredClone(saved), save: (data) => { saved = structuredClone(data); } };
  const requests = [];
  const reply = async (messages) => { requests.push(JSON.stringify(messages)); return final("Three need a reply."); };
  const { manager, events, first } = await managerWith(reply, { store, bots: botChatDirectory });
  assert.throws(() => manager.openBot("../x"), /Invalid bot/);
  assert.throws(() => manager.openBot("ffffffff"), /no longer exists/);

  const opened = manager.openBot(bot.id);
  assert.equal(opened.botId, bot.id);
  assert.equal(opened.title, "Inbox triage");
  assert.equal(manager.activeChatId, opened.id);
  assert.equal(manager.openBot(bot.id).id, opened.id, "a bot has one chat");
  assert.equal(manager.list().chats.find((chat) => chat.id === first).botId, null);
  await manager.whenStarted(opened.id);
  await manager.submit(opened.id, "what did you find?").done;
  assert.match(requests.at(-1), /BOT CHAT\\nThis conversation is the user's chat with their bot \\"Inbox triage\\"/);
  assert.throws(() => manager.settle(opened.id), /stays with its bot/);
  assert.equal(saved.chats.find((chat) => chat.id === opened.id).botId, bot.id, "the open-chat list remembers the bot");

  // An unattended run reports into the bot's chat, which then shows as unread.
  // The report is part of the conversation, so it is still there later.
  const reports = () => chatEvents(events, opened.id).filter((event) => event.type === "message" && event.entry.role === "RUN REPORT").map((event) => event.entry.text);
  manager.activate(first);
  writeBotRun(bot.id, "2026-03-02T08:00:00.000Z", "Finished", "Two new orders.");
  assert.equal(manager.botRunFinished(bot.id, { outcome: "Finished", report: "Two new orders." }), true);
  assert.equal(reports().length, 1);
  assert.match(reports()[0], /^\*\*Unattended run: Finished\*\* · .*\n\nTwo new orders\.$/);
  assert.equal(statusOf(manager, opened.id), "done");
  assert.equal(manager.get(opened.id).agent.conversation.at(-1).content, reports()[0]);
  assert.equal(botStore.unreportedRunCount(bot.id), 0, "the chat has been given the report");
  assert.equal(manager.deliverBotReports(), 0, "a report is placed once");
  // A run that crashed left no record: the open chat still says so.
  manager.botRunFinished(bot.id, { outcome: "Crashed", report: "", recorded: false });
  assert.equal(reports().at(-1), "**Unattended run: Crashed**\n\nThe run left no report.");
  assert.equal(statusOf(manager, opened.id), "error");
  assert.equal(manager.botRunFinished("ffffffff", { outcome: "Finished" }), false, "no chat is opened for a report");
  // The user asks about a report: the model has it as its own earlier message.
  manager.activate(opened.id);
  await manager.submit(opened.id, "which orders?").done;
  assert.match(requests.at(-1), /Unattended run: Finished[^"]*Two new orders\./);

  // An ordinary chat is not the bot.
  await manager.submit(first, "hello").done;
  assert.ok(!requests.at(-1).includes("BOT CHAT"));

  // Closing keeps the conversation; History and the bot's row both reopen it in the bot's chat.
  manager.activate(opened.id);
  const closed = await manager.closeBot(bot.id);
  assert.equal(closed.closed, true);
  assert.equal(closed.activeChatId, first);
  assert.equal(await manager.closeBot(bot.id), null);
  // A run that ends while the chat is closed waits for it: the report is there when the chat opens.
  writeBotRun(bot.id, "2026-03-03T08:00:00.000Z", "Finished", "One more order.");
  assert.equal(manager.botRunFinished(bot.id, { outcome: "Finished", report: "One more order." }), false);
  assert.equal(botStore.unreportedRunCount(bot.id), 1);
  const reopened = await manager.openSession(closed.sessionId);
  assert.equal(reopened.botId, bot.id);
  assert.notEqual(reopened.id, opened.id);
  assert.equal(manager.openBot(bot.id).id, reopened.id);
  const restoredIn = (chats, id) => until(() => chats.get(id).agent.conversation.length > 0 && statusOf(chats, id) !== "working", "bot conversation restored");
  await restoredIn(manager, reopened.id);
  await until(() => botStore.unreportedRunCount(bot.id) === 0, "the waiting report placed in the reopened chat");
  const restored = manager.get(reopened.id).agent.conversation;
  assert.ok(restored.some((message) => message.content === "what did you find?"));
  assert.ok(restored.some((message) => /Two new orders\./.test(message.content)), "earlier reports stay in the conversation");
  assert.match(restored.at(-1).content, /^\*\*Unattended run: Finished\*\* · .*\n\nOne more order\.$/);
  // The restored view shows the earlier report as a run report, not as a note and a reply.
  const shown = chatEvents(events, reopened.id).filter((event) => event.type === "message").map((event) => event.entry);
  assert.equal(shown.filter((entry) => entry.role === "RUN REPORT").length, 3);
  assert.ok(!shown.some((entry) => /MESSAGE PLACED BY (EDITH|WINGMAN)/.test(entry.text)));
  await manager.quitAll({ timeoutMs: 2000 });

  // After a restart the chat is still the bot's; once the bot is deleted it is an ordinary chat.
  const restarted = await managerWith(reply, { store, bots: botChatDirectory });
  assert.equal(restarted.manager.list().chats.find((chat) => chat.id === reopened.id).botId, bot.id);
  await restoredIn(restarted.manager, reopened.id);
  await restarted.manager.submit(reopened.id, "and today?").done;
  assert.match(requests.at(-1), /BOT CHAT/);
  botStore.deleteBot(bot.id);
  assert.equal(restarted.manager.forgetMissingBots(), 1);
  assert.equal(restarted.manager.list().chats.find((chat) => chat.id === reopened.id).botId, null);
  assert.equal(saved.chats.find((chat) => chat.id === reopened.id).botId, undefined);
  assert.equal(restarted.manager.forgetMissingBots(), 0);
  await restarted.manager.submit(reopened.id, "still there?").done;
  assert.ok(!requests.at(-1).includes("BOT CHAT"));
  await restarted.manager.quitAll({ timeoutMs: 2000 });
});

test("a run report that arrives while the bot's chat works is placed after the reply", async () => {
  const botStore = await import("../src/bots.js");
  const { botChatDirectory } = await import("../src/desktop/bots-data.js");
  const bot = botStore.createBot({ name: "Price watch", mission: "Watch the price." });
  const gate = deferred();
  const reply = async (messages, signal) => {
    if (userSaid(messages, "do the task")) { await abortable(gate.promise, signal); return final("Done: it is $4."); }
    return final("ok");
  };
  const { manager, events } = await managerWith(reply, { bots: botChatDirectory });
  const opened = manager.openBot(bot.id);
  await manager.whenStarted(opened.id);
  const messages = () => chatEvents(events, opened.id).filter((event) => event.type === "message").map((event) => event.entry);
  const turn = manager.submit(opened.id, "do the task").done;
  await until(() => statusOf(manager, opened.id) === "working", "the bot's chat working");
  writeBotRun(bot.id, "2026-03-05T08:00:00.000Z", "Partial", "The site was slow.");
  assert.equal(manager.botRunFinished(bot.id, { outcome: "Partial", report: "The site was slow." }), true);
  assert.ok(!messages().some((entry) => entry.role === "RUN REPORT"), "nothing is placed in a conversation that is mid-turn");
  assert.equal(botStore.unreportedRunCount(bot.id), 1);
  gate.resolve();
  await turn;
  assert.equal(messages().at(-1).role, "RUN REPORT");
  assert.deepEqual(manager.get(opened.id).agent.conversation.slice(-3).map((message) => message.role), ["assistant", "user", "assistant"]);
  assert.match(manager.get(opened.id).agent.conversation.at(-1).content, /Unattended run: Partial.*\n\nThe site was slow\./);
  assert.equal(botStore.unreportedRunCount(bot.id), 0);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("a restarted chat list restores settled chats", async () => {
  const { createChatListStore } = await import("../src/desktop/chats.js");
  const path = join(fixture, "open-chats-settled.json");
  const store = createChatListStore(path);
  store.save({ activeChatId: "chat-aaaaaaaaaaaa", chats: [
    { id: "chat-aaaaaaaaaaaa", title: "Open", customTitle: false, sessionId: null },
    { id: "chat-bbbbbbbbbbbb", title: "Done", customTitle: true, sessionId: null, settled: true, settledAt: 1234 },
  ] });
  const loaded = store.load();
  assert.deepEqual(loaded.chats.map((chat) => [chat.id, chat.settled, chat.settledAt]),
    [["chat-aaaaaaaaaaaa", false, null], ["chat-bbbbbbbbbbbb", true, 1234]]);
});

test("a restart keeps each chat's creation and last-activity times, and lists saved without them still load (#666)", async () => {
  const { createChatListStore } = await import("../src/desktop/chats.js");
  const path = join(fixture, "open-chats-times.json");
  const store = createChatListStore(path);
  const minute = 60_000;
  let clock = Date.UTC(2026, 10, 1);
  const now = () => clock;
  const times = (manager) => manager.list().chats.map((chat) => [chat.id, chat.createdAt, chat.lastActivity]);
  const { manager, first } = await managerWith(async () => final("ok"), { store, now });
  clock += minute; const second = await newChat(manager);
  clock += minute; const third = await newChat(manager);
  clock += minute; await manager.submit(second, "the chat used last").done;
  manager.activate(third);
  const before = times(manager);
  assert.equal(new Set(before.map(([, createdAt]) => createdAt)).size, 3, "the chats were created minutes apart");
  await manager.quitAll({ timeoutMs: 2000 });

  // Three days later, in a new process.
  clock += 3 * 24 * 60 * minute;
  const restarted = await managerWith(async () => final("ok"), { store, now });
  assert.equal(restarted.manager.activeChatId, third);
  assert.deepEqual(times(restarted.manager), before, "the sidebar's order and each row's age survive the restart");
  const closed = await restarted.manager.close(third);
  assert.equal(closed.activeChatId, second, "the most recently used chat is shown, as before the restart");
  await restarted.manager.quitAll({ timeoutMs: 2000 });

  // A list saved before the times were kept, or with times that are not numbers.
  const raw = JSON.parse(readFileSync(path, "utf8"));
  delete raw.chats[0].createdAt; delete raw.chats[0].lastActivity;
  Object.assign(raw.chats[1], { createdAt: "yesterday", lastActivity: null });
  writeFileSync(path, JSON.stringify(raw));
  assert.deepEqual(store.load().chats.map((chat) => [chat.createdAt, chat.lastActivity]), [[null, null], [null, null]]);
  clock += minute;
  const older = await managerWith(async () => final("ok"), { store, now });
  assert.deepEqual(times(older.manager), [[first, clock, clock], [second, clock, clock]], "a chat without saved times counts from this start");
  await older.manager.quitAll({ timeoutMs: 2000 });
});

test("the chat shown after the shown one is settled or closed is no longer unseen (#667)", async () => {
  const gate = deferred();
  const { manager, first } = await managerWith(async (messages) => {
    // A request that does not stop when asked: closing its chat takes a while.
    if (userSaid(messages, "stubborn task")) await gate.promise;
    return final("done");
  });
  const view = (id) => { const { status, unseen, active } = manager.list().chats.find((chat) => chat.id === id); return { status, unseen, active }; };
  await manager.submit(first, "something to settle").done;
  const second = manager.create({ activate: false }).id;
  await manager.whenStarted(second);
  await manager.submit(second, "finishes while not shown").done;
  assert.deepEqual(view(second), { status: "done", unseen: true, active: false });
  manager.settle(first);
  assert.deepEqual(view(second), { status: "idle", unseen: false, active: true }, "settling the shown chat shows the next one, which is then seen");

  // Closing the only chat finds no successor at first. One that finishes
  // unseen while the close is still under way is shown when it ends.
  await manager.close(first);
  const stubborn = manager.submit(second, "stubborn task").done;
  await until(() => manager.get(second).agent.busy, "second busy");
  const closing = manager.close(second, { timeoutMs: 300 });
  assert.equal(manager.activeChatId, second, "no other chat to show yet");
  const third = manager.create({ activate: false }).id;
  await manager.whenStarted(third);
  await manager.submit(third, "finishes while the close waits").done;
  assert.equal(view(third).unseen, true);
  assert.equal((await closing).activeChatId, third);
  assert.deepEqual(view(third), { status: "idle", unseen: false, active: true });
  gate.resolve(); await stubborn;
  await manager.quitAll({ timeoutMs: 2000 });
});

test("/exit asks the app to close and leaves the chat working when the close is cancelled (#668)", async () => {
  const gate = deferred();
  let exitRequests = 0;
  // The app's answer here is the close question's Cancel: nothing happens.
  const { manager, events, first } = await managerWith(async (messages, signal) => {
    if (userSaid(messages, "long task")) { await abortable(gate.promise, signal); return final("long done"); }
    return final("still here");
  }, { onExitRequest: () => { exitRequests++; } });
  const second = await newChat(manager);
  const long = manager.submit(second, "long task").done;
  await until(() => statusOf(manager, second) === "working", "second chat working");
  await manager.submit(first, "/exit").done;
  assert.equal(exitRequests, 1, "the app is asked to close");
  assert.equal(manager.get(first).ui.closed, false, "the chat is not ended before the close is decided");
  const before = chatEvents(events, first).length;
  await manager.submit(first, "are you there").done;
  assert.ok(manager.get(first).agent.conversation.some((m) => m.content === "still here"), "the next message is answered");
  assert.ok(chatEvents(events, first).length > before, "and its events reach the window");
  assert.equal(statusOf(manager, second), "working", "the other chat's task is untouched");
  gate.resolve(); await long;
  // The close going ahead ends every chat, as before.
  await manager.quitAll({ timeoutMs: 2000 });
  assert.equal(manager.get(first).ui.closed, true);

  // An agent by itself (the terminal) still ends on /exit.
  const { createDesktopUI } = await import("../src/desktop/ui.js");
  let closes = 0;
  const ui = createDesktopUI(() => {}, () => { closes++; });
  const agent = createAgent(ui, { processHooks: false, computerSession: { reset: async () => {}, shutdown: async () => {} } });
  await agent.submit("/exit");
  assert.deepEqual([ui.closed, closes], [true, 1]);
});

test("Clear settled asked twice closes each settled chat once and neither call fails (#669)", async () => {
  const { manager, first } = await managerWith(async () => final("done"));
  const ids = [first, await newChat(manager), await newChat(manager)];
  for (const id of ids) await manager.submit(id, "work to settle").done;
  const open = await newChat(manager);
  for (const id of ids) manager.settle(id);
  const results = await Promise.allSettled([manager.clearSettled(), manager.clearSettled()]);
  assert.deepEqual(results.map((result) => result.status), ["fulfilled", "fulfilled"]);
  assert.equal(results[0].value + results[1].value, 3, "each call counts the chats it closed");
  assert.deepEqual(manager.list().chats.map((chat) => chat.id), [open]);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("opening one saved conversation twice at once opens one chat (#669)", async () => {
  const { manager, first } = await managerWith(async () => final("kept reply"));
  await manager.submit(first, "a conversation for History").done;
  const keep = await newChat(manager);
  const { sessionId } = await manager.close(first);
  const [one, two] = await Promise.all([manager.openSession(sessionId), manager.openSession(sessionId)]);
  assert.equal(one.id, two.id, "both calls answer with the same chat");
  assert.deepEqual(manager.list().chats.map((chat) => chat.id), [keep, one.id]);
  assert.equal(manager.activeChatId, one.id);
  assert.ok(manager.get(one.id).agent.conversation.some((m) => m.content === "kept reply"));
  // Once it is open, opening it again shows that chat, as before.
  assert.equal((await manager.openSession(sessionId)).id, one.id);

  // A session that cannot be resumed fails for both callers and leaves no chat behind.
  const other = await newChat(manager);
  await manager.submit(other, "a second conversation").done;
  const gone = (await manager.close(other)).sessionId;
  const { loadSession } = await import("../src/sessions.js");
  const saved = loadSession(gone);
  rmSync(join(SESSION_DIR, `${gone}.json`));
  const refusing = createChatManager({
    createAgent, send: () => {}, loadSession: () => saved,
    agentDependencies: { executeLlmCall: async () => final("ok"), loadCustomTools: async () => [] },
  });
  const shown = refusing.start();
  await until(() => refusing.configured && refusing.get(shown).agent.ready, "second manager start");
  const failed = await Promise.allSettled([refusing.openSession(gone), refusing.openSession(gone)]);
  assert.deepEqual(failed.map((result) => [result.status, result.reason?.message]), [["rejected", "The session was not resumed."], ["rejected", "The session was not resumed."]]);
  assert.deepEqual(refusing.list().chats.map((chat) => chat.id), [shown]);
  await refusing.quitAll({ timeoutMs: 2000 });
  await manager.quitAll({ timeoutMs: 2000 });
});

test("the working-chat limit is read when a message is sent and after a settings change, not for every status event", async () => {
  let reads = 0, limit = 1;
  const { manager, first } = await managerWith(async () => final("ok"), { maxWorking: () => { reads++; return limit; } });
  const atStart = reads;
  manager.list(); manager.rename(first, "Renamed"); manager.activate(first);
  assert.equal(reads, atStart, "status views reuse the value read last");
  await manager.submit(first, "hello").done;
  assert.equal(reads, atStart + 1, "sending reads it once; the run's own status events do not");
  limit = 3;
  assert.equal(manager.list().maxWorking, 1);
  manager.afterSettingsChange();
  assert.equal(manager.list().maxWorking, 3);
  await manager.quitAll({ timeoutMs: 2000 });
});

test("each chat's tool calls carry its own chat id, and settling or closing a chat ends what it kept open (#808, #810)", async () => {
  const seen = [];
  const ended = [];
  const tool = custom("fixture_chat", (_args, context) => { seen.push(context.chatId); return { ok: true }; });
  const { manager, events, first } = await managerWith(async (messages) => {
    if (messages.some((message) => message.role === "tool")) return final("finished");
    return call("fixture_chat");
  }, { tools: [tool], onChatEnd: (chatId) => ended.push(chatId) });
  const second = await newChat(manager);
  for (const id of [first, second]) {
    const done = manager.submit(id, "use the tool").done;
    assert.equal(manager.busy(id), true, "a chat at work is busy");
    await until(() => statusOf(manager, id) !== "working", "tool call or approval");
    const prompt = chatEvents(events, id).findLast((event) => event.type === "prompt");
    if (statusOf(manager, id) === "awaiting_approval") manager.answer(id, prompt.id, "approve");
    await done;
    assert.equal(manager.busy(id), false);
  }
  assert.deepEqual(seen, [first, second], "each call names the chat that made it");
  assert.equal(manager.busy("chat-000000000000"), false);
  manager.settle(first);
  assert.deepEqual(ended, [first]);
  manager.settle(first, false);
  assert.deepEqual(ended, [first], "reopening a chat ends nothing");
  await manager.close(second);
  assert.deepEqual(ended, [first, second]);
});
