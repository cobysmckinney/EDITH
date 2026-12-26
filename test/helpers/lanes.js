// The test files that start processes (PowerShell, elevation, installers,
// agents running shell commands) run in their own lane, two files at a time
// (scripts/run-tests.js). On a 4-vCPU Windows runner,
// several of them at once starve each other: a timeout fires, or a file a
// child still holds stops the cleanup. A new file of that kind adds itself
// here; every other file runs in the main lane, at the runner's default
// concurrency. test/test-lanes.test.js checks that each name is a test file.
export const PROCESS_LANE = Object.freeze([
  "agent-runtime-windows.test.js",
  "agent-runtime.test.js",
  "alongside.test.js",
  "data-folder-move.test.js",
  "deployment.test.js",
  "elevated-node-options.test.js",
  "elevated-temp.test.js",
  "elevation.test.js",
  "eval-harness.test.js",
  "file-tools.test.js",
  "health.test.js",
  "install-shortcut.test.js",
  "installer-update.test.js",
  "key-store.test.js",
  "launch.test.js",
  "launcher-modes.test.js",
  "linked-kill-recovery.test.js",
  "notify.test.js",
  "powershell-json.test.js",
  "powershell-reply.test.js",
  "powershell-run.test.js",
  "ps-session.test.js",
  "real-kill-recovery.test.js",
  "remote-hosts.test.js",
  "running-folder.test.js",
  "scheduler-kill-recovery.test.js",
  "script-check.test.js",
  "shell-platform.test.js",
  "shell-session.test.js",
  "shell.test.js",
  "site.test.js",
  "steering-kill-recovery.test.js",
  "uninstall.test.js",
  "update-elevate.test.js",
  "windows-events-tool.test.js",
  "windows-system.test.js",
]);

export const PROCESS_LANE_CONCURRENCY = 2;

// The files that start PowerShell, run again on Windows with PowerShell 7
// hidden, so Orion falls back to Windows PowerShell 5.1 (CI's
// "powershell" lane: npm test -- --lane powershell). Not part of a plain npm
// test. A pull request runs it only when it touches what these test
// (scripts/ci-changes.js); the nightly runs the whole suite both ways.
export const POWERSHELL_LANE = Object.freeze([
  "agent-runtime-windows.test.js", "deployment.test.js", "elevated-node-options.test.js",
  "key-store.test.js", "windows-events-tool.test.js", "file-tools.test.js",
  "shell-platform.test.js", "shell-session.test.js", "ps-session.test.js", "powershell-run.test.js",
  "powershell-reply.test.js", "script-check.test.js", "elevation.test.js", "health.test.js",
  "remote-hosts.test.js", "windows-system.test.js", "elevated-temp.test.js",
  "launch.test.js", "uninstall.test.js", "update-elevate.test.js", "install-shortcut.test.js",
  "installer-update.test.js", "site.test.js", "launcher-modes.test.js", "notify.test.js",
]);
