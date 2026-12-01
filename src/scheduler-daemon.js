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
import { readFileSync, writeFileSync, mkdirSync, rmSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { CONFIG_DIR } from "./constants.js";
import { processAlive, PROCESS_STARTED_AT, heartbeatStopped, touchLock } from "./process-owner.js";

export const DAEMON_LOCK_PATH = join(CONFIG_DIR, "scheduler-daemon.lock");
export const SIGN_IN_STATE_PATH = join(CONFIG_DIR, "scheduler-sign-in.json");
// How often the background scheduler touches its claim (beatDaemon). A claim
// whose touches stopped is a dead holder's, even if its PID was reused.
export const DAEMON_BEAT_MS = 30_000;

function writeAtomically(path, text) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try { writeFileSync(temporary, text, { mode: 0o600, flag: "wx" }); renameSync(temporary, path); }
  finally { rmSync(temporary, { force: true }); }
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

// Whether the user turned "Run when Wingman is closed" on. Unset: false.
export function backgroundWanted(path = SIGN_IN_STATE_PATH) {
  return readJson(path)?.enabled === true;
}

export function setBackgroundWanted(enabled, path = SIGN_IN_STATE_PATH) {
  writeAtomically(path, `${JSON.stringify({ enabled: enabled === true, changed: new Date().toISOString() })}\n`);
}
