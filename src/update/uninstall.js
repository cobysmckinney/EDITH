// node src/main.js uninstall [--data] [--yes]: removes what the installers
// created for an installed copy (release.json, no .git): the shortcuts and
// applications-menu entry, the `edith` command, the per-user desktop runtime
// and the install folder. ~/.edith is kept unless --data is given. Node.js
// is never touched, and a git checkout is never removed. On Windows it runs
// on the desktop runtime it removes (#565), often through the orion command:
// Windows cannot delete a running program, and cmd.exe still reads the
// command's file, so those go once this exits.
//
// A copy installed for every user (under Program Files) also loses the
// detection value deployment tools check (src/update/detection.js). Run as
// an administrator already (from a deployment tool, as SYSTEM), the parts
// under Program Files are removed without asking Windows for one.
//
// Run as an administrator or SYSTEM, it never walks a folder of this
// account's own (its data folder, its desktop runtime), which its other
// processes can change while the walk goes through it (#974): those are
// kept, and said so, for the user to delete. A copy installed in the
// user's own profile is not removed as an administrator at all.
//
// It lists what it found, with sizes, and asks once. It refuses while an
// Orion process runs (the desktop app, chats finishing in the background,
// the terminal, the scheduler), since Windows cannot delete files in use and
// a running Orion would lose its work.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { installRoot, isInstalledCopy, versionsDir } from "./versions.js";
import { removeTreeSync } from "../core/remove-tree.js";
import { DATA_DIR_LABEL, dataDir, dataDirCandidates, chosenDataVariable } from "../data-dir.js";
import { processAlive } from "../process-owner.js";
import { entryKind, removeLink } from "../data-folder-move.js";
import { elevatedPowerShellHost, knownMachineFolders, POWERSHELL_UTF8_OUTPUT, powerShellChildEnv, windowsSystemTool } from "../windows-system.js";
import { ENTRY_NAME, MACHINE_RUN_KEY, removeUserSignInEntry } from "../desktop/autostart.js";
import { commandRunsInstall, terminalCommandPaths, WINDOWS_LAUNCHERS } from "../desktop/app-identity.js";
import { readEnv } from "../env-names.js";
import { terminalInput, releaseTerminalInput } from "../console-input.js";
import { powerShellLiteral, runElevated } from "./elevate.js";
import { UPDATE_TASK_NAME } from "./system-task.js";
import { DETECTION_KEY_POWERSHELL, detectionRemovalLine } from "./detection.js";
import { ADMIN_TEMP_PREFIX, withAdminTemp } from "./admin-temp.js";
import { removeTreeNoFollowLines } from "./remove-tree-powershell.js";

export const UNINSTALL_USAGE = [
  "Usage: node src/main.js uninstall [--data] [--yes]   (or: orion uninstall)",
  "",
  "Removes this copy of Orion, its shortcuts, sign-in entry, terminal commands and desktop runtime.",
  `  --data   also delete your Orion data folder (${DATA_DIR_LABEL}: bots, history, memory, skills, settings)`,
  "  --yes    do not ask (for scripts)",
  "Node.js, where installed, stays. A git checkout is never removed.",
].join("\n");

const MAX_SIZE_ENTRIES = 400_000;

// Bytes under a path, without following links (a release's node_modules is a
// link to a shared set, counted once). Bounded: a huge tree reports a floor.
export function pathSize(path) {
  let total = 0, seen = 0;
  const pending = [path];
  while (pending.length && seen < MAX_SIZE_ENTRIES) {
    const current = pending.pop();
    let stats;
    try { stats = lstatSync(current); } catch { continue; }
    seen++;
    if (stats.isDirectory()) {
      try { for (const name of readdirSync(current)) pending.push(join(current, name)); } catch { /* unreadable */ }
    } else total += stats.size;
  }
  return total;
}

export function sizeLabel(bytes) {
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(1)} GB`;
  if (bytes >= 1_048_576) return `${Math.round(bytes / 1_048_576)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

const sameText = (platform) => (platform === "win32" ? (text) => text.toLowerCase().replaceAll("/", "\\") : (text) => text);

// Whether a launcher's text runs this copy: it names <root>/src/main.js. The
// shell quotes the path, so escapes are removed.
export function runsThisCopy(text, root, platform = process.platform) {
  const normal = sameText(platform);
  const main = normal(join(root, "src", "main.js"));
  const plain = platform === "win32" ? String(text) : String(text).replace(/\\(.)/g, "$1");
  return normal(plain).includes(main);
}

// Runs script in PowerShell (7 when installed, src/windows-system.js), its
// output in UTF-8 so paths with other characters arrive intact. Uninstalling
// may run as an administrator or SYSTEM, so PowerShell 7 is looked for
// under the Program Files Windows names (#945).
function runPowerShell(script, env, options = {}) {
  const host = elevatedPowerShellHost();
  return spawnSync(host.path, ["-NoProfile", "-NonInteractive", "-Command", `${POWERSHELL_UTF8_OUTPUT}; ${script}`],
    { encoding: "utf8", windowsHide: true, ...options, env: powerShellChildEnv(host, options.env ?? process.env) });
}

// Folders the installers put shortcuts in: [{ folder, admin }]. admin marks
// the all-users folders (install-orion.ps1, unless -PerUser).
function windowsShortcutFolders(env) {
  const script = "[Environment]::GetFolderPath('Desktop'); [Environment]::GetFolderPath('Programs'); " +
    "[Environment]::GetFolderPath('CommonDesktopDirectory'); [Environment]::GetFolderPath('CommonPrograms')";
  const run = runPowerShell(script, env, { timeout: 20_000 });
  const lines = String(run.stdout ?? "").split(/\r?\n/).map((line) => line.trim());
  const folders = lines.length >= 4 && lines[0] ? lines.slice(0, 4) : [
    join(env.USERPROFILE ?? homedir(), "Desktop"), join(env.APPDATA ?? "", "Microsoft", "Windows", "Start Menu", "Programs"),
    join(env.PUBLIC ?? "C:\\Users\\Public", "Desktop"), join(knownMachineFolders().programData, "Microsoft", "Windows", "Start Menu", "Programs")];
  return folders.map((folder, index) => ({ folder, admin: index >= 2 })).filter(({ folder }) => folder);
}

export function shortcutFolders({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  const chosen = readEnv(env, "SHORTCUT_DIRS");
  if (chosen) return chosen.split(";").filter(Boolean).map((folder) => ({ folder, admin: false }));
  if (platform === "win32") return windowsShortcutFolders(env);
  if (platform === "linux") return [{ folder: join(env.XDG_DATA_HOME || join(home, ".local", "share"), "applications"), admin: false }];
  return [];
}

// What a .lnk runs, read through Windows' own shortcut object.
function lnkArguments(paths, env) {
  if (!paths.length) return new Map();
  const script = "$shell = New-Object -ComObject WScript.Shell; foreach ($path in $env:ORION_LNKS.Split('|')) { " +
    "$link = $shell.CreateShortcut($path); Write-Output ($path + '|' + $link.TargetPath + ' ' + $link.Arguments) }";
  const run = runPowerShell(script, env, { timeout: 20_000, env: { ...env, ORION_LNKS: paths.join("|") } });
  const found = new Map();
  for (const line of String(run.stdout ?? "").split(/\r?\n/)) {
    const at = line.indexOf("|");
    if (at > 0) found.set(line.slice(0, at), line.slice(at + 1));
  }
  return found;
}

// Shortcuts and menu entries that run this copy: [{ path, admin }].
export function findShortcuts(root, { folders, env = process.env, platform = process.platform, readLnk = lnkArguments } = {}) {
  const names = platform === "win32" ? WINDOWS_LAUNCHERS : ["edith.desktop"];
  const candidates = folders.flatMap(({ folder, admin }) => names.map((name) => ({ path: join(folder, name), admin }))).filter(({ path }) => existsSync(path));
  const links = readLnk(candidates.filter(({ path }) => path.toLowerCase().endsWith(".lnk")).map(({ path }) => path), env);
  return candidates.filter(({ path }) => {
    let text = "";
    try { text = path.toLowerCase().endsWith(".lnk") ? links.get(path) ?? "" : readFileSync(path, "utf8"); } catch { return false; }
    return runsThisCopy(text, root, platform);
  });
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
}

function jsonRecords(directory) {
  try { return readdirSync(directory).filter((name) => /^\d+\.json$/.test(name)).map((name) => readJson(join(directory, name))).filter(Boolean); }
  catch { return []; }
}

// Processes that Orion's own records say are running: [{ pid, what }].
export function recordedEdithProcesses({ root, home, env = process.env, selfPids, alive = processAlive }) {
  const edith = dataDir({ home, env });
  const found = [];
  const add = (pid, startedAt, what) => {
    if (Number.isSafeInteger(pid) && !selfPids.has(pid) && alive(pid, startedAt) && !found.some((entry) => entry.pid === pid)) found.push({ pid, what });
  };
  for (const record of jsonRecords(join(versionsDir(root), "running"))) add(record.pid, undefined, "an Orion window or command");
  for (const record of jsonRecords(join(edith, "background"))) add(record.pid, record.startedAt, "chats finishing in the background");
  const lock = readJson(join(edith, "scheduler.lock"));
  if (lock) add(lock.pid, Number.isFinite(lock.process_started) ? lock.process_started : Date.parse(lock.started), "the scheduler");
  return found;
}

// Every running process: [{ pid, command }] (command line and executable).
// Read here only to find Orion's own processes; nothing is kept or logged.
export function listProcesses(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const script = "Get-CimInstance Win32_Process | ForEach-Object { Write-Output ([string]$_.ProcessId + '|' + $_.ExecutablePath + ' ' + $_.CommandLine) }";
    const run = runPowerShell(script, env, { timeout: 30_000, maxBuffer: 64 << 20 });
    if (run.status !== 0) return null;
    return String(run.stdout).split(/\r?\n/).map((line) => line.split("|")).filter(([pid]) => /^\d+$/.test(pid))
      .map(([pid, ...rest]) => ({ pid: Number(pid), command: rest.join("|") }));
  }
  const run = spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8", timeout: 30_000, maxBuffer: 64 << 20 });
  if (run.status !== 0) return null;
  return String(run.stdout).split("\n").map((line) => /^\s*(\d+)\s+(.*)$/.exec(line)).filter(Boolean).map(([, pid, command]) => ({ pid: Number(pid), command }));
}

// Processes started from this copy or its desktop runtime: [{ pid, what }].
export function scannedEdithProcesses(processes, { root, runtimeDirectory, selfPids, platform = process.platform }) {
  const normal = sameText(platform);
  const markers = [join(root, "src", "main.js"), join(root, "src", "desktop", "main.js"), join(versionsDir(root), "")]
    .map(normal);
  const runtime = runtimeDirectory ? normal(join(runtimeDirectory, "")) : null;
  return (processes ?? []).filter(({ pid, command }) => !selfPids.has(pid) &&
    (markers.some((marker) => normal(command).includes(marker)) || (runtime && normal(command).includes(runtime))))
    .map(({ pid }) => ({ pid, what: "an Orion process" }));
}

// Whether this account may change folder: writes a probe file and removes it.
// A copy an administrator installed for every user (under Program
// Files) cannot be removed from an ordinary prompt; access checks alone do
// not say so on Windows, where they only read the read-only attribute.
export function canChangeFolder(folder) {
  const probe = join(folder, `.uninstall-check-${process.pid}`);
  try { writeFileSync(probe, "", { flag: "wx" }); }
  catch (error) { return !["EACCES", "EPERM", "EROFS"].includes(error.code); }
  try { unlinkSync(probe); } catch { /* removed with the folder */ }
  return true;
}

// What uninstalling this copy would remove and keep.
// { refusal } when it must not run; otherwise { remove: [...], admin: [...], kept: [...] }.
// Whether path is inside folder, by their real paths where they exist (a
// short 8.3 name and the long one are the same folder).
// A folder whose name only begins with this folder's name is another folder.
function within(path, folder, platform) {
  const normal = sameText(platform);
  const real = (value) => { try { return realpathSync.native(value); } catch { return resolve(value); } };
  const separator = platform === "win32" ? "\\" : "/";
  const inner = normal(real(path)), outer = normal(real(folder));
  return inner === outer || inner.startsWith(outer.endsWith(separator) ? outer : outer + separator);
}

// systemFolders: stand-ins for Program Files and ProgramData (tests); else
// the ones Windows names, never %ProgramFiles% (#945).
const realOrNull = (path) => {
  try { const real = realpathSync.native(path); return process.platform === "win32" ? real.toLowerCase() : real; } catch { return null; }
};

export function planUninstall({ root, home = homedir(), env = process.env, platform = process.platform, withData = false,
  folders = shortcutFolders({ env, platform, home }), readLnk, canChange = canChangeFolder, execPath = process.execPath, systemFolders = null } = {}) {
  if (!isInstalledCopy(root)) {
    return { refusal: `${root} is not an installed copy of Orion (it has no release.json, or it is a git checkout), so nothing was removed. ` +
      "To remove a checkout's shortcuts, run its scripts/install-orion script with --remove (-Remove on Windows)." };
  }
  const remove = [], admin = [], kept = [];
  for (const shortcut of findShortcuts(root, { folders, env, platform, readLnk })) {
    (shortcut.admin ? admin : remove).push({ label: platform === "linux" ? "Menu entry" : "Shortcut", path: shortcut.path, ...(shortcut.admin ? { shortcut: true } : {}) });
  }
  // Remove each alias only when it runs this copy.
  for (const [name, command] of Object.entries(terminalCommandPaths({ env, home, platform }))) {
    let text;
    try { if (command && lstatSync(command).isFile()) text = readFileSync(command, "utf8"); } catch { /* none */ }
    if (text && commandRunsInstall(text, root, platform)) remove.push({ label: `The ${name} command`, path: command, ...(platform === "win32" ? { afterExit: true } : {}) });
  }
  const runtime = runtimeCacheDirectory({ env, platform });
  if (runtime && existsSync(runtime)) {
    remove.push({ label: "Desktop runtime (shared by every Orion on this computer; downloaded again when needed)", path: runtime, bytes: pathSize(runtime), own: true,
      ...(platform === "win32" && within(execPath, runtime, platform) ? { afterExit: true } : {}) });
  }
  // Program Files\Wingman\electron: an administrator put it there (the website's install.ps1 asks
  // for one, as does install-orion.ps1), and the launcher looks for it.
  const programFiles = platform === "win32" ? knownMachineFolders(systemFolders).programFiles : null;
  const machineFolder = programFiles ? join(programFiles, "Wingman") : null;
  const machine = machineFolder ? join(machineFolder, "electron") : null;
  if (machine && existsSync(machine)) admin.push({ label: "Desktop runtime under Program Files (shared by every user of this computer)", path: machine, bytes: pathSize(machine), machineRuntime: true });
  const data = dataDir({ home, env });
  // A folder chosen with ORION_HOME can be any folder at all, so it is
  // never deleted for the user, not even with --data.
  const chosen = chosenDataVariable(env);
  if (chosen && existsSync(data)) kept.push(`Your data in ${data} (${chosen}: messages, memory, skills, bots, settings). Delete it yourself if you no longer need it.`);
  else if (withData && existsSync(data)) {
    // After the move to ~/.orion (#765), ~/.edith is a junction or symlink
    // to it (after a revert, ~/.orion to ~/.edith): each link to the data
    // goes first, removed itself and never followed, then the folder. A link
    // to anywhere else is not Orion's and stays.
    const real = realOrNull(data);
    for (const name of dataDirCandidates({ current: data, home, env: {} })) {
      if (resolve(name) === resolve(data) || entryKind(name) !== "link" || !real || realOrNull(name) !== real) continue;
      remove.push({ label: "A link to your data under its other name", path: name, link: true });
    }
    remove.push({ label: "Your Orion data (bots, history, memory, skills, settings, keys, window preferences)", path: data, bytes: pathSize(data), own: true, data: true });
  }
  else if (existsSync(data)) kept.push(`Your data in ${data} (chats, memory, skills, bots, settings). Delete it too with: uninstall --data`);
  const underProgramFiles = Boolean(machineFolder) && [programFiles, machineFolder].some((folder) => sameText(platform)(resolve(root, "..")) === sameText(platform)(resolve(folder)));
  if (canChange(root)) remove.push({ label: "Install folder", path: root, bytes: pathSize(root), last: true });
  else admin.push({ label: "Install folder (installed by an administrator; shared by every user of this computer)", path: root, bytes: pathSize(root), installFolder: true, underProgramFiles });
  // The update task, its inbox and the running-copy records
  // (src/update/system-task.js, update-inbox.js, running-folder.js) belong
  // to a copy under Program Files\Wingman.
  if (machineFolder && sameText(platform)(resolve(root, "..")) === sameText(platform)(resolve(machineFolder))) {
    admin.push({ label: "scheduled update task (installs updates for every user of this computer)", path: UPDATE_TASK_NAME, updateTask: true });
    // ProgramData\Wingman (inboxFolders in system-task.js), joined as
    // machineFolder is so a stand-in is found on any system.
    const parent = join(knownMachineFolders(systemFolders).programData, "Wingman");
    if (existsSync(parent)) admin.push({ label: "Update inbox (files the update task had not used yet) and running-copy records", path: parent, bytes: pathSize(parent), updateInbox: true });
  }
  // Removed by the administrator's step once the install folder is gone.
  if (underProgramFiles) admin.push({ label: "Detection value for deployment tools", path: DETECTION_KEY_POWERSHELL, detection: true, root });
  if (platform !== "win32") kept.push("Node.js stays installed.");
  // Orion's own Electron profile is in the data folder (src/desktop/profile.js)
  // and goes with it. Releases before 27.1 used Electron's shared one.
  const sharedProfile = sharedElectronProfile({ env, platform, home });
  if (sharedProfile && existsSync(sharedProfile)) {
    kept.push(`${sharedProfile}: the desktop runtime's shared profile, which Orion used before 27.1 and other Electron apps run from source may use. Delete it yourself if nothing else uses it.`);
  }
  return { remove, admin, kept };
}

// The profile Electron gives an app it does not know the name of: Orion's
// before 27.1, and any other Electron app's run from source.
export function sharedElectronProfile({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  if (platform === "win32") return env.APPDATA?.trim() ? join(env.APPDATA.trim(), "Electron") : null;
  if (platform === "darwin") return join(home, "Library", "Application Support", "Electron");
  const config = env.XDG_CONFIG_HOME?.trim();
  return join(config && config.startsWith("/") ? config : join(home, ".config"), "Electron");
}

// The per-user unpacked runtime (src/desktop/launch.js), outside the install
// folder only on Windows.
export function runtimeCacheDirectory({ env = process.env, platform = process.platform } = {}) {
  return platform === "win32" && env.LOCALAPPDATA?.trim() ? join(env.LOCALAPPDATA.trim(), "edith-electron") : null;
}

// What an uninstall may remove as an administrator (Windows asks first):
// Program Files\Wingman\electron, an Orion install folder in Program
// Files\Wingman (app, where the website installs it) or directly under
// Program Files, and the all-users shortcuts. Anything else an administrator
// put somewhere is left to them.
export const elevatedRemovable = (item) => Boolean(item.machineRuntime || item.shortcut || item.underProgramFiles || item.updateTask || item.updateInbox || item.detection);

// The elevated lines that remove the update task, its inbox and the
// running-copy records. The task goes first, so it cannot start while its
// files go. The inbox and running folders (in ProgramData, where users may
// make folders) are emptied only when each and their parent are folders, not
// links, that Administrators own: Orion made them so
// (src/update/update-inbox.js), and no user can then change them. Only
// files are removed from them (a link there removes only the link), then
// the folders, each only when empty.
function updateTaskRemovalLines({ task, inbox }) {
  const lines = [];
  if (task) {
    // A run going now is stopped first, so it does not write into what is removed.
    lines.push(`& (Join-Path ([Environment]::GetFolderPath('System')) 'schtasks.exe') /end /tn ${powerShellLiteral(UPDATE_TASK_NAME)} 2>$null | Out-Null`,
      `& (Join-Path ([Environment]::GetFolderPath('System')) 'schtasks.exe') /delete /tn ${powerShellLiteral(UPDATE_TASK_NAME)} /f 2>$null | Out-Null`);
  }
  if (inbox) {
    lines.push(
      "function Test-AdministratorsFolder([string]$Path) {",
      "  $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue",
      "  if (-not $item -or -not $item.PSIsContainer -or \"$($item.Attributes)\" -match 'ReparsePoint') { return $false }",
      "  try { return (Get-Acl -LiteralPath $Path).GetOwner([System.Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-32-544' } catch { return $false }",
      "}",
      "$inboxParent = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'Wingman'",
      "if (Test-AdministratorsFolder $inboxParent) {",
      "  foreach ($dropFolder in @((Join-Path $inboxParent 'inbox'), (Join-Path $inboxParent 'running'))) {",
      "    if (-not (Test-AdministratorsFolder $dropFolder)) { continue }",
      "    Get-ChildItem -LiteralPath $dropFolder -Force | Where-Object { -not $_.PSIsContainer } | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }",
      "    if (-not (Get-ChildItem -LiteralPath $dropFolder -Force)) { Remove-Item -LiteralPath $dropFolder -Force -ErrorAction SilentlyContinue }",
      "  }",
      "  if (-not (Get-ChildItem -LiteralPath $inboxParent -Force)) { Remove-Item -LiteralPath $inboxParent -Force -ErrorAction SilentlyContinue }",
      "}");
  }
  return lines;
}

// Elevated cleanup is restricted to the installer's Run value and its exact
// launcher in Program Files. Never remove a renamed or unrelated command.
function machineSignInRemovalLines() {
  return [
    "if ($detectionMain -ieq (Join-Path $installParent 'app\\src\\main.js') -and -not (Test-Path -LiteralPath $detectionMain)) {",
    `  $signInKey = ${powerShellLiteral(MACHINE_RUN_KEY.replace("HKLM", "HKLM:"))}`,
    `  $signInName = ${powerShellLiteral(ENTRY_NAME)}`,
    "  $signInCommand = (Get-ItemProperty -LiteralPath $signInKey -Name $signInName -ErrorAction SilentlyContinue).$signInName",
    "  $signInMain = [regex]::Escape($detectionMain)",
    "  $signInRuntime = [regex]::Escape((Join-Path $installParent 'electron')) + '\\\\[^\\\\\\s\"]+\\\\electron\\.exe'",
    "  if ($installParent -match '\\s') { $signInMain = '\"' + $signInMain + '\"'; $signInRuntime = '\"' + $signInRuntime + '\"' }",
    "  if ($signInCommand -and $signInCommand -imatch ('^' + $signInRuntime + '\\s+' + $signInMain + '\\s+desktop\\s+--hidden$')) {",
    "    Remove-ItemProperty -LiteralPath $signInKey -Name $signInName -Force -ErrorAction SilentlyContinue",
    "  }",
    "}",
  ];
}

// The PowerShell that removes them as an administrator once this process
// (pid) has ended. It checks each path again itself, against the folders
// Windows names, so it removes nothing else whatever it is given. Program
// Files\Wingman itself goes once nothing is left in it but the copy of
// these steps (src/update/elevate.js) and the steps' temporary folders
// (src/update/admin-temp.js). Nothing is removed through a link or junction
// (Remove-TreeNoFollow). updateTask, updateInbox: also remove
// the update task and its inbox (updateTaskRemovalLines). detectionRoot: the
// install folder of a copy for every user; once it is gone (this process may
// remove it, a few seconds after it ends), so is the detection value.
export function adminRemovalScript(paths, pid, { updateTask = false, updateInbox = false, detectionRoot = null } = {}) {
  return [
    "$ErrorActionPreference = 'Continue'",
    ...removeTreeNoFollowLines(),
    ...updateTaskRemovalLines({ task: updateTask, inbox: false }),
    "$programFiles = [Environment]::GetFolderPath('ProgramFiles')",
    "$installParent = Join-Path $programFiles 'Wingman'",
    "$shortcutFolders = @([Environment]::GetFolderPath('CommonDesktopDirectory'), [Environment]::GetFolderPath('CommonPrograms'))",
    "function Test-Removable([string]$Path) {",
    "  $full = [IO.Path]::GetFullPath($Path).TrimEnd('\\')",
    "  $parent = Split-Path -Parent $full",
    "  if ($full -ieq (Join-Path $installParent 'electron')) { return $true }",
    "  if (($parent -ieq $programFiles -or $parent -ieq $installParent) -and (Test-Path -LiteralPath (Join-Path $full 'release.json')) -and (Test-Path -LiteralPath (Join-Path $full 'src\\main.js'))) { return $true }",
    `  return ($shortcutFolders -contains $parent) -and ((Split-Path -Leaf $full) -in @(${WINDOWS_LAUNCHERS.map(powerShellLiteral).join(", ")}))`,
    "}",
    // Windows cannot delete the runtime this uninstall runs on until it has ended.
    `Wait-Process -Id ${Number(pid)} -Timeout 120 -ErrorAction SilentlyContinue`,
    "Start-Sleep -Seconds 2",
    `foreach ($path in @(${paths.map(powerShellLiteral).join(", ")})) { if (Test-Removable $path) { Remove-TreeNoFollow $path } }`,
    ...updateTaskRemovalLines({ task: false, inbox: updateInbox }),
    ...(detectionRoot ? [
      `$detectionMain = Join-Path ${powerShellLiteral(detectionRoot)} 'src\\main.js'`,
      "for ($wait = 0; $wait -lt 30 -and (Test-Path -LiteralPath $detectionMain); $wait++) { Start-Sleep -Seconds 1 }",
      ...machineSignInRemovalLines(),
      `if (-not (Test-Path -LiteralPath $detectionMain)) { ${detectionRemovalLine()} }`,
    ] : []),
    `if ((Test-Path -LiteralPath $installParent) -and -not (Get-ChildItem -LiteralPath $installParent -Force | Where-Object { $_.Name -notlike '.elevated-*' -and $_.Name -notlike '${ADMIN_TEMP_PREFIX}*' })) { Remove-TreeNoFollow $installParent }`,
  ].join("\r\n");
}

export function describePlan(plan, { platform = process.platform, administrator = false } = {}) {
  const lines = ["This removes:"];
  for (const item of plan.remove) lines.push(`  ${item.label}: ${item.path}${item.bytes ? `  (${sizeLabel(item.bytes)})` : ""}`);
  const elevated = platform === "win32" ? plan.admin.filter(elevatedRemovable) : [];
  if (elevated.length) {
    lines.push("", administrator ? "And, as the administrator this runs as (other users of this computer lose them too):"
      : "And, as an administrator (Windows asks first; other users of this computer lose them too):");
    for (const item of elevated) lines.push(`  ${item.label}: ${item.path}${item.bytes ? `  (${sizeLabel(item.bytes)})` : ""}`);
  }
  const manual = plan.admin.filter((item) => !elevated.includes(item));
  if (manual.length) {
    lines.push("", "These need an administrator and are left in place:");
    for (const item of manual) lines.push(`  ${item.label}: ${item.path}${item.bytes ? `  (${sizeLabel(item.bytes)})` : ""}`);
    lines.push("  Remove them from an administrator PowerShell with: Remove-Item -Recurse -Force -LiteralPath '<path>'");
  }
  if (plan.kept.length) lines.push("", "Kept:", ...plan.kept.map((line) => `  ${line}`));
  return lines.join("\n");
}

// Windows refuses to delete a folder a process still has open (a console
// whose current folder is inside it, the runtime this runs on). What is left,
// a folder or a file, goes a few seconds later, once this has exited.
// ping by its full path: cmd.exe would look for a bare name in the current
// folder first.
function removeAfterExit(path) {
  const command = `"${windowsSystemTool("PING.EXE")}" -n 5 127.0.0.1 >nul & del /f /q "${path}" 2>nul & rmdir /s /q "${path}" 2>nul`;
  // Verbatim: Node would otherwise escape the inner quotes as \", which cmd.exe does not read.
  const child = spawn(windowsSystemTool("cmd.exe"), ["/d", "/s", "/c", `"${command}"`],
    { detached: true, stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true });
  child.unref();
}

// --- Run as an administrator or SYSTEM (#974) ---------------------------------

// Whether this process runs elevated or as SYSTEM: its integrity level, which
// whoami lists by SID (S-1-16-<level>, the same in every language), is High
// (12288) or above. When it cannot tell, it says it is, so less is removed.
export function runsElevated({ run = spawnSync, platform = process.platform } = {}) {
  if (platform !== "win32") return false;
  const result = run(windowsSystemTool("whoami.exe"), ["/groups", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
  const levels = [...String(result?.stdout ?? "").matchAll(/"S-1-16-(\d+)"/g)].map((match) => Number(match[1]));
  if (result?.error || result?.status !== 0 || !levels.length) return true;
  return Math.max(...levels) >= 12288;
}

// A folder of its own, not a link or junction (those are removed as links).
function realFolder(path) {
  try {
    const stats = lstatSync(path);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
  } catch { return false; }
  try { readlinkSync(path); return false; } catch { return true; }
}

// The plan of an uninstall that runs as an administrator or SYSTEM: the
// folders of this account's own (its data folder, its desktop runtime,
// anything in its profile) are kept, and said so. They belong to the user,
// whose other processes can change them while an administrator's walk goes
// through them; they are removed in the user's own context. An install
// folder in the profile: { refusal }.
export function keepOwnFolders(plan, { home, platform = process.platform }) {
  const folders = plan.remove.filter((item) => (item.own || within(item.path, home, platform)) && realFolder(item.path));
  // A data folder that stays keeps the links to it (#765), so either name still finds it.
  const own = folders.some((item) => item.data) ? [...folders, ...plan.remove.filter((item) => item.link)] : folders;
  if (own.some((item) => item.last)) {
    return { refusal: `${plan.remove.find((item) => item.last).path} is in your own folders, so it is not removed as an administrator: run the uninstall from a window that is not an administrator's. Nothing was removed.` };
  }
  if (!own.length) return plan;
  const reason = "kept, since this runs as an administrator, which never deletes your own folders. Delete it yourself, from a window that is not an administrator's.";
  return { ...plan, remove: plan.remove.filter((item) => !own.includes(item)),
    kept: [...own.map((item) => (item.data ? `Your data in ${item.path} (chats, memory, skills, bots, settings): ${reason}` : `${item.label}: ${item.path}: ${reason}`)), ...plan.kept] };
}

// Removes path when it is a file, a link or junction (itself), or an empty
// folder, without ever going into a folder: what an uninstall run as an
// administrator removes in folders the user can change.
function removeWithoutWalking(path) {
  try { unlinkSync(path); return; }
  catch (error) { if (error.code === "ENOENT") return; if (!["EPERM", "EISDIR", "EACCES"].includes(error.code)) throw error; }
  try { rmdirSync(path); } catch (error) { if (error.code !== "ENOENT") throw error; }
}

// Removes the plan's items, the install folder last. What this command runs
// from (afterExit: the runtime, the orion and edith commands) is left for after it exits,
// as is an install folder Windows still has open (deferred). walk false (run
// as an administrator): only the install folder is removed with everything
// in it; any other item only when it is a file, a link or an empty folder
// (removeWithoutWalking). Returns
// { removed: [paths], failed: [{ path, error }], deferred: [paths], afterExit: [paths] }.
export function removePlanned(plan, { env = process.env, platform = process.platform, remove = removeTreeSync, unlink = removeLink,
  later = removeAfterExit, walk = true } = {}) {
  const removed = [], failed = [], deferred = [], afterExit = [];
  for (const item of plan.remove) {
    if (item.afterExit && platform === "win32") { afterExit.push(item.path); continue; }
    try {
      // A link to the data folder goes first, by removeLink, which refuses
      // anything that is not a link; everything else through remove-tree.js,
      // which never follows a link or junction, and as an administrator
      // (walk false) only the install folder is walked.
      if (item.link) unlink(item.path);
      else if (walk || item.last) remove(item.path, { maxRetries: 3, retryDelay: 200 });
      else removeWithoutWalking(item.path);
      removed.push(item.path);
    } catch (error) {
      if (item.last && platform === "win32") { later(item.path, env); deferred.push(item.path); }
      else failed.push({ path: item.path, error: error.code || error.message });
    }
  }
  // Only now, so the wait covers no more than this process ending (removing
  // the install folder can take longer than the wait).
  for (const path of afterExit) later(path, env);
  return { removed, failed, deferred, afterExit };
}

// Runs the administrator's removal steps in a PowerShell of their own (the
// one powerShellHost picks), for an uninstall that already runs as an
// administrator: it outlives this process, which it waits for. It makes a
// temporary folder only administrators can use (withAdminTemp, #974).
// A PowerShell started detached has no console and ends at once without
// running anything (#826), so a short one starts the steps with
// Start-Process, in a hidden console of their own, as runElevated does
// (src/update/elevate.js); they are not this process's children and outlive
// it. The steps reach it in ORION_ADMIN_STEPS: in its own command line
// they would be encoded twice and too long for Windows.
export function adminStepsLauncher(powershell) {
  return `$null = Start-Process -FilePath ${powerShellLiteral(powershell)} ` +
    "-ArgumentList ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + $env:ORION_ADMIN_STEPS) -WindowStyle Hidden";
}

function runAdminSteps({ script, env = process.env }) {
  const host = elevatedPowerShellHost();
  const steps = Buffer.from(withAdminTemp(script), "utf16le").toString("base64");
  return new Promise((done, fail) => {
    const child = spawn(host.path, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(adminStepsLauncher(host.path), "utf16le").toString("base64")],
      { stdio: "ignore", windowsHide: true, env: { ...powerShellChildEnv(host, env), ORION_ADMIN_STEPS: steps } });
    child.once("error", fail);
    child.once("close", (code) => (code === 0 ? done({ approved: true }) : fail(new Error(`PowerShell did not start them, exit code ${code}`))));
  });
}

// The console's input also under the desktop runtime (src/console-input.js).
async function askYes(question, input = terminalInput()) {
  const prompt = createInterface({ input, output: process.stdout });
  try { return /^y(es)?$/i.test((await prompt.question(question)).trim()); } finally { prompt.close(); releaseTerminalInput(input); }
}

// options (tests): root, home, env, platform, write, ask, processes, folders, readLnk, canChange, remove, unlink, later, execPath, elevate, runAdmin,
// systemFolders (stand-ins for Program Files and ProgramData).
export async function runUninstall(args = [], options = {}) {
  const write = options.write ?? ((text) => process.stdout.write(`${text}\n`));
  const unknown = args.find((arg) => !["--data", "--yes", "-y", "--help", "-h"].includes(arg));
  if (unknown !== undefined || args.includes("--help") || args.includes("-h")) {
    write(unknown !== undefined ? `Unknown option: ${String(unknown).slice(0, 60)}\n\n${UNINSTALL_USAGE}` : UNINSTALL_USAGE);
    return unknown !== undefined ? 2 : 0;
  }
  const env = options.env ?? process.env, platform = options.platform ?? process.platform, home = options.home ?? homedir();
  const root = resolve(options.root ?? installRoot(fileURLToPath(new URL("../../", import.meta.url))));
  const withData = args.includes("--data");
  let plan = planUninstall({ root, home, env, platform, withData, folders: options.folders, readLnk: options.readLnk, canChange: options.canChange, systemFolders: options.systemFolders,
    ...(options.execPath ? { execPath: options.execPath } : {}) });
  if (plan.refusal) { write(plan.refusal); return 1; }
  // As an administrator or SYSTEM, this account's own folders are kept (#974).
  // options.elevated: whether it runs so (tests).
  const runsAsAdministrator = platform === "win32" && (options.elevated ?? runsElevated({ platform }));
  const dataPlanned = plan.remove.some((item) => item.data);
  if (runsAsAdministrator) plan = keepOwnFolders(plan, { home, platform });
  if (plan.refusal) { write(plan.refusal); return 1; }
  const dataRemoved = plan.remove.some((item) => item.data);
  const selfPids = new Set([process.pid, process.ppid]);
  const running = [...recordedEdithProcesses({ root, home, env, selfPids }),
    ...scannedEdithProcesses(options.processes ?? listProcesses(env, platform), { root, runtimeDirectory: runtimeCacheDirectory({ env, platform }), selfPids, platform })];
  if (running.length) {
    const which = [...new Map(running.map((entry) => [entry.pid, entry])).values()].slice(0, 5).map(({ pid, what }) => `${what} (pid ${pid})`).join(", ");
    write(`Orion is still running: ${which}. Close Orion, and let any chat finishing in the background end or stop it, then run this again. Nothing was removed.`);
    return 1;
  }
  // Already an administrator (an elevated window, or SYSTEM from a
  // deployment tool): Program Files\Wingman is this account's to change.
  const machineFolder = platform === "win32" ? join(knownMachineFolders(options.systemFolders).programFiles, "Wingman") : null;
  const administrator = Boolean(machineFolder) && existsSync(machineFolder) && (options.canChange ?? canChangeFolder)(machineFolder);
  write(describePlan(plan, { platform, administrator }));
  write("Sign-in entries for this installation are removed with it.");
  const yes = args.includes("--yes") || args.includes("-y");
  if (!yes && !(options.ask ? true : terminalInput().isTTY)) { write("\nNothing was removed. Run it in a terminal to answer, or add --yes."); return 1; }
  const confirmed = yes || await (options.ask ?? askYes)(`\n${withData ? "Remove Orion and delete your data?" : "Remove Orion?"} [y/N] `);
  if (!confirmed) { write("Nothing was removed."); return 1; }
  // Not inside the folder being deleted.
  if (sameText(platform)(join(resolve(process.cwd()), "")).startsWith(sameText(platform)(join(root, "")))) {
    try { process.chdir(home); } catch { /* stays where it is */ }
  }
  const outcome = removePlanned(plan, { env, platform, remove: options.remove, unlink: options.unlink, later: options.later, walk: !runsAsAdministrator });
  for (const { path, error } of outcome.failed) write(`Could not remove ${path} (${error}).`);
  for (const path of outcome.deferred) write(`Windows still had ${path} open; it is removed once this window closes. If it is still there afterwards, delete it.`);
  for (const path of outcome.afterExit) write(`${path} is in use by this command; it is removed a few seconds after it ends.`);
  // The parts under Program Files, as an administrator, once this has ended.
  let left = plan.admin;
  const elevated = platform === "win32" ? plan.admin.filter(elevatedRemovable) : [];
  if (elevated.length) {
    if (!administrator) write("Windows asks for an administrator to remove the parts under Program Files.");
    let answer = { approved: false };
    let failed = false;
    const detection = elevated.find((item) => item.detection);
    const paths = elevated.filter((item) => !item.updateTask && !item.updateInbox && !item.detection).map((item) => item.path);
    const script = adminRemovalScript(paths, process.pid, { updateTask: elevated.some((item) => item.updateTask), updateInbox: elevated.some((item) => item.updateInbox),
      detectionRoot: detection?.root ?? null });
    try { answer = administrator ? await (options.runAdmin ?? runAdminSteps)({ script, env }) : await (options.elevate ?? runElevated)({ script, wait: false, platform }); }
    catch (error) { failed = true; write(`Could not ask for an administrator (${error.message}).`); }
    if (answer.approved) {
      left = plan.admin.filter((item) => !elevated.includes(item));
      write("They are removed a few seconds after this ends.");
    } else {
      const task = elevated.some((item) => item.updateTask);
      write(`${failed ? "So" : "Nobody approved it, so"} these are left in place:\n${elevated.filter((item) => !item.updateTask).map((item) => `  ${item.path}`).join("\n")}\n` +
        "  Remove them from an administrator PowerShell with: Remove-Item -Recurse -Force -LiteralPath '<path>'" +
        (task ? `\n  and the scheduled update task with: schtasks /delete /tn ${UPDATE_TASK_NAME} /f` : ""));
    }
  }
  const leftForAdmin = left.some((item) => item.installFolder);
  // Leave startup intact if the installation stays. Even in an elevated
  // window the only per-user value removed is this account's matching entry.
  let signInFailed = false;
  if (!leftForAdmin && !outcome.failed.some(item => item.path === root)) {
    try { await (options.removeSignIn ?? removeUserSignInEntry)({ root, home, env, platform }); }
    catch (error) { signInFailed = true; write(`Could not remove the sign-in entry (${error.message}).`); }
  }
  if (signInFailed || outcome.failed.length || leftForAdmin) {
    write(`Orion was partly removed; ${leftForAdmin ? "its install folder needs an administrator (see above)" : "the lines above say what is left"}.`);
    return 1;
  }
  write(`Orion was removed.${withData && (dataRemoved || !dataPlanned) ? "" : " Your data is kept."}`);
  return 0;
}

export function runUninstallCli(args) {
  return runUninstall(args).then((code) => { process.exitCode = code; });
}
