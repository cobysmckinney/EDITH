// node src/main.js update [--channel stable|beta] [--runtime-dir <folder>] [--keep <commit>]...
//
// Brings the installed copy this runs in up to date, as Settings, Updates
// does, with the same functions (src/update/install-release.js): the newer
// release staged beside it, made the channel's release, and releases nothing
// uses removed. The desktop runs it as an administrator (src/update/elevate.js)
// where Wingman is installed under Program Files, which it cannot change
// itself. --runtime-dir puts a new desktop runtime in that folder (the one
// under Program Files) instead of this user's own; --keep keeps a release a
// running Wingman uses. An option a newer release added is skipped with a
// warning. Exit codes: 0 updated, 3 already up to date, 1 failed.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PACKAGE_ROOT } from "../constants.js";
import { installRelease } from "./install-release.js";
import { updateBaseUrl } from "./updater.js";
import { installRoot, isPlainDirectory, runningDir, validCommit } from "./versions.js";
import { displayVersion } from "./version-scheme.js";
import { windowsSystemTool } from "../windows-system.js";
import { progressLine } from "./progress-lines.js";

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
export function letUsersRecordRunning(root, { platform = process.platform, run = spawnSync, env = process.env } = {}) {
  if (platform !== "win32") return false;
  const folder = runningDir(root);
  try {
    plainRunningFolder(folder);
    renewKeeper(folder);
  } catch { return false; }
  const result = run(windowsSystemTool("icacls.exe", env), [folder, "/remove:g", USERS_SID, "/grant", `${USERS_SID}:(RX,WD)`, `${CREATOR_OWNER_SID}:(OI)(IO)M`, "/L", "/Q"],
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

// progress: also write progress lines (when the output is not a terminal).
export async function runUpdate(args, { root = installRoot(PACKAGE_ROOT), write = (line) => console.log(line), install = installRelease, platform = process.platform, run,
  warn = (line) => console.error(line), progress = false } = {}) {
  const options = parseUpdateArguments(args, { warn });
  const report = lineReporter(write, { progress });
  // Before the update prunes releases, which reads the records there.
  letUsersRecordRunning(root, { platform, ...(run ? { run } : {}) });
  const result = await install({ directory: root, installed: true, channel: options.channel, base: updateBaseUrl(), report,
    runtimeDirectory: options.runtimeDirectory, keep: options.keep });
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
