// Liveness of the process that owns a lock or recovery record.
//
// A PID alone is weak evidence: Windows (and every OS after a reboot) reuses
// PIDs. Records therefore store the owner's start time beside its PID. Reading
// another process's start time portably would need a subprocess per check, so
// the cheap rule is: an owner that started before the last boot is dead, even
// when its PID now belongs to someone else. A PID reused within the same boot
// still reads as alive. That is the conservative direction: a stale lock or
// recovery record is retained (and reported), never reclaimed while it might
// belong to a running Wingman.
import { uptime } from "node:os";
import { statSync, utimesSync } from "node:fs";

// os.uptime() has coarse precision and clocks drift; only records clearly
// older than the boot count as dead.
const BOOT_SLACK_MS = 60_000;

export const PROCESS_STARTED_AT = Math.round(Date.now() - process.uptime() * 1000);

export function bootTime(now = Date.now()) {
  return now - uptime() * 1000;
}

export function processAlive(pid, startedAt) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  if (Number.isFinite(startedAt) && startedAt < bootTime() - BOOT_SLACK_MS) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
}

// A lock whose holder touches it every beatMs (touchLock) also dies when the
// touches stop: a holder that crashed leaves a lock whose PID another program
// may get, and the PID check alone would then keep it held until a reboot.
// Locks that never state beatMs (older versions) keep the PID rule only.
const STALE_BEATS = 4;
const MIN_STALE_MS = 60_000;
const MAX_BEAT_MS = 10 * 60_000;

export function heartbeatStopped(path, beatMs, now = Date.now()) {
  if (!Number.isFinite(beatMs) || beatMs <= 0) return false;
  let touched;
  try { touched = statSync(path).mtimeMs; } catch { return false; }
  return now - touched > Math.max(STALE_BEATS * Math.min(beatMs, MAX_BEAT_MS), MIN_STALE_MS);
}

// A holder whose beats stopped may only have stood still: the computer slept,
// or the clock was set forward. It beats again within one beat of running.
// So a holder whose process still exists is taken for dead only when this
// process has seen its beats stopped twice, at least one beat apart, with no
// touch in between. Returns whether this sighting is such a second one.
const stoppedSightings = new Map();

export function beatStoppedTwice(path, beatMs, now = Date.now()) {
  let touched;
  try { touched = statSync(path).mtimeMs; } catch { return false; }
  const first = stoppedSightings.get(path);
  if (first?.touched !== touched) { stoppedSightings.set(path, { touched, at: now }); return false; }
  return now - first.at >= Math.min(beatMs, MAX_BEAT_MS);
}

// The holder's beat. A lock that is gone or unwritable is left alone.
export function touchLock(path, now = new Date()) {
  try { utimesSync(path, now, now); return true; } catch { return false; }
}
