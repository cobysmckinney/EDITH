// The tray host (#775, #776). On Windows and macOS the desktop's main process
// is the host for work that goes on while no window is shown:
//
//   - Closing the window keeps Wingman in the tray (the notification area;
//     the menu bar on macOS) while a scheduled task or bot will run, or a
//     chat is working. Otherwise it quits as it always did (decision D4).
//     The window is hidden, not destroyed, so its chats, the scheduler, the
//     browser and notifications go on in this one process; Open shows it
//     again as it was.
//   - The sign-in entry starts the desktop hidden (`desktop --hidden`,
//     src/desktop/autostart.js): Wingman starts in the tray with no window
//     and runs the scheduler.
//   - A hidden host with nothing working restarts into a staged update by
//     itself, still hidden. With the window shown Wingman never restarts
//     without a click.
//
// Linux keeps today's way: the window closes and the Node background
// scheduler (src/scheduler-daemon.js) runs tasks while Wingman is closed.
//
// This module holds the decisions and the tray icon; main.js wires them to
// the window, the chats, the scheduler and the updater.
import { join } from "node:path";
import { CONFIG_DIR } from "../constants.js";
import { defineStore } from "../core/store.js";

const TRAY_PLATFORMS = new Set(["win32", "darwin"]);
export const hasTray = (platform = process.platform) => TRAY_PLATFORMS.has(platform);

// The desktop starts with no window, in the tray (the sign-in entry, and the
// restart into an update while hidden).
export const HIDDEN_FLAG = "--hidden";
export const startsHidden = (argv = process.argv) => Array.isArray(argv) && argv.includes(HIDDEN_FLAG);

// Where the icon is, as people read it.
export const trayPlace = (platform = process.platform) => (platform === "darwin" ? "the menu bar" : "the notification area");

// Whether a scheduled task or bot will run by itself: it is on and has a
// next run. A paused task, or a bot that only runs when asked, does not keep
// Wingman in the tray.
export function hasScheduledWork(jobs) {
  return Array.isArray(jobs) && jobs.some((job) => job?.enabled === true && typeof job.next_run_at === "string" && job.next_run_at !== "");
}

// What closing the window does:
//   "tray"        hide the window; Wingman goes on in the tray
//   "background"  chats with a task finish without a window, then Wingman
//                 exits (src/desktop/background.js; also Restart to update)
//   "quit"        stop and quit
// tray: this platform has one and the close is not part of a quit the user
// asked for (the macOS Dock's Quit, logging out). choice: the close
// question's answer about working chats ("background" or "stop").
// relaunching: Restart to update, whose new window takes over.
export function closeOutcome({ tray = false, choice = "background", relaunching = false, tasksRunning = false, scheduledWork = false } = {}) {
  if (choice === "stop") return "quit";
  if (!relaunching && tray && (tasksRunning || scheduledWork)) return "tray";
  return tasksRunning ? "background" : "quit";
}

// How often the hidden host checks whether it may restart or quit, and how
// long it must have been idle before it restarts into an update: a window
// just closed, or a run just ended, gets a moment first.
export const HOST_CHECK_MS = 60_000;
export const IDLE_RESTART_AFTER_MS = 2 * 60_000;

// The hidden host's rule, checked every HOST_CHECK_MS (check()).
//   hidden()          no window is shown (closed to the tray, or started hidden)
//   chatsWorking()    a chat works or waits for the user
//   runInFlight()     the scheduler is running a task or bot
//   updateReady()     a staged release is waiting (the updater's `ready`)
//   scheduledWork()   a scheduled task or bot will run (hasScheduledWork)
//   residentByChoice() started hidden at sign-in: stays without work
//   restart()         restart hidden into the staged release
//   quit()            nothing is left to do: quit
// Nothing happens while the window is shown, a chat works or a run is in
// flight. An update waits until all of that has been clear for settleMs,
// then restart() is called once. Without an update, a host with no work
// left quits, unless the user had it start at sign-in. A check that throws
// does nothing. Returns "restart", "quit" or null.
export function createHostCheck({ hidden, chatsWorking, runInFlight, updateReady, scheduledWork = () => true, residentByChoice = () => false,
  restart, quit, now = Date.now, settleMs = IDLE_RESTART_AFTER_MS }) {
  let idleSince = null, done = false;
  function decide() {
    if (!hidden() || chatsWorking() || runInFlight()) { idleSince = null; return null; }
    if (updateReady()) {
      idleSince ??= now();
      return now() - idleSince >= settleMs ? "restart" : null;
    }
    idleSince = null;
    return residentByChoice() || scheduledWork() ? null : "quit";
  }
  return {
    check() {
      if (done) return null;
      let decision = null;
      try { decision = decide(); } catch { idleSince = null; return null; }
      if (!decision) return null;
      done = true;
      (decision === "restart" ? restart : quit)();
      return decision;
    },
    // The window was shown, or the host started over: decide afresh later.
    reset() { idleSince = null; done = false; },
  };
}

// The background scheduler's place while Wingman is in the tray. hold() is
// holdDaemon (src/scheduler-daemon.js): it takes the claim's lease first
// (#779) and resolves its release function, or null when another process
// holds the place. take() starts one claim; release() gives it up, also a
// claim still being taken, and resolves once it is free. A new take() waits
// for the last release, so a quick hide, show and hide never finds this
// process's own lease still held.
export function createResidentClaim(hold) {
  let claim = null;
  let releasing = Promise.resolve();
  return {
    take() {
      claim ??= releasing.then(() => hold()).catch(() => null);
      return claim;
    },
    release() {
      const held = claim;
      claim = null;
      if (held) releasing = held.then((free) => free?.()).catch(() => {});
      return releasing;
    },
    get taken() { return claim !== null; },
  };
}

// The tray icon's menu (decision D2): Open, Pause scheduling, Quit.
// paused: scheduled tasks and bots are turned off (SCHEDULER_ENABLED, the
// same switch as Settings, General).
export function trayMenuTemplate({ paused = false, runsDisabled = false, open, togglePause, quit }) {
  return [
    { label: "Open", click: () => open() },
    runsDisabled ? { label: "Scheduling paused by administrator", enabled: false }
      : { label: "Pause scheduling", type: "checkbox", checked: paused === true, click: () => togglePause() },
    { type: "separator" },
    { label: "Quit", click: () => quit() },
  ];
}

// Quit from the tray asks only while chats are working: they stop. count:
// how many. Chat titles are not shown here; the window lists them.
export function quitPromptOptions(count) {
  return {
    type: "question", title: "Wingman",
    message: count === 1 ? "A chat is still working." : `${count} chats are still working.`,
    detail: "Quitting stops them, and any scheduled task or bot that is running.",
    buttons: ["Quit", "Cancel"], defaultId: 1, cancelId: 1, noLink: true,
  };
}

// The one-time explanation shown the first time the window closes to the tray.
export function trayExplanation(platform = process.platform) {
  return {
    title: "Wingman is still running",
    content: `Wingman keeps running in ${trayPlace(platform)} while a chat works or a task or bot is scheduled. Open it from its icon there; Quit in its menu stops it.`,
  };
}

// Whether the explanation was shown: ~/.edith/desktop-tray.json
// { explained: <ISO time> }. A file of its own, which no older release reads.
const trayStore = (path) => defineStore({ name: "desktop-tray", path, kind: "record", empty: () => ({}),
  parse: (text) => {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Not a desktop-tray record.");
    return value;
  } });
export const TRAY_STATE_PATH = join(CONFIG_DIR, "desktop-tray.json");

// True the first time: the caller shows the explanation. Recorded before it
// is shown, so a failure to show it never repeats it on every close.
export function firstCloseToTray(path = TRAY_STATE_PATH) {
  try {
    let first = false;
    trayStore(path).update((value) => {
      if (value.explained) return undefined;
      first = true;
      return { ...value, explained: new Date().toISOString() };
    });
    return first;
  } catch { return false; }
}

// The icon itself. electron: { Tray, Menu, nativeImage }. iconPath: the
// app icon (.ico on Windows, the PNG elsewhere). menu(): the template, read
// each time the menu is built. open(): a click on the icon (Windows; on macOS
// a click shows the menu). notify({ title, body }): how macOS shows the
// explanation; Windows shows it as the icon's balloon.
export function createTrayIcon({ electron, iconPath, platform = process.platform, menu, open, notify = () => {} }) {
  let tray = null;
  const image = () => {
    const icon = electron.nativeImage.createFromPath(iconPath);
    return platform === "darwin" && !icon.isEmpty() ? icon.resize({ width: 18, height: 18 }) : icon;
  };
  const refresh = () => { tray?.setContextMenu(electron.Menu.buildFromTemplate(menu())); };
  return {
    get shown() { return Boolean(tray && !tray.isDestroyed()); },
    show() {
      if (tray && !tray.isDestroyed()) { refresh(); return; }
      tray = new electron.Tray(image());
      tray.setToolTip("Wingman");
      if (platform === "win32") tray.on("click", () => open());
      refresh();
    },
    refresh,
    explain({ title, content }) {
      if (!tray || tray.isDestroyed()) return;
      if (platform === "win32") tray.displayBalloon({ title, content, iconType: "info" });
      else notify({ title, body: content });
    },
    destroy() {
      if (tray && !tray.isDestroyed()) tray.destroy();
      tray = null;
    },
  };
}
