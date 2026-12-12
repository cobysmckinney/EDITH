// The desktop main process's lifecycle pieces that run without Electron: the
// quit teardown guard (#499), coalesced History lists (#527), the reasoning
// flag's one owner (#502), and the order main.js does things in (#500, #537).
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createQuitTeardown } from "../src/desktop/quit-teardown.js";
import { coalesced } from "../src/desktop/coalesce.js";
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

test("main.js registers no before-quit teardown outside the guard (#499)", () => {
  assert.doesNotMatch(mainSource, /app\.on\('before-quit'/);
  for (const teardown of ["scheduler.stop()", "browser.dispose()", "artifacts.dispose()", "power.dispose()", "startFeatureBackground()"]) {
    assert.ok(mainSource.split("\n").some((line) => line.includes("onQuit(") && line.includes(teardown)), teardown);
  }
});

test("History's list is sent once per turn however many changes ask for it (#527)", () => {
  const queue = [];
  let sent = 0;
  const send = coalesced(() => { sent++; }, (work) => queue.push(work));
  send(); send(); send();
  assert.equal(queue.length, 1);
  queue.shift()();
  assert.equal(sent, 1);
  send();
  assert.equal(queue.length, 1, "a later change sends again");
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
