import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { agentFixture, baseConfig, removeTree, spyOnFs } from "./helpers/fixture-home.js";
import { approvingUi } from "./helpers/agent-ui.js";

const { workspace, quitAfter } = agentFixture("file-undo");
const { CONFIG_PATH, CONFIG_DIR, FILE_UNDO_DIR, APPROVALS_PATH } = await import("../src/constants.js");
const { listFileChanges, undoFileChange, clearFileChanges } = await import("../src/file-undo.js");
const { MAX_UNDO_FILE_BYTES, UNDO_KEEP_MS, pruneFileChanges, updateFileChanges } = await import("../src/file-undo-store.js");
const { withBotKnowledge } = await import("../src/bot-knowledge.js");
const { createBot, deleteBotAsync } = await import("../src/bots.js");
const { editFileTool, readFileTool } = await import("../src/tools.js");
const { movePathTool } = await import("../src/file-tools.js");
const { saveSession, deleteSession } = await import("../src/sessions.js");
const { createAgent } = await import("../src/agent.js");
const { callsWith, final, scripted } = await import("./helpers/model-replies.js");
const { diagnosticEvents } = await import("../src/diagnostics.js");
const { installHistoryHandlers } = await import("../src/desktop/history.js");
const scope = { botId: null, conversationId: "sample-chat" };
const other = { botId: "abcdef12", conversationId: "sample-chat" };
const file = name => join(workspace, name);
const backup = id => join(FILE_UNDO_DIR, id + ".before");
let serial = 0;
const context = () => ({ signal: new AbortController().signal, conversationId: scope.conversationId, actionId: "task:" + ++serial });
const edit = (path, old_str = "before", new_str = "after") => editFileTool({ path, old_str, new_str }, context());
const move = (source, destination) => movePathTool({ source, destination }, context());
const list = () => listFileChanges(scope);
const undo = id => undoFileChange(scope, id);

mkdirSync(CONFIG_DIR, { recursive: true });
writeFileSync(CONFIG_PATH, baseConfig);
beforeEach(() => {
  removeTree(FILE_UNDO_DIR);
  rmSync(APPROVALS_PATH, { force: true });
});

test("a real turn associates private changes with evidence, and only this conversation can undo", async () => {
  const agent = quitAfter(createAgent(approvingUi({ also: ["beginRun", "endRun"] }), {
    executeLlmCall: scripted(
      callsWith("edit_file", { path: "proposal.txt", old_str: "old", new_str: "new" }),
      callsWith("move_path", { source: "proposal.txt", destination: "ready.txt" }), final()),
    loadCustomTools: async () => [],
  }));
  writeFileSync("proposal.txt", "A private line not in the request\nold");
  await agent.start();
  await agent.submit("Update and move the proposal.");
  const owner = { botId: null, conversationId: agent.conversationId };
  const entries = await listFileChanges(owner);
  assert.deepEqual(entries.map(entry => entry.kind), ["move", "edit"]);
  assert.deepEqual(entries.map(entry => entry.actionId), agent.sessionSnapshot().taskEvidence.actions.map(action => action.id).reverse());
  assert.equal(entries[0].originalPath, file("proposal.txt"));
  assert.equal(entries[0].path, file("ready.txt"));
  assert.deepEqual(await list(), []);
  await assert.rejects(undo(entries[0].id), /unavailable|no longer/);
  assert.doesNotMatch(JSON.stringify([entries, agent.sessionSnapshot(), diagnosticEvents()]), /A private line|\.before"/);
  for (const entry of entries) await undoFileChange(owner, entry.id);
  assert.equal(readFileSync("proposal.txt", "utf8"), "A private line not in the request\nold");
  assert.equal(existsSync("ready.txt"), false);
  await agent.quit();
});

test("a scheduled specialist leaves no unreachable undo copy, while Orion's own run can be reopened and undone", async t => {
  const { createHeadlessUI } = await import("../src/headless-ui.js");
  const bot = createBot({ name: "Reports", mission: "Edit reports." });
  t.after(() => deleteBotAsync(bot.id));
  async function run(scheduledBot, path) {
    const job = { scheduledJob: "12345678", scheduledBot };
    const agent = quitAfter(createAgent(createHeadlessUI(), {
      ...job, headless: true, loadCustomTools: async () => [],
      executeLlmCall: scripted(callsWith("edit_file", { path, old_str: "old", new_str: "new" }),
        callsWith("move_path", { source: path, destination: "ready-" + path }), final()),
    }));
    writeFileSync(path, "old");
    await agent.start();
    await agent.submit("Edit and move the report.");
    assert.equal(readFileSync("ready-" + path, "utf8"), "new");
    const snapshot = agent.sessionSnapshot();
    assert.equal(snapshot.taskEvidence.actions.length, 2);
    assert.ok(!snapshot.botChat);
    const saved = saveSession(snapshot, job);
    await agent.quit();
    return { id: saved.id, conversationId: snapshot.conversationId };
  }
  const specialist = await run(bot.id, "specialist.txt");
  for (const botId of [bot.id, null]) {
    assert.deepEqual(await listFileChanges({ botId, conversationId: specialist.conversationId }), []);
  }
  assert.ok(!existsSync(FILE_UNDO_DIR) || !readdirSync(FILE_UNDO_DIR).some(name => name.endsWith(".before")));

  const main = await run(null, "ordinary.txt");
  const reopened = quitAfter(createAgent(approvingUi(), { loadCustomTools: async () => [] }));
  await reopened.start();
  await reopened.submit(`/resume ${main.id}`);
  assert.equal(reopened.conversationId, main.conversationId);
  const owner = { botId: null, conversationId: reopened.conversationId };
  const changes = await listFileChanges(owner);
  assert.deepEqual(changes.map(change => change.kind), ["move", "edit"]);
  for (const change of changes) await undoFileChange(owner, change.id);
  assert.equal(readFileSync("ordinary.txt", "utf8"), "old");
  await reopened.quit();
});

test("exact bytes survive whole-file replacement and chained edits, including BOM, CRLF and empty files", async () => {
  const original = Buffer.from("\ufeffbefore\r\n", "utf16le");
  writeFileSync("utf16.txt", original);
  const revision = readFileTool({ path: "utf16.txt" }).revision;
  await editFileTool({ path: "utf16.txt", new_str: "middle\n", overwrite: true, expected_revision: revision }, context());
  await edit("utf16.txt", "middle", "after");
  const [latest, first] = await list();
  assert.equal(first.bytes, original.length);
  assert.equal(Date.parse(first.expiresAt) - Date.parse(first.savedAt), UNDO_KEEP_MS);
  await assert.rejects(undo(first.id), /changed/);
  await undo(latest.id);
  await undo(first.id);
  assert.deepEqual(readFileSync("utf16.txt"), original);
  assert.ok((await list()).every(entry => entry.undoneAt));
  await assert.rejects(undo(first.id), /no longer/);
  assert.deepEqual(readdirSync(FILE_UNDO_DIR), ["changes.json"]);
  writeFileSync("empty.txt", "");
  await editFileTool({ path: "empty.txt", new_str: "content", overwrite: true, expected_revision: readFileTool({ path: "empty.txt" }).revision }, context());
  await undo((await list())[0].id);
  assert.equal(statSync("empty.txt").size, 0);
});

test("an identical whole-file overwrite keeps the preceding edit undoable", async () => {
  const path = "unchanged.txt";
  writeFileSync(path, "before\r\n");
  const { revision } = await edit(path);
  const [entry] = await list();
  const result = await editFileTool({ path, new_str: "after\n", overwrite: true, expected_revision: revision }, context());
  assert.equal(result.action, "unchanged");
  assert.deepEqual(await list(), [entry]);
  await undo(entry.id);
  assert.equal(readFileSync(path, "utf8"), "before\r\n");
});

test("no deletion is offered for created files, no-op edits, failed writes, folders, or oversized files", async () => {
  await edit("created.txt", "", "new");
  await edit("created.txt", "new", "new");
  assert.ok((await edit("created.txt", "missing", "new")).error);
  mkdirSync("folder");
  await move("folder", "renamed");
  writeFileSync("large.bin", Buffer.alloc(MAX_UNDO_FILE_BYTES + 1));
  await move("large.bin", "moved-large.bin");
  assert.deepEqual(await list(), []);
  assert.equal(existsSync(FILE_UNDO_DIR), false);
});

test("another program's replacement and in-place changes survive even when the file name and size match", async () => {
  for (const path of ["replaced.txt", "changed.txt"]) {
    writeFileSync(path, "before");
    await edit(path);
    const [entry] = await list();
    if (path === "replaced.txt") renameSync(path, "original-kept.txt");
    const text = path === "replaced.txt" ? "after" : "other";
    writeFileSync(path, text);
    await assert.rejects(undo(entry.id), /changed/);
    assert.equal(readFileSync(path, "utf8"), text);
  }
});

test("a changed edit policy blocks restore and concurrent requests can restore a revision only once", async () => {
  writeFileSync("protected.txt", "before");
  await edit("protected.txt");
  const [entry] = await list();
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "edit_file", decision: "deny" }] }));
  await assert.rejects(undo(entry.id), /rules/);
  assert.equal(readFileSync("protected.txt", "utf8"), "after");
  rmSync(APPROVALS_PATH);
  const outcomes = await Promise.allSettled([undo(entry.id), undo(entry.id)]);
  assert.equal(outcomes.filter(outcome => outcome.status === "fulfilled").length, 1);
  assert.equal(readFileSync("protected.txt", "utf8"), "before");
  assert.equal(existsSync(backup(entry.id)), false);
});

test("undo checks the move destination, the original folder and both paths under current approval rules", async () => {
  mkdirSync("from");
  const source = file("from/note.txt");
  writeFileSync(source, "original");
  await move(source, "sent.txt");
  const [entry] = await list();
  writeFileSync(source, "another file");
  await assert.rejects(undo(entry.id), /original name/);
  assert.equal(readFileSync(source, "utf8"), "another file");
  rmSync(source);
  writeFileSync(APPROVALS_PATH, JSON.stringify({ rules: [{ tool: "move_path", path: source, decision: "deny" }] }));
  await assert.rejects(undo(entry.id), /rules/);
  rmSync(APPROVALS_PATH);
  renameSync("from", "old-folder");
  mkdirSync("from");
  await assert.rejects(undo(entry.id), /original folder/);
  assert.equal(readFileSync("sent.txt", "utf8"), "original");
  assert.equal(existsSync(source), false);
});

test("undo preserves an editor save made as Orion removes the moved name", async t => {
  const source = file("undo-before.txt"), destination = file("undo-after.txt");
  writeFileSync(source, "original");
  assert.equal((await move(source, destination)).action, "moved");
  const [entry] = await list();
  const pending = file("editor.tmp");
  writeFileSync(pending, "new work");
  const rename = renameSync;
  const { spy, restore } = spyOnFs(t, "renameSync");
  spy.mock.mockImplementation((from, to) => {
    if (from === destination) rename(pending, destination);
    return rename(from, to);
  });
  try { await assert.rejects(undo(entry.id), /check both locations/i); } finally { restore(); }
  assert.equal(readFileSync(source, "utf8"), "original");
  assert.equal(readFileSync(destination, "utf8"), "new work");
  assert.equal((await list())[0].undoneAt, undefined);
  assert.deepEqual(readdirSync(workspace).filter(name => name.startsWith(".move-")), []);
});

test("private backups stay out of file tools and cross-bot history, even through a hard link", async () => {
  const bot = createBot({ name: "Audit", mission: "Edit reports." });
  const owner = { ...scope, botId: bot.id };
  writeFileSync("scoped.txt", "before");
  await withBotKnowledge(bot.id, () => edit("scoped.txt"));
  const [entry] = await listFileChanges(owner);
  assert.deepEqual(await list(), []);
  assert.equal(await clearFileChanges(scope), 0);
  await assert.rejects(undo(entry.id), /no longer/);
  assert.match(readFileTool({ path: backup(entry.id) }).error, /private/);
  linkSync(backup(entry.id), "alias.txt");
  assert.match(readFileTool({ path: "alias.txt" }).error, /private/);
  await assert.rejects(undoFileChange(owner, entry.id), /backup/);
  rmSync("alias.txt");
  writeFileSync(backup(entry.id), "broken");
  await assert.rejects(undoFileChange(owner, entry.id), /backup/);
  assert.equal(readFileSync("scoped.txt", "utf8"), "after");
  await deleteBotAsync(bot.id);
  assert.deepEqual(await listFileChanges(owner), []);
  assert.equal(existsSync(backup(entry.id)), false);
});

test("an unavailable backup folder does not fail the edit or write through a substituted directory link", async () => {
  mkdirSync("elsewhere");
  symlinkSync(file("elsewhere"), FILE_UNDO_DIR, process.platform === "win32" ? "junction" : "dir");
  writeFileSync("available.txt", "before");
  assert.equal((await edit("available.txt")).action, "modified");
  assert.deepEqual(readdirSync("elsewhere"), []);
  await assert.rejects(list(), /Could not read/);
});

test("a retained save keeps the backup, deleting the last record drops it, housekeeping purges expired copies", async t => {
  const save = () => saveSession({ messages: [{ role: "user", content: "edit" }], conversationId: scope.conversationId });
  const first = save(), second = save();
  writeFileSync("remember.txt", "before");
  await edit("remember.txt");
  const [entry] = await list();
  deleteSession(first.id);
  assert.ok(existsSync(backup(entry.id)));
  deleteSession(second.id);
  assert.equal(existsSync(backup(entry.id)), false);
  await edit("remember.txt", "after", "again");
  const [later] = await list();
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(later.expiresAt) });
  pruneFileChanges();
  assert.equal(existsSync(backup(later.id)), false);
  assert.deepEqual(await list(), []);
});

test("one blocked backup reports a failed clear without blocking other copies or another chat's undo", async () => {
  const sibling = { ...scope, conversationId: "another-chat" };
  writeFileSync("stuck.txt", "before");
  await edit("stuck.txt");
  const [stuck] = await list();
  writeFileSync("clearable.txt", "before");
  await edit("clearable.txt");
  const [clearable] = await list();
  writeFileSync("sibling.txt", "before");
  await editFileTool({ path: "sibling.txt", old_str: "before", new_str: "after" }, { ...context(), conversationId: sibling.conversationId });
  const [otherEdit] = await listFileChanges(sibling);

  // A directory in place of a copy reliably refuses unlink on every platform.
  const blocked = backup(stuck.id);
  rmSync(blocked);
  mkdirSync(blocked);
  writeFileSync(join(blocked, "keep.txt"), "untouched");
  await assert.rejects(clearFileChanges(scope), /Could not clear all the file backups/);
  assert.equal(existsSync(backup(clearable.id)), false);
  assert.deepEqual(await listFileChanges(sibling), [otherEdit]);
  await undoFileChange(sibling, otherEdit.id);
  assert.equal(readFileSync("sibling.txt", "utf8"), "before");
  assert.equal(existsSync(backup(otherEdit.id)), false);

  // Until the orphan is gone a failed index write must not add more copies.
  assert.equal((await edit("clearable.txt", "after", "again")).action, "modified");
  assert.deepEqual(await list(), []);
  assert.equal(readFileSync(join(blocked, "keep.txt"), "utf8"), "untouched");
  removeTree(blocked);
  await edit("clearable.txt", "again", "final");
  assert.equal((await list()).length, 1);
});

test("newer receipts win under the shared count and byte limits, and sweep drops old copies", async () => {
  writeFileSync("limit.txt", "before");
  mkdirSync(FILE_UNDO_DIR);
  const orphan = backup(randomUUID());
  writeFileSync(orphan, "interrupted");
  await edit("limit.txt");
  assert.equal(existsSync(orphan), false);
  const [original] = await list();
  // The limit calculation uses the index. Fill its remaining slots without
  // copying 32 MiB of padding to disk in every test run.
  await updateFileChanges(([entry]) => [
    ...Array.from({ length: 100 }, () => ({ ...entry, id: randomUUID() })), entry,
  ]);
  assert.equal((await list()).length, 100);
  assert.equal(existsSync(backup(original.id)), false);
  await updateFileChanges(entries => entries.map(entry => ({ ...entry, bytes: MAX_UNDO_FILE_BYTES })));
  assert.equal((await list()).length, 8);
});

test("the desktop rechecks the chat and exact reviewed changes after waiting, including before clearing newer backups", async () => {
  let busy = false;
  const chat = { agent: { ready: true, conversationId: scope.conversationId, directory: workspace, sessionSnapshot: () => ({}) } };
  const handlers = new Map();
  installHistoryHandlers({ handle: (key, handler) => handlers.set(key, handler), chats: { get: () => chat, busy: () => busy } });
  const open = () => handlers.get("chats:changes")("chat");
  const clear = scope => handlers.get("chats:clear-changes")("chat", scope);
  const restore = review => handlers.get("chats:undo-change")("chat", review.scope, review.files[0].id);
  writeFileSync("visible.txt", "before");
  await edit("visible.txt");
  const first = await open();
  await edit("visible.txt", "after", "newer");
  await assert.rejects(clear(first.scope), /Reopen Action history/);
  const current = await open();
  assert.equal(current.files.length, 2);
  const pending = restore(current);
  busy = true;
  await assert.rejects(pending, /idle/);
  busy = false;
  const clearing = clear(current.scope);
  chat.agent.conversationId = "a-different-chat";
  await assert.rejects(clearing, /Reopen Action history/);
  chat.agent.conversationId = scope.conversationId;
  chat.botId = other.botId;
  assert.deepEqual((await open()).files, []);
  await assert.rejects(restore(current), /Reopen Action history/);
  chat.botId = null;
  assert.equal(readFileSync("visible.txt", "utf8"), "newer");
  const result = await restore(current);
  assert.equal(result.id, current.files[0].id);
  assert.equal(readFileSync("visible.txt", "utf8"), "after");
  assert.equal(await clear((await open()).scope), 2);
  assert.deepEqual(await list(), []);
});
