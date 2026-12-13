// node src/main.js update [--channel stable|beta] [--runtime-dir <folder>] [--keep <commit>]...
//
// Brings the installed copy this runs in up to date, as Settings, Updates
// does, with the same functions (src/update/install-release.js): the newer
// release staged beside it, made the channel's release, and releases nothing
// uses removed. Where Wingman is installed under Program Files, which the
// desktop cannot change itself, the Wingman Update task runs it as SYSTEM
// (src/update/system-task.js), and Settings, Updates runs it as an
// administrator (src/update/elevate.js) while the task is missing; that run
// also registers the task. --runtime-dir puts a new desktop runtime in that
// folder (the one under Program Files) instead of this user's own; --keep
// keeps a release a running Wingman uses. An option a newer release added is
// skipped with a warning. Exit codes: 0 updated, 3 already up to date, 1 failed.
//
// node src/main.js update-task on --runtime-dir <folder> | off | status
//
// Turns the update task on (with its inbox, src/update/update-inbox.js) or
// off, as an administrator, or says how it stands.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PACKAGE_ROOT } from "../constants.js";
import { installerDownloads, installRelease } from "./install-release.js";
import { updateBaseUrl } from "./updater.js";
import { activeVersionRoot, installRoot, isPlainDirectory, runningDir, validCommit } from "./versions.js";
import { displayVersion } from "./version-scheme.js";
import { windowsSystemTool } from "../windows-system.js";
import { latestProgress, progressLine } from "./progress-lines.js";
import { readEnv } from "../env-names.js";
import { insideFolder, machineFolder, machineTaskPaths, queryUpdateTask, readTaskStatus, registerUpdateTask, removeUpdateTask, writeTaskStatus } from "./system-task.js";
import { cleanInbox, ensureUpdateInbox, inboxDownloads, verifiedInbox } from "./update-inbox.js";
import { writeDetectionVersion } from "./detection.js";

export const UP_TO_DATE = 3;
// BUILTIN\Users and CREATOR OWNER, by SID so it works in any language.
const USERS_SID = "*S-1-5-32-545", CREATOR_OWNER_SID = "*S-1-3-0";
// The file that keeps versions/running from ever being empty: .keep-<uuid>.
// site/public/install.ps1 (Protect-RunningFolder) makes the same.
export const KEEPER_PREFIX = ".keep-";
const KEEPER_TEXT = "Wingman keeps this file here so that this folder is never empty: Windows lets whoever may add files to an empty folder turn it into a link to another folder.\r\n";

// The options this release knows. Releases up to 6.4 throw on any other:
// code that may start an older release's update passes only the ones every
// release knows (EVERY_RELEASE_UPDATE_OPTIONS, src/update/boot-guard.js).
export const UPDATE_OPTIONS = Object.freeze(["--channel", "--runtime-dir", "--keep"]);

// An option a newer release added (a newer desktop or task may call this
// one, for example after a fallback or a channel switch) is skipped with a
// warning, together with its value when one follows. warn(line): where the
// warning goes.
export function parseUpdateArguments(args, { warn = () => {} } = {}) {
  const options = { channel: null, runtimeDirectory: null, keep: [] };
  for (let index = 0; index < args.length; index++) {
    const name = args[index], value = args[index + 1];
    if (!UPDATE_OPTIONS.includes(name)) {
      if (!/^--[a-z0-9][a-z0-9-]*$/i.test(name)) throw new Error(`Unknown option: ${name}`);
      warn(`Wingman: ignoring ${name}, which this release does not know.`);
      if (value !== undefined && !value.startsWith("--")) index++;
      continue;
    }
    if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value.`);
    index++;
    if (name === "--channel") {
      if (!["stable", "beta"].includes(value)) throw new Error("--channel must be stable or beta.");
      options.channel = value;
    } else if (name === "--runtime-dir") options.runtimeDirectory = resolve(value);
    else if (!validCommit(value)) throw new Error("--keep must be a release commit.");
    else options.keep.push(value);
  }
  return options;
}

// versions/running as a folder of its own: a link or junction there is
// removed (never what it points to) and a missing folder made. Throws when
// it is anything else.
function plainRunningFolder(folder) {
  let stats = null;
  try { stats = lstatSync(folder); } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (stats?.isSymbolicLink()) { unlinkSync(folder); stats = null; }
  if (!stats) mkdirSync(folder, { recursive: true });
  if (!isPlainDirectory(folder)) throw new Error(`${folder} is not a folder.`);
}

// A new keeper file under a name nobody can guess, then every other one
// removed: an earlier update's, or one a user made while every user could
// change the folder (and so could remove it again).
function renewKeeper(folder) {
  const name = `${KEEPER_PREFIX}${randomUUID()}`;
  writeFileSync(join(folder, name), KEEPER_TEXT, { flag: "wx" });
  for (const other of readdirSync(folder)) {
    if (!other.startsWith(KEEPER_PREFIX) || other === name) continue;
    try { unlinkSync(join(folder, other)); } catch { /* a folder, or in use: next time */ }
  }
}

// Every Wingman records the release it runs in versions/running, so an
// update never removes it. Under Program Files only administrators could
// write there, so the update (run as an administrator) lets every user add
// files to that one folder and change the ones they added, and nothing more
// (a record there only keeps a release on disk). Whoever may add files to
// an empty folder may turn it into a junction to any other, which this
// update would then read and remove records in (#924): so the folder always
// holds a file of the administrator's, which users cannot remove, and a
// link found there is removed first. Releases before #924 let every user
// change the whole folder; that grant is removed. icacls changes the folder
// itself (/L), never what a link there would point to.
export function letUsersRecordRunning(root, { platform = process.platform, run = spawnSync } = {}) {
  if (platform !== "win32") return false;
  const folder = runningDir(root);
  try {
    plainRunningFolder(folder);
    renewKeeper(folder);
  } catch { return false; }
  const result = run(windowsSystemTool("icacls.exe"), [folder, "/remove:g", USERS_SID, "/grant", `${USERS_SID}:(RX,WD)`, `${CREATOR_OWNER_SID}:(OI)(IO)M`, "/L", "/Q"],
    { windowsHide: true, stdio: "ignore" });
  return result.status === 0;
}

// What the update says: one line per finished step. Run as an administrator
// nobody sees a console, so the desktop reads these lines back; with
// progress, also the running step and each whole percent of it
// (src/update/progress-lines.js).
function lineReporter(write, { progress = false } = {}) {
  let step = "", shown = null;
  return {
    start(label) {
      if (!progress) return;
      step = label; shown = null;
      write(progressLine(step));
    },
    update(_text, fraction) {
      if (!progress || !Number.isFinite(fraction)) return;
      const percent = Math.max(0, Math.min(100, Math.floor(fraction * 100)));
      if (percent === shown) return;
      shown = percent;
      write(progressLine(step, percent));
    },
    stop() {},
    done(label, detail = "") { write(detail ? `${label}  ${detail}` : label); },
    fail(message) { write(message); },
    note(text) { write(`  ${text}`); },
  };
}

// --- The update task (src/update/system-task.js) ------------------------------

// The electron.exe the task starts: the runtime the active release names,
// under runtimeDirectory, else the one this runs on.
async function taskRuntime(root, runtimeDirectory, execPath) {
  try {
    const { readRuntimeManifest, runtimeFolderName } = await import("../desktop/launch.js");
    const manifest = readRuntimeManifest(join(activeVersionRoot(root), "src", "desktop", "electron-runtime.json"));
    const executable = manifest ? join(runtimeDirectory, runtimeFolderName(manifest), "electron.exe") : null;
    if (executable && existsSync(executable)) return executable;
  } catch { /* the one this runs on */ }
  return execPath;
}

// Whether root is a copy installed under Program Files\Wingman, for every user.
const machineInstall = (root, runtimeDirectory, env) => Boolean(runtimeDirectory) && insideFolder(root, machineFolder(env)) && insideFolder(runtimeDirectory, machineFolder(env));

// Registers the update task for the copy at root (and makes its inbox), as
// an administrator or SYSTEM. force: also when an administrator turned it
// off (an administrator asked for it now). Returns { task, inbox }
// (registerUpdateTask's and ensureUpdateInbox's answers).
export async function enableUpdateTask({ root, runtimeDirectory, env = process.env, platform = process.platform, run, execPath = process.execPath, force = false } = {}) {
  const runtime = await taskRuntime(root, runtimeDirectory, execPath);
  const paths = machineTaskPaths({ root, runtime, runtimeDirectory, env });
  const inbox = ensureUpdateInbox({ root, env, platform, ...(run ? { run } : {}) });
  const task = registerUpdateTask(paths, { definitionFolder: root, env, platform, force, ...(run ? { run } : {}) });
  return { task, inbox };
}

// After an update run as an administrator: the task, so the next one needs
// none. Never fails the update; says how it went in one line.
async function turnOnAfterUpdate(context) {
  try {
    const { task } = await enableUpdateTask(context);
    return task === "disabled" ? "Automatic updates stay off: an administrator turned the Wingman Update task off." :
      "Automatic updates are on: Windows installs new releases without asking an administrator.";
  } catch (error) { return `Automatic updates are not on: ${error.message}`; }
}

// Writes the task's progress (each step, at most every intervalMs) to its
// status file. Returns write(line), for the update's lines.
function statusProgress(root, status, write, { intervalMs = 500, now = Date.now } = {}) {
  let shown = null, at = 0;
  return (line) => {
    write(line);
    const step = latestProgress(`${line}\n`);
    if (!step) return;
    if (step.step === shown?.step && now() - at < intervalMs) return;
    shown = step; at = now();
    writeTaskStatus(root, { ...status, step: step.step, percent: step.percent });
  };
}

// The update as the task runs it (WINGMAN_UPDATE_TASK=1, as SYSTEM): only
// from Program Files\Wingman; files from the inbox when it is the recorded
// one; its progress and result in the status file every user can read.
async function runAsTask(options, { root, write, install, platform, run, env, execPath, now, detect }) {
  const paths = machineTaskPaths({ root, runtime: execPath, runtimeDirectory: options.runtimeDirectory, env });
  const startedAt = now();
  const status = { state: "running", pid: process.pid, startedAt: new Date(startedAt).toISOString() };
  writeTaskStatus(root, status);
  let inbox = null;
  try {
    letUsersRecordRunning(root, { platform, env, ...(run ? { run } : {}) });
    inbox = verifiedInbox(root, env) ?? ensureUpdateInbox({ root, env, platform, ...(run ? { run } : {}) }).inbox;
    const downloads = inbox ? inboxDownloads(installerDownloads(), inbox) : installerDownloads();
    const report = lineReporter(statusProgress(root, status, write, { now }), { progress: true });
    // The task passes no --channel: the copy keeps its own.
    const result = await install({ directory: root, installed: true, channel: options.channel, base: updateBaseUrl(env), report,
      runtimeDirectory: paths.runtimeDirectory, keep: options.keep, downloads });
    if (inbox) cleanInbox(inbox, { before: startedAt });
    const upToDate = result.status === "up-to-date";
    writeTaskStatus(root, { ...status, state: "done", result: upToDate ? "up-to-date" : "updated", version: result.version ?? null, finishedAt: new Date(now()).toISOString() });
    write(upToDate ? `Wingman ${displayVersion(result.version)} is up to date  ${result.channel} channel`
      : `Updated Wingman${result.from ? ` ${displayVersion(result.from)}` : ""} to ${displayVersion(result.version)}  ${result.channel} channel`);
    // For deployment tools (#737): HKLM\SOFTWARE\Wingman, Version, the
    // version the copy now runs, as install.ps1 and the elevated update write it.
    const detected = detect(root, { env, platform });
    if (detected) write(`Detection value: ${detected}`);
    // Last, once the status says how it went: a new release may name another
    // runtime, and the task then starts that one (registering it again while
    // it runs may end this run).
    write(await turnOnAfterUpdate({ root, runtimeDirectory: paths.runtimeDirectory, env, platform, run, execPath }));
    return upToDate ? UP_TO_DATE : 0;
  } catch (error) {
    if (inbox) cleanInbox(inbox);
    writeTaskStatus(root, { ...status, state: "failed", message: error.message, finishedAt: new Date(now()).toISOString() });
    throw error;
  }
}

// progress: also write progress lines (when the output is not a terminal).
export async function runUpdate(args, { root = installRoot(PACKAGE_ROOT), write = (line) => console.log(line), install = installRelease, platform = process.platform, run,
  warn = (line) => console.error(line), progress = false, env = process.env, execPath = process.execPath, now = Date.now, detect = writeDetectionVersion } = {}) {
  const options = parseUpdateArguments(args, { warn });
  if (readEnv(env, "UPDATE_TASK") === "1") return runAsTask(options, { root, write, install, platform, run, env, execPath, now, detect });
  const report = lineReporter(write, { progress });
  const machine = platform === "win32" && machineInstall(root, options.runtimeDirectory, env);
  const task = { root, runtimeDirectory: options.runtimeDirectory, env, platform, run, execPath };
  // First, so the task is on even when this update does not get through.
  const turnedOn = machine ? await turnOnAfterUpdate(task) : null;
  // Before the update prunes releases, which reads the records there.
  letUsersRecordRunning(root, { platform, ...(run ? { run } : {}) });
  const result = await install({ directory: root, installed: true, channel: options.channel, base: updateBaseUrl(env), report,
    runtimeDirectory: options.runtimeDirectory, keep: options.keep });
  // Again: the release now active may name another runtime.
  if (machine) write(result.status === "up-to-date" ? turnedOn : await turnOnAfterUpdate(task));
  if (result.status === "up-to-date") {
    write(`Wingman ${displayVersion(result.version)} is up to date  ${result.channel} channel`);
    return UP_TO_DATE;
  }
  write(`Updated Wingman${result.from ? ` ${displayVersion(result.from)}` : ""} to ${displayVersion(result.version)}  ${result.channel} channel`);
  return 0;
}

export function runUpdateCli(args) {
  return runUpdate(args, { progress: !process.stdout.isTTY }).then((code) => { process.exitCode = code; }, (error) => {
    console.error(`Wingman: ${error.message}`);
    process.exitCode = 1;
  });
}

export const UPDATE_TASK_USAGE = [
  "Usage: wingman update-task on --runtime-dir <folder> | off | status",
  "",
  "  on      as an administrator: Windows installs new releases of this copy (under",
  "          Program Files) by itself, as SYSTEM, with no administrator prompt",
  "  off     as an administrator: remove that task (Settings, Updates then asks again)",
  "  status  the task, its last run and its inbox",
].join("\n");

// runs update-task's action. Exit codes: 0 done, 1 failed, 2 usage.
export async function runUpdateTask(args, { root = installRoot(PACKAGE_ROOT), write = (line) => console.log(line), env = process.env, platform = process.platform, run,
  execPath = process.execPath } = {}) {
  const [action, ...rest] = args;
  const common = { env, platform, ...(run ? { run } : {}) };
  if (action === "status") {
    write(JSON.stringify({ task: queryUpdateTask(common), lastRun: readTaskStatus(root), inbox: verifiedInbox(root, env) }, null, 2));
    return 0;
  }
  if (action === "off" && !rest.length) {
    const removed = removeUpdateTask(common);
    write(removed ? "Automatic updates are off: the Wingman Update task was removed." : "Windows did not remove the Wingman Update task. Run this as an administrator.");
    return removed ? 0 : 1;
  }
  if (action !== "on") { write(UPDATE_TASK_USAGE); return 2; }
  const { runtimeDirectory } = parseUpdateArguments(rest);
  if (!runtimeDirectory) { write(`--runtime-dir is needed.\n\n${UPDATE_TASK_USAGE}`); return 2; }
  if (platform !== "win32" || !machineInstall(root, runtimeDirectory, env)) {
    write(`The update task is only for a copy installed under ${machineFolder(env)} on Windows.`);
    return 1;
  }
  const { task, inbox } = await enableUpdateTask({ root, runtimeDirectory, env, platform, run, execPath, force: true });
  write(`Automatic updates are on${task === "unchanged" ? " (they already were)" : ""}: Windows installs new releases without asking an administrator.`);
  if (inbox.reason) write(`  ${inbox.reason} The task downloads updates itself instead.`);
  return 0;
}

export function runUpdateTaskCli(args) {
  return runUpdateTask(args).then((code) => { process.exitCode = code; }, (error) => {
    console.error(`Wingman: ${error.message}`);
    process.exitCode = 1;
  });
}
