import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  isScreenLocked, setScreenLocked, parseTasklistSessions,
  configureScreenLockForTests, resetScreenLockState,
} from "../src/screen-lock.js";
import { installPowerAwareness } from "../src/desktop-power.js";

test.afterEach(() => resetScreenLockState());

test("authoritative lock state takes precedence over detection", async () => {
  let checks = 0;
  configureScreenLockForTests({ platform: "win32", detect: async () => { checks++; return true; } });
  assert.equal(await isScreenLocked(), true);
  assert.equal(checks, 1);
  setScreenLocked(false, "electron");
  assert.equal(await isScreenLocked(), false);
  setScreenLocked(true, "electron");
  assert.equal(await isScreenLocked(), true);
  assert.equal(checks, 1, "detection is not used once Electron reports");
});

test("detection is cached for two seconds and concurrent callers share one check", async () => {
  let clock = 1_000;
  let checks = 0;
  let release;
  configureScreenLockForTests({ platform: "win32", clock: () => clock,
    detect: () => { checks++; return new Promise((resolve) => { release = resolve; }); } });
  const first = isScreenLocked();
  const second = isScreenLocked();
  release(true);
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(checks, 1);
  clock += 1_500;
  assert.equal(await isScreenLocked(), true);
  assert.equal(checks, 1, "cached within the TTL");
  clock += 1_000;
  const third = isScreenLocked();
  release(false);
  assert.equal(await third, false);
  assert.equal(checks, 2, "re-checked after the TTL");
});

test("a failed or throwing detection reports unlocked, and other platforms never detect", async () => {
  configureScreenLockForTests({ platform: "win32", detect: async () => { throw new Error("tasklist missing"); } });
  assert.equal(await isScreenLocked(), false);
  resetScreenLockState();
  let checks = 0;
  configureScreenLockForTests({ platform: "linux", detect: async () => { checks++; return true; } });
  assert.equal(await isScreenLocked(), false);
  assert.equal(checks, 0);
  setScreenLocked(true, "electron");
  assert.equal(await isScreenLocked(), true, "authoritative state still applies off Windows");
});

test("tasklist CSV rows parse to image, pid and session", () => {
  const rows = parseTasklistSessions('"LogonUI.exe","4242","Console","2","40,000 K"\r\n"csrss.exe","900","Services","0","7,112 K"\r\n');
  assert.deepEqual(rows, [{ image: "LogonUI.exe", pid: 4242, session: 2 }, { image: "csrss.exe", pid: 900, session: 0 }]);
  assert.deepEqual(parseTasklistSessions("INFO: No tasks are running which match the specified criteria."), []);
});

test("the real Windows detector reports this unlocked test session as unlocked without blocking", { skip: process.platform !== "win32" }, async () => {
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  const started = Date.now();
  const locked = await isScreenLocked();
  clearInterval(timer);
  assert.equal(locked, false, "this test assumes the developer's screen is unlocked");
  assert.ok(Date.now() - started < 5_000);
  assert.ok(ticks > 0, "the event loop kept running during detection");
});

function fakeElectron({ idleState = "active" } = {}) {
  const powerMonitor = Object.assign(new EventEmitter(), { getSystemIdleState: () => idleState });
  const blocker = { started: new Set(), log: [], next: 1,
    start(type) { const id = this.next++; this.started.add(id); this.log.push(["start", type]); return id; },
    stop(id) { this.started.delete(id); this.log.push(["stop", id]); },
    isStarted(id) { return this.started.has(id); } };
  return { powerMonitor, powerSaveBlocker: blocker };
}

test("keep-awake starts while busy and stops when idle", () => {
  const { powerMonitor, powerSaveBlocker } = fakeElectron();
  let busy = false;
  const power = installPowerAwareness({ powerMonitor, powerSaveBlocker, isBusy: () => busy, platform: "win32" });
  try {
    assert.equal(powerSaveBlocker.started.size, 0);
    busy = true;
    power.notifyBusyChanged();
    power.notifyBusyChanged();
    assert.equal(powerSaveBlocker.started.size, 1);
    assert.deepEqual(powerSaveBlocker.log, [["start", "prevent-app-suspension"]], "started once");
    busy = false;
    power.notifyBusyChanged();
    assert.equal(powerSaveBlocker.started.size, 0);
    busy = true;
    power.notifyBusyChanged();
  } finally { power.dispose(); }
  assert.equal(powerSaveBlocker.started.size, 0, "dispose releases the blocker");
});

test("resume restores a dropped wake lock, and idle retries a failed release", () => {
  const { powerMonitor, powerSaveBlocker } = fakeElectron();
  let busy = true;
  const power = installPowerAwareness({ powerMonitor, powerSaveBlocker, isBusy: () => busy });
  try {
    assert.equal(powerSaveBlocker.started.size, 1);
    powerSaveBlocker.started.clear();
    powerMonitor.emit("resume");
    powerMonitor.emit("resume");
    assert.deepEqual([...powerSaveBlocker.started], [2], "only one replacement lock");
    const stop = powerSaveBlocker.stop;
    powerSaveBlocker.stop = () => { throw new Error("temporarily busy"); };
    busy = false;
    power.notifyBusyChanged();
    assert.equal(powerSaveBlocker.started.size, 1);
    powerSaveBlocker.stop = stop;
    power.notifyBusyChanged();
    assert.equal(powerSaveBlocker.started.size, 0);
  } finally { power.dispose(); }
  assert.equal(powerMonitor.listenerCount("resume"), 0);
});

test("a throwing isBusy counts as idle", () => {
  const { powerMonitor, powerSaveBlocker } = fakeElectron();
  const throwing = installPowerAwareness({ powerMonitor, powerSaveBlocker, isBusy: () => { throw new Error("x"); }, platform: "win32" });
  assert.equal(powerSaveBlocker.log.length, 0);
  throwing.dispose();
});

test("busy checks never consult the retired sleep preference", () => {
  const { powerMonitor, powerSaveBlocker } = fakeElectron();
  let busy = false, reads = 0;
  const power = installPowerAwareness({ powerMonitor, powerSaveBlocker, isBusy: () => busy, keepAwake: () => { reads++; return true; }, platform: "win32" });
  try {
    power.notifyBusyChanged();
    assert.equal(reads, 0, "an idle check does not read the config");
    busy = true;
    power.notifyBusyChanged();
    assert.equal(reads, 0);
    assert.equal(powerSaveBlocker.started.size, 1);
  } finally { power.dispose(); }
});

test("lock events set the authoritative state and notify only on changes", async () => {
  configureScreenLockForTests({ platform: "win32", detect: async () => true });
  const { powerMonitor, powerSaveBlocker } = fakeElectron();
  const changes = [];
  const power = installPowerAwareness({ powerMonitor, powerSaveBlocker, isBusy: () => false,
    platform: "win32", onLockChange: (locked) => changes.push(locked) });
  try {
    assert.equal(await isScreenLocked(), false, "the initial idle state seeds unlocked over the detector");
    assert.deepEqual(changes, [], "seeding is not a change");
    powerMonitor.emit("lock-screen");
    powerMonitor.emit("lock-screen");
    assert.equal(await isScreenLocked(), true);
    powerMonitor.emit("unlock-screen");
    assert.equal(await isScreenLocked(), false);
    assert.deepEqual(changes, [true, false]);
  } finally { power.dispose(); }
  powerMonitor.emit("lock-screen");
  assert.deepEqual(changes, [true, false], "dispose removes the listeners");
});

test("starting while already locked is reported from the idle state", async () => {
  const { powerMonitor, powerSaveBlocker } = fakeElectron({ idleState: "locked" });
  const changes = [];
  const power = installPowerAwareness({ powerMonitor, powerSaveBlocker, isBusy: () => false,
    platform: "win32", onLockChange: (locked) => changes.push(locked) });
  try {
    assert.equal(await isScreenLocked(), true);
    assert.deepEqual(changes, [true]);
  } finally { power.dispose(); }
});
