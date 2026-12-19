// The tray host (src/desktop/tray-host.js, #775, #776): what closing the
// window does, the hidden host's idle rule on a fake clock, the tray menu,
// the one-time explanation and the icon itself (with a fake Electron).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";

const fixture = mkdtempSync(join(tmpdir(), "edith-tray-host-"));
process.env.HOME = fixture; process.env.USERPROFILE = fixture;
after(() => rmSync(fixture, { recursive: true, force: true }));
const tray = await import("../src/desktop/tray-host.js");
const { closePromptOptions } = await import("../src/desktop/close-prompt.js");
const { trackQuitRequests } = await import("../src/desktop/quit-teardown.js");

test("only Windows and macOS have the tray; the sign-in entry's --hidden starts in it", () => {
  assert.deepEqual(["win32", "darwin", "linux"].map((platform) => tray.hasTray(platform)), [true, true, false]);
  assert.equal(tray.trayPlace("win32"), "the notification area");
  assert.equal(tray.trayPlace("darwin"), "the menu bar");
  assert.equal(tray.startsHidden(["electron.exe", "main.js", "desktop", "--hidden"]), true);
  assert.equal(tray.startsHidden(["electron.exe", "main.js", "desktop"]), false);
  assert.equal(tray.startsHidden(undefined), false);
});

test("a task or bot keeps Wingman in the tray only while it will run by itself", () => {
  const due = "2099-01-01T08:00:00.000Z";
  assert.equal(tray.hasScheduledWork([{ id: "a", enabled: true, next_run_at: due }]), true);
  assert.equal(tray.hasScheduledWork([{ id: "a", enabled: false, next_run_at: null }]), false, "paused");
  assert.equal(tray.hasScheduledWork([{ id: "b", kind: "bot", enabled: true, next_run_at: null }]), false, "a bot run only when asked");
  assert.equal(tray.hasScheduledWork([]), false);
  assert.equal(tray.hasScheduledWork(null), false);
});

test("closing the window: the tray while there is work, otherwise as before (D4)", () => {
  const outcome = (options) => tray.closeOutcome({ tray: true, ...options });
  assert.equal(outcome({ scheduledWork: true }), "tray");
  assert.equal(outcome({ tasksRunning: true }), "tray");
  assert.equal(outcome({}), "quit", "no task, bot or working chat: quits");
  assert.equal(outcome({ choice: "stop", tasksRunning: true, scheduledWork: true }), "quit", "Stop work and quit");
  // Restart to update: the new window takes over; chats finish in the background.
  assert.equal(outcome({ relaunching: true, tasksRunning: true, scheduledWork: true }), "background");
  assert.equal(outcome({ relaunching: true, scheduledWork: true }), "quit");
  // No tray (Linux, or a quit the user asked for from the Dock): as before.
  assert.equal(tray.closeOutcome({ tray: false, tasksRunning: true, scheduledWork: true }), "background");
  assert.equal(tray.closeOutcome({ tray: false, scheduledWork: true }), "quit");
});

// A fake clock and the conditions the hidden host reads.
function hostFixture(overrides = {}) {
  let time = 0;
  const state = { hidden: true, chatsWorking: false, runInFlight: false, updateReady: true, scheduledWork: true, residentByChoice: false, ...overrides };
  const calls = [];
  const check = tray.createHostCheck({
    hidden: () => state.hidden, chatsWorking: () => state.chatsWorking, runInFlight: () => state.runInFlight,
    updateReady: () => state.updateReady, scheduledWork: () => state.scheduledWork, residentByChoice: () => state.residentByChoice,
    restart: () => calls.push("restart"), quit: () => calls.push("quit"), now: () => time, settleMs: 120_000,
  });
  const advance = (ms) => { time += ms; return check.check(); };
  return { state, calls, check, advance };
}

test("idle restart: never while the window is shown, a chat works or a run is in flight; once all are clear", () => {
  const { state, calls, advance } = hostFixture({ hidden: false });
  // The window is shown: an update waits for a click, however long.
  for (let minute = 0; minute < 24 * 60; minute += 10) assert.equal(advance(10 * 60_000), null);
  state.hidden = true;
  state.chatsWorking = true;
  for (let minute = 0; minute < 60; minute++) assert.equal(advance(60_000), null);
  state.chatsWorking = false;
  state.runInFlight = true;
  for (let minute = 0; minute < 60; minute++) assert.equal(advance(60_000), null);
  assert.deepEqual(calls, []);
  state.runInFlight = false;
  // All clear: it settles first, then restarts once.
  assert.equal(advance(60_000), null);
  assert.equal(advance(60_000), null);
  assert.equal(advance(60_000), "restart");
  assert.equal(advance(60_000), null, "only once");
  assert.deepEqual(calls, ["restart"]);
});

test("idle restart: a run or a working chat during the settling time starts it over", () => {
  const { state, calls, advance } = hostFixture();
  assert.equal(advance(60_000), null);
  assert.equal(advance(60_000), null);
  state.runInFlight = true;
  assert.equal(advance(60_000), null);
  state.runInFlight = false;
  assert.equal(advance(60_000), null, "the wait counts again from here");
  assert.equal(advance(60_000), null);
  state.hidden = false;
  assert.equal(advance(60_000), null, "the window came back");
  state.hidden = true;
  assert.equal(advance(60_000), null);
  assert.equal(advance(60_000), null);
  assert.equal(advance(60_000), "restart");
  assert.deepEqual(calls, ["restart"]);
});

test("the hidden host quits when nothing keeps it, unless it started at sign-in; without an update it never restarts", () => {
  const kept = hostFixture({ updateReady: false });
  for (let minute = 0; minute < 120; minute++) assert.equal(kept.advance(60_000), null, "a scheduled task keeps it");
  kept.state.scheduledWork = false;
  kept.state.chatsWorking = true;
  assert.equal(kept.advance(60_000), null, "a working chat keeps it");
  kept.state.chatsWorking = false;
  assert.equal(kept.advance(60_000), "quit");
  assert.deepEqual(kept.calls, ["quit"]);

  const signIn = hostFixture({ updateReady: false, scheduledWork: false, residentByChoice: true });
  for (let minute = 0; minute < 120; minute++) assert.equal(signIn.advance(60_000), null);
  assert.deepEqual(signIn.calls, []);
});

test("the hidden host's check does nothing when a condition throws, and decides afresh after reset", () => {
  const { state, calls, check, advance } = hostFixture();
  let broken = true;
  const failing = tray.createHostCheck({ hidden: () => { if (broken) throw new Error("gone"); return true; }, chatsWorking: () => false, runInFlight: () => false,
    updateReady: () => false, scheduledWork: () => false, restart: () => calls.push("restart"), quit: () => calls.push("quit") });
  assert.equal(failing.check(), null);
  broken = false;
  assert.equal(failing.check(), "quit");
  state.updateReady = true;
  assert.equal(advance(0), null, "the idle time starts");
  assert.equal(advance(120_000), "restart");
  check.reset();
  assert.equal(advance(0), null, "settles again after a reset");
});

test("the tray menu is Open, Pause scheduling and Quit; Quit asks only about working chats", () => {
  const clicked = [];
  const items = tray.trayMenuTemplate({ paused: true, open: () => clicked.push("open"), togglePause: () => clicked.push("pause"), quit: () => clicked.push("quit") });
  assert.deepEqual(items.filter((item) => item.label).map((item) => item.label), ["Open", "Pause scheduling", "Quit"]);
  const pause = items.find((item) => item.label === "Pause scheduling");
  assert.deepEqual([pause.type, pause.checked], ["checkbox", true]);
  for (const item of items) item.click?.();
  assert.deepEqual(clicked, ["open", "pause", "quit"]);
  assert.equal(tray.trayMenuTemplate({ open() {}, togglePause() {}, quit() {} })[1].checked, false);
  const asked = tray.quitPromptOptions(2);
  assert.equal(asked.message, "2 tasks are still in progress.");
  assert.match(asked.detail, /stops all work in progress, including scheduled tasks/);
  assert.deepEqual([asked.buttons[asked.cancelId], asked.defaultId], ["Cancel", 1]);
  assert.equal(tray.quitPromptOptions(1).message, "One task is still in progress.");
});

test("the close question says where Wingman waits where it has a tray, and that a waiting chat waits", () => {
  const tasks = [{ title: "Report", waiting: false }, { title: "Inbox", waiting: true }];
  const withTray = closePromptOptions(tasks, { trayPlace: "the notification area" }).detail;
  assert.match(withTray, /keeps working in the notification area/);
  assert.match(withTray, /Reopen Wingman to answer pending requests\.\n  • Inbox/);
  const without = closePromptOptions(tasks).detail;
  assert.match(without, /finishes running tasks in the background, then closes/);
  assert.match(without, /stops work that needs your approval or answer/);
});

test("the first close to the tray is explained once, and the record is a file of its own", () => {
  const path = join(fixture, "desktop-tray.json");
  assert.equal(tray.firstCloseToTray(path), true);
  assert.equal(tray.firstCloseToTray(path), false);
  assert.match(JSON.parse(readFileSync(path, "utf8")).explained, /^\d{4}-\d\d-\d\dT/);
  assert.equal(tray.TRAY_STATE_PATH.endsWith("desktop-tray.json"), true);
  const text = tray.trayExplanation("win32");
  assert.match(text.content, /notification area/);
  assert.match(tray.trayExplanation("darwin").content, /menu bar/);
});

test("a quit asked for from outside the window is remembered until its close is cancelled", () => {
  const app = new EventEmitter();
  const quits = trackQuitRequests(app);
  assert.equal(quits.asked(), false);
  app.emit("before-quit");
  assert.equal(quits.asked(), true);
  quits.reset();
  assert.equal(quits.asked(), false);
});

// A stand-in for Electron's Tray, Menu and nativeImage.
function fakeElectron() {
  const made = [];
  class Tray extends EventEmitter {
    constructor(image) { super(); this.image = image; this.destroyed = false; this.balloons = []; made.push(this); }
    setToolTip(text) { this.tooltip = text; }
    setContextMenu(menu) { this.menu = menu; }
    displayBalloon(options) { this.balloons.push(options); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  const image = { isEmpty: () => false, resize: (size) => ({ resized: size }) };
  return { made, electron: { Tray, Menu: { buildFromTemplate: (template) => ({ template }) }, nativeImage: { createFromPath: () => image } } };
}

test("the tray icon: shown once, a click opens Wingman on Windows, the explanation as a balloon, gone on destroy", () => {
  const { made, electron } = fakeElectron();
  const opened = [];
  let paused = false;
  const icon = tray.createTrayIcon({ electron, iconPath: "wingman.ico", platform: "win32", open: () => opened.push(1),
    menu: () => tray.trayMenuTemplate({ paused, open() {}, togglePause() {}, quit() {} }) });
  assert.equal(icon.shown, false);
  icon.explain(tray.trayExplanation("win32"));
  icon.show();
  icon.show();
  assert.equal(made.length, 1);
  assert.equal(made[0].tooltip, "Wingman");
  made[0].emit("click");
  assert.equal(opened.length, 1);
  paused = true;
  icon.refresh();
  assert.equal(made[0].menu.template[1].checked, true, "the menu is built afresh");
  icon.explain(tray.trayExplanation("win32"));
  assert.equal(made[0].balloons.length, 1);
  assert.equal(made[0].balloons[0].title, "Wingman is still running");
  icon.destroy();
  assert.equal(icon.shown, false);
  icon.show();
  assert.equal(made.length, 2, "shown again after it went");
});

// The background scheduler's place (holdDaemon) takes a lease first (#779),
// so taking it is asynchronous: a release while it is still being taken
// gives it up once taken, and a new take waits for that release.
test("the resident claim: one claim at a time, released even while still being taken", async () => {
  const events = [];
  let claims = 0;
  const hold = async () => {
    const n = ++claims;
    events.push(`take ${n}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
    events.push(`held ${n}`);
    return async () => { events.push(`free ${n}`); };
  };
  const resident = tray.createResidentClaim(hold);
  const first = resident.take();
  assert.equal(resident.take(), first, "a second take while held is the same claim");
  assert.equal(resident.taken, true);
  const released = resident.release();
  assert.equal(resident.taken, false);
  resident.take();
  await released;
  await resident.release();
  assert.deepEqual(events, ["take 1", "held 1", "free 1", "take 2", "held 2", "free 2"]);
  // Another process holds the place: nothing to give back.
  const none = tray.createResidentClaim(async () => null);
  assert.equal(await none.take(), null);
  await none.release();
  // A claim that throws is no claim.
  const failing = tray.createResidentClaim(async () => { throw new Error("lease folder"); });
  assert.equal(await failing.take(), null);
  await failing.release();
});

test("the tray icon on macOS: a menu-bar sized image, a click shows the menu, the explanation as a notification", () => {
  const { made, electron } = fakeElectron();
  const notices = [];
  const icon = tray.createTrayIcon({ electron, iconPath: "wingman.png", platform: "darwin", open: () => assert.fail("a click shows the menu"),
    menu: () => [], notify: (notice) => notices.push(notice) });
  icon.show();
  assert.deepEqual(made[0].image, { resized: { width: 18, height: 18 } });
  made[0].emit("click");
  icon.explain(tray.trayExplanation("darwin"));
  assert.equal(notices.length, 1);
  assert.match(notices[0].body, /menu bar/);
});
