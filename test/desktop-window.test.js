// The desktop window's behavior around the OS: telling the user when a chat
// needs them, the question asked on close, the window's saved place, Orion's
// own icon and taskbar identity, the detached launch, and the window settings.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { temporaryFolder } from "./helpers/fixture-home.js";
import { join } from "node:path";
import { createAttentionNotifier, outcomeText } from "../src/desktop/attention.js";
import { closePromptOptions, closePromptAnswer, onCloseSetting } from "../src/desktop/close-prompt.js";
import { windowPlacement, createWindowStateStore, DEFAULT_SIZE } from "../src/desktop/window-state.js";
import { writeJsonAtomic, readJsonFile } from "../src/desktop/json-file.js";
import {
  APP_USER_MODEL_ID, ICON_ICO, startsThisInstall, shortcutUpdate, refreshShortcuts, refreshMenuEntry, quoteWindowsArgument, relaunchCommandLine, stableIconPath,
  SHORTCUT_DESCRIPTION, refreshTerminalCommand, terminalCommandPath, terminalCommandText, launcherCommandText, refreshLauncherCommands,
} from "../src/desktop/app-identity.js";
import { showDetachedFailure, DETACH_FLAG } from "../src/desktop/launch.js";
import { desktopSettingsChanges, desktopSettingsSnapshot, changesNeedIdleChats } from "../src/desktop/settings.js";
import { installPowerAwareness } from "../src/desktop-power.js";
import { createStore, receiveEvents, waitingOnUser } from "../src/desktop/renderer/chat-store.js";

const folder = t => temporaryFolder("orion-window-", t);

// --- Telling the user (#212) ---------------------------------------------------

function notifier({ attending = false, enabled = true, windowless = false } = {}) {
  const state = { attending, enabled, windowless, flashes: 0, notices: [] };
  const attention = createAttentionNotifier({
    attending: () => state.attending, flash: () => { state.flashes++; }, notify: (notice) => state.notices.push(notice),
    enabled: () => state.enabled, windowless: () => state.windowless,
  });
  return { attention, state };
}
const view = (...chats) => ({ chats: chats.map(([id, status, title = `Chat ${id}`, promptKind = null]) => ({ id, status, title, promptKind })) });

test("a task that ends while Orion is not in front flashes the taskbar and notifies once, with the title and outcome only", () => {
  const { attention, state } = notifier();
  attention.run({ type: "start", chatId: "chat-a" });
  attention.run({ type: "finished", chatId: "chat-a", title: "Book the flights", outcome: "Finished", background: false });
  assert.equal(state.flashes, 1);
  assert.deepEqual(state.notices, [{ title: "Book the flights", body: "Finished.", chatId: "chat-a" }]);
  // The next run is told about again.
  attention.run({ type: "start", chatId: "chat-a" });
  attention.run({ type: "finished", chatId: "chat-a", title: "Book the flights", outcome: "Needs attention", background: false });
  assert.equal(state.notices.length, 2);
  assert.match(state.notices[1].body, /problem/);
});

test("a chat that starts waiting for an approval while unfocused notifies as well as flashes, once per run", () => {
  const { attention, state } = notifier();
  attention.status(view(["chat-a", "working"]));
  attention.status(view(["chat-a", "awaiting_approval", "Pay the invoice", "confirm"]));
  assert.equal(state.flashes, 1);
  assert.deepEqual(state.notices, [{ title: "Pay the invoice", body: "Needs your approval.", chatId: "chat-a" }]);
  // Still waiting (another status event): nothing new.
  attention.status(view(["chat-a", "awaiting_approval", "Pay the invoice", "confirm"]));
  assert.equal(state.notices.length, 1);
  // Its run then ends while the user is still away: no second notification for the run.
  attention.run({ type: "finished", chatId: "chat-a", title: "Pay the invoice", outcome: "Stopped", background: false });
  assert.equal(state.notices.length, 1);
  assert.equal(state.flashes, 2);
  // A question rather than an approval.
  attention.status(view(["chat-b", "awaiting_approval", "Plan", "choice"]));
  assert.equal(state.notices.at(-1).body, "Needs your answer.");
});

test("browser hand-offs and certificate requests use the same quiet, once-per-chat notifications", () => {
  const { attention, state } = notifier();
  const request = { chatId: "chat-a", title: "Work", kind: "handoff" };
  attention.browser(request);
  attention.browser({ ...request, kind: "certificate" });
  assert.deepEqual(state.notices, [{ title: "Work", chatId: "chat-a", body: "Needs you in the Browser panel." }]);
  assert.equal(state.flashes, 1);
  attention.run({ type: "finished", chatId: "chat-a", title: "Work", outcome: "Finished" });
  assert.equal(state.notices.length, 1);
  attention.browser({ ...request, kind: "certificate" });
  assert.match(state.notices[1].body, /choose a certificate/);
  for (const options of [{ attending: true }, { enabled: false }, { windowless: true }]) {
    const quiet = notifier(options);
    quiet.attention.browser(request);
    assert.deepEqual(quiet.state.notices, []);
    assert.equal(quiet.state.flashes, 0);
  }
});

test("nothing fires while the window is focused, and focusing it resets what was told", () => {
  const { attention, state } = notifier({ attending: true });
  attention.status(view(["chat-a", "awaiting_approval"]));
  attention.run({ type: "finished", chatId: "chat-a", title: "x", outcome: "Finished", background: false });
  assert.equal(state.flashes, 0);
  assert.deepEqual(state.notices, []);
  state.attending = false;
  attention.status(view(["chat-a", "working"]));
  attention.status(view(["chat-a", "awaiting_approval"]));
  assert.equal(state.notices.length, 1);
  attention.focused();
  attention.status(view(["chat-a", "working"]));
  attention.status(view(["chat-a", "awaiting_approval"]));
  assert.equal(state.notices.length, 2, "after the user came back, a new wait is told again");
});

test("the setting turns all of it off", () => {
  const { attention, state } = notifier({ enabled: false });
  attention.status(view(["chat-a", "awaiting_approval"]));
  attention.run({ type: "finished", chatId: "chat-a", title: "x", outcome: "Finished", background: false });
  attention.run({ type: "finished", chatId: "chat-b", title: "y", outcome: "Finished", background: true });
  assert.equal(state.flashes, 0);
  assert.deepEqual(state.notices, []);
});

test("chats finishing without a window notify when each ends, including a stop for an answer; prompts there do not", () => {
  const { attention, state } = notifier({ windowless: true });
  attention.status(view(["chat-a", "awaiting_approval"]));
  assert.deepEqual(state.notices, [], "a prompt without a window stops the task; its end is what is told");
  attention.run({ type: "finished", chatId: "chat-a", title: "Fill the form", outcome: "Stopped", background: true, reason: "needs_answer" });
  attention.run({ type: "finished", chatId: "chat-b", title: "Report", outcome: "Verified", background: true, reason: null });
  assert.equal(state.flashes, 0, "no window to flash");
  assert.deepEqual(state.notices.map((notice) => notice.body), ["Stopped: it needs your answer. Open Orion to continue.", "Finished."]);
});

test("outcome text names how a task ended and nothing else", () => {
  for (const outcome of ["Finished", "Verified", "Stopped", "Paused", "Needs attention", "Partial", "Blocked", "Unknown", null]) {
    assert.ok(outcomeText(outcome).length < 100, String(outcome));
  }
  assert.equal(outcomeText("Something else entirely and very long ".repeat(4)).length <= 48, true);
  assert.equal(outcomeText("Finished", "stopped"), "Stopped.");
});

test("a listener that throws does not break the notifier", () => {
  const attention = createAttentionNotifier({ attending: () => { throw new Error("gone"); }, flash: () => { throw new Error("x"); }, notify: () => { throw new Error("y"); } });
  attention.status(view(["chat-a", "awaiting_approval"]));
  attention.run({ type: "finished", chatId: "chat-a", title: "x", outcome: "Finished" });
});

test("the renderer counts chats that wait on the user and follows a clicked notification", () => {
  const list = [
    { id: "chat-000000000001", status: "awaiting_approval" }, { id: "chat-000000000002", status: "done" },
    { id: "chat-000000000003", status: "error" }, { id: "chat-000000000004", status: "working" },
    { id: "chat-000000000005", status: "done", settled: true }, { id: "chat-000000000006", status: "idle" },
  ];
  assert.equal(waitingOnUser(list), 2, "an approval and a problem; a result not read yet does not wait on the user");
  let store = receiveEvents(createStore(), [{ type: "chats:status", chats: list.map((item) => ({ ...item, title: "t" })), activeChatId: list[0].id }]);
  assert.equal(store.showChatRequest, 0);
  store = receiveEvents(store, [{ type: "show-chat", id: "chat-000000000003" }]);
  assert.equal(store.selectedChatId, "chat-000000000003");
  assert.equal(store.showChatRequest, 1);
  assert.equal(receiveEvents(store, [{ type: "show-chat", id: "chat-0000000000ff" }]), store, "an unknown chat changes nothing");
});

// --- The question asked on close (#213) ----------------------------------------

test("closing with working chats asks three ways and names the chats that wait on the user", () => {
  const options = closePromptOptions([{ id: "a", title: "Research vendors", waiting: false }, { id: "b", title: "Send the report", waiting: true }]);
  assert.equal(options.message, "2 tasks are still in progress.");
  assert.deepEqual(options.buttons, ["Keep working in the background", "Stop work and quit", "Cancel"]);
  assert.equal(options.cancelId, 2);
  assert.match(options.checkboxLabel, /Don't ask again/);
  assert.match(options.detail, /stops work that needs your approval or answer\.\n {2}• Send the report/);
  assert.doesNotMatch(options.detail, /Research vendors/);
  assert.equal(closePromptOptions([{ title: "x", waiting: false }]).message, "One task is still in progress.");
  const many = closePromptOptions(Array.from({ length: 7 }, (_, index) => ({ title: `c${index}`, waiting: true }))).detail;
  assert.match(many, /and 2 more/);
});

test("the answer maps to a choice, and Don't ask again remembers only a real choice", () => {
  assert.deepEqual(closePromptAnswer({ response: 0, checkboxChecked: false }), { choice: "background", remember: null });
  assert.deepEqual(closePromptAnswer({ response: 1, checkboxChecked: true }), { choice: "stop", remember: "stop" });
  assert.deepEqual(closePromptAnswer({ response: 2, checkboxChecked: true }), { choice: null, remember: null });
  assert.deepEqual(closePromptAnswer({}), { choice: null, remember: null });
  assert.equal(onCloseSetting({}), "ask");
  assert.equal(onCloseSetting({ ON_CLOSE: " Stop " }), "stop");
  assert.equal(onCloseSetting({ ON_CLOSE: "explode" }), "ask");
});

// --- The window's place (#216) -------------------------------------------------

const primary = { workArea: { x: 0, y: 0, width: 1920, height: 1040 } };
const right = { workArea: { x: 1920, y: 0, width: 2560, height: 1400 } };

test("a saved size, place and maximized state are used while they are on a display", () => {
  const saved = { bounds: { x: 2000, y: 100, width: 1500, height: 900 }, maximized: true };
  assert.deepEqual(windowPlacement(saved, [primary, right]), { x: 2000, y: 100, width: 1500, height: 900, maximized: true });
  assert.deepEqual(windowPlacement(null, [primary]), { ...DEFAULT_SIZE, maximized: false });
  assert.deepEqual(windowPlacement({ bounds: { x: 1, y: 2, width: 10, height: 10 } }, [primary]), { ...DEFAULT_SIZE, maximized: false }, "below the minimum size");
});

test("a window saved on a monitor that is gone opens where the system puts it, at a size that fits", () => {
  const saved = { bounds: { x: 2000, y: 100, width: 2400, height: 1300 }, maximized: false };
  const placement = windowPlacement(saved, [primary]);
  assert.equal(placement.x, undefined);
  assert.equal(placement.y, undefined);
  assert.deepEqual([placement.width, placement.height], [1920, 1040]);
  // Only a sliver of the title bar on screen is not reachable either.
  assert.equal(windowPlacement({ bounds: { x: 1900, y: 100, width: 800, height: 600 } }, [primary]).x, undefined);
  assert.equal(windowPlacement({ bounds: { x: 100, y: -500, width: 800, height: 600 } }, [primary]).x, undefined);
});

function fakeWindow(bounds, maximized = false) {
  const listeners = {};
  return {
    destroyed: false, bounds, maximized,
    on(event, handler) { (listeners[event] ??= []).push(handler); },
    emit(event) { for (const handler of listeners[event] ?? []) handler(); },
    isDestroyed() { return this.destroyed; }, getNormalBounds() { return this.bounds; }, isMaximized() { return this.maximized; },
  };
}

test("the window's place is saved after it moves and when it closes, and read back", async (t) => {
  const path = join(folder(t), "desktop-window.json");
  const store = createWindowStateStore(path, { delayMs: 10 });
  const window = fakeWindow({ x: 50, y: 60, width: 1300, height: 850 });
  store.track(window);
  window.emit("move");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(readJsonFile(path), { version: 1, bounds: { x: 50, y: 60, width: 1300, height: 850 }, maximized: false });
  window.maximized = true;
  store.saveNow(window);
  assert.deepEqual(store.load([primary]), { x: 50, y: 60, width: 1300, height: 850, maximized: true });
  assert.doesNotMatch(readFileSync(path, "utf8"), /[a-z]{12,}/i, "numbers only");
  window.destroyed = true;
  store.saveNow(window);
});

test("the desktop's small stores share one atomic JSON writer", (t) => {
  const path = join(folder(t), "nested", "state.json");
  writeJsonAtomic(path, { a: 1 });
  assert.deepEqual(readJsonFile(path), { a: 1 });
  assert.equal(readJsonFile(join(folder(t), "missing.json")), null);
  for (const file of ["../src/desktop/tour.js", "../src/desktop/window-state.js"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.match(source, /writeJsonAtomic/, file);
    assert.doesNotMatch(source, /renameSync/, file);
  }
  // The open-chat list is read, changed and written back: a store (#909).
  const chatList = readFileSync(new URL("../src/desktop/chats/chat-list-store.js", import.meta.url), "utf8");
  assert.match(chatList, /defineStore\(/);
  assert.doesNotMatch(chatList, /writeJsonAtomic|renameSync/);
});

// --- Orion's own icon and taskbar identity (#218) ------------------------------

const root = join("C:", "Tools", "EDITH");
const mainJs = join(root, "src", "main.js");
const node = join("C:", "Program Files", "nodejs", "node.exe");

test("only a shortcut that runs node with this install's src/main.js desktop is Orion's", () => {
  assert.equal(startsThisInstall({ target: node, args: `"${mainJs}" desktop` }, root), true);
  assert.equal(startsThisInstall({ target: node, args: `"${mainJs.toUpperCase()}" desktop --detach` }, root), true);
  assert.equal(startsThisInstall({ target: node, args: `"${mainJs}" scheduler` }, root), false);
  assert.equal(startsThisInstall({ target: node, args: `"${join("C:", "Other", "src", "main.js")}" desktop` }, root), false);
  assert.equal(startsThisInstall({ target: join("C:", "evil.exe"), args: `"${mainJs}" desktop` }, root), false);
  assert.equal(startsThisInstall({ target: node, args: `"${mainJs}" desktop --detach & calc` }, root), false);
});

test("a shortcut gets the ID, the icon, --detach and the Orion description, and still starts node with this install", () => {
  const icon = join(root, "orion.ico");
  const update = shortcutUpdate({ target: node, args: `"${mainJs}" desktop`, icon: node, description: "EDITH desktop (runs from source with Node.js)" }, { launcherRoot: root, icon });
  assert.deepEqual(update, { description: SHORTCUT_DESCRIPTION, args: `${quoteWindowsArgument(mainJs)} desktop --detach`, appUserModelId: APP_USER_MODEL_ID, icon, iconIndex: 0 });
  assert.equal(update.target, undefined, "the target is never changed");
  assert.equal(shortcutUpdate({ target: node, args: `"${mainJs}" desktop --detach`, icon, appUserModelId: APP_USER_MODEL_ID, description: SHORTCUT_DESCRIPTION }, { launcherRoot: root, icon }), null);
  assert.equal(shortcutUpdate({ target: node, args: "other.js", icon }, { launcherRoot: root, icon }), null);
});

test("an icon reached through the ~/.edith link the data folder's move leaves is re-pointed at ~/.orion, once", (t) => {
  const home = temporaryFolder("edith-icon-link-", t);
  mkdirSync(join(home, ".orion"));
  symlinkSync(join(home, ".orion"), join(home, ".edith"), process.platform === "win32" ? "junction" : "dir");
  const icon = stableIconPath({ configDir: join(home, ".orion") });
  const link = { target: node, args: `"${mainJs}" desktop --detach`, appUserModelId: APP_USER_MODEL_ID, description: SHORTCUT_DESCRIPTION };
  assert.deepEqual(shortcutUpdate({ ...link, icon: join(home, ".edith", "orion.ico") }, { launcherRoot: root, icon }), { icon, iconIndex: 0 });
  assert.equal(shortcutUpdate({ ...link, icon }, { launcherRoot: root, icon }), null);
});

// A stand-in for Electron's shell whose shortcuts are JSON files, so a
// rename on disk carries the shortcut's settings with it.
function fileShell(writes = []) {
  return {
    readShortcutLink: (path) => JSON.parse(readFileSync(path, "utf8")),
    // "replace" writes a new shortcut from the options alone, as Windows does.
    writeShortcutLink: (path, operation, options) => {
      writes.push([path, operation, options]);
      writeFileSync(path, JSON.stringify({ ...(operation !== "replace" && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {}), ...options }));
      return true;
    },
  };
}
const writeLink = (path, link) => writeFileSync(path, JSON.stringify(link));
const readLink = (path) => JSON.parse(readFileSync(path, "utf8"));

test("refreshing shortcuts migrates both earlier names and registers the Start Menu entry", (t) => {
  const base = folder(t);
  const desktop = join(base, "Desktop"), menu = join(base, "Programs"), common = join(base, "Common");
  for (const directory of [desktop, menu, common]) mkdirSync(directory, { recursive: true });
  const old = { target: node, args: `"${mainJs}" desktop`, cwd: "C:\\Users\\me", description: "EDITH desktop (runs from source with Node.js)", windowStyle: 7 };
  writeLink(join(desktop, "EDITH.lnk"), old);
  writeLink(join(menu, "Wingman.lnk"), { ...old, description: "Wingman desktop" });
  const writes = [];
  const shell = fileShell(writes);
  const icon = join(base, "config", "orion.ico");
  const result = refreshShortcuts({ shell, folders: [desktop, menu], startMenuFolders: [menu], otherFolders: [common], launcherRoot: root, icon });
  assert.deepEqual(result, { registered: true, updated: 4 }, "two renames and two updates");
  for (const directory of [desktop, menu]) {
    assert.equal(existsSync(join(directory, "EDITH.lnk")), false);
    assert.equal(existsSync(join(directory, "Wingman.lnk")), false);
    const link = readLink(join(directory, "Orion.lnk"));
    assert.equal(link.windowStyle, 7, "a rename keeps what the installer set");
    assert.equal(link.cwd, old.cwd);
    assert.equal(link.description, SHORTCUT_DESCRIPTION);
    assert.equal(link.icon, icon);
    assert.equal(link.appUserModelId, APP_USER_MODEL_ID);
  }
  assert.ok(writes.every(([, operation, options]) => operation === "update" && options.target === undefined));
  assert.deepEqual(refreshShortcuts({ shell, folders: [desktop], startMenuFolders: [menu], launcherRoot: root, icon }), { registered: false, updated: 0 },
    "a Desktop shortcut alone does not make notifications show");
});

test("only this install’s duplicates are removed and foreign Orion shortcuts are preserved", (t) => {
  const base = folder(t);
  const mine = join(base, "Mine"), other = join(base, "Other"), clash = join(base, "Clash");
  for (const directory of [mine, other, clash]) mkdirSync(directory);
  const ours = { target: node, args: `"${mainJs}" desktop --detach`, appUserModelId: APP_USER_MODEL_ID };
  const theirs = { target: node, args: `"${join("C:", "Elsewhere", "src", "main.js")}" desktop` };
  writeLink(join(mine, "EDITH.lnk"), ours);
  writeLink(join(mine, "Orion.lnk"), ours);
  writeLink(join(other, "EDITH.lnk"), theirs);
  writeLink(join(clash, "EDITH.lnk"), ours);
  writeLink(join(clash, "Orion.lnk"), theirs);
  const result = refreshShortcuts({ shell: fileShell(), folders: [mine, other, clash], startMenuFolders: [clash], launcherRoot: root, icon: null, launcher: electron });
  assert.ok(result.registered, "the retained shortcut still registers for notifications");
  assert.equal(readLink(join(clash, "EDITH.lnk")).target, electron, "a collision must not leave a broken target");
  assert.equal(existsSync(join(mine, "EDITH.lnk")), false);
  assert.equal(existsSync(join(mine, "Orion.lnk")), true);
  assert.equal(existsSync(join(other, "EDITH.lnk")), true);
  assert.equal(existsSync(join(other, "Orion.lnk")), false);
  assert.equal(existsSync(join(clash, "EDITH.lnk")), true, "the old shortcut stays when Orion.lnk is someone else's");
  assert.deepEqual(readLink(join(clash, "Orion.lnk")), theirs);
});

test("a taskbar pin keeps its name and gets the new icon and ID", (t) => {
  const pins = join(folder(t), "TaskBar");
  mkdirSync(pins);
  writeLink(join(pins, "EDITH.lnk"), { target: node, args: `"${mainJs}" desktop --detach`, description: "EDITH desktop" });
  const icon = join(pins, "..", "orion.ico");
  const result = refreshShortcuts({ shell: fileShell(), folders: [], startMenuFolders: [], pinFolders: [pins], launcherRoot: root, icon });
  assert.equal(result.updated, 1);
  const pin = readLink(join(pins, "EDITH.lnk"));
  assert.equal(existsSync(join(pins, "Orion.lnk")), false, "a renamed pin would come off the taskbar");
  assert.equal(pin.icon, icon);
  assert.equal(pin.appUserModelId, APP_USER_MODEL_ID);
  assert.equal(pin.description, "EDITH desktop", "a pin's own fields are not rewritten beyond the icon and ID");
});

test("a Linux menu entry for this install is renamed to Orion with the new icon; another install's is not", (t) => {
  const base = folder(t);
  const entry = (main) => ["[Desktop Entry]", "Type=Application", "Name=EDITH", `Exec="node" "${main}" desktop`, "Icon=/old/edith.png", ""].join("\n");
  const path = join(base, "edith.desktop"), foreign = join(base, "foreign.desktop");
  writeFileSync(path, entry(mainJs));
  writeFileSync(foreign, entry(join(base, "elsewhere", "src", "main.js")));
  assert.equal(refreshMenuEntry({ path, launcherRoot: root, icon: "/home/me/.edith/orion.png" }), true);
  assert.match(readFileSync(path, "utf8"), /^Name=Orion$/m);
  assert.match(readFileSync(path, "utf8"), /^Icon=\/home\/me\/\.edith\/orion\.png$/m);
  assert.equal(refreshMenuEntry({ path, launcherRoot: root, icon: "/home/me/.edith/orion.png" }), false, "nothing left to change");
  assert.equal(refreshMenuEntry({ path: foreign, launcherRoot: root, icon: "/x.png" }), false);
  assert.match(readFileSync(foreign, "utf8"), /^Name=EDITH$/m);
});

// #565: on Windows the desktop runtime runs the launcher. A shortcut that
// still starts node.exe, or a runtime an update replaced, is pointed at the
// runtime this desktop runs on, and written anew: node's shortcut started
// minimized, which would start the window minimized too.
const electron = join("C:", "Users", "me", "AppData", "Local", "edith-electron", "win32-x64-v44.4.5-8ea7670d94e5", "electron.exe");

test("a shortcut that runs the desktop runtime with this install's launcher is Orion's too", () => {
  assert.equal(startsThisInstall({ target: electron, args: `"${mainJs}" desktop` }, root), true);
  assert.equal(startsThisInstall({ target: electron, args: `"${mainJs}" scheduler` }, root), false);
  assert.equal(startsThisInstall({ target: join("C:", "electronic.exe"), args: `"${mainJs}" desktop` }, root), false);
});

test("node shortcuts, pins and old runtimes are moved to the runtime this desktop runs on", (t) => {
  const base = folder(t);
  const desktop = join(base, "Desktop"), menu = join(base, "Programs"), pins = join(base, "TaskBar");
  for (const directory of [desktop, menu, pins]) mkdirSync(directory);
  const icon = join(base, "orion.ico");
  writeLink(join(desktop, "Orion.lnk"), { target: node, args: `"${mainJs}" desktop --detach`, cwd: "C:\\Users\\me", windowStyle: 7, description: "Orion desktop (runs from source with Node.js)", icon, iconIndex: 0, appUserModelId: APP_USER_MODEL_ID });
  writeLink(join(menu, "Orion.lnk"), { target: join("C:", "old", "electron.exe"), args: `"${mainJs}" desktop`, cwd: "C:\\Users\\me", icon, iconIndex: 0, appUserModelId: APP_USER_MODEL_ID });
  writeLink(join(pins, "EDITH.lnk"), { target: node, args: `"${mainJs}" desktop --detach`, appUserModelId: APP_USER_MODEL_ID, icon, iconIndex: 0, windowStyle: 1 });
  const writes = [];
  const result = refreshShortcuts({ shell: fileShell(writes), folders: [desktop, menu], startMenuFolders: [menu], pinFolders: [pins], launcherRoot: root, icon, launcher: electron });
  assert.deepEqual(result, { registered: true, updated: 3 });
  for (const directory of [desktop, menu]) {
    const link = readLink(join(directory, "Orion.lnk"));
    assert.equal(link.target, electron);
    assert.equal(link.args, `${quoteWindowsArgument(mainJs)} desktop`, "no --detach: the runtime has no console");
    assert.equal(link.cwd, "C:\\Users\\me");
    assert.equal(link.windowStyle, undefined, "written anew: no minimized window");
    assert.equal(link.description, SHORTCUT_DESCRIPTION);
    assert.equal(link.appUserModelId, APP_USER_MODEL_ID);
    assert.equal(link.icon, icon);
  }
  assert.deepEqual(writes.slice(0, 2).map(([, operation]) => operation), ["replace", "replace"]);
  // A pin keeps its file (and its place on the taskbar); only its target changes.
  const pin = readLink(join(pins, "EDITH.lnk"));
  assert.equal(pin.target, electron);
  assert.equal(writes[2][1], "update");
  assert.equal(pin.windowStyle, 1);
  assert.deepEqual(refreshShortcuts({ shell: fileShell(), folders: [desktop, menu], startMenuFolders: [menu], pinFolders: [pins], launcherRoot: root, icon, launcher: electron }),
    { registered: true, updated: 0 }, "nothing left to change");
  // Without a runtime to point at (macOS, Linux, a node launcher), the target is never changed.
  writeLink(join(desktop, "Orion.lnk"), { target: node, args: `"${mainJs}" desktop --detach`, icon, appUserModelId: APP_USER_MODEL_ID, description: SHORTCUT_DESCRIPTION });
  refreshShortcuts({ shell: fileShell(), folders: [desktop], startMenuFolders: [], launcherRoot: root, icon });
  assert.equal(readLink(join(desktop, "Orion.lnk")).target, node);
});

// #680: a pin made since 5.5 is Wingman.lnk. It names the runtime folder it
// was made on, which a later update removes.
test("a taskbar pin named Wingman.lnk follows the runtime too, and keeps its file", (t) => {
  const pins = join(folder(t), "TaskBar");
  mkdirSync(pins);
  const icon = join(pins, "..", "orion.ico");
  const removed = join("C:", "Users", "me", "AppData", "Local", "edith-electron", "win32-x64-v43.0.0-000000000000", "electron.exe");
  const pinned = { target: removed, args: `"${mainJs}" desktop`, appUserModelId: APP_USER_MODEL_ID, icon, iconIndex: 0, description: "Wingman" };
  writeLink(join(pins, "Orion.lnk"), pinned);
  writeLink(join(pins, "Wingman.lnk"), pinned);
  writeLink(join(pins, "EDITH.lnk"), { ...pinned, target: node, args: `"${mainJs}" desktop --detach` });
  writeLink(join(pins, "Other.lnk"), pinned);
  const writes = [];
  const result = refreshShortcuts({ shell: fileShell(writes), folders: [], startMenuFolders: [], pinFolders: [pins], launcherRoot: root, icon, launcher: electron });
  assert.equal(result.updated, 3);
  for (const name of ["Orion.lnk", "Wingman.lnk", "EDITH.lnk"]) {
    const pin = readLink(join(pins, name));
    assert.equal(pin.target, electron, name);
    assert.equal(pin.args, `${quoteWindowsArgument(mainJs)} desktop`, name);
    assert.equal(pin.description, "Wingman", "a pin's own description stays");
  }
  assert.ok(writes.every(([, operation]) => operation === "update"), "a pin is never written anew");
  assert.deepEqual(readLink(join(pins, "Other.lnk")), pinned, "only names used for this app");
  assert.equal(refreshShortcuts({ shell: fileShell(), folders: [], startMenuFolders: [], pinFolders: [pins], launcherRoot: root, icon, launcher: electron }).updated, 0);
});

// #680: where the installer may not create a .lnk it writes Orion.cmd,
// which names the runtime by full path as a shortcut does.
test("the installer's .cmd launcher is pointed at the runtime this desktop runs on; another install's is left alone", (t) => {
  const base = folder(t);
  const desktop = join(base, "Desktop"), menu = join(base, "Programs"), elsewhere = join(base, "Elsewhere");
  for (const directory of [desktop, menu, elsewhere]) mkdirSync(directory);
  const old = join("C:", "old", "electron.exe");
  const current = launcherCommandText({ executable: electron, launcherRoot: root });
  assert.equal(current, `@echo off\r\nset ELECTRON_RUN_AS_NODE=\r\ncd /d "%USERPROFILE%"\r\nstart "Orion" "${electron}" "${mainJs}" desktop\r\n`);
  writeFileSync(join(desktop, "Orion.cmd"), launcherCommandText({ executable: old, launcherRoot: root }));
  // Before #565 the launcher started Node.js, minimized; before 5.5 it was EDITH.cmd.
  writeFileSync(join(menu, "EDITH.cmd"), `@echo off\r\ncd /d "%USERPROFILE%"\r\nstart "EDITH" /min "${node}" "${mainJs}" desktop --detach\r\n`);
  const foreign = launcherCommandText({ executable: old, launcherRoot: join("C:", "Elsewhere") });
  writeFileSync(join(elsewhere, "Orion.cmd"), foreign);
  const notALauncher = `@echo off\r\nstart "Orion" "${join("C:", "evil.exe")}" "${mainJs}" desktop\r\n`;
  writeFileSync(join(elsewhere, "EDITH.cmd"), notALauncher);
  assert.equal(refreshLauncherCommands({ folders: [desktop, menu, elsewhere, join(base, "missing")], launcherRoot: root, executable: electron }), 2);
  assert.equal(readFileSync(join(desktop, "Orion.cmd"), "utf8"), current);
  assert.equal(readFileSync(join(menu, "EDITH.cmd"), "utf8"), current, "the file keeps its name");
  assert.equal(readFileSync(join(elsewhere, "Orion.cmd"), "utf8"), foreign);
  assert.equal(readFileSync(join(elsewhere, "EDITH.cmd"), "utf8"), notALauncher, "only a file that starts node or the desktop runtime is Orion's");
  assert.equal(refreshLauncherCommands({ folders: [desktop, menu], launcherRoot: root, executable: electron }), 0, "already current");
  // A .cmd file cannot hold these characters: left for the installer.
  writeFileSync(join(desktop, "Orion.cmd"), launcherCommandText({ executable: old, launcherRoot: root }));
  assert.equal(refreshLauncherCommands({ folders: [desktop], launcherRoot: root, executable: join("C:", "Users", "Zoë", "electron.exe") }), 0);
  // The installer writes these lines (scripts/install-orion.ps1).
  const installer = readFileSync(new URL("../scripts/install-orion.ps1", import.meta.url), "utf8");
  assert.ok(installer.includes("$lines = @('@echo off', 'set ELECTRON_RUN_AS_NODE=', 'cd /d \"%USERPROFILE%\"', \"start `\"Orion`\" `\"$Executable`\" `\"$MainJs`\" desktop\")"));
});

test("the edith command is pointed at the runtime this desktop runs on; another install's is left alone", (t) => {
  const base = folder(t);
  const path = join(base, "edith.cmd"), other = join(base, "other.cmd");
  const old = terminalCommandText({ executable: join("C:", "old", "electron.exe"), launcherRoot: root });
  assert.match(old, /^@echo off\r\n/);
  assert.match(old, /\r\nset ELECTRON_RUN_AS_NODE=1\r\n/);
  assert.ok(old.includes(`"${join("C:", "old", "electron.exe")}" "${mainJs}" %*\r\n`));
  writeFileSync(path, old);
  writeFileSync(other, terminalCommandText({ executable: join("C:", "old", "electron.exe"), launcherRoot: join("C:", "Elsewhere") }));
  assert.equal(refreshTerminalCommand({ path, launcherRoot: root, executable: electron }), true);
  assert.equal(readFileSync(path, "utf8"), terminalCommandText({ executable: electron, launcherRoot: root }));
  assert.equal(refreshTerminalCommand({ path, launcherRoot: root, executable: electron }), false, "already current");
  assert.equal(refreshTerminalCommand({ path: other, launcherRoot: root, executable: electron }), false);
  assert.equal(refreshTerminalCommand({ path: join(base, "missing.cmd"), launcherRoot: root, executable: electron }), false);
  assert.equal(terminalCommandPath({ LOCALAPPDATA: join("C:", "Users", "me", "AppData", "Local") }), join("C:", "Users", "me", "AppData", "Local", "Microsoft", "WindowsApps", "orion.cmd"));
  assert.equal(terminalCommandPath({ EDITH_BIN_DIR: base, LOCALAPPDATA: "x" }, "edith"), path);
});

test("a taskbar pin relaunches this install's launcher: the runtime as it is, node detached", () => {
  assert.equal(relaunchCommandLine({ node: electron, root }), `${quoteWindowsArgument(electron)} ${quoteWindowsArgument(mainJs)} desktop`);
  assert.equal(relaunchCommandLine({ node, root }), `"${node}" ${quoteWindowsArgument(mainJs)} desktop ${DETACH_FLAG}`);
  assert.equal(quoteWindowsArgument("plain"), "plain");
  assert.equal(quoteWindowsArgument('C:\\a b\\'), '"C:\\a b\\\\"');
  assert.equal(quoteWindowsArgument('say "hi"'), '"say \\"hi\\""');
});

test("the shortcut icon is a copy of this release's icon in ~/.edith, refreshed when a release brings a new one", (t) => {
  const base = folder(t);
  const configDir = join(base, "config");
  mkdirSync(configDir);
  const copy = stableIconPath({ configDir });
  assert.equal(copy, join(configDir, "orion.ico"), "not edith.ico: Windows caches an icon by its path");
  assert.deepEqual(readFileSync(copy), readFileSync(ICON_ICO));
  const next = join(base, "next.ico");
  const changed = Buffer.from(readFileSync(ICON_ICO));
  changed[changed.length - 1] ^= 1;
  writeFileSync(next, changed);
  assert.equal(stableIconPath({ configDir, source: next }), copy);
  assert.deepEqual(readFileSync(copy), changed, "same size, different bytes: copied again");
  assert.equal(stableIconPath({ configDir: join(base, "missing", "config") }), null);
});

test("the icon files are a real ICO and PNG", () => {
  const ico = readFileSync(ICON_ICO);
  assert.deepEqual([ico.readUInt16LE(0), ico.readUInt16LE(2)], [0, 1]);
  const checkPng = (png, width, height = width) => {
    assert.equal(png.subarray(1, 4).toString("ascii"), "PNG");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [width, height]);
  };
  const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
  assert.equal(ico.readUInt16LE(4), sizes.length);
  sizes.forEach((size, index) => {
    const entry = 6 + index * 16;
    const offset = ico.readUInt32LE(entry + 12);
    assert.equal(ico[entry] || 256, size);
    checkPng(ico.subarray(offset, offset + ico.readUInt32LE(entry + 8)), size);
  });
  checkPng(readFileSync(new URL("../src/desktop/icons/orion.png", import.meta.url)), 512);
  checkPng(readFileSync(new URL("../src/desktop/icons/orion-mark.png", import.meta.url)), 192);
  checkPng(readFileSync(new URL("../site/public/favicon.png", import.meta.url)), 96);
  checkPng(readFileSync(new URL("../site/public/og.png", import.meta.url)), 1200, 630);
});

test("a detached launch that fails leaves its explanation in a file opened for the user", (t) => {
  const path = join(folder(t), "logs", "desktop-launch-failed.txt");
  const spawned = [];
  const spawnChild = (file, args, options) => { spawned.push([file, args, options]); return { on() {}, unref() {} }; };
  const shown = showDetachedFailure(new Error("Could not start the desktop runtime (UNKNOWN).\nWindows says: blocked by group policy"),
    { path, platform: "win32", spawnChild, now: new Date("2026-11-30T09:00:00Z") });
  assert.equal(shown, path);
  const text = readFileSync(path, "utf8");
  assert.match(text, /^Orion could not start\.\r\n\r\nCould not start the desktop runtime \(UNKNOWN\)\.\r\nWindows says: blocked by group policy\r\n/);
  assert.match(spawned[0][0], /System32[\\/]notepad\.exe$/i);
  assert.deepEqual(spawned[0][1], [path]);
  assert.equal(spawned[0][2].detached, true);
  // Nothing can be opened: the caller's console line stands.
  assert.equal(showDetachedFailure(new Error("x"), { path, platform: "linux", spawnChild: () => { throw new Error("no xdg-open"); } }), null);
  assert.ok(existsSync(path));
});

// --- Window settings (#217) ----------------------------------------------------

test("chats working at once, keep awake, notifications and closing are in Settings", () => {
  const saved = process.env.EDITH_KEEP_AWAKE;
  delete process.env.EDITH_KEEP_AWAKE;
  try {
    const snapshot = desktopSettingsSnapshot({ MAX_WORKING_CHATS: "7", KEEP_AWAKE: "0", NOTIFY_CHATS: "0", ON_CLOSE: "background" }, {}, true);
    assert.deepEqual([snapshot.maxWorkingChats, snapshot.keepAwake, snapshot.keepAwakeFromEnvironment, snapshot.notifyChats, snapshot.onClose], [7, false, false, false, "background"]);
    const defaults = desktopSettingsSnapshot({}, {}, true);
    assert.deepEqual([defaults.maxWorkingChats, defaults.keepAwake, defaults.notifyChats, defaults.onClose], [4, true, true, "ask"]);
    process.env.EDITH_KEEP_AWAKE = "1";
    const overridden = desktopSettingsSnapshot({ KEEP_AWAKE: "0" }, process.env, true);
    assert.deepEqual([overridden.keepAwake, overridden.keepAwakeFromEnvironment], [true, true]);
  } finally {
    if (saved === undefined) delete process.env.EDITH_KEEP_AWAKE; else process.env.EDITH_KEEP_AWAKE = saved;
  }
  assert.deepEqual(desktopSettingsChanges({ maxWorkingChats: 12, keepAwake: false, notifyChats: true, onClose: "stop" }),
    { MAX_WORKING_CHATS: "12", KEEP_AWAKE: "0", NOTIFY_CHATS: "1", ON_CLOSE: "stop" });
  for (const bad of [0, 17, 2.5, "8"]) assert.throws(() => desktopSettingsChanges({ maxWorkingChats: bad }), /1 to 16/);
  assert.throws(() => desktopSettingsChanges({ onClose: "later" }), /closing the window/);
  assert.throws(() => desktopSettingsChanges({ keepAwake: "yes" }), /Invalid keepAwake/);
});

test("the window's own settings save while chats work; any other setting still waits", () => {
  assert.equal(changesNeedIdleChats({ MAX_WORKING_CHATS: "8", KEEP_AWAKE: "0", NOTIFY_CHATS: "1", ON_CLOSE: "ask" }), false);
  assert.equal(changesNeedIdleChats({ MAX_WORKING_CHATS: "8", MODEL: "other" }), true);
  assert.equal(changesNeedIdleChats({ SCHEDULER_ENABLED: "0" }), true);
});

test("turning keep-awake off releases the wake lock at the next check, without a restart", async (t) => {
  let keepAwake = true;
  const started = new Set();
  let next = 0;
  const powerSaveBlocker = {
    start: () => { started.add(++next); return next; }, stop: (id) => started.delete(id), isStarted: (id) => started.has(id),
  };
  const power = installPowerAwareness({ powerSaveBlocker, isBusy: () => true, keepAwake: () => keepAwake, pollMs: 10, platform: "linux" });
  t.after(() => power.dispose());
  assert.equal(started.size, 1);
  keepAwake = false;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(started.size, 0);
  keepAwake = true;
  power.notifyBusyChanged();
  assert.equal(started.size, 1);
});
