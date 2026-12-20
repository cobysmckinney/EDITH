// Full paths of the programs that ship with Windows, for starting them.
//
// A program started by its bare name ("powershell.exe") is searched for, and
// on Windows the search begins in the current folder: a file of that name
// planted in the folder Orion was started in would run instead. These paths
// never come from PATH or the working folder. System32 is taken from the
// operating system, never from %SystemRoot% or %windir% (#940): an elevated
// step must not run a tar.exe or icacls.exe from a folder an environment
// variable names. Program Files and ProgramData are taken from the
// registry Windows keeps them in, never from %ProgramFiles% or %ProgramData%
// (#945): see machineFolders. PowerShell 7 for code that may run elevated
// comes from that Program Files (elevatedPowerShellHost); otherwise from
// %ProgramFiles%, which only changes what this user's own processes start.
import { execFile, spawnSync } from "node:child_process";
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

// --- Program Files and ProgramData (#945) ------------------------------------

// Where Windows records them, in the 64-bit view of HKLM, which only
// administrators can change: Program Files as ProgramFilesDir, and
// ProgramData as the ProfileList's ProgramData (%SystemDrive%\ProgramData).
const PROGRAM_FILES_KEY = "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion";
const PROFILE_LIST_KEY = "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList";
const SAFE_FOLDER = /^[A-Za-z]:\\[^"%*?<>|\u0000-\u001f]*[^\\"%*?<>|\u0000-\u001f]$/;

// The folder a value names: %SystemDrive% stands for the drive Windows is on
// (windowsFolder's), and any other variable makes it unreadable. null when
// it is not a plain drive-letter folder.
function registryFolder(value, windows) {
  const drive = /^[A-Za-z]:/.exec(windows)?.[0];
  const folder = String(value ?? "").trim().replace(/^%SystemDrive%/i, drive ?? "%SystemDrive%").replace(/\\+$/, "");
  return SAFE_FOLDER.test(folder) && !folder.split("\\").includes("..") ? folder : null;
}

// How System32's reg.exe is asked for one value, in HKLM's 64-bit view.
function regQuery(key, name, windows) {
  return [win32.join(windows, "System32", "reg.exe"), ["query", key, "/v", name, "/reg:64"],
    { encoding: "utf8", windowsHide: true, timeout: 15_000 }];
}

// The value as reg.exe prints it (the names and types are the same in every
// language), or null.
function regValue(stdout, name) {
  const line = String(stdout ?? "").split(/\r?\n/).find((entry) => entry.trim().toLowerCase().startsWith(`${name.toLowerCase()} `));
  return /^\s*\S+\s+REG_(?:EXPAND_)?SZ\s+(.+)$/.exec(line ?? "")?.[1] ?? null;
}

// One value from the registry, or null.
function queryValue(key, name, { run, windows }) {
  try {
    const result = run(...regQuery(key, name, windows));
    if (result.error || result.status !== 0) return null;
    return regValue(result.stdout, name);
  } catch { return null; }
}

// queryValue without blocking: resolves the value, or null; rejects when
// reg.exe could not run or failed (a non-zero exit included).
function queryValueAsync(key, name, { runAsync, windows }) {
  return new Promise((resolve, reject) => {
    runAsync(...regQuery(key, name, windows), (error, stdout) => error ? reject(error) : resolve(regValue(stdout, name)));
  });
}

// { programFiles, programData } as the registry records them; each null
// when it cannot be read. run: spawnSync (tests); windows: the Windows folder.
export function readMachineFolders({ run = spawnSync, platform = process.platform, windows = windowsFolder() } = {}) {
  if (platform !== "win32") return { programFiles: null, programData: null };
  return {
    programFiles: registryFolder(queryValue(PROGRAM_FILES_KEY, "ProgramFilesDir", { run, windows }), windows),
    programData: registryFolder(queryValue(PROFILE_LIST_KEY, "ProgramData", { run, windows }), windows),
  };
}

// Where Windows puts them on the drive it is on, for when the registry
// cannot be read, and for code that must not start a program to find out
// (the launcher's "Program Files first"). Moving them elsewhere is not
// supported by Windows, so on every normal machine this is the same folder.
export function standardMachineFolders(windows = windowsFolder()) {
  const drive = /^[A-Za-z]:/.exec(windows)?.[0] ?? "C:";
  return { programFiles: `${drive}\\Program Files`, programData: `${drive}\\ProgramData` };
}

let machineFoldersCache;

// The stand-ins a caller passed (tests), else machineFolders(). An
// environment is never one: Windows' process.env answers programFiles with
// %ProgramFiles%, whatever the case of the name.
export function knownMachineFolders(folders = null) {
  if (!folders || folders === process.env || typeof folders.programFiles !== "string" || typeof folders.programData !== "string") return machineFolders();
  return folders;
}

// { programFiles, programData } from Windows, read once per process (it
// starts reg.exe twice). Code that runs as an administrator or SYSTEM finds
// Program Files\Wingman and ProgramData\Wingman with this, never with an
// environment variable a user could set (#945). Where the registry cannot
// say, the standard folders on Windows' own drive.
export function machineFolders() {
  if (!machineFoldersCache) {
    const read = readMachineFolders(), standard = standardMachineFolders();
    machineFoldersCache = Object.freeze({ programFiles: read.programFiles ?? standard.programFiles, programData: read.programData ?? standard.programData });
  }
  return machineFoldersCache;
}

// readMachineFolders without blocking, both reg.exe reads at once: the
// folders when Windows names both plainly, else null (machineFolders then
// reads them itself, as it always has). runAsync: execFile (tests).
export async function readMachineFoldersAsync({ runAsync = execFile, platform = process.platform, windows = windowsFolder() } = {}) {
  if (platform !== "win32") return null;
  try {
    const [programFiles, programData] = (await Promise.all([
      queryValueAsync(PROGRAM_FILES_KEY, "ProgramFilesDir", { runAsync, windows }),
      queryValueAsync(PROFILE_LIST_KEY, "ProgramData", { runAsync, windows }),
    ])).map((value) => registryFolder(value, windows));
    return programFiles && programData ? { programFiles, programData } : null;
  } catch {
    return null;
  }
}

let machineFoldersWarmup;

// Starts reading machineFolders() in the background, once per process, so
// its first caller (the desktop's machine policy) need not wait on reg.exe.
// Only a complete answer fills the cache, and only while it is empty;
// otherwise machineFolders() reads the folders itself. Resolves true when
// it filled the cache; never rejects. options: readMachineFoldersAsync's.
export function warmMachineFolders(options = {}) {
  machineFoldersWarmup ??= (async () => {
    if ((options.platform ?? process.platform) !== "win32" || machineFoldersCache) return false;
    const read = await readMachineFoldersAsync(options);
    if (!read || machineFoldersCache) return false;
    machineFoldersCache = Object.freeze(read);
    return true;
  })().catch(() => false);
  return machineFoldersWarmup;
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
// programFiles: the folder to use instead of %ProgramFiles% (elevatedPowerShellHost).
export function powerShell7(env = process.env, { programFiles = null } = {}) {
  const folder = programFiles || env.ProgramW6432 || env.ProgramFiles || "C:\\Program Files";
  return win32.join(folder, "PowerShell", "7", "pwsh.exe");
}

const HOSTS = {
  core: { edition: "core", image: "pwsh.exe", label: "PowerShell 7 (pwsh.exe)" },
  desktop: { edition: "desktop", image: "powershell.exe", label: "Windows PowerShell 5.1 (powershell.exe)" },
};

// The PowerShell Orion starts: PowerShell 7 when it is installed, which is
// every machine Orion supports going forward; Windows PowerShell 5.1 only
// on a machine without PowerShell 7. Every caller goes through this, so one
// process never mixes the two.
//   { path, edition: "core" | "desktop", image, label, installed }
export function powerShellHost(env = process.env, exists = existsSync, { programFiles = null } = {}) {
  const pwsh = powerShell7(env, { programFiles });
  if (exists(pwsh)) return { ...HOSTS.core, path: pwsh, installed: true };
  const desktop = windowsPowerShell();
  return { ...HOSTS.desktop, path: desktop, installed: exists(desktop) };
}

// powerShellHost for code that may run as an administrator or SYSTEM (the
// elevated update and what it runs, the update task, uninstalling): its
// PowerShell 7 is under the Program Files Windows names (machineFolders),
// whatever the environment says (#945). folders: stand-ins (tests).
export function elevatedPowerShellHost(exists = existsSync, folders = null) {
  return powerShellHost({}, exists, { programFiles: knownMachineFolders(folders).programFiles });
}

// The full path of powerShellHost's PowerShell.
export function powerShellPath(env = process.env, exists = existsSync) {
  return powerShellHost(env, exists).path;
}

// PowerShell 7 (pwsh) puts its own module folders on PSModulePath, and
// processes started from it inherit them. Windows PowerShell 5.1 then loads
// PowerShell 7's copies of built-in modules: Microsoft.PowerShell.Security
// fails to load and Get-FileHash disappears. pwsh drops these folders when it
// starts powershell.exe itself; Orion's children need the same. pwsh adds
// them back when it starts, so a pwsh run from Orion is unaffected. The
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
