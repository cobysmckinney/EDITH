// Full paths of the programs that ship with Windows, for starting them.
//
// A program started by its bare name ("powershell.exe") is searched for, and
// on Windows the search begins in the current folder: a file of that name
// planted in the folder Wingman was started in would run instead. These paths
// come from %SystemRoot% and %ProgramFiles%, never from PATH or the working
// folder (as src/update/curl.js does for curl.exe).
import { existsSync } from "node:fs";
import { win32 } from "node:path";

// A file in System32, for example "rundll32.exe" or "tar.exe".
export function windowsSystemTool(name, env = process.env) {
  return win32.join(env.SystemRoot || env.windir || "C:\\Windows", "System32", name);
}

// Windows PowerShell 5.1. Deprecated (KB5137172) and blocked by policy on
// some machines: start it only through powerShellHost, which prefers
// PowerShell 7.
export function windowsPowerShell(env = process.env) {
  return windowsSystemTool(win32.join("WindowsPowerShell", "v1.0", "powershell.exe"), env);
}

// PowerShell 7 where its installer (MSI, winget) puts it. Program Files can
// only be changed by an administrator, so this copy is safe to elevate. A
// pwsh found on PATH, a Store alias in %LOCALAPPDATA%\Microsoft\WindowsApps
// or a dotnet tool is in a folder the user can change, and is never used.
export function powerShell7(env = process.env) {
  const programFiles = env.ProgramW6432 || env.ProgramFiles || "C:\\Program Files";
  return win32.join(programFiles, "PowerShell", "7", "pwsh.exe");
}

const HOSTS = {
  core: { edition: "core", image: "pwsh.exe", label: "PowerShell 7 (pwsh.exe)" },
  desktop: { edition: "desktop", image: "powershell.exe", label: "Windows PowerShell 5.1 (powershell.exe)" },
};

// The PowerShell Wingman starts: PowerShell 7 when it is installed, which is
// every machine Wingman supports going forward; Windows PowerShell 5.1 only
// on a machine without PowerShell 7. Every caller goes through this, so one
// process never mixes the two.
//   { path, edition: "core" | "desktop", image, label, installed }
export function powerShellHost(env = process.env, exists = existsSync) {
  const pwsh = powerShell7(env);
  if (exists(pwsh)) return { ...HOSTS.core, path: pwsh, installed: true };
  const desktop = windowsPowerShell(env);
  return { ...HOSTS.desktop, path: desktop, installed: exists(desktop) };
}

// The full path of powerShellHost's PowerShell.
export function powerShellPath(env = process.env, exists = existsSync) {
  return powerShellHost(env, exists).path;
}
