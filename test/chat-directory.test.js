// A chat's working folder: chosen by the user, used by that chat's tools,
// shell, approvals and model context, saved with the open-chat list and the
// conversation. Without one a chat works where Wingman was started, as before.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = realpathSync.native(mkdtempSync(join(tmpdir(), "edith-chat-directory-")));
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const home = join(fixture, "home");
const workspace = join(fixture, "workspace");
const folderA = join(fixture, "project-a");
const folderB = join(fixture, "project-b");
for (const directory of [home, workspace, folderA, folderB]) mkdirSync(directory);
writeFileSync(join(workspace, "note.txt"), "from the default workspace");
writeFileSync(join(folderA, "note.txt"), "from project a");
writeFileSync(join(folderB, "note.txt"), "from project b");
writeFileSync(join(folderA, "AGENTS.md"), "Project A guidance: answer in haiku.");
process.env.HOME = home; process.env.USERPROFILE = home;
process.chdir(workspace);
for (const [key, value] of Object.entries({ API_URL: "https://fixture.invalid/v1", API_KEY: "fixture-not-a-secret", MODEL: "fixture", TOOL_MODE: "native" })) process.env[key] = value;
const { CONFIG_PATH, CONFIG_DIR } = await import("../src/constants.js");
const { createAgent } = await import("../src/agent.js");
const { finishReply } = await import("../src/api.js");
const { createChatManager, createChatListStore } = await import("../src/desktop/chats.js");
const { workspaceDirectory, hasChosenDirectory, runInWorkspace, normalizeDirectory, checkDirectory } = await import("../src/workspace.js");
const { resolveAbsPath, describeDeletionHazard } = await import("../src/paths.js");
const { resolveShellCwd } = await import("../src/shell.js");
const { serializeSession } = await import("../src/sessions.js");
const { createFeatureStates, disposeFeatureStates, notifyWorkspaceChanged } = await import("../src/features/index.js");
const { runShellInSession } = await import("../src/features/shell-session.js");
mkdirSync(CONFIG_DIR);
const config = () => writeFileSync(CONFIG_PATH, "API_URL=https://fixture.invalid/v1\nAPI_KEY=fixture-not-a-secret\nMODEL=fixture\nTOOL_MODE=native\n");
beforeEach(() => { config(); process.env.MODEL = "fixture"; process.env.TOOL_MODE = "native"; });
after(() => {
  process.chdir(originalCwd);
  for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
  Object.assign(process.env, originalEnv);
  rmSync(fixture, { recursive: true, force: true });
});

const final = (text) => finishReply({ role: "assistant", content: text }, "stop");
const call = (name, args, id = "call-1") => finishReply({ role: "assistant", content: null,
  tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }
async function until(condition, label = "condition") {
  for (let i = 0; i < 400; i++) { if (condition()) return; await new Promise((resolve) => setTimeout(resolve, 5)); }
  throw new Error(`Timed out waiting for ${label}`);
}
const textOf = (messages) => messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? ""))).join("\n");
const said = (messages, text) => messages.some((message) => message.role === "user" && typeof message.content === "string" && message.content.includes(text));

async function managerWith(reply, { store = null, bots = null } = {}) {
  const events = [];
  const manager = createChatManager({
    createAgent, send: (event) => events.push(event), store, bots,
    agentDependencies: { executeLlmCall: (messages, _onText, signal) => reply(messages, signal), loadCustomTools: async () => [] },
  });
  const first = manager.start();
  await until(() => manager.configured && manager.get(first).agent.ready && manager.list().chats.every((chat) => chat.status !== "working"), "chats start");
  return { manager, events, first };
}
async function newChat(manager) {
  const { id } = manager.create();
  await manager.whenStarted(id);
  return id;
}
const lastMeta = (events, id) => events.findLast((event) => event.chatId === id && event.type === "meta")?.meta;
// Reads note.txt by its relative name, then answers with what the tool returned.
const readsNote = (messages) => (messages.at(-1)?.role === "tool" ? final(`read: ${messages.at(-1).content}`) : call("read_file", { path: "note.txt" }));

test("without a chosen folder the workspace is where Wingman was started", () => {
  assert.equal(workspaceDirectory(), process.cwd());
  assert.equal(hasChosenDirectory(), false);
  assert.equal(resolveAbsPath("note.txt"), join(workspace, "note.txt"));
  assert.equal(resolveShellCwd(), process.cwd());
});

test("inside a chat's scope paths, the shell and delete protection use its folder", async () => {
  const holder = { directory: folderA };
  await runInWorkspace(holder, async () => {
    assert.equal(workspaceDirectory(), folderA);
    assert.equal(hasChosenDirectory(), true);
    assert.equal(resolveAbsPath("note.txt"), join(folderA, "note.txt"));
    assert.equal(resolveShellCwd(), folderA);
    assert.equal(resolveShellCwd("."), folderA);
    assert.match(describeDeletionHazard(folderA), /current workspace/);
    assert.match(describeDeletionHazard(workspace), /current workspace/, "the directory Wingman started in stays protected");
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(workspaceDirectory(), folderA, "the folder follows asynchronous work");
    // The holder is read at call time: a change applies to work already under way.
    holder.directory = folderB;
    assert.equal(workspaceDirectory(), folderB);
    holder.directory = null;
    assert.equal(workspaceDirectory(), process.cwd());
  });
  assert.equal(workspaceDirectory(), process.cwd());
});

test("folder paths are validated", () => {
  assert.equal(normalizeDirectory("relative/path"), null);
  assert.equal(normalizeDirectory(""), null);
  assert.equal(normalizeDirectory(42), null);
  assert.equal(normalizeDirectory(`${folderA}\0`), null);
  assert.equal(normalizeDirectory(folderA), folderA);
  assert.equal(checkDirectory(folderA), folderA);
  assert.throws(() => checkDirectory(join(fixture, "missing")), /does not exist/);
  assert.throws(() => checkDirectory(join(folderA, "note.txt")), /not a folder/);
  assert.throws(() => checkDirectory("project-a"), /full path/);
});

test("two chats working at once each read from their own folder", async () => {
  const gate = deferred();
  const requests = new Map();
  const { manager, events, first } = await managerWith(async (messages) => {
    const name = said(messages, "chat one") ? "one" : "two";
    requests.set(name, textOf(messages));
    if (messages.at(-1)?.role !== "tool") await gate.promise;
    return readsNote(messages);
  });
  const second = await newChat(manager);
  assert.equal(manager.setDirectory(first, folderA), folderA);
  assert.equal(lastMeta(events, first).directory, folderA);
  assert.equal(lastMeta(events, second).directory, null);
  const one = manager.submit(first, "chat one: read the note").done;
  const two = manager.submit(second, "chat two: read the note").done;
  await until(() => requests.size === 2, "both chats asked the model");
  gate.resolve();
  await Promise.all([one, two]);
  const reply = (id) => manager.get(id).agent.conversation.at(-1).content;
  assert.match(reply(first), /from project a/);
  assert.match(reply(second), /from the default workspace/);
  // The model is told where it works, and reads that folder's guidance.
  assert.ok(requests.get("one").includes(`Workspace: ${JSON.stringify(folderA)} (the folder the user chose for this chat`));
  assert.ok(requests.get("one").includes("Project A guidance"));
  assert.ok(requests.get("two").includes(`Workspace: ${JSON.stringify(workspace)}\n`));
  assert.ok(!requests.get("two").includes("Project A guidance"));
});

test("changing the folder mid-conversation tells the model once and clearing returns to the default", async () => {
  const requests = [];
  const { manager, events, first } = await managerWith(async (messages) => { requests.push(textOf(messages)); return readsNote(messages); });
  await manager.submit(first, "read the note").done;
  assert.match(manager.get(first).agent.conversation.at(-1).content, /from the default workspace/);
  manager.setDirectory(first, folderB);
  await manager.submit(first, "read it again").done;
  assert.match(manager.get(first).agent.conversation.at(-1).content, /from project b/);
  const afterChange = requests.at(-1);
  assert.ok(afterChange.includes("WORKING FOLDER CHANGED") && afterChange.includes(JSON.stringify(folderB)));
  await manager.submit(first, "and again").done;
  assert.ok(!requests.at(-1).includes("WORKING FOLDER CHANGED"), "the change is pointed out in one turn only");
  assert.equal(manager.setDirectory(first, null), null);
  assert.equal(lastMeta(events, first).directory, null);
  await manager.submit(first, "once more").done;
  assert.match(manager.get(first).agent.conversation.at(-1).content, /from the default workspace/);
});

test("a folder cannot change while the chat works, and must exist", async () => {
  const gate = deferred();
  const { manager, first } = await managerWith(async () => { await gate.promise; return final("done"); });
  assert.throws(() => manager.setDirectory(first, join(fixture, "missing")), /does not exist/);
  assert.throws(() => manager.setDirectory(first, "project-a"), /full path/);
  assert.throws(() => manager.setDirectory(first, 7), /Invalid folder/);
  assert.throws(() => manager.setDirectory("chat-000000000000", folderA), /closed/);
  assert.equal(manager.get(first).agent.directory, null);
  const running = manager.submit(first, "work").done;
  await until(() => manager.get(first).agent.busy, "chat working");
  assert.throws(() => manager.setDirectory(first, folderA), /Finish or stop the current task/);
  gate.resolve();
  await running;
  assert.equal(manager.setDirectory(first, folderA), folderA);
});

test("a chat's folder survives a restart, with or without a conversation", async () => {
  const store = createChatListStore(join(fixture, "restart-chats.json"));
  const reply = async (messages) => readsNote(messages);
  const before = await managerWith(reply, { store });
  const empty = await newChat(before.manager);
  before.manager.setDirectory(before.first, folderA);
  before.manager.setDirectory(empty, folderB);
  await before.manager.submit(before.first, "read the note").done;
  // The folder changed after the last checkpoint: the open-chat list has the latest choice.
  before.manager.setDirectory(before.first, folderB);
  const saved = JSON.parse(readFileSync(join(fixture, "restart-chats.json"), "utf8"));
  assert.deepEqual(saved.chats.map((chat) => chat.directory), [folderB, folderB]);
  await before.manager.quitAll();

  const next = await managerWith(reply, { store });
  // Only the shown chat starts at launch; the other starts when it is shown.
  next.manager.activate(before.first);
  next.manager.activate(empty);
  await until(() => next.manager.get(before.first).agent.directory === folderB && next.manager.get(empty).agent.directory === folderB, "folders restored");
  assert.equal(lastMeta(next.events, before.first).directory, folderB);
  await next.manager.submit(empty, "read the note").done;
  assert.match(next.manager.get(empty).agent.conversation.at(-1).content, /from project b/);
  await next.manager.quitAll();
});

test("a reopened bot keeps its saved folder even if the window exits during restore", async (t) => {
  const { createBot } = await import("../src/bots.js");
  const { botChatDirectory: bots } = await import("../src/desktop/bots-data.js");
  const bot = createBot({ name: "Folder reader", mission: "Read notes in this folder." });
  const store = createChatListStore(join(fixture, "bot-chats.json"));
  const { manager } = await managerWith(readsNote, { store, bots });
  t.after(() => manager.quitAll());
  const opened = manager.openBot(bot.id);
  await manager.whenStarted(opened.id);
  manager.setDirectory(opened.id, folderA);
  await manager.submit(opened.id, "Read the note").done;
  await manager.closeBot(bot.id);
  const reopened = manager.openBot(bot.id);
  const immediately = store.load();
  await manager.whenStarted(reopened.id);
  const folder = list => list.chats.find(chat => chat.id === reopened.id).directory;
  assert.equal(folder(immediately), folderA);
  assert.equal(folder(store.load()), folderA);
  await manager.quitAll();
  store.save(immediately);
  const next = await managerWith(readsNote, { store, bots });
  t.after(() => next.manager.quitAll());
  assert.equal(next.first, reopened.id);
  assert.equal(next.manager.get(reopened.id).agent.directory, folderA);
  next.manager.setDirectory(reopened.id, null);
  const cleared = store.load();
  await next.manager.quitAll();
  store.save(cleared);
  const again = await managerWith(readsNote, { store, bots });
  t.after(() => again.manager.quitAll());
  assert.equal(again.manager.get(reopened.id).agent.directory, null, "an explicit clear still wins");
});

test("a saved conversation reopens in the folder it worked in", async () => {
  const { manager, events, first } = await managerWith(async (messages) => readsNote(messages));
  const other = await newChat(manager);
  manager.setDirectory(other, folderA);
  await manager.submit(other, "read the note").done;
  const { sessionId } = await manager.close(other);
  assert.ok(sessionId);
  const reopened = await manager.openSession(sessionId);
  assert.equal(manager.get(reopened.id).agent.directory, folderA);
  assert.equal(lastMeta(events, reopened.id).directory, folderA);
  assert.equal(manager.get(first).agent.directory, null, "other chats are untouched");
  // /new keeps the chat's folder, like its approval mode.
  await manager.command(reopened.id, "/new");
  assert.equal(manager.get(reopened.id).agent.directory, folderA);
});

test("a conversation whose folder is gone continues in the default workspace", async () => {
  const gone = join(fixture, "gone");
  mkdirSync(gone);
  const { manager, events } = await managerWith(async (messages) => readsNote(messages));
  const chat = await newChat(manager);
  manager.setDirectory(chat, gone);
  await manager.submit(chat, "hello").done;
  const { sessionId } = await manager.close(chat);
  rmSync(gone, { recursive: true });
  const reopened = await manager.openSession(sessionId);
  assert.equal(manager.get(reopened.id).agent.directory, null);
  assert.ok(events.some((event) => event.chatId === reopened.id && event.type === "message" && /no longer exists/.test(event.entry.text)));
});

test("run_shell starts in the chat's folder, and a folder change ends the shell session", async () => {
  const states = createFeatureStates("agent-directory-test", {});
  const holder = { directory: folderA };
  const location = () => runShellInSession({ command: process.platform === "win32" ? "(Get-Location).Path" : "pwd -P" }, { state: states["shell-session"] });
  try {
    const first = await runInWorkspace(holder, location);
    assert.equal(first.exit_code, 0, first.stderr);
    assert.equal(realpathSync.native(first.stdout.trim()).toLowerCase(), folderA.toLowerCase());
    const session = states["shell-session"].session;
    holder.directory = folderB;
    await notifyWorkspaceChanged(states);
    assert.equal(states["shell-session"].session, null, "the session that started in the old folder is closed");
    if (session) assert.equal(session.running, false);
    const second = await runInWorkspace(holder, location);
    assert.equal(realpathSync.native(second.stdout.trim()).toLowerCase(), folderB.toLowerCase());
  } finally { await disposeFeatureStates(states); }
});

test("sessions record a chosen folder and drop an invalid one", () => {
  const messages = [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }];
  assert.equal(serializeSession({ messages, directory: folderA }).directory, folderA);
  assert.ok(!("directory" in serializeSession({ messages })));
  assert.ok(!("directory" in serializeSession({ messages, directory: "relative" })));
  assert.ok(!("directory" in serializeSession({ messages, directory: { path: folderA } })));
  assert.equal(serializeSession({ messages, directory: folderA }).workspace, process.cwd(), "workspace stays the directory Wingman started in");
});
