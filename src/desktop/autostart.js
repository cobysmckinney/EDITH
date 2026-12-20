// At sign-in an installed copy starts in the tray on Windows and macOS.
// Linux starts the background scheduler. Each entry uses the install
// folder's launcher so an update can switch releases without changing it.
// The installer owns HKLM. The desktop maintains only per-user entries
// and preserves a startup disable set in the operating system.
import { readEnv } from "../env-names.js";
import { execFile, spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, win32, posix } from "node:path";
import { homedir } from "node:os";
import { writeWholeFile } from "../core/store.js";
import { asNodeEnvironment } from "../launcher-executable.js";
import { backgroundWanted, enableBackground, runningDaemon } from "../scheduler-daemon.js";
import { HIDDEN_FLAG, HIDDEN_RESTART_FLAG, startsHidden, hasTray, trayPlace } from "./tray-host.js";
import { windowsSystemTool } from "../windows-system.js";

export const ENTRY_NAME = "Orion scheduler";
export const LEGACY_ENTRY_NAME = "EDITH scheduler";
export const EARLIER_ENTRIES = Object.freeze(["Wingman scheduler", LEGACY_ENTRY_NAME]);
export const RUN_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Run`;
export const APPROVED_KEY = String.raw`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run`;
export const MACHINE_RUN_KEY = String.raw`HKLM\Software\Microsoft\Windows\CurrentVersion\Run`;
export const MACHINE_APPROVED_KEY = String.raw`HKLM\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run`;
export const LAUNCH_AGENT_LABEL = "computer.ascii.edith.scheduler";
export const LINUX_DESKTOP_FILE = "edith-scheduler.desktop";
const NO_NODE = "Start Orion from its shortcut to use this; Orion then knows which program starts it.";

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

// Whether a stored sign-in command line runs this installation's src/main.js.
function commandRunsThisInstall(commandText, root, platform) {
  if (!commandText || !root) return false;
  if (platform === "win32") {
    const parts = /^\s*(?:"[^"]+"|\S+)\s+(?:"([^"]+)"|(\S+))(?:\s|$)/.exec(commandText);
    return Boolean(parts) && win32.normalize(parts[1] ?? parts[2]).toLowerCase() === win32.join(root, "src", "main.js").toLowerCase();
  }
  const launcher = posix.join(root, "src", "main.js");
  if (platform === "darwin") return commandText.split("\n")[1] === xml(launcher);
  return /^"(?:\\.|[^"\\])*"\s+("(?:\\.|[^"\\])*")(?:\s|$)/.exec(commandText)?.[1] === desktopArgument(launcher);
}

// --- Windows: the Run key ------------------------------------------------------

// A Windows command line for the Run value. Paths cannot contain quotes.
export const windowsCommandLine = (command) => command.map((part) => (/[\s"]/.test(part) ? `"${part}"` : part)).join(" ");

function runReg(args) {
  const reg = windowsSystemTool("reg.exe");
  return new Promise((resolve) => {
    execFile(reg, args, { windowsHide: true, timeout: 15_000 }, (error, stdout) => resolve({
      ok: !error, code: error?.killed ? "interrupted" : error?.code, stdout: String(stdout ?? ""),
    }));
  });
}

// The data of one registry value from `reg query` output, or null.
export function registryValue(stdout, name) {
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const match = /^\s{2,}(.+?)\s{2,}(REG_[A-Z_]+)\s{2,}(.*)$/.exec(line) ?? /^\s{2,}(.+?)\s{2,}(REG_[A-Z_]+)\s*$/.exec(line);
    if (match && match[1].toLowerCase() === name.toLowerCase()) return { type: match[2], data: (match[3] ?? "").trim() };
  }
  return null;
}

// Task Manager's Startup apps records "disabled" here: first byte odd.
function isStartupDisabled(approved) {
  return approved?.type === "REG_BINARY" && /^[0-9A-F]{2}/i.test(approved.data) && (parseInt(approved.data.slice(0, 2), 16) & 1) === 1;
}

function windowsEntry({ reg = runReg, name = ENTRY_NAME, root }) {
  // Only the installer writes HKLM. A desktop repair can change its own
  // user's entries, including ones written before the rename to Orion.
  const names = name === ENTRY_NAME ? [name, ...EARLIER_ENTRIES] : [name];
  async function read(key, valueName) {
    const { ok, code, stdout } = await reg(["query", key, "/v", valueName]);
    // reg query exits with 1 for a missing value. An interrupted command
    // or an unreadable answer must never look like a missing disable.
    if (!ok && code === 1) return null;
    const value = ok && registryValue(stdout, valueName);
    if (!value) throw new Error("Orion could not read the Windows sign-in settings.");
    return value;
  }
  async function userEntry(valueName) {
    const value = await read(RUN_KEY, valueName);
    if (!value) return null;
    const approved = await read(APPROVED_KEY, valueName);
    return { name: valueName, command: value.data, approved, switchedOffElsewhere: isStartupDisabled(approved) };
  }
  function belongsHere(found) {
    return found && commandRunsThisInstall(found.command, root, "win32");
  }
  async function installedForEveryone(expected) {
    const value = await read(MACHINE_RUN_KEY, name);
    return Boolean(value && expected && value.data.toLowerCase() === expected.toLowerCase());
  }
  // The first sidebar status and startup repair often run together. Share
  // just the outstanding scan. Drop it before repair can change a value.
  let inspecting = null;
  async function scanForRepair(expected) {
    const scan = { machine: installedForEveryone(expected), users: names.map(userEntry) };
    inspecting = scan;
    try { return await Promise.all([scan.machine, ...scan.users]); }
    finally { if (inspecting === scan) inspecting = null; }
  }
  // A disabled legacy entry must stay disabled after a rename or when the
  // machine install replaces it. Never overwrite an existing disable with an
  // enabled value and never remove the approval that applies to both scopes.
  async function keepDisabled(found) {
    return !found.switchedOffElsewhere || found.name === name ||
      (await reg(["add", APPROVED_KEY, "/v", name, "/t", "REG_BINARY", "/d", found.approved.data, "/f"])).ok;
  }
  async function removeUser(found, keepApproval = false) {
    if (!(await reg(["delete", RUN_KEY, "/v", found.name, "/f"])).ok) {
      throw new Error("Windows did not let Orion remove its sign-in entry.");
    }
    if (!keepApproval && found.approved) await reg(["delete", APPROVED_KEY, "/v", found.name, "/f"]);
  }
  return {
    async disabledAtSignIn(expected) {
      if (isStartupDisabled(await read(APPROVED_KEY, name))) return true;
      const [machine, ...previous] = await Promise.all([installedForEveryone(expected), ...names.slice(1).map(userEntry)]);
      if (previous.some(found => found?.switchedOffElsewhere && belongsHere(found))) return true;
      return machine && isStartupDisabled(await read(MACHINE_APPROVED_KEY, name));
    },
    async read(expected) {
      const scan = inspecting;
      if (await (scan?.machine ?? installedForEveryone(expected))) {
        const approvals = await Promise.all([read(MACHINE_APPROVED_KEY, name), read(APPROVED_KEY, name)]);
        return { command: expected, switchedOffElsewhere: approvals.some(isStartupDisabled) };
      }
      for (const [index, valueName] of names.entries()) {
        const found = await (scan?.users[index] ?? userEntry(valueName));
        if (found) return found;
      }
      return null;
    },
    async repair(command) {
      const expected = windowsCommandLine(command);
      // The installer can already have written the new name before the
      // desktop first opens. Fold every matching older name into it.
      const [machine, current, ...previous] = await scanForRepair(expected);
      const duplicates = (machine ? [current, ...previous] : previous).filter(belongsHere);
      const disabled = duplicates.find(found => found.switchedOffElsewhere);
      if (disabled && !current?.switchedOffElsewhere && !await keepDisabled(disabled)) return false;
      const write = !machine && current?.command !== expected;
      if (write) await this.rewrite(command);
      for (const found of duplicates) await removeUser(found, found.name === name);
      return write || duplicates.length > 0;
    },
    async rewrite(command) {
      if (!(await reg(["add", RUN_KEY, "/v", name, "/t", "REG_SZ", "/d", windowsCommandLine(command), "/f"])).ok) {
        throw new Error("Windows did not let Orion add its sign-in entry (HKCU Run key).");
      }
    },
    async remove() {
      let removed = false;
      for (const valueName of names) {
        const found = await userEntry(valueName);
        if (!belongsHere(found)) continue;
        await removeUser(found);
        removed = true;
      }
      return removed;
    },
    expected: windowsCommandLine,
  };
}

// --- Files: Linux autostart and macOS LaunchAgents ------------------------------

function writeFileAtomically(path, text) {
  writeWholeFile(path, text, { mode: 0o644, directoryMode: 0o777 });
}

function readFileOrNull(path) {
  try { return readFileSync(path, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

// An Exec= argument (Desktop Entry Specification): quoted, with ", `, $
// and \ escaped, and % doubled.
const desktopArgument = (part) => `"${part.replace(/[\\"`$]/g, (character) => `\\${character}`).replace(/%/g, "%%")}"`;

export function desktopEntryText(command) {
  return ["[Desktop Entry]", "Type=Application", `Name=${ENTRY_NAME}`,
    "Comment=Runs Orion's scheduled tasks while Orion is closed",
    `Exec=${command.map(desktopArgument).join(" ")}`, "Terminal=false", "NoDisplay=true", "X-GNOME-Autostart-enabled=true", ""].join("\n");
}

function linuxEntry({ home, env }) {
  // The spec ignores a relative XDG_CONFIG_HOME. isAbsolute: on Linux, a
  // leading "/"; a test run on Windows passes its own kind of folder.
  const base = env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(home, ".config");
  const path = join(base, "autostart", LINUX_DESKTOP_FILE);
  return {
    path,
    async read() {
      const text = readFileOrNull(path);
      if (text === null) return null;
      return { command: /^Exec=(.*)$/m.exec(text)?.[1] ?? "", switchedOffElsewhere: /^(Hidden=true|X-GNOME-Autostart-enabled=false)$/m.test(text) };
    },
    // The Exec line alone: a desktop's own switch for the entry (Hidden,
    // X-GNOME-Autostart-enabled) stays as the user left it.
    async rewrite(command) {
      const text = readFileOrNull(path) ?? "";
      const exec = `Exec=${command.map(desktopArgument).join(" ")}`;
      if (/^Exec=.*$/m.test(text)) writeFileAtomically(path, text.replace(/^Exec=.*$/m, () => exec));
      else if (/^\[Desktop Entry\]$/m.test(text)) writeFileAtomically(path, text.replace(/^\[Desktop Entry\]$/m, () => `[Desktop Entry]\n${exec}`));
      else writeFileAtomically(path, desktopEntryText(command));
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
    async rewrite(command) { writeFileAtomically(path, launchAgentText(command, home, { interactive: command.includes(HIDDEN_FLAG) })); },
    async remove() { rmSync(path, { force: true }); },
    expected: (command) => command.map(xml).join("\n"),
  };
}

// --- Sign-in registration ---------------------------------------------------------------------

// options: platform, node (the program that runs the launcher: ORION_NODE,
// set by the launcher; src/launcher-executable.js), root (the install folder, not a versions/<commit> one), home,
// env (where XDG_CONFIG_HOME is read; for tests), reg (Windows registry
// runner, for tests), spawn (for tests).
export function createSignInStart({ platform = process.platform, node = readEnv(process.env, "NODE"), root, home = homedir(), env = process.env, reg, entryName = ENTRY_NAME, spawnProcess = spawn } = {}) {
  const entry = platform === "win32" ? windowsEntry({ reg, name: entryName, root }) : platform === "linux" ? linuxEntry({ home, env }) : platform === "darwin" ? macEntry({ home }) : null;
  const command = node && root ? signInCommand({ node, root, platform }) : null;

  // { supported, enabled, reason?, current?, switchedOffElsewhere?, running, tray }
  // enabled: the entry exists. current: it runs this install's launcher with
  // this Node.js. running: a background scheduler is running now (on Windows and macOS, Orion in the
  // tray). tray: where the entry starts Orion ("the notification area",
  // "the menu bar"), or null where it starts the background scheduler (Linux).
  async function status() {
    const running = Boolean(runningDaemon());
    const tray = hasTray(platform) ? trayPlace(platform) : null;
    if (!entry) return { supported: false, enabled: false, reason: "Not available on this operating system.", running, tray };
    if (!command) return { supported: false, enabled: false, running, tray, reason: NO_NODE };
    const found = await entry.read(entry.expected(command));
    return { supported: true, enabled: Boolean(found), running, tray,
      ...(found ? { current: found.command === entry.expected(command), switchedOffElsewhere: found.switchedOffElsewhere } : {}) };
  }

  // On Linux the background scheduler takes over the lock once
  // this window lets it go. Nothing starts when one is already running, or
  // where the entry starts the desktop: there Orion stays in the tray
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

  // The desktop calls this only from an installed copy. The state record
  // lets the scheduler and older launchers recognize an active sign-in entry.
  async function repair() {
    if (!entry || !command) return false;
    let changed = false;
    if (platform === "win32") changed = await entry.repair(command);
    else if ((await entry.read())?.command !== entry.expected(command)) {
      await entry.rewrite(command);
      changed = true;
    }
    if (!backgroundWanted()) await enableBackground();
    return changed;
  }

  // HKLM sign-in may still invoke the launcher when only this user's
  // startup entry is disabled. Check before starting the scheduler. A hidden
  // restart is a continuation of an already running app.
  async function shouldSkipSignIn(argv = process.argv) {
    if (platform !== "win32" || !command || !startsHidden(argv) || argv.includes(HIDDEN_RESTART_FLAG)) return false;
    try { return await entry.disabledAtSignIn(entry.expected(command)); }
    catch { return true; } // A manual launch can still retry the repair.
  }

  return { status, startNow, repair, shouldSkipSignIn };
}

// Remove only a launcher belonging to the copy being uninstalled.
export async function removeUserSignInEntry({ root, home = homedir(), env = process.env, platform = process.platform, reg } = {}) {
  if (!root) return false;
  if (platform === "win32") return windowsEntry({ reg, root }).remove();
  const entry = platform === "linux" ? linuxEntry({ home, env }) : platform === "darwin" ? macEntry({ home }) : null;
  if (!entry || !commandRunsThisInstall((await entry.read())?.command, root, platform)) return false;
  await entry.remove();
  return true;
}
