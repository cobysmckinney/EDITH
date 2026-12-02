// The background scheduler: `node src/main.js scheduler`, the headless
// process that runs scheduled tasks and bots while no Wingman window is open.
// The desktop's "Run when Wingman is closed" switch (src/desktop/autostart.js)
// starts it at sign-in and when the window closes. This module holds what
// that process and the switch share:
//
// - one background scheduler at a time (~/.edith/scheduler-daemon.lock):
//   a second one started meanwhile (a sign-in entry and the window closing,
//   or a terminal) exits at once instead of waiting for the scheduler lock
//   for ever;
// - whether the user wants one (~/.edith/scheduler-sign-in.json): a
//   background scheduler started by the switch (--sign-in) stops by itself,
//   between runs, once the switch is turned off.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { replaceStoreFile } from "./store-file.js";
import { CONFIG_DIR } from "./constants.js";
import { processAlive, PROCESS_STARTED_AT, heartbeatStopped, touchLock } from "./process-owner.js";

export const DAEMON_LOCK_PATH = join(CONFIG_DIR, "scheduler-daemon.lock");
const SIGN_IN_STATE_PATH = join(CONFIG_DIR, "scheduler-sign-in.json");
// How often the background scheduler touches its claim (holdDaemon). A claim
// whose touches stopped is a dead holder's, even if its PID was reused.
export const DAEMON_BEAT_MS = 30_000;

function writeAtomically(path, text) {
  replaceStoreFile(path, text);
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

// The background scheduler that is running, { pid, started }, or null.
export function runningDaemon(path = DAEMON_LOCK_PATH) {
  const lock = readJson(path);
  if (!lock || !Number.isSafeInteger(lock.pid)) return null;
  if (lock.pid === process.pid) return { pid: lock.pid, started: lock.started ?? null };
  if (heartbeatStopped(path, lock.beat_ms)) return null;
  return processAlive(lock.pid, lock.process_started) ? { pid: lock.pid, started: lock.started ?? null } : null;
}

// Claims the background scheduler's place. Returns false when another live
// one holds it. A dead holder's claim is taken over.
export function claimDaemon(path = DAEMON_LOCK_PATH) {
  const other = runningDaemon(path);
  if (other && other.pid !== process.pid) return false;
  writeAtomically(path, JSON.stringify({ pid: process.pid, process_started: PROCESS_STARTED_AT, started: new Date().toISOString(), beat_ms: DAEMON_BEAT_MS }));
  // Two that started together: the one whose claim stuck goes on.
  return readJson(path)?.pid === process.pid;
}

// The holder's beat, every DAEMON_BEAT_MS while it runs.
export function beatDaemon(path = DAEMON_LOCK_PATH) {
  return readJson(path)?.pid === process.pid && touchLock(path);
}

export function releaseDaemon(path = DAEMON_LOCK_PATH) {
  if (readJson(path)?.pid === process.pid) rmSync(path, { force: true });
}

// What the background scheduler does for as long as it runs: claims the
// place and beats the claim, so the claim never looks like a dead holder's
// while this process lives. Returns the function that stops the beat and
// gives the place up, or null when another live one holds it. The beat does
// not keep the process alive.
export function holdDaemon(path = DAEMON_LOCK_PATH, beatMs = DAEMON_BEAT_MS) {
  if (!claimDaemon(path)) return null;
  const beat = setInterval(() => beatDaemon(path), beatMs);
  beat.unref();
  return () => { clearInterval(beat); releaseDaemon(path); };
}

// Whether the user turned "Run when Wingman is closed" on. Unset: false.
export function backgroundWanted(path = SIGN_IN_STATE_PATH) {
  return readJson(path)?.enabled === true;
}

export function setBackgroundWanted(enabled, path = SIGN_IN_STATE_PATH) {
  writeAtomically(path, `${JSON.stringify({ enabled: enabled === true, changed: new Date().toISOString() })}\n`);
}
