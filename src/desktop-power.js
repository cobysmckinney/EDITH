// Power and lock awareness for the Electron desktop app.
//
// Wiring in src/desktop/main.js (after `chats` and `scheduler` exist):
//
//   import { powerMonitor, powerSaveBlocker } from 'electron';
//   import { installPowerAwareness } from '../desktop-power.js';
//   const power = installPowerAwareness({ powerMonitor, powerSaveBlocker,
//     isBusy: () => chats.anyWorking() || scheduler.running,
//     onLockChange: (locked) => globalActivity(locked
//       ? 'Screen locked: Wingman keeps working on non-screen steps; desktop actions wait until you unlock.'
//       : 'Screen unlocked.') });
//   app.on('before-quit', () => power.dispose());
//
// Keep-awake uses powerSaveBlocker 'prevent-app-suspension' only while isBusy()
// is true. It stops idle sleep; the display may still turn off and lock, and a
// user-chosen sleep (power button, lid, Start > Sleep) still happens. Scheduled
// job children spawned by this app are covered because scheduler.running is
// true while one runs. The readline REPL and the standalone scheduler daemon
// have no Electron and keep no wake lock (SetThreadExecutionState needs native
// code, which Wingman does not ship).
import { setScreenLocked } from "./screen-lock.js";
import { readTunables } from "./config.js";
import { recordDiagnostic } from "./diagnostics.js";

const DEFAULT_POLL_MS = 5_000;

function keepAwakeSetting() {
  try { return readTunables().tunables.keepAwake !== false; }
  catch { return true; }
}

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

// keepAwake: a boolean, or a function read at every check (the default reads
// the saved setting, so Settings applies without a restart).
export function installPowerAwareness({ powerMonitor, powerSaveBlocker, isBusy, onLockChange = () => {},
  keepAwake = keepAwakeSetting, pollMs = DEFAULT_POLL_MS, platform = process.platform } = {}) {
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
    catch (error) { recordDiagnostic("keep_awake_failed", { phase: "desktop", error }); }
    blockerId = null;
    recordDiagnostic("keep_awake", { outcome: "stopped" });
  }

  const wanted = () => { try { return typeof keepAwake === "function" ? keepAwake() !== false : Boolean(keepAwake); } catch { return true; } };

  // Starts or stops the blocker to match isBusy() and the setting; safe to
  // call any time. Turning keep-awake off releases a blocker in use.
  function notifyBusyChanged() {
    if (disposed || !powerSaveBlocker) return;
    // The setting is read only while busy: reading it reads the config file,
    // and this runs every few seconds for as long as the app is open (#532).
    const busy = safeBusy(isBusy) && wanted();
    if (busy && blockerId === null) startBlocker();
    else if (!busy && blockerId !== null) stopBlocker();
  }

  const onLock = () => reportLock(true, "electron");
  const onUnlock = () => reportLock(false, "electron");
  powerMonitor?.on?.("lock-screen", onLock);
  powerMonitor?.on?.("unlock-screen", onUnlock);
  // Wingman may start while the session is already locked (no event comes
  // then), and an event can be missed; the idle state reconciles both.
  function reconcileLock() {
    const state = idleLockState(powerMonitor, platform);
    if (state !== null && state !== locked) reportLock(state, "electron_idle_state");
  }
  reconcileLock();

  const timer = setInterval(() => {
    notifyBusyChanged();
    reconcileLock();
  }, pollMs);
  timer.unref?.();
  notifyBusyChanged();

  return {
    notifyBusyChanged,
    get keepingAwake() { return blockerId !== null; },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(timer);
      powerMonitor?.removeListener?.("lock-screen", onLock);
      powerMonitor?.removeListener?.("unlock-screen", onUnlock);
      if (blockerId !== null) stopBlocker();
    },
  };
}
