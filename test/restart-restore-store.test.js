// Restart to update while a chat works (#998). The restore (the open chat
// and its unsent text) goes through the main process, which keeps it in a
// file of its own and gives it to the next window once. Restart waits while
// a chat works, and a close that still ends up finishing chats in the
// background starts the new release only once they are done.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeSync } from "../src/core/remove-tree.js";
import { restartRestoreOf, saveRestartRestore, takeRestartRestore, restartWaitsMessage, RESTORE_MAX_AGE_MS, MAX_RESTORE_TEXT, RESTART_RESTORE_PATH }
  from "../src/desktop/restart-restore-store.js";
import { CONFIG_DIR } from "../src/constants.js";
import { methodForChannel } from "../src/desktop/ipc/index.js";
import { checkArguments } from "../src/desktop/ipc/contract.js";
import { saveRestartRestore as saveInWindow, restoreToApply, RESTART_RESTORE_KEY } from "../src/desktop/renderer/restart-restore.js";

const fixture = mkdtempSync(join(tmpdir(), "wingman-restart-restore-"));
after(() => removeTreeSync(fixture));
const NOW = Date.parse("2026-12-13T10:00:00Z");
const CHAT = "chat-00000000000a";
const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the restore is kept in the data folder, in a file of its own", () => {
  assert.equal(RESTART_RESTORE_PATH, join(CONFIG_DIR, "desktop-restart.json"));
});

test("main takes only a restore it can bring back: a chat id and bounded text", () => {
  assert.deepEqual(restartRestoreOf({ chatId: CHAT, text: "half a thought" }), { chatId: CHAT, text: "half a thought" });
  assert.deepEqual(restartRestoreOf({ chatId: CHAT }), { chatId: CHAT, text: "" });
  assert.deepEqual(restartRestoreOf({ chatId: CHAT, text: "x", extra: "dropped" }), { chatId: CHAT, text: "x" });
  for (const bad of [null, "chat", [], { chatId: "../../etc" }, { chatId: CHAT, text: 5 }, { chatId: CHAT, text: "x".repeat(MAX_RESTORE_TEXT + 1) }]) {
    assert.equal(restartRestoreOf(bad), null, JSON.stringify(bad)?.slice(0, 60));
  }
});

test("Restart's restore crosses IPC checked, and only its own fields travel", () => {
  for (const channel of ["update-restart", "update-retry"]) {
    const check = (...args) => checkArguments(methodForChannel(channel), args);
    assert.deepEqual(check(), [null], "nothing handed over");
    assert.deepEqual(check(null), [null]);
    assert.deepEqual(check({ chatId: CHAT, text: "draft", sneaky: true }), [{ chatId: CHAT, text: "draft" }]);
    assert.throws(() => check({ chatId: "chat-x", text: "" }), /^Error: Invalid restart request\.$/);
    assert.throws(() => check({ chatId: CHAT }), /^Error: Invalid restart request\.$/);
    assert.throws(() => check({ chatId: CHAT, text: "x".repeat(MAX_RESTORE_TEXT + 1) }), /^Error: Invalid restart request\.$/);
  }
});

test("the next process takes the restore once, and not when it is stale or damaged", async () => {
  const path = join(fixture, "once.json");
  assert.equal(await saveRestartRestore({ chatId: CHAT, text: "half a thought" }, { path, now: NOW }), true);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { chatId: CHAT, text: "half a thought", at: NOW });
  assert.deepEqual(takeRestartRestore({ path, now: NOW + 5000 }), { chatId: CHAT, text: "half a thought" });
  assert.equal(existsSync(path), false, "taking it removes the file");
  assert.equal(takeRestartRestore({ path, now: NOW + 6000 }), null, "once");

  // Nothing valid to save: no file.
  assert.equal(await saveRestartRestore({ chatId: null, text: "x" }, { path, now: NOW }), false);
  assert.equal(existsSync(path), false);

  // A restart that did not happen within a day is not brought back later, nor one from the future.
  await saveRestartRestore({ chatId: CHAT, text: "old" }, { path, now: NOW });
  assert.equal(takeRestartRestore({ path, now: NOW + RESTORE_MAX_AGE_MS + 1 }), null);
  assert.equal(existsSync(path), false, "a stale one is removed too");
  await saveRestartRestore({ chatId: CHAT, text: "later" }, { path, now: NOW + 10 * 60_000 });
  assert.equal(takeRestartRestore({ path, now: NOW }), null);

  // What a damaged or forged file holds is never handed to the window.
  for (const bad of ["{not json", "[]", JSON.stringify({ chatId: "x", text: "", at: NOW }), JSON.stringify({ chatId: CHAT, text: "x" })]) {
    writeFileSync(path, bad);
    assert.equal(takeRestartRestore({ path, now: NOW }), null, bad);
    assert.equal(existsSync(path), false, bad);
  }
});

test("Restart waits for working chats and scheduled runs, including bots", () => {
  assert.equal(restartWaitsMessage(0, false), null);
  assert.match(restartWaitsMessage(0, true), /scheduled task is running/);
  assert.match(restartWaitsMessage(1, true), /scheduled task and other work/);
  assert.equal(restartWaitsMessage(1), "One task is still in progress. Finish or stop all work before restarting.");
  assert.equal(restartWaitsMessage(3), "3 tasks are still in progress. Finish or stop all work before restarting.");
});

test("the window hands main the restore, and the next window prefers main's and clears its own", () => {
  const saved = new Map();
  const storage = { getItem: (key) => (saved.has(key) ? saved.get(key) : null), setItem: (key, value) => saved.set(key, value) };
  assert.deepEqual(saveInWindow({ chatId: CHAT, text: "draft" }, storage, NOW), { chatId: CHAT, text: "draft" });
  assert.equal(saveInWindow({ chatId: null, text: "draft" }, storage, NOW), null, "no chat open: nothing to hand over");
  // Main's copy wins; the window's own is taken so it never comes back later.
  assert.deepEqual(restoreToApply({ chatId: "chat-00000000000b", text: "from main" }, storage, NOW + 1000), { chatId: "chat-00000000000b", text: "from main" });
  assert.equal(saved.get(RESTART_RESTORE_KEY), "");
  // A restart from a release before #998 hands nothing to main: the window's own copy is used.
  saveInWindow({ chatId: CHAT, text: "draft" }, storage, NOW);
  assert.deepEqual(restoreToApply(null, storage, NOW + 1000), { chatId: CHAT, text: "draft" });
  assert.equal(restoreToApply(null, storage, NOW + 2000), null);
});

// main.js needs Electron: the order it does things in is checked in its source.
const main = source("src/desktop/main.js");
const between = (start, end) => main.slice(main.indexOf(start), main.indexOf(end, main.indexOf(start)));

test("Restart and Try again wait while a chat works, and hand main the restore", () => {
  const gate = between("function restartFromWindow(scheduler, restore, start) {", "\n}\n");
  assert.match(gate, /const wait = restartWaitsMessage\(chats\.runningTasks\(\)\.length, scheduler\.runInFlight\);\n\s+if \(wait\) throw new Error\(wait\);/);
  assert.ok(gate.indexOf("throw") < gate.indexOf("start()"), "refused before anything restarts");
  assert.match(main, /handle\('update-restart', restore => restartFromWindow\(scheduler, restore, \(\) => updates\.restart\(\)\)\);/);
  assert.match(main, /handle\('update-retry', restore => restartFromWindow\(scheduler, restore, \(\) => updates\.retryRelease\(\)\)\);/);
  // The restore is written before the window closes.
  const restart = between("function restartIntoUpdate(scheduler) {", "\n}\n");
  assert.match(restart, /scheduler\.stop\(\);[\s\S]+saveRestartRestore/);
  assert.match(restart, /saveRestartRestore\(restore\)\.catch\(.*\)\.finally\(close\);/);
});

test("the next window gets the restore once, from ready(), for a chat that is open", () => {
  assert.match(main, /return \{ activeChatId, restore: restoreAfterRestart\(\) \};/);
  const once = between("function restoreAfterRestart() {", "\n}\n");
  assert.match(once, /if \(restoreTaken\) return null;\n\s+restoreTaken = true;\n\s+const restore = takeRestartRestore\(\);/);
  assert.match(once, /chats\.list\(\)\.chats\.some\(item => item\.id === restore\.chatId\)/);
  const app = source("src/desktop/renderer/App.jsx");
  assert.match(app, /const \{ activeChatId, restore: handed \} = await api\.ready\(\);/);
  assert.match(app, /const restore = restoreToApply\(handed\);/);
  assert.match(app, /return saveRestartRestore\(\{ chatId, text \}\);/);
  for (const [file, call] of [["UpdateLine.jsx", "api.updates.restart(restore)"], ["UpdatesSettings.jsx", "api.updates.restart(beforeRestart())"],
    ["UpdatesSettings.jsx", "api.updates.retry(beforeRestart())"], ["UpdateBars.jsx", "api.updates.retry(restore)"]]) {
    assert.ok(source(`src/desktop/renderer/${file}`).includes(call), `${file}: ${call}`);
  }
});

test("the window's storage is flushed before the new release starts", () => {
  const start = between("function startNewWindow() {", "\n}\n");
  const flush = start.indexOf("session.defaultSession.flushStorageData();");
  assert.ok(flush > start.indexOf("if (!relaunchPending()) return;") && flush < start.indexOf("spawn("), "after the check, before the spawn");
});

test("a close that finishes chats in the background starts the new release only once they are done", () => {
  const background = between("const continueInBackground = ", "let choosing = false;");
  assert.match(background, /chats\.drain\(\{ onDone: \(\) => \{ if \(relaunching\) startNewWindow\(\); app\.quit\(\); \} \}\)/);
  assert.equal(background.split("startNewWindow();").length - 1, 1, "not also at once, beside the draining process");
});
