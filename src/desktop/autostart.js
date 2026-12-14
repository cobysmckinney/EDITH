// The sign-in entry: "Start Wingman in the tray at sign-in" on Windows and
// macOS, "Run scheduled tasks and bots when Wingman is closed" on Linux. Off
// by default. On Windows and macOS it starts the desktop with no window
// (`src/main.js desktop --hidden`): Wingman waits in the tray and runs the
// scheduler there (src/desktop/tray-host.js, #776). On Linux it starts the
// background scheduler (src/scheduler-daemon.js, `node src/main.js scheduler
// --sign-in`) hidden. It is one more shortcut, like the ones the installers
// create: it runs the install folder's launcher with the program that runs it
// (WINGMAN_NODE: on Windows the pinned desktop runtime, elsewhere this
// computer's Node.js), so it keeps working across updates (the launcher
// starts the active release) and installs nothing.
//
//   Windows  a value under HKCU\Software\Microsoft\Windows\CurrentVersion\Run
//            (written with reg.exe, which Constrained Language Mode allows).
//            Task Manager's Startup apps can switch it off too; that shows.
//   Linux    an XDG autostart entry, ~/.config/autostart/edith-scheduler.desktop
//   macOS    a LaunchAgent, ~/Library/LaunchAgents/<label>.plist (from the
//            next sign-in; Wingman does not load it into launchd itself)
//
// An entry an older release wrote (`scheduler --detach --sign-in` on Windows,
// `scheduler --sign-in` on macOS) is rewritten at startup while the switch is
// on (repair), as one under the name from before 5.5 is moved.
//
// The renderer sends only a boolean; every path and command is built here.
import { readEnv } from "../env-names.js";
import { execFile, spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, win32, posix } from "node:path";
import { homedir } from "node:os";
import { writeWholeFile } from "../core/store.js";
import { asNodeEnvironment } from "../launcher-executable.js";
import { backgroundWanted, setBackgroundWanted, runningDaemon } from "../scheduler-daemon.js";
import { HIDDEN_FLAG, hasTray, trayPlace } from "./tray-host.js";
import { windowsSystemTool } from "../windows-system.js";

export const ENTRY_NAME = "Wingman scheduler";
// The Run value's name before the rename to Wingman (5.5). Found under it,
// the entry is moved to ENTRY_NAME at startup, keeping Task Manager's switch.
export const LEGACY_ENTRY_NAME = "EDITH scheduler";
const RUN_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`;
const APPROVED_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run`;
const LAUNCH_AGENT_LABEL = "computer.ascii.edith.scheduler";
const NO_NODE = "Start Wingman from its shortcut to use this; Wingman then knows which program starts it.";

// The command the entry runs: [executable, ...arguments]. Where there is a
// tray, the desktop starts hidden in it: on Windows in the runtime's own
// process (src/desktop/electron-launcher.js), on macOS from Node.js, which
// starts the runtime and exits (--detach). Elsewhere the background scheduler.
export function signInCommand({ node, root, platform = process.platform }) {
  const joinPath = platform === "win32" ? win32.join : posix.join;
  const launcher = joinPath(root, "src", "main.js");
  if (hasTray(platform)) return [node, launcher, "desktop", ...(platform === "darwin" ? ["--detach"] : []), HIDDEN_FLAG];
  return [node, launcher, "scheduler", "--sign-in"];
}

// --- Windows: the Run key ------------------------------------------------------

// A Windows command line for the Run value. Paths cannot contain quotes.
export const windowsCommandLine = (command) => command.map((part) => (/[\s"]/.test(part) ? `"${part}"` : part)).join(" ");

function runReg(args) {
  const reg = windowsSystemTool("reg.exe");
  return new Promise((resolve) => {
    execFile(reg, args, { windowsHide: true, timeout: 15_000 }, (error, stdout) => resolve({ ok: !error, stdout: String(stdout ?? "") }));
  });
}

// The data of one registry value from `reg query` output, or null.
export function registryValue(stdout, name) {
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const match = /^\s{2,}(.+?)\s{2,}(REG_[A-Z_]+)\s{2,}(.*)$/.exec(line) ?? /^\s{2,}(.+?)\s{2,}(REG_[A-Z_]+)\s*$/.exec(line);
    if (match && match[1] === name) return { type: match[2], data: (match[3] ?? "").trim() };
  }
  return null;
}

function windowsEntry({ reg = runReg, name = ENTRY_NAME, legacyName = LEGACY_ENTRY_NAME }) {
  async function readValue(valueName) {
    const value = registryValue((await reg(["query", RUN_KEY, "/v", valueName])).stdout, valueName);
    if (!value) return null;
    // Task Manager's Startup apps records "disabled" here: first byte odd.
    const approved = registryValue((await reg(["query", APPROVED_KEY, "/v", valueName])).stdout, valueName);
    const switchedOff = approved?.type === "REG_BINARY" && /^[0-9A-F]{2}/i.test(approved.data) && (parseInt(approved.data.slice(0, 2), 16) & 1) === 1;
    return { command: value.data, switchedOffElsewhere: switchedOff, approved };
  }
  async function removeValue(valueName) {
    await reg(["delete", RUN_KEY, "/v", valueName, "/f"]);
    await reg(["delete", APPROVED_KEY, "/v", valueName, "/f"]);
  }
  const hasLegacy = legacyName && legacyName !== name;
  return {
    // { command, switchedOffElsewhere, legacy? } or null. legacy: found only
    // under the name from before the rename.
    async read() {
      const found = await readValue(name);
      if (found || !hasLegacy) return found && { command: found.command, switchedOffElsewhere: found.switchedOffElsewhere };
      const old = await readValue(legacyName);
      return old && { command: old.command, switchedOffElsewhere: old.switchedOffElsewhere, legacy: true };
    },
    async write(command) {
      await this.rewrite(command);
      // Switched off in Task Manager earlier: turning it on here means on.
      await reg(["delete", APPROVED_KEY, "/v", name, "/f"]);
      if (hasLegacy) await removeValue(legacyName);
    },
    // The command alone: Task Manager's switch stays as the user left it.
    async rewrite(command) {
      if (!(await reg(["add", RUN_KEY, "/v", name, "/t", "REG_SZ", "/d", windowsCommandLine(command), "/f"])).ok) {
        throw new Error("Windows did not let Wingman add its sign-in entry (HKCU Run key).");
      }
    },
    // Moves the entry from the old name to the new one as it is: same
    // command, and Task Manager's on/off switch carried over.
    async migrate() {
      const old = hasLegacy && await readValue(legacyName);
      if (!old) return false;
      if (!(await reg(["add", RUN_KEY, "/v", name, "/t", "REG_SZ", "/d", old.command, "/f"])).ok) return false;
      if (old.approved?.type === "REG_BINARY") await reg(["add", APPROVED_KEY, "/v", name, "/t", "REG_BINARY", "/d", old.approved.data, "/f"]);
      await removeValue(legacyName);
      return true;
    },
    async remove() {
      await removeValue(name);
      if (hasLegacy) await removeValue(legacyName);
      if (await this.read()) throw new Error("Windows did not let Wingman remove its sign-in entry (HKCU Run key).");
    },
    expected: windowsCommandLine,
  };
}

// --- Files: Linux autostart and macOS LaunchAgents ------------------------------

function writeFileAtomically(path, text) {
  writeWholeFile(path, text, { mode: 0o644, directoryMode: 0o777 });
}

function readFileOrNull(path) {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

// An Exec= argument (Desktop Entry Specification): quoted, with ", `, $
// and \ escaped, and % doubled.
const desktopArgument = (part) => `"${part.replace(/[\\"`$]/g, (character) => `\\${character}`).replace(/%/g, "%%")}"`;

export function desktopEntryText(command) {
  return ["[Desktop Entry]", "Type=Application", `Name=${ENTRY_NAME}`,
    "Comment=Runs Wingman's scheduled tasks and bots while Wingman is closed",
    `Exec=${command.map(desktopArgument).join(" ")}`, "Terminal=false", "NoDisplay=true", "X-GNOME-Autostart-enabled=true", ""].join("\n");
}

function linuxEntry({ home, env }) {
  // The spec ignores a relative XDG_CONFIG_HOME. isAbsolute: on Linux, a
  // leading "/"; a test run on Windows passes its own kind of folder.
  const base = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, ".config");
  const path = join(base, "autostart", "edith-scheduler.desktop");
  return {
    path,
    async read() {
      const text = readFileOrNull(path);
      if (text === null) return null;
      return { command: /^Exec=(.*)$/m.exec(text)?.[1] ?? "", switchedOffElsewhere: /^(Hidden=true|X-GNOME-Autostart-enabled=false)$/m.test(text) };
    },
    async write(command) { writeFileAtomically(path, desktopEntryText(command)); },
    // The Exec line alone: a desktop's own switch for the entry (Hidden,
    // X-GNOME-Autostart-enabled) stays as the user left it.
    async rewrite(command) {
      const text = readFileOrNull(path) ?? "";
      const exec = `Exec=${command.map(desktopArgument).join(" ")}`;
      writeFileAtomically(path, /^Exec=.*$/m.test(text) ? text.replace(/^Exec=.*$/m, () => exec) : desktopEntryText(command));
    },
    async remove() { rmSync(path, { force: true }); },
    expected: (command) => command.map(desktopArgument).join(" "),
  };
}

const xml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function launchAgentText(command, home, { interactive = false } = {}) {
  return ['<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">', "<dict>",
    "  <key>Label</key>", `  <string>${LAUNCH_AGENT_LABEL}</string>`,
    "  <key>ProgramArguments</key>", "  <array>", ...command.map((part) => `    <string>${xml(part)}</string>`), "  </array>",
    "  <key>WorkingDirectory</key>", `  <string>${xml(home)}</string>`,
    "  <key>RunAtLoad</key>", "  <true/>",
    "  <key>ProcessType</key>", `  <string>${interactive ? "Interactive" : "Background"}</string>`,
    "</dict>", "</plist>", ""].join("\n");
}

function macEntry({ home }) {
  const path = join(home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`);
  return {
    path,
    async read() {
      const text = readFileOrNull(path);
      if (text === null) return null;
      const parts = [...(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] ?? "").matchAll(/<string>([\s\S]*?)<\/string>/g)].map((match) => match[1]);
      return { command: parts.join("\n"), switchedOffElsewhere: false };
    },
    // The desktop in the menu bar is an app the user sees, not a background job.
    async write(command) { writeFileAtomically(path, launchAgentText(command, home, { interactive: command.includes(HIDDEN_FLAG) })); },
    // A LaunchAgent file has no switch of its own to keep.
    async rewrite(command) { await this.write(command); },
    async remove() { rmSync(path, { force: true }); },
    expected: (command) => command.map(xml).join("\n"),
  };
}

// --- The switch ---------------------------------------------------------------------

// options: platform, node (the program that runs the launcher: WINGMAN_NODE,
// set by the launcher; src/launcher-executable.js), root (the install folder, not a versions/<commit> one), home,
// env (where XDG_CONFIG_HOME is read; for tests), reg (Windows registry
// runner, for tests), spawn (for tests).
export function createSignInStart({ platform = process.platform, node = readEnv(process.env, "NODE"), root, home = homedir(), env = process.env, reg, entryName = ENTRY_NAME, spawnProcess = spawn } = {}) {
  const entry = platform === "win32" ? windowsEntry({ reg, name: entryName }) : platform === "linux" ? linuxEntry({ home, env }) : platform === "darwin" ? macEntry({ home }) : null;
  const command = node && root ? signInCommand({ node, root, platform }) : null;

  // { supported, enabled, reason?, current?, switchedOffElsewhere?, running, tray }
  // enabled: the entry exists. current: it runs this install's launcher with
  // this Node.js. running: a background scheduler is running now (on Windows
  // and macOS, Wingman in the tray). tray: where the entry starts Wingman
  // ("the notification area", "the menu bar"), or null where it starts the
  // background scheduler (Linux).
  async function status() {
    const running = Boolean(runningDaemon());
    const tray = hasTray(platform) ? trayPlace(platform) : null;
    if (!entry) return { supported: false, enabled: false, reason: "Not available on this operating system.", running, tray };
    const found = await entry.read();
    const base = { supported: Boolean(command), enabled: Boolean(found), running, tray,
      ...(found ? { current: Boolean(command) && found.command === entry.expected(command), switchedOffElsewhere: found.switchedOffElsewhere } : {}) };
    return command ? base : { ...base, reason: NO_NODE };
  }

  async function enable() {
    if (!entry) throw new Error("Not available on this operating system.");
    if (!command) throw new Error(NO_NODE);
    setBackgroundWanted(true);
    await entry.write(command);
    return status();
  }

  // The entry goes, and a background scheduler it started stops by itself
  // once it is between runs (src/cli.js).
  async function disable() {
    setBackgroundWanted(false);
    if (entry) await entry.remove();
    return status();
  }

  // The window is closing with the switch on: start the background scheduler
  // now rather than at the next sign-in. It takes over the scheduler lock once
  // this window lets it go. Nothing starts when one is already running, or
  // where the entry starts the desktop: there Wingman stays in the tray
  // itself while it has work (src/desktop/tray-host.js).
  function startNow() {
    if (!command || hasTray(platform) || !backgroundWanted() || runningDaemon()) return false;
    const [executable, ...args] = command;
    // The desktop runtime starts it as Node at once (the Run value cannot set the variable).
    const child = spawnProcess(executable, args, { detached: true, stdio: "ignore", windowsHide: true, cwd: home, env: asNodeEnvironment(executable) });
    child.on?.("error", () => {});
    child.unref?.();
    return true;
  }

  // At startup: an entry that points elsewhere (Node.js moved, or an
  // older install folder) is rewritten for this install, while the switch is
  // on, and one under the name from before the rename to Wingman is moved to
  // the new name. Never creates an entry the user did not turn on, and never
  // turns one back on that they switched off in Task Manager or their
  // desktop's settings: only enable() does that (#681).
  async function repair() {
    if (!entry || !command || !backgroundWanted()) return false;
    const found = await entry.read();
    if (!found) return false;
    const moved = found.legacy ? await entry.migrate() : false;
    if (found.command === entry.expected(command)) return moved;
    await entry.rewrite(command);
    return true;
  }

  return { status, enable, disable, startNow, repair, paths: entry?.path ? { entry: entry.path } : {} };
}
