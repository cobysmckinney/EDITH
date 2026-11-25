// The Windows admin pack: IT-admin features that only work on Windows
// (Windows PowerShell, WinRM, DPAPI, UAC, the Windows event log). They are
// ordinary feature modules with `platforms: ["win32"]`; this file is the
// only place that imports them, and it does so with import() only on a
// supported platform, so other platforms never load the ~7,000 lines of
// admin code behind them (changes, health, remote hosts, scripts, ...).
//
// Feature modules in the pack:
//   script-check.js   check_script (scripts group)
//   health.js         health checks, baselines, model-free health jobs
//   windows-events.js event-log triage (eventlog group)
//   changes.js        recorded, reversible system changes
//   scripts.js        the script library (scripts group, desktop Scripts page)
//   elevation.js      run_shell_elevated / admin_session (admin group)
//   remote-hosts.js   inventory hosts, credentials, run_remote, host facts
export const WINDOWS_ADMIN_PLATFORMS = Object.freeze(["win32"]);

export function windowsAdminAvailable(platform = process.platform) {
  return WINDOWS_ADMIN_PLATFORMS.includes(platform);
}

// Every pack feature by slot, whatever the platform (tests use this to
// check the declarations; the app uses loadWindowsAdminPack).
export async function importWindowsAdminFeatures() {
  const [scriptCheck, health, windowsEvents, changes, scripts, elevation, remoteHosts] = await Promise.all([
    import("./script-check.js"), import("./health.js"), import("./windows-events.js"), import("./changes.js"),
    import("./scripts.js"), import("./elevation.js"), import("./remote-hosts.js"),
  ]);
  return {
    scriptCheck: scriptCheck.default, health: health.default, windowsEvents: windowsEvents.default,
    changes: changes.changesFeature, scripts: scripts.default, elevation: elevation.default, remoteHosts: remoteHosts.default,
  };
}

// The pack's features on this platform, or {} where it is not available.
export async function loadWindowsAdminPack(platform = process.platform) {
  return windowsAdminAvailable(platform) ? importWindowsAdminFeatures() : {};
}
