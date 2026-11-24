// Whether the user's Windows session is locked, so graphical computer actions
// can be refused instead of acting on a desktop nobody can see.
//
// Two sources, in order of precedence:
// 1. Authoritative: the Electron app reports powerMonitor 'lock-screen' and
//    'unlock-screen' through setScreenLocked (see src/desktop-power.js). Once
//    set in this process it is always used.
// 2. Detected: processes without Electron (the readline REPL, scheduled job
//    child processes, the scheduler daemon) check on win32 whether LogonUI.exe
//    runs in their own session. Windows starts LogonUI.exe in the session when
//    it is locked (and for the Ctrl+Alt+Del / sign-in screen) and ends it after
//    unlock. tasklist lists SYSTEM processes of other users with their session
//    number without elevation (verified: winlogon.exe and csrss.exe are listed
//    from a non-elevated process), so the image filter sees LogonUI.exe when it
//    runs. One check costs about 120-150 ms in a separate process; the result
//    is cached for two seconds and concurrent callers share one check.
//    Any failure (no tasklist, timeout, unparsable output, unknown session)
//    reports "not locked": an unknown state never blocks work.
// Other platforms have no detector: only the authoritative state applies.
import { execFile } from "node:child_process";
import { recordDiagnostic } from "./diagnostics.js";

const DETECTION_TTL_MS = 2_000;
const DETECTION_TIMEOUT_MS = 3_000;

let authoritative = null; // { locked, source, at } once Electron reports
let cached = null; // { locked, at }
let pending = null;
let detector = defaultDetector;
let platform = process.platform;
let now = () => Date.now();
let ownSessionPromise = null;

// Called by sources that know the lock state for certain (Electron events).
export function setScreenLocked(locked, source = "electron") {
  const value = locked === true;
  const changed = authoritative?.locked !== value;
  authoritative = { locked: value, source: String(source), at: now() };
  if (changed) recordDiagnostic("screen_lock", { outcome: value ? "locked" : "unlocked", source: authoritative.source });
  return value;
}

// Resolves true only when the session is known to be locked. Never rejects.
export async function isScreenLocked() {
  if (authoritative) return authoritative.locked;
  if (platform !== "win32") return false;
  if (cached && now() - cached.at < DETECTION_TTL_MS) return cached.locked;
  pending ??= detectOnce().finally(() => { pending = null; });
  return pending;
}

// Last known state without starting a check, for status displays.
export function screenLockSnapshot() {
  if (authoritative) return { locked: authoritative.locked, source: authoritative.source };
  return { locked: cached?.locked ?? false, source: cached ? "detected" : "unknown" };
}

async function detectOnce() {
  let locked = false;
  try { locked = (await detector()) === true; }
  catch (error) { recordDiagnostic("screen_lock_detection_failed", { phase: "screen_lock", error }); }
  cached = { locked, at: now() };
  return locked;
}

function runTasklist(args) {
  return new Promise((resolve, reject) => {
    execFile("tasklist.exe", [...args, "/FO", "CSV", "/NH"], { windowsHide: true, timeout: DETECTION_TIMEOUT_MS },
      (error, stdout) => error ? reject(error) : resolve(String(stdout)));
  });
}

// Each CSV row: "image","pid","session name","session#","memory".
export function parseTasklistSessions(output) {
  return String(output).split(/\r?\n/).map((line) => line.match(/^"([^"]*)","(\d+)","[^"]*","(\d+)"/))
    .filter(Boolean).map(([, image, pid, session]) => ({ image, pid: Number(pid), session: Number(session) }));
}

// This process's session never changes; a failed lookup is retried next time.
function ownSession() {
  ownSessionPromise ??= runTasklist(["/FI", `PID eq ${process.pid}`]).then((output) => {
    const row = parseTasklistSessions(output).find((entry) => entry.pid === process.pid);
    if (!row) throw new Error("own session not found in tasklist output");
    return row.session;
  }).catch((error) => { ownSessionPromise = null; throw error; });
  return ownSessionPromise;
}

async function defaultDetector() {
  const [session, output] = await Promise.all([ownSession(), runTasklist(["/FI", "IMAGENAME eq LogonUI.exe"])]);
  return parseTasklistSessions(output).some((entry) => entry.image.toLowerCase() === "logonui.exe" && entry.session === session);
}

// Test hooks: replace the detector, platform or clock, and clear all state.
export function configureScreenLockForTests({ detect, platform: testPlatform, clock } = {}) {
  if (detect) detector = detect;
  if (testPlatform) platform = testPlatform;
  if (clock) now = clock;
}

export function resetScreenLockState() {
  authoritative = null;
  cached = null;
  pending = null;
  detector = defaultDetector;
  platform = process.platform;
  now = () => Date.now();
}
