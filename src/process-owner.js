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
