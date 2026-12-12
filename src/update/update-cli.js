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
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { PACKAGE_ROOT } from "../constants.js";
import { installRelease } from "./install-release.js";
import { updateBaseUrl } from "./updater.js";
import { installRoot, validCommit, versionsDir } from "./versions.js";
import { displayVersion } from "./version-scheme.js";
import { windowsSystemTool } from "../windows-system.js";
import { progressLine } from "./progress-lines.js";

export const UP_TO_DATE = 3;
// BUILTIN\Users, by SID so it works in any language.
const USERS_SID = "*S-1-5-32-545";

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

// Every Wingman records the release it runs in versions/running, so an
// update never removes it. Under Program Files only administrators could
// write there, and an update could remove a release someone is running: so
// every user may change that one folder (a record there only keeps a
// release on disk).
export function letUsersRecordRunning(root, { platform = process.platform, run = spawnSync, env = process.env } = {}) {
  if (platform !== "win32") return false;
  const folder = join(versionsDir(root), "running");
  try { mkdirSync(folder, { recursive: true }); } catch { return false; }
  const result = run(windowsSystemTool("icacls.exe", env), [folder, "/grant", `${USERS_SID}:(OI)(CI)M`], { windowsHide: true, stdio: "ignore" });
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
  const result = await install({ directory: root, installed: true, channel: options.channel, base: updateBaseUrl(), report,
    runtimeDirectory: options.runtimeDirectory, keep: options.keep });
  letUsersRecordRunning(root, { platform, ...(run ? { run } : {}) });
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
