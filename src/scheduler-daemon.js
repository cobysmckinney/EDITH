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
//   between runs, once the switch is turned off;
// - staying up: an error nothing caught is recorded and the scheduler goes
//   on (keepDaemonRunning), and the hidden process that --detach leaves
//   behind starts it again when it exits all the same (superviseDaemon).
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { retryWhileBusy, withStoreLock } from "./store-file.js";
import { defineStore } from "./core/store.js";
import { CONFIG_DIR } from "./constants.js";
import { recordDiagnostic } from "./diagnostics.js";
import { processAlive, PROCESS_STARTED_AT, heartbeatStopped, touchLock } from "./process-owner.js";
import { acquireLease } from "./core/lease.js";

export const DAEMON_LOCK_PATH = join(CONFIG_DIR, "scheduler-daemon.lock");
const SIGN_IN_STATE_PATH = join(CONFIG_DIR, "scheduler-sign-in.json");
// How often the background scheduler touches its claim (holdDaemon). A claim
// whose touches stopped is a dead holder's, even if its PID was reused.
export const DAEMON_BEAT_MS = 30_000;

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

// The background scheduler that is running, { pid, started }, or null. Read
// from the claim's PID and beat, so it answers at once (src/core/lease.js,
// open point c).
export function runningDaemon(path = DAEMON_LOCK_PATH) {
  const lock = readJson(path);
  if (!lock || !Number.isSafeInteger(lock.pid)) return null;
  if (lock.pid === process.pid) return { pid: lock.pid, started: lock.started ?? null };
  if (heartbeatStopped(path, lock.beat_ms)) return null;
  return processAlive(lock.pid, lock.process_started) ? { pid: lock.pid, started: lock.started ?? null } : null;
}

// The lease this process holds the claim under, by claim path (#779).
const claimLeases = new Map();
const claimLeaseName = (path) => `scheduler-daemon-${createHash("sha256").update(resolve(path)).digest("hex").slice(0, 16)}`;

async function claimLease(path) {
  if (claimLeases.has(path)) return claimLeases.get(path);
  const lease = await acquireLease(claimLeaseName(path), { dir: dirname(path), role: "background" });
  if (!lease) return null;
  if (claimLeases.has(path)) { await lease.release(); return claimLeases.get(path); }
  claimLeases.set(path, lease);
  return lease;
}

function releaseClaimLease(path) {
  const lease = claimLeases.get(path);
  claimLeases.delete(path);
  return lease ? lease.release().catch(() => {}) : Promise.resolve();
}

// Claims the background scheduler's place. Resolves false when another live
// one holds it, or when the claim could not be made. Among this release's
// daemons a lease decides (src/core/lease.js): only its holder writes the
// claim, so a claim written under the lease this process now holds (it
// names the lease) is a gone holder's, taken over at once. A claim without
// one (6.4 and earlier) keeps the PID and beat rules. The claim is then
// created under the store lock, never replaced (flag "wx") (#769).
export async function claimDaemon(path = DAEMON_LOCK_PATH) {
  let lease = null;
  try {
    lease = await claimLease(path);
    if (!lease) return false;
    const claimed = withStoreLock(path, () => {
      const claim = readJson(path);
      if (claim?.pid === process.pid) return true;
      if (claim?.lease !== lease.tag && runningDaemon(path)) return false;
      // No claim, or a gone holder's: it goes, and this one is created.
      retryWhileBusy(() => rmSync(path, { force: true }));
      writeFileSync(path, JSON.stringify({ pid: process.pid, process_started: PROCESS_STARTED_AT, started: new Date().toISOString(), beat_ms: DAEMON_BEAT_MS, lease: lease.tag }),
        { mode: 0o600, flag: "wx" });
      return true;
    });
    if (!claimed) await releaseClaimLease(path);
    return claimed;
  } catch (error) {
    recordDiagnostic("scheduler_daemon_claim_failed", { phase: "scheduler", error });
    if (lease) await releaseClaimLease(path);
    return false;
  }
}

// The holder's beat, every DAEMON_BEAT_MS while it runs.
export function beatDaemon(path = DAEMON_LOCK_PATH) {
  if (readJson(path)?.pid !== process.pid) return false;
  claimLeases.get(path)?.touch();
  return touchLock(path);
}

// Removes this process's claim, then gives its lease up; resolves when the
// lease is free.
export function releaseDaemon(path = DAEMON_LOCK_PATH) {
  const release = () => { if (readJson(path)?.pid === process.pid) retryWhileBusy(() => rmSync(path, { force: true })); };
  // Under the store lock, so a claim made at the same moment is never the one removed.
  try { withStoreLock(path, release); } catch { try { release(); } catch { /* a dead holder's claim is taken over */ } }
  return releaseClaimLease(path);
}

// What the background scheduler does for as long as it runs: claims the
// place and beats the claim, so the claim never looks like a dead holder's
// while this process lives. Resolves the function that stops the beat and
// gives the place up, or null when another live one holds it. The beat does
// not keep the process alive.
export async function holdDaemon(path = DAEMON_LOCK_PATH, beatMs = DAEMON_BEAT_MS) {
  if (!await claimDaemon(path)) return null;
  const beat = setInterval(() => beatDaemon(path), beatMs);
  beat.unref();
  return () => { clearInterval(beat); return releaseDaemon(path); };
}

// Whether the user wants a background scheduler, on the store layer: a
// record, so a damaged file is set aside and read as unset (off). Written as
// 6.4 writes it: { enabled, changed }.
const signInStore = (path) => defineStore({ name: "scheduler-sign-in", path, kind: "record", empty: () => ({}),
  format: (value) => `${JSON.stringify(value)}\n` });

// Whether the user turned "Run when Wingman is closed" on. Unset: false.
export function backgroundWanted(path = SIGN_IN_STATE_PATH) {
  try { return signInStore(path).read()?.enabled === true; } catch { return false; }
}

export function setBackgroundWanted(enabled, path = SIGN_IN_STATE_PATH) {
  signInStore(path).replace({ enabled: enabled === true, changed: new Date().toISOString() });
}

// An error nothing caught (a throw in a timer, a feature's background hook
// such as the Microsoft 365 refresh, a promise rejection nobody handled)
// would otherwise end the one process that runs tasks while no window is
// open. It is recorded and the scheduler goes on, as the desktop does
// (src/desktop/uncaught-errors.js). installCrashReporting's monitor, which
// Node runs before this handler, records the incident and its debug pack.
// log: where the console line goes. Installed once per target.
const keptRunning = new WeakSet();
export function keepDaemonRunning({ target = process, log = (text) => console.error(text) } = {}) {
  if (keptRunning.has(target)) return;
  keptRunning.add(target);
  target.on("uncaughtException", (error, origin) => {
    // Reporting must never throw: a throw here ends the process.
    try {
      const rejection = origin === "unhandledRejection";
      recordDiagnostic("scheduler_daemon_uncaught", { phase: "scheduler", origin: rejection ? "rejection" : "exception", error });
      log(`${rejection ? "A promise rejection nothing handled" : "An exception nothing caught"}: ${String(error?.message ?? error).slice(0, 500)}. The scheduler keeps running.`);
    } catch { /* nowhere left to report it */ }
  });
}

// Restarts of the background scheduler: at most RESTART_LIMIT within
// RESTART_WINDOW_MS, each after a wait that doubles from RESTART_FIRST_DELAY_MS
// up to RESTART_MAX_DELAY_MS.
export const RESTART_LIMIT = 5;
export const RESTART_WINDOW_MS = 60 * 60_000;
const RESTART_FIRST_DELAY_MS = 5_000;
const RESTART_MAX_DELAY_MS = 5 * 60_000;

// One run of the scheduler's process: resolves { code, signal } when it
// exits, or { error } when it could not be started.
function processExit(startChild) {
  return new Promise((resolve) => {
    let child;
    try { child = startChild(); } catch (error) { resolve({ code: null, signal: null, error }); return; }
    child.once("error", (error) => resolve({ code: null, signal: null, error }));
    child.once("exit", (code, signal) => resolve({ code, signal: signal ?? null }));
  });
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// What the process --detach leaves behind does (src/cli.js): starts the
// background scheduler (startChild returns its ChildProcess) and starts it
// again when it exits with a failure or is killed, while restartWanted()
// says it is still wanted (the switch is on, and no other one runs). A
// scheduler that exits by itself (code 0: stopped, the switch turned off,
// another one already running) is not restarted. Each restart is recorded as
// scheduler_daemon_restart; once RESTART_LIMIT restarts in RESTART_WINDOW_MS
// are used, it stops trying and records why. Resolves
// { reason: "exited" | "not-wanted" | "limit", restarts }.
export async function superviseDaemon({ startChild, restartWanted = () => true, now = Date.now, wait = sleep,
  limit = RESTART_LIMIT, windowMs = RESTART_WINDOW_MS, firstDelayMs = RESTART_FIRST_DELAY_MS, maxDelayMs = RESTART_MAX_DELAY_MS } = {}) {
  const restarts = [];
  let total = 0;
  for (;;) {
    const exit = await processExit(startChild);
    if (exit.code === 0 && !exit.signal && !exit.error) return { reason: "exited", restarts: total };
    const exitFields = { phase: "scheduler", ...(Number.isFinite(exit.code) ? { exit_code: exit.code } : {}), ...(exit.error ? { error: exit.error } : {}) };
    if (!restartWanted()) {
      recordDiagnostic("scheduler_daemon_restart", { ...exitFields, decision: "not_wanted" });
      return { reason: "not-wanted", restarts: total };
    }
    while (restarts.length && now() - restarts[0] >= windowMs) restarts.shift();
    if (restarts.length >= limit) {
      recordDiagnostic("scheduler_daemon_restart", { ...exitFields, decision: "gave_up", count: restarts.length });
      return { reason: "limit", restarts: total };
    }
    const delay = Math.min(firstDelayMs * 2 ** restarts.length, maxDelayMs);
    recordDiagnostic("scheduler_daemon_restart", { ...exitFields, decision: "restart", attempt: restarts.length + 1, duration_ms: delay });
    await wait(delay);
    // The switch may have been turned off, or another one started, meanwhile.
    if (!restartWanted()) return { reason: "not-wanted", restarts: total };
    restarts.push(now());
    total++;
  }
}
