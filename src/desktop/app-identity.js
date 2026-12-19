// A shortcut or pin starts this install's launcher with the approved
// runtime. Keep the Windows app ID and pin filenames for existing taskbar
// pins and notifications. Only update links that start this installation.
import { copyFileSync, existsSync, lstatSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isElectronExecutable, samePath } from "../launcher-executable.js";
import { readEnv } from "../env-names.js";

export const APP_USER_MODEL_ID = "EDITH.Desktop";
export const ICON_ICO = fileURLToPath(new URL("./icons/orion.ico", import.meta.url));
export const ICON_PNG = fileURLToPath(new URL("./icons/orion.png", import.meta.url));
const SHORTCUT = "Orion.lnk";
const EARLIER_SHORTCUTS = ["Wingman.lnk", "EDITH.lnk"];
const SHORTCUTS = [SHORTCUT, ...EARLIER_SHORTCUTS];
const LAUNCHER_COMMANDS = SHORTCUTS.map(name => name.replace(/\.lnk$/, ".cmd"));
export const WINDOWS_LAUNCHERS = Object.freeze([...SHORTCUTS, ...LAUNCHER_COMMANDS]);
export const SHORTCUT_DESCRIPTION = "Orion desktop";
// The copies in the data folder that shortcuts and menu entries point at. A new
// name, not the one earlier versions used: Windows caches a shortcut's icon
// by path, so the old path would keep showing the old icon.
const STABLE_ICON_NAME = "orion.ico";
export const STABLE_PNG_NAME = "orion.png";

const sameSize = (a, b) => { try { return statSync(a).size === statSync(b).size; } catch { return false; } };

const sameFile = (a, b) => sameSize(a, b) && readFileSync(a).equals(readFileSync(b));

// The icon a shortcut or a pin points at must outlast this release: updates
// install side by side and old releases are removed, and the launcher
// folder keeps the icon of the release first installed. So this release's
// icon is copied into the data folder and refreshed when a release brings a new
// one. Returns null when the copy cannot be made.
export function stableIconPath({ configDir, source = ICON_ICO, name = STABLE_ICON_NAME }) {
  const copy = join(configDir, name);
  try {
    if (!sameFile(source, copy)) copyFileSync(source, copy);
    return copy;
  } catch { return null; }
}

// Windows command-line quoting for one argument (CommandLineToArgvW rules).
export function quoteWindowsArgument(value) {
  const text = String(value);
  if (text && !/[\s"]/.test(text)) return text;
  return `"${text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

// What a shortcut or taskbar pin runs: the install folder's launcher. Node
// is told to detach (its console closes once the window is up); the desktop
// runtime has no console.
function launcherArguments(root, executable) {
  return [join(root, "src", "main.js"), "desktop", ...(isElectronExecutable(executable) ? [] : ["--detach"])];
}
export function relaunchCommandLine({ node, root }) {
  return [node, ...launcherArguments(root, node)].map(quoteWindowsArgument).join(" ");
}

const LAUNCH_ARGUMENTS = /^\s*(?:"([^"]+)"|(\S+))\s+desktop(?:\s+--detach)?\s*$/i;

const LAUNCHERS = /^(?:node|electron)(?:\.exe)?$/i;

// Whether a shortcut (Electron's readShortcutLink) starts this install:
// node or the desktop runtime (electron.exe) running
// <launcherRoot>\src\main.js desktop, nothing else.
export function startsThisInstall(link, launcherRoot) {
  if (!link || typeof link.target !== "string" || !LAUNCHERS.test(basename(link.target))) return false;
  const match = LAUNCH_ARGUMENTS.exec(String(link.args ?? ""));
  return Boolean(match) && samePath(match[1] ?? match[2], join(launcherRoot, "src", "main.js"));
}

// Whether a file's path reaches it through a link: its folder is a link or
// junction, as ~/.edith is after the data folder's move (#765). Such an icon
// path is the same file today, but is re-pointed at the folder itself, so the
// shortcut keeps its icon if the link is ever removed.
function reachedThroughLink(path) {
  try { return lstatSync(dirname(String(path))).isSymbolicLink(); } catch { return false; }
}

// The changes that bring one of this install's shortcuts up to date, or null:
// the ID, the icon, --detach for node and a description that still says
// an earlier name. Its script stays this install's src\main.js. launcher (Windows: the
// desktop runtime this desktop runs on) becomes its target when it starts
// another program: node.exe, or a runtime an update replaced.
export function shortcutUpdate(link, { launcherRoot, icon, appId = APP_USER_MODEL_ID, launcher = null }) {
  if (!startsThisInstall(link, launcherRoot)) return null;
  const update = {};
  if (launcher && !samePath(link.target, launcher)) {
    Object.assign(update, { target: launcher, args: launcherArguments(launcherRoot, launcher).map(quoteWindowsArgument).join(" "), description: SHORTCUT_DESCRIPTION });
  }
  if (/\b(?:EDITH|Wingman)\b/.test(String(link.description ?? ""))) update.description = SHORTCUT_DESCRIPTION;
  if (!update.target && !isElectronExecutable(link.target) && !/--detach\s*$/i.test(String(link.args))) {
    update.args = launcherArguments(launcherRoot, link.target).map(quoteWindowsArgument).join(" ");
  }
  if (link.appUserModelId !== appId) update.appUserModelId = appId;
  if (icon && (!link.icon || !samePath(link.icon, icon) || reachedThroughLink(link.icon))) Object.assign(update, { icon, iconIndex: 0 });
  return Object.keys(update).length ? update : null;
}

// Preserve shortcut metadata. Retire a duplicate only if both shortcuts
// launch this install. A collision with another program leaves both alone.
function renameOldShortcut(folder, previous, { read, launcherRoot }) {
  const oldPath = join(folder, previous), path = join(folder, SHORTCUT);
  const old = read(oldPath);
  if (!old || !startsThisInstall(old, launcherRoot)) return false;
  try {
    if (!existsSync(path)) renameSync(oldPath, path);
    else if (startsThisInstall(read(path), launcherRoot)) unlinkSync(oldPath);
    else return false;
    return true;
  } catch { return false; }
}

// A shortcut that starts another program is written anew (Electron's
// "replace"): an update would keep the minimized window node.exe's console
// was given, and Windows would then start the desktop's window minimized.
function writeShortcut(shell, path, link, update) {
  if (!update.target) return shell.writeShortcutLink(path, "update", update);
  const next = { ...link, ...update };
  const fields = { target: next.target, args: next.args, cwd: next.cwd, description: next.description, icon: next.icon, iconIndex: next.iconIndex,
    appUserModelId: next.appUserModelId, toastActivatorClsid: next.toastActivatorClsid };
  return shell.writeShortcutLink(path, "replace", Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== "")));
}

// Brings the current user's shortcuts (folders: Desktop and Start Menu
// Programs) up to date with Electron's shell, and reports whether a Start Menu
// shortcut now carries the ID (Windows then shows Orion’s notifications).
// otherFolders are only read (the all-users folders, writable by
// administrators only). pinFolders (the taskbar's pinned shortcuts) only get
// the ID, the icon and the launcher: renaming a pin would unpin it.
// launcher: see shortcutUpdate. Each step is best effort.
export function refreshShortcuts({ shell, folders, startMenuFolders, otherFolders = [], pinFolders = [], launcherRoot, icon, appId = APP_USER_MODEL_ID, launcher = null }) {
  const read = (path) => { try { return lstatSync(path).isFile() ? shell.readShortcutLink(path) : null; } catch { return null; } };
  let registered = false, updated = 0;
  for (const folder of folders) {
    for (const name of EARLIER_SHORTCUTS) {
      if (renameOldShortcut(folder, name, { read, launcherRoot })) updated++;
    }
    // A name collision may leave a working shortcut under an earlier name.
    // Keep its target, icon and notification registration current too.
    for (const name of SHORTCUTS) {
      const path = join(folder, name);
      let link = read(path);
      if (!startsThisInstall(link, launcherRoot)) continue;
      const update = shortcutUpdate(link, { launcherRoot, icon, appId, launcher });
      if (update) {
        try { if (writeShortcut(shell, path, link, update)) { updated++; link = { ...link, ...update }; } } catch { /* left as it was */ }
      }
      if (link.appUserModelId === appId && startMenuFolders.some(menu => samePath(menu, folder))) registered = true;
    }
  }
  for (const folder of otherFolders) {
    for (const name of SHORTCUTS) {
      const link = read(join(folder, name));
      if (link?.appUserModelId === appId && startsThisInstall(link, launcherRoot)) registered = true;
    }
  }
  // Pins can still carry either earlier name (#680).
  for (const folder of pinFolders) {
    for (const name of SHORTCUTS) {
      const path = join(folder, name);
      const link = read(path);
      const update = link && shortcutUpdate(link, { launcherRoot, icon, appId, launcher });
      if (!update) continue;
      delete update.description;
      try { if (Object.keys(update).length && shell.writeShortcutLink(path, "update", update)) updated++; } catch { /* left as it was */ }
    }
  }
  return { registered, updated };
}

// Fallback where the Windows installer cannot write a shortcut.
const LAUNCHER_START = /^start "[^"]*"(?: \/min)? "([^"]+)" "([^"]+)" desktop(?: --detach)?\s*$/im;

export function launcherCommandText({ executable, launcherRoot }) {
  return ["@echo off", "set ELECTRON_RUN_AS_NODE=", 'cd /d "%USERPROFILE%"', `start "Orion" "${executable}" "${join(launcherRoot, "src", "main.js")}" desktop`, ""].join("\r\n");
}

// Points this install's launcher files in folders (Desktop and Start Menu
// Programs) at executable, the runtime this desktop runs on, as
// refreshShortcuts does for shortcuts (#680). A file keeps its name. Only one
// that starts this install with another program is rewritten; a .cmd file
// cannot hold characters outside ASCII, so such a path is left to the
// installer. Returns how many were rewritten.
export function refreshLauncherCommands({ folders, launcherRoot, executable }) {
  if (/[^\x20-\x7E]/.test(`${executable}${launcherRoot}`)) return 0;
  let updated = 0;
  for (const path of folders.flatMap((folder) => LAUNCHER_COMMANDS.map((name) => join(folder, name)))) {
    try {
      if (!lstatSync(path).isFile()) continue;
      const text = readFileSync(path, "utf8");
      const match = LAUNCHER_START.exec(text);
      if (!match || !LAUNCHERS.test(basename(match[1])) || !samePath(match[2], join(launcherRoot, "src", "main.js"))) continue;
      const current = launcherCommandText({ executable, launcherRoot });
      if (text === current) continue;
      writeFileSync(path, current);
      updated++;
    } catch { /* not there, or left as it was */ }
  }
  return updated;
}

// Keep both old commands available to scripts and earlier releases.
export const TERMINAL_COMMAND_NAMES = Object.freeze(["orion", "wingman", "edith"]);

export function terminalCommandPath(env = process.env, name = "orion") {
  const directory = readEnv(env, "BIN_DIR")?.trim() || (env.LOCALAPPDATA?.trim() ? join(env.LOCALAPPDATA.trim(), "Microsoft", "WindowsApps") : null);
  return directory ? join(directory, `${name}.cmd`) : null;
}

export function posixCommandPath(env, home, name = "orion") {
  return join(readEnv(env, "BIN_DIR")?.trim() || join(home, ".local", "bin"), name);
}

// This exact ownership line is also recognized by the 6.4 installer.
export function terminalCommandText({ executable, launcherRoot }) {
  return ["@echo off", "rem Wingman's terminal interface, on the desktop runtime's own Node.js (scripts\\install-edith.ps1).",
    "setlocal", "set ELECTRON_RUN_AS_NODE=1", `"${executable}" "${join(launcherRoot, "src", "main.js")}" %*`, "exit /b %ERRORLEVEL%", ""].join("\r\n");
}

// Points one of this install's terminal commands at executable (the runtime
// this desktop runs on). Only a command that runs this install is changed; returns
// true when it was rewritten.
export function refreshTerminalCommand({ path, launcherRoot, executable }) {
  let text;
  try {
    if (!lstatSync(path).isFile()) return false;
    text = readFileSync(path, "utf8");
  } catch { return false; }
  if (!commandRunsInstall(text, launcherRoot, "win32")) return false;
  const next = terminalCommandText({ executable, launcherRoot });
  if (next === text || /[^\x20-\x7E\r\n]/.test(next)) return false;
  try { writeFileSync(path, next); return true; } catch { return false; }
}

// Whether a terminal command's text runs the launcher at launcherRoot. On
// Windows paths are compared without case; install.sh writes them with
// printf %q, so a backslash before a character is read away first.
export function commandRunsInstall(text, launcherRoot, platform = process.platform) {
  const main = join(launcherRoot, "src", "main.js");
  if (platform === "win32") {
    const match = /^"([^"]+)" "([^"]+)" %\*\s*$/im.exec(text);
    return !!match && LAUNCHERS.test(match[1].split(/[\\/]/).pop()) && match[2].toLowerCase() === main.toLowerCase();
  }
  const command = /^exec (.+) "\$@"\s*$/m.exec(text)?.[1];
  return !!command && command.replace(/\\(.)/g, "$1").endsWith(" " + main);
}

// Add the new command only where the user installed an older one. Unix
// wrappers keep their shell quoting, permissions and runtime override.
export function addOrionCommand({ paths, launcherRoot, text = null, platform = process.platform }) {
  if (!paths?.orion || existsSync(paths.orion)) return false;
  for (const from of [paths.wingman, paths.edith]) {
    if (!from) continue;
    try {
      const info = lstatSync(from);
      if (!info.isFile()) continue;
      const source = readFileSync(from, "utf8");
      if (!commandRunsInstall(source, launcherRoot, platform)) continue;
      const next = text ?? source;
      if (platform === "win32" && /[^\x20-\x7E\r\n]/.test(next)) return false;
      writeFileSync(paths.orion, next, { flag: "wx", mode: info.mode & 0o777 });
      return true;
    } catch { /* missing, unreadable, or the name is taken */ }
  }
  return false;
}

// The same aliases on upgrade and uninstall.
export function terminalCommandPaths({ env = process.env, home, platform = process.platform }) {
  return Object.fromEntries(TERMINAL_COMMAND_NAMES.map(name =>
    [name, platform === "win32" ? terminalCommandPath(env, name) : posixCommandPath(env, home, name)]));
}

// Linux: the applications-menu entry scripts/install-orion.sh writes
// (edith.desktop; the file name stays, it is the entry's ID) shows the new
// name and icon. Only an entry that runs this install is changed. Returns
// true when it was rewritten.
export function refreshMenuEntry({ path, launcherRoot, icon }) {
  let text;
  try {
    if (!lstatSync(path).isFile()) return false;
    text = readFileSync(path, "utf8");
  } catch { return false; }
  const exec = /^Exec=(.*)$/m.exec(text)?.[1] ?? "";
  if (!exec.includes(join(launcherRoot, "src", "main.js"))) return false;
  let next = text.replace(/^Name=(?:EDITH|Wingman)$/m, "Name=Orion");
  if (icon) next = next.replace(/^Icon=.*$/m, `Icon=${icon}`);
  if (next === text) return false;
  try { writeFileSync(path, next); return true; } catch { return false; }
}
