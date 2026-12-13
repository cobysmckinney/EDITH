// Full paths of the programs that ship with Windows, for starting them.
//
// A program started by its bare name ("powershell.exe") is searched for, and
// on Windows the search begins in the current folder: a file of that name
// planted in the folder Wingman was started in would run instead. These paths
// never come from PATH or the working folder. System32 is taken from the
// operating system, never from %SystemRoot% or %windir% (#940): an elevated
// step must not run a tar.exe or icacls.exe from a folder an environment
// variable names. PowerShell 7 comes from %ProgramFiles%.
import { existsSync, realpathSync } from "node:fs";
import { win32 } from "node:path";

// \\?\GLOBALROOT\SystemRoot is the kernel's own \SystemRoot link, which
// Windows sets at boot to the folder it started from (what
// GetWindowsDirectory reports). Resolving it asks the file system for the
// folder's real path, so no environment variable takes part.
const KERNEL_SYSTEM_ROOT = "\\\\?\\GLOBALROOT\\SystemRoot";
const DEFAULT_WINDOWS_FOLDER = "C:\\Windows";
const DRIVE_PATH = /^[A-Za-z]:\\[^\\/:*?"<>|]/;

// The Windows folder as the operating system reports it, or null when it
// cannot be read. resolve: the real-path lookup (tests).
export function readWindowsFolder({ resolve = realpathSync.native, platform = process.platform } = {}) {
  if (platform !== "win32") return null;
  try {
    const folder = String(resolve(KERNEL_SYSTEM_ROOT)).replace(/\\+$/, "");
    return DRIVE_PATH.test(folder) ? folder : null;
  } catch {
    return null;
  }
}

let windowsFolderCache;

// The Windows folder, read once per process. Where the operating system
// cannot say, C:\Windows, never an environment variable.
export function windowsFolder() {
  windowsFolderCache ??= readWindowsFolder() ?? DEFAULT_WINDOWS_FOLDER;
  return windowsFolderCache;
}

// A file in System32, for example "rundll32.exe" or "tar.exe".
export function windowsSystemTool(name) {
  return win32.join(windowsFolder(), "System32", name);
}

// Windows PowerShell 5.1. Deprecated (KB5137172) and blocked by policy on
// some machines: start it only through powerShellHost, which prefers
// PowerShell 7.
export function windowsPowerShell() {
  return windowsSystemTool(win32.join("WindowsPowerShell", "v1.0", "powershell.exe"));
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
  const desktop = windowsPowerShell();
  return { ...HOSTS.desktop, path: desktop, installed: exists(desktop) };
}

// The full path of powerShellHost's PowerShell.
export function powerShellPath(env = process.env, exists = existsSync) {
  return powerShellHost(env, exists).path;
}

// PowerShell 7 (pwsh) puts its own module folders on PSModulePath, and
// processes started from it inherit them. Windows PowerShell 5.1 then loads
// PowerShell 7's copies of built-in modules: Microsoft.PowerShell.Security
// fails to load and Get-FileHash disappears. pwsh drops these folders when it
// starts powershell.exe itself; Wingman's children need the same. pwsh adds
// them back when it starts, so a pwsh run from Wingman is unaffected. The
// folders: Program Files' PowerShell 7, the Microsoft Store's (a package
// folder under WindowsApps) and the user's Documents\PowerShell\Modules.
// Windows PowerShell 5.1's own folders are named WindowsPowerShell and stay.
const POWERSHELL_7_MODULE_PATHS = [
  /\\powershell\\\d+(\.\d+)*(-preview)?\\modules\\?$/i,
  /^[a-z]:\\program files( \(x86\))?\\powershell\\modules\\?$/i,
  /\\windowsapps\\microsoft\.powershell(preview)?_[^\\]+\\modules\\?$/i,
  /\\documents\\powershell\\modules\\?$/i,
];

export function withoutPowerShell7ModulePaths(modulePath) {
  if (typeof modulePath !== "string" || !modulePath) return modulePath;
  return modulePath.split(";")
    .filter((entry) => !POWERSHELL_7_MODULE_PATHS.some((pattern) => pattern.test(entry.trim())))
    .join(";");
}

// The environment for a child of host: env itself for PowerShell 7, and for
// Windows PowerShell 5.1 a copy without PowerShell 7's module folders. The
// name is matched as Windows does, without regard to case.
export function powerShellChildEnv(host, env = process.env) {
  if (host?.edition !== "desktop") return env;
  const copy = { ...env };
  for (const name of Object.keys(copy)) {
    if (name.toLowerCase() === "psmodulepath") copy[name] = withoutPowerShell7ModulePaths(copy[name]);
  }
  return copy;
}

// Put first in a script whose output Node.js reads as UTF-8: PowerShell
// otherwise writes it in the console's code page, which garbles other
// characters in paths. Constrained Language Mode may refuse the assignment;
// the output then stays as it was.
export const POWERSHELL_UTF8_OUTPUT = "try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }";
