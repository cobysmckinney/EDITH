// Stops a process and everything it started. Windows has no process groups,
// so taskkill /T walks the tree; it must run before the parent is killed, or
// the children are orphaned before taskkill finds them. Elsewhere a child
// spawned with `detached: true` leads its own group, which is killed whole.
// Resolves true when the tree kill reported success; callers that need the
// parent gone either way fall back to killing it themselves.
import { spawn } from "node:child_process";
import { windowsSystemTool } from "./windows-system.js";

export function killProcessTree(pid, { spawnProcess = spawn, platform = process.platform } = {}) {
  if (!Number.isSafeInteger(pid) || pid < 1) return Promise.resolve(false);
  if (platform !== "win32") {
    try { process.kill(-pid, "SIGKILL"); return Promise.resolve(true); }
    catch {
      try { process.kill(pid, "SIGKILL"); } catch {}
      return Promise.resolve(false);
    }
  }
  return new Promise((resolve) => {
    try {
      const killer = spawnProcess(windowsSystemTool("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.on("error", () => resolve(false));
      killer.on("close", (code) => resolve(code === 0));
    } catch { resolve(false); }
  });
}

// Kills a spawned child's tree, then the child itself if the tree kill
// failed, so a stuck parent never outlives a cancel or timeout.
export function stopChildTree(child, options) {
  if (child?.pid === undefined) return Promise.resolve(false);
  return killProcessTree(child.pid, options).then((killed) => {
    if (!killed) { try { child.kill("SIGKILL"); } catch {} }
    return killed;
  });
}
