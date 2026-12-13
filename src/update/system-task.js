// The Wingman Update scheduled task (#729, #739): where Wingman is installed
// under Program Files, Windows runs the install folder's `src/main.js update`
// as SYSTEM, every day and when someone signs in, and any signed-in user may
// start it (Settings, Updates does). A standard user's copy then updates
// with no administrator prompt.
//
// What the task runs is only ever under Program Files\Wingman: the pinned,
// signed electron.exe (#827) as Node, and the install folder's launcher,
// with `update --runtime-dir <Program Files\Wingman\electron>`, the options
// every release since 6.x accepts. Its environment is SYSTEM's, which no
// user can change. The update it runs checks the signed manifest and every
// file's SHA-256 as any update does; bytes a user left in the update inbox
// (src/update/update-inbox.js) are data, checked again before they are used.
//
// The task is registered with schtasks.exe and an XML definition, so no
// PowerShell starts for it. The definition is written into the install
// folder, which only administrators can change, never into a temporary
// folder a user could swap it in. An administrator who turns the task off
// (schtasks /change /disable) keeps it off: nothing registers it again.
//
// The task writes how its run is going to versions/update-task.json in the
// install folder (readTaskStatus), which every user can read: the desktop
// shows that progress, then the restart.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { knownMachineFolders, windowsSystemTool } from "../windows-system.js";
import { versionsDir } from "./versions.js";

export const UPDATE_TASK_NAME = "\\Wingman\\Update";
// In the task's description: a definition of an older format is registered again.
export const UPDATE_TASK_FORMAT = 1;
// Set (WINGMAN_UPDATE_TASK=1) in the task's command line, so the update
// knows it runs as the task. A release that does not know it ignores it.
export const UPDATE_TASK_VARIABLE = "WINGMAN_UPDATE_TASK";
// SYSTEM and Administrators may do anything with the task; Authenticated
// Users may read it and start it (FRFX, as Windows' own tasks grant).
export const UPDATE_TASK_SECURITY = "D:(A;;FA;;;SY)(A;;FA;;;BA)(A;;FRFX;;;AU)";
// How long a run may take before Windows stops it.
const EXECUTION_LIMIT = "PT2H";
const TASK_STATUS_FILE = "update-task.json";
// Characters cmd.exe or Task Scheduler would read as something other than
// part of a path: quotes, variables (%), escapes and operators, and control
// characters. A path with one is refused rather than escaped.
const UNSAFE_PATH = /["%!^&|<>\r\n\t\u0000-\u001f]/;

// Program Files as Windows names it (machineFolders, src/windows-system.js),
// never %ProgramFiles% or %ProgramW6432%: the elevated update runs with an
// administrator's environment, which may be the user's own (#945).
// folders: { programFiles, programData } stand-ins (tests); anything else,
// an environment included, is not read (knownMachineFolders).
export function programFilesFolder(folders = null) {
  return knownMachineFolders(folders).programFiles;
}

// Program Files\Wingman, which holds app (the install folder) and electron.
export function machineFolder(folders = null) {
  return win32.join(programFilesFolder(folders), "Wingman");
}

// ProgramData as Windows names it, never %ProgramData% (#945).
export function programDataFolder(folders = null) {
  return knownMachineFolders(folders).programData;
}

// The update inbox (src/update/update-inbox.js) and the running-copy
// records (src/update/running-folder.js): { parent: ProgramData\Wingman,
// inbox: ProgramData\Wingman\inbox, running: ProgramData\Wingman\running }.
export function inboxFolders(folders = null) {
  const parent = win32.join(programDataFolder(folders), "Wingman");
  return { parent, inbox: win32.join(parent, "inbox"), running: win32.join(parent, "running") };
}

const lower = (path) => win32.resolve(path).toLowerCase();

// Whether path is folder or inside it, ignoring case as Windows does.
export function insideFolder(path, folder) {
  const inner = lower(path), outer = lower(folder);
  return inner === outer || inner.startsWith(outer.endsWith("\\") ? outer : `${outer}\\`);
}

// path itself, when it exists, is inside Program Files\Wingman, has no
// character cmd.exe would read and reaches nothing through a link or
// junction (its real path is itself). Throws otherwise.
function checkedMachinePath(path, what, { folders = null, exists = true, realpath = realpathSync.native } = {}) {
  const resolved = win32.resolve(String(path ?? ""));
  if (!path || UNSAFE_PATH.test(resolved)) throw new Error(`The ${what} path has characters the update task cannot run: ${resolved}`);
  const wingman = machineFolder(folders);
  if (!insideFolder(resolved, wingman) || lower(resolved) === lower(wingman)) {
    throw new Error(`The ${what} is not under ${wingman}, so the update task would not run it.`);
  }
  if (exists) {
    let real;
    try { real = realpath(resolved); } catch { throw new Error(`The ${what} is missing: ${resolved}`); }
    if (lower(real) !== lower(resolved)) throw new Error(`The ${what} is reached through a link, so the update task would not run it: ${resolved}`);
  }
  return resolved;
}

// The paths the task runs, checked: the runtime (electron.exe), the install
// folder's launcher (<root>\src\main.js) and where new runtimes go.
// folders: stand-ins for Program Files (tests).
export function machineTaskPaths({ root, runtime, runtimeDirectory, folders = null, realpath } = {}) {
  const options = { folders, ...(realpath ? { realpath } : {}) };
  const checked = {
    runtime: checkedMachinePath(runtime, "desktop runtime", options),
    launcher: checkedMachinePath(win32.join(String(root ?? ""), "src", "main.js"), "install folder's launcher", options),
    runtimeDirectory: checkedMachinePath(runtimeDirectory, "runtime folder", options),
  };
  if (!/^electron\.exe$/i.test(win32.basename(checked.runtime))) throw new Error(`The desktop runtime is not electron.exe: ${checked.runtime}`);
  if (!insideFolder(checked.runtime, checked.runtimeDirectory)) throw new Error(`The desktop runtime is not in ${checked.runtimeDirectory}.`);
  return checked;
}

// What the task starts: cmd.exe from System32, by the full path of the
// folder Windows started from (windowsSystemTool, #940: never %SystemRoot%;
// /d: no AutoRun commands) sets
// ELECTRON_RUN_AS_NODE, so electron.exe runs the launcher as Node, and the
// task's own variable, then runs the update and waits for it.
export function updateTaskAction({ runtime, launcher, runtimeDirectory }) {
  return {
    command: windowsSystemTool("cmd.exe"),
    arguments: `/d /c set ELECTRON_RUN_AS_NODE=1&& set ${UPDATE_TASK_VARIABLE}=1&& "${runtime}" "${launcher}" update --runtime-dir "${runtimeDirectory}"`,
  };
}

const xmlText = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export const updateTaskDescription = () =>
  `Keeps Wingman under Program Files up to date: installs releases signed by the Wingman release key (format ${UPDATE_TASK_FORMAT}).`;

// The task's definition, for schtasks /create /xml. paths: machineTaskPaths.
// Daily at 03:00 within four hours, and 15 minutes after anyone signs in;
// a run missed while the computer was off runs when it can. One run at a
// time; a start while one runs is ignored.
export function updateTaskXml(paths) {
  const action = updateTaskAction(paths);
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    "    <Author>Wingman</Author>",
    `    <Description>${xmlText(updateTaskDescription())}</Description>`,
    `    <URI>${xmlText(UPDATE_TASK_NAME)}</URI>`,
    `    <SecurityDescriptor>${UPDATE_TASK_SECURITY}</SecurityDescriptor>`,
    "  </RegistrationInfo>",
    "  <Triggers>",
    "    <CalendarTrigger>",
    "      <StartBoundary>2026-01-01T03:00:00</StartBoundary>",
    "      <RandomDelay>PT4H</RandomDelay>",
    "      <ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>",
    "      <Enabled>true</Enabled>",
    "    </CalendarTrigger>",
    "    <LogonTrigger>",
    "      <Delay>PT15M</Delay>",
    "      <Enabled>true</Enabled>",
    "    </LogonTrigger>",
    "  </Triggers>",
    "  <Principals>",
    '    <Principal id="System">',
    "      <UserId>S-1-5-18</UserId>",
    "      <RunLevel>HighestAvailable</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <AllowHardTerminate>true</AllowHardTerminate>",
    "    <StartWhenAvailable>true</StartWhenAvailable>",
    "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>",
    "    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>",
    "    <AllowStartOnDemand>true</AllowStartOnDemand>",
    "    <Enabled>true</Enabled>",
    "    <Hidden>false</Hidden>",
    "    <RunOnlyIfIdle>false</RunOnlyIfIdle>",
    "    <WakeToRun>false</WakeToRun>",
    `    <ExecutionTimeLimit>${EXECUTION_LIMIT}</ExecutionTimeLimit>`,
    "    <Priority>7</Priority>",
    "  </Settings>",
    '  <Actions Context="System">',
    "    <Exec>",
    `      <Command>${xmlText(action.command)}</Command>`,
    `      <Arguments>${xmlText(action.arguments)}</Arguments>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\r\n");
}

const schtasks = () => windowsSystemTool("schtasks.exe");
const textOf = (value) => (Buffer.isBuffer(value) ? value.toString("utf8") : String(value ?? ""));
const said = (result) => (textOf(result.stderr).trim() || textOf(result.stdout).trim() || result.error?.message || `exit ${result.status}`).split(/\r?\n/)[0].slice(0, 300);

// One element's text in a task definition, or null.
function elementText(xml, name) {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return match ? match[1].trim() : null;
}

// The registered task: { exists, enabled, definition: { description,
// command, arguments } } (enabled and definition null when it is missing or
// this account may not read it).
export function queryUpdateTask({ run = spawnSync, env = process.env, platform = process.platform } = {}) {
  const missing = { exists: false, enabled: null, definition: null };
  if (platform !== "win32") return missing;
  const result = run(schtasks(env), ["/query", "/tn", UPDATE_TASK_NAME, "/xml", "ONE"], { windowsHide: true, timeout: 30_000 });
  if (result.error || result.status !== 0) return missing;
  const xml = textOf(result.stdout);
  const settings = elementText(xml, "Settings") ?? "";
  return { exists: true, enabled: elementText(settings, "Enabled") !== "false",
    definition: { description: elementText(xml, "Description"), command: elementText(xml, "Command"), arguments: elementText(xml, "Arguments") } };
}

// Whether a registered task already runs what paths would.
function sameDefinition(definition, paths) {
  const action = updateTaskAction(paths);
  const unescape = (text) => String(text ?? "").replace(/&quot;/g, "\"").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return unescape(definition?.description) === updateTaskDescription() && unescape(definition?.command).toLowerCase() === action.command.toLowerCase() &&
    unescape(definition?.arguments).toLowerCase() === action.arguments.toLowerCase();
}

// Registers the task to run paths (machineTaskPaths), as an administrator or
// SYSTEM. Returns "registered", "unchanged" (it already runs that) or
// "disabled" (an administrator turned it off: left as it is, unless force,
// when an administrator asked to turn it on). Throws when schtasks refuses.
// The definition goes to definitionFolder (the install folder, which only
// administrators can change) under a name nobody can guess, created there
// anew, and is removed after.
export function registerUpdateTask(paths, { definitionFolder, run = spawnSync, env = process.env, platform = process.platform, force = false } = {}) {
  if (platform !== "win32") throw new Error("The update task is only for Windows.");
  const current = queryUpdateTask({ run, env, platform });
  if (current.exists && current.enabled === false && !force) return "disabled";
  if (current.exists && current.enabled !== false && sameDefinition(current.definition, paths)) return "unchanged";
  const file = join(definitionFolder, `.update-task-${randomUUID()}.xml`);
  // UTF-16 with its byte-order mark, as the definition says.
  writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(updateTaskXml(paths), "utf16le")]), { flag: "wx" });
  try {
    const result = run(schtasks(env), ["/create", "/tn", UPDATE_TASK_NAME, "/xml", file, "/f"], { windowsHide: true, timeout: 60_000 });
    if (result.error || result.status !== 0) throw new Error(`Windows did not register the update task: ${said(result)}`);
  } finally { rmSync(file, { force: true }); }
  return "registered";
}

// Removes the task (the uninstaller's elevated steps do the same).
// Returns true when it is gone.
export function removeUpdateTask({ run = spawnSync, env = process.env, platform = process.platform } = {}) {
  if (platform !== "win32") return true;
  const result = run(schtasks(env), ["/delete", "/tn", UPDATE_TASK_NAME, "/f"], { windowsHide: true, timeout: 30_000 });
  return result.status === 0 || !queryUpdateTask({ run, env, platform }).exists;
}

// Starts the task now (any signed-in user may). { started, error }.
export function startUpdateTask({ run = spawnSync, env = process.env, platform = process.platform } = {}) {
  if (platform !== "win32") return { started: false, error: "The update task is only for Windows." };
  const result = run(schtasks(env), ["/run", "/tn", UPDATE_TASK_NAME], { windowsHide: true, timeout: 30_000 });
  return result.error || result.status !== 0 ? { started: false, error: said(result) } : { started: true, error: null };
}

// --- The task's progress ------------------------------------------------------

// Where a run of the task says how it goes, in the install folder:
//   { format: 1, state: "running" | "done" | "failed", pid, startedAt,
//     updatedAt, finishedAt?, step?, percent?, result?: "updated" |
//     "up-to-date", version?, message? }
// Releases up to 6.4 never look at it (#826).
export const taskStatusPath = (root) => join(versionsDir(root), TASK_STATUS_FILE);

const STATES = new Set(["running", "done", "failed"]);
const timeOf = (value) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null);
const shortText = (value, limit) => (typeof value === "string" ? value.replace(/[\u0000-\u001f]/g, " ").slice(0, limit) : null);

// The last status a run wrote, checked field by field, or null.
export function readTaskStatus(root) {
  let saved;
  try {
    if (!lstatSync(taskStatusPath(root)).isFile()) return null;
    saved = JSON.parse(readFileSync(taskStatusPath(root), "utf8"));
  } catch { return null; }
  if (!saved || typeof saved !== "object" || !STATES.has(saved.state) || !timeOf(saved.startedAt)) return null;
  return {
    state: saved.state, pid: Number.isSafeInteger(saved.pid) ? saved.pid : null, startedAt: saved.startedAt, updatedAt: timeOf(saved.updatedAt),
    finishedAt: timeOf(saved.finishedAt), step: shortText(saved.step, 120), percent: Number.isInteger(saved.percent) ? Math.max(0, Math.min(100, saved.percent)) : null,
    result: ["updated", "up-to-date"].includes(saved.result) ? saved.result : null, version: shortText(saved.version, 60), message: shortText(saved.message, 400),
  };
}

// Writes the status whole (a temporary file, then renamed over the old one).
export function writeTaskStatus(root, status) {
  const path = taskStatusPath(root);
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify({ format: 1, ...status, updatedAt: new Date().toISOString() }, null, 2)}\n`);
    renameSync(temporary, path);
    return true;
  } catch {
    rmSync(temporary, { force: true });
    return false;
  }
}
