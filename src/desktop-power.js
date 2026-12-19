// Power and lock awareness for the Electron desktop app.
//
// Wiring in src/desktop/main.js (after `chats` and `scheduler` exist):
//
//   import { powerMonitor, powerSaveBlocker } from 'electron';
//   import { installPowerAwareness } from '../desktop-power.js';
//   const power = installPowerAwareness({ powerMonitor, powerSaveBlocker,
//     isBusy: () => scheduler.runInFlight || chats.anyWorking(),
//     onLockChange: (locked) => globalActivity(locked
//       ? 'Screen locked. Orion can keep working in the background.'
//       : 'Screen unlocked.') });
//   app.on('before-quit', () => power.dispose());
//
// Keep-awake uses powerSaveBlocker 'prevent-app-suspension' only while isBusy()
// is true. It stops idle sleep; the display may still turn off and lock, and a
// user-chosen sleep (power button, lid, Start > Sleep) still happens. Scheduled
// job children spawned by this app are covered because scheduler.runInFlight is
// true while one runs. The readline REPL and the standalone scheduler daemon
// have no Electron and keep no wake lock (SetThreadExecutionState needs native
// code, which Orion does not ship).
import { setScreenLocked } from "./screen-lock.js";
import { recordDiagnostic } from "./diagnostics.js";

const DEFAULT_POLL_MS = 5_000;

function safeBusy(isBusy) {
  try { return Boolean(isBusy?.()); } catch { return false; }
}

// Electron reports "locked" from getSystemIdleState on Windows and macOS, so
// there "active" or "idle" means unlocked. Elsewhere, or when the call fails,
// the answer is null: no evidence either way.
function idleLockState(powerMonitor, platform) {
  if (!["win32", "darwin"].includes(platform)) return null;
  let state;
  try { state = powerMonitor?.getSystemIdleState?.(60); } catch { return null; }
  if (state === "locked") return true;
  return state === "active" || state === "idle" ? false : null;
}

export function installPowerAwareness({ powerMonitor, powerSaveBlocker, isBusy, onLockChange = () => {},
  pollMs = DEFAULT_POLL_MS, platform = process.platform } = {}) {
  let blockerId = null;
  let disposed = false;
  let locked = null;

  // The first unlocked reading only seeds the state: there is no change to show.
  function reportLock(value, source) {
    if (locked === value) return;
    const initialUnlocked = locked === null && !value;
    locked = value;
    setScreenLocked(value, source);
    if (initialUnlocked) return;
    try { onLockChange(value); } catch (error) { recordDiagnostic("power_lock_callback_failed", { phase: "desktop", error }); }
  }

  function startBlocker() {
    try {
      blockerId = powerSaveBlocker.start("prevent-app-suspension");
      recordDiagnostic("keep_awake", { outcome: "started" });
    } catch (error) { blockerId = null; recordDiagnostic("keep_awake_failed", { phase: "desktop", error }); }
  }

  function stopBlocker() {
    try { if (powerSaveBlocker.isStarted?.(blockerId) !== false) powerSaveBlocker.stop(blockerId); }
    catch (error) {
      // Keep the id so the next idle check can retry a failed release.
      recordDiagnostic("keep_awake_failed", { phase: "desktop", error });
      return;
    }
    blockerId = null;
    recordDiagnostic("keep_awake", { outcome: "stopped" });
  }

  // Event-driven where possible. The timer also covers missed state changes.
  function notifyBusyChanged() {
    if (disposed || !powerSaveBlocker) return;
    const busy = safeBusy(isBusy);
    if (busy && blockerId === null) startBlocker();
    else if (!busy && blockerId !== null) stopBlocker();
  }

  const onLock = () => reportLock(true, "electron");
  const onUnlock = () => reportLock(false, "electron");
  powerMonitor?.on?.("lock-screen", onLock);
  powerMonitor?.on?.("unlock-screen", onUnlock);
  // Orion may start while the session is already locked (no event comes
  // then), and an event can be missed; the idle state reconciles both.
  function reconcileLock() {
    const state = idleLockState(powerMonitor, platform);
    if (state !== null && state !== locked) reportLock(state, "electron_idle_state");
  }
  // The system can drop a blocker during sleep. Recheck as soon as it
  // wakes, and on the fallback timer if the resume event was missed.
  function reconcile() {
    if (disposed) return;
    if (blockerId !== null) {
      try { if (powerSaveBlocker.isStarted?.(blockerId) === false) blockerId = null; }
      catch (error) { recordDiagnostic("keep_awake_failed", { phase: "desktop", error }); }
    }
    notifyBusyChanged();
    reconcileLock();
  }
  powerMonitor?.on?.("resume", reconcile);
  const timer = setInterval(reconcile, pollMs);
  timer.unref?.();
  reconcile();

  return {
    notifyBusyChanged,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(timer);
      powerMonitor?.removeListener?.("lock-screen", onLock);
      powerMonitor?.removeListener?.("unlock-screen", onUnlock);
      powerMonitor?.removeListener?.("resume", reconcile);
      if (blockerId !== null) stopBlocker();
    },
  };
}
