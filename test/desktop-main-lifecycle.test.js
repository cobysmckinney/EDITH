// The desktop main process's lifecycle pieces that run without Electron: the
// quit teardown guard (#499), on-demand saved conversation reads (#527), the reasoning
// flag's one owner (#502), and the order main.js does things in (#500, #537).
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createQuitTeardown } from "../src/desktop/quit-teardown.js";
import { createDesktopUI } from "../src/desktop/ui.js";

const mainSource = readFileSync(new URL("../src/desktop/main.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("a quit that may still be cancelled tears nothing down; the decided quit does (#499)", () => {
  const app = new EventEmitter();
  let decided = false, torn = 0;
  const onQuit = createQuitTeardown({ app, decided: () => decided });
  onQuit(() => { torn++; });
  // The Dock's Quit: before-quit first, then the window asks and may be cancelled.
  app.emit("before-quit");
  assert.equal(torn, 0);
  // The window closed (or a stop-everything quit): the next quit tears down.
  decided = true;
  app.emit("before-quit");
  assert.equal(torn, 1);
});

test("quit cleanup uses one listener and keeps registration order across a cancelled quit", () => {
  const app = new EventEmitter();
  const calls = [];
  let decided = false;
  const onQuit = createQuitTeardown({ app, decided: () => decided });
  const ids = Array.from({ length: 18 }, (_, i) => i);
  for (const id of ids) onQuit(() => calls.push(id));
  assert.equal(app.listenerCount("before-quit"), 1);
  app.emit("before-quit");
  assert.deepEqual(calls, []);
  decided = true;
  app.emit("before-quit");
  assert.deepEqual(calls, ids);
});

test("main.js registers no before-quit teardown outside the guard (#499)", () => {
  assert.doesNotMatch(mainSource, /app\.on\('before-quit'/);
  for (const teardown of ["scheduler.stop()", "browser.dispose()", "artifacts.dispose()", "power.dispose()", "startFeatureBackground()"]) {
    assert.ok(mainSource.split("\n").some((line) => line.includes("onQuit(") && line.includes(teardown)), teardown);
  }
});

test("chat and scheduler changes update the wake lock without waiting for a poll", () => {
  assert.match(mainSource, /onStatus: view => \{ power\?\.notifyBusyChanged\(\);/);
  assert.match(mainSource, /onRunStateChange: \(\) => power\?\.notifyBusyChanged\(\)/);
  assert.match(mainSource, /isBusy: \(\) => scheduler\.runInFlight \|\| chats\.anyWorking\(\)/);
});

test("opening or saving a chat does not publish a global list of saved conversations", () => {
  assert.doesNotMatch(mainSource, /sendSessions|type: 'sessions'|handle\('sessions',/);
  assert.match(mainSource, /conversations: \{ history: \(\) => sessionList\(\) \}/);
});

test("the Bots view reads only the scheduler's status, not the whole schedule (#527)", () => {
  const source = readFileSync(new URL("../src/desktop/bots-data.js", import.meta.url), "utf8");
  assert.match(source, /schedulerView\(\)/);
  assert.doesNotMatch(source, /scheduleView\(\)/);
});

test("the reasoning box and /thinking change one flag (#502)", () => {
  const events = [];
  const ui = createDesktopUI((event) => events.push(event));
  const visible = () => events.filter((event) => event.type === "reasoning-visible").at(-1)?.visible;
  assert.equal(ui.setReasoningVisible(true), true);
  assert.equal(visible(), true);
  // /thinking after ticking the box hides it, as the user expects.
  ui.toggleCollapsed();
  assert.equal(visible(), false);
});

test("a crashed renderer's replacement does not inherit the native panels (#500)", () => {
  const handler = mainSource.slice(mainSource.indexOf("'render-process-gone'"));
  assert.ok(handler.indexOf("hideNativePanels();") < handler.indexOf("window.loadURL(page)"));
  assert.match(mainSource, /function hideNativePanels\(\) \{\n.*browser\?\.user\.setBounds\(null\).*\n.*artifacts\?\.user\.setBounds\(null\); artifacts\?\.user\.clear\(\)/);
});

test("the page starts loading before the chats, scheduler and handlers are set up (#537)", () => {
  const ready = mainSource.slice(mainSource.indexOf("app.whenReady().then("));
  const load = ready.indexOf("window.loadURL(page)");
  for (const later of ["createChats()", "startScheduler(", "installChatHandlers()", "installAppIdentity()"]) {
    assert.ok(load >= 0 && load < ready.indexOf(later), later);
  }
  assert.ok(ready.indexOf("await loaded") < ready.indexOf("installAppIdentity()"), "the shortcut refresh waits for the page");
});

// #775, #776: the tray host (src/desktop/tray-host.js holds the decisions).
test("the tray host restarts into an update only by Restart to update's own path, hidden, and never with the window shown", () => {
  // The hidden host's restart is updates.restart(): the active release starts
  // through the launcher and its boot guard, as after a click on Restart.
  assert.match(mainSource, /restart: \(\) => \{\n\s+relaunchHidden = true;[\s\S]*?updates\.restart\(\);/);
  assert.match(mainSource, /relaunchCommand\(\{ node, root: installRoot\(PACKAGE_ROOT\), hidden: relaunchHidden \}\)/);
  assert.equal(mainSource.match(/relaunchHidden = true/g).length, 1, "only the hidden host's restart starts the new release hidden");
  // The check only ever acts while the window is hidden in the tray.
  assert.match(mainSource, /hidden: \(\) => inTray && !closing,/);
  // A hidden start shows the window only when the user opens it.
  assert.match(mainSource, /if \(inTray\) \{ restoreMaximized = maximized; return; \}/);
  // Closing decides with closeOutcome before anything is torn down.
  assert.match(mainSource, /const outcome = closeOutcome\([\s\S]*?\n\s+if \(outcome === 'tray'\) \{ enterTray\(\{ explain: true \}\); return; \}\n\s+closing = true;/);
});

test("Quit from the tray stops the run in progress and waits for the scheduler lock and gives up the background scheduler's place before the window closes", () => {
  assert.match(mainSource, /stopEverything = true;[\s\S]{0,120}scheduler\.stop\(\{ endRun: true \}\);\n\s+await scheduler\.idle\(\{ timeoutMs: 10_000 \}\);\n\s+await resident\.release\(\);\n\s+if \(window && !window\.isDestroyed\(\)\) window\.close\(\);/);
});

// #914: the close paths. Restart to update starts the new release only once
// this one has let go of what they would share, and never also starts the
// background scheduler; a close while hidden in the tray takes the tray icon
// and the background scheduler's place with it.
const closeWindowSource = mainSource.slice(mainSource.indexOf("const closeWindow = choice => {"), mainSource.indexOf("app.on('window-all-closed'"));
const continueSource = mainSource.slice(mainSource.indexOf("const continueInBackground = "), mainSource.indexOf("let choosing = false;"));

test("dictation ends on a forced exit and before background work or a restart, but stays available in the tray", () => {
  const stop = closeWindowSource.indexOf("dictation.dispose();");
  assert.ok(stop > closeWindowSource.indexOf("closing = true;") && stop < closeWindowSource.indexOf("continueInBackground("));
  assert.match(mainSource, /function exitApp\(code = 0\) \{\s+dictation\?\.dispose\(\);/);
  assert.match(mainSource, /sendEvent\(\{ type: 'dictation-stop' \}\);\s+if \(window && !window\.isDestroyed\(\)\) window\.hide\(\);/);
  assert.match(mainSource, /allowed: \(\) => !inTray && !closing && Boolean\(dictation\?\.installed\(\)\)/);
});

test("a full quit waits for setup export cleanup and cancels any pending restart", () => {
  const windowClose = mainSource.slice(mainSource.indexOf("let choosing = false"));
  const wait = windowClose.indexOf("transfers.whenIdle().then(");
  assert.ok(wait >= 0 && wait < windowClose.indexOf("if (stopEverything) { closeWindow('stop')"));
  assert.match(windowClose, /sendEvent\(\{ type: 'transfer-closing' \}\)/);
  assert.match(mainSource, /relaunchPending = \(\) => relaunchRequested && !stopEverything/);
});

test("Restart to update starts the new window after this one's chats, scheduler lock, tray place and browser are let go (#914)", () => {
  const finish = closeWindowSource.slice(closeWindowSource.indexOf("const finish = async chatsClosed => {"));
  const order = ["await scheduler.idle({ timeoutMs: 10_000 })", "await trayClosed;", "browser.dispose();", "artifacts.dispose();", "await transfers.finish(", "startNewWindow();", "window.destroy();"]
    .map((step) => finish.indexOf(step));
  assert.ok(order.every((at, index) => at >= 0 && (index === 0 || at > order[index - 1])), `in order: ${order}`);
  assert.match(closeWindowSource, /chats\.quitAll\(\{ timeoutMs: 15_000 \}\)\.then\(finish, finish\)/);
  assert.equal(closeWindowSource.split("startNewWindow();").length - 1, 1, "the new window starts only from finish, after quitAll");
});

test("Restart to update does not also start the background scheduler (#914)", () => {
  for (const source of [closeWindowSource, continueSource]) {
    assert.match(source, /if \(!relaunching\) handOverScheduler\(\);/);
    assert.doesNotMatch(source.replace(/if \(!relaunching\) handOverScheduler\(\);/g, ""), /handOverScheduler\(\)/);
  }
  assert.match(closeWindowSource, /const relaunching = relaunchPending\(\);[\s\S]*continueInBackground\(\{ relaunching \}\)/);
});

test("a close while hidden in the tray takes the tray icon and the background scheduler's place with it (#914)", () => {
  assert.match(mainSource, /function closeTray\(\) \{\n\s+inTray = false;\n\s+trayIcon\?\.destroy\(\);\n\s+hostCheck\?\.reset\(\);\n\s+return resident\.release\(\);\n\}/);
  // Before either way of closing: finishing chats in the background, or quitting.
  const tray = closeWindowSource.indexOf("const trayClosed = closeTray();");
  assert.ok(tray > closeWindowSource.indexOf("closing = true;") && tray < closeWindowSource.indexOf("continueInBackground("));
});
