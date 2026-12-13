// npm run install:windows [-- -PerUser ...]: runs scripts/install-wingman.ps1 in
// PowerShell 7 when it is installed, else Windows PowerShell 5.1, by full path
// (src/windows-system.js), never by bare name: some organizations block 5.1,
// and Windows looks for a bare name in the current folder first.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { powerShell7, powerShellChildEnv, powerShellHost } from "../src/windows-system.js";

if (process.platform !== "win32") {
  console.error("install:windows is for Windows. Elsewhere: npm run install:shortcut");
  process.exit(1);
}
const host = powerShellHost();
if (!host.installed) {
  console.error(`Neither ${powerShell7()} nor ${host.path} is there. Install PowerShell 7 (winget install Microsoft.PowerShell) and run this again.`);
  process.exit(1);
}
const script = fileURLToPath(new URL("install-wingman.ps1", import.meta.url));
const result = spawnSync(host.path, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...process.argv.slice(2)],
  { stdio: "inherit", env: powerShellChildEnv(host) });
if (result.error) {
  console.error(`Could not start ${host.path}: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
