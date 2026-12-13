// Wingman's own identity on the desktop: its icon, and on Windows its
// AppUserModelID, which the window, the taskbar, a pin and notifications use.
//
// Wingman runs from source: the thing a shortcut or a taskbar pin starts is
// always the install folder's launcher, `<install folder>\src\main.js desktop`.
// On Windows the program that runs it is the desktop runtime, electron.exe
// (#565, src/desktop/electron-launcher.js); shortcuts made before that ran
// node.exe with --detach (the Node console closed once the window was up).
// Windows shows a notification from an app without a package only when a
// Start Menu shortcut carries the app's AppUserModelID.
// scripts/install-wingman.ps1 makes the shortcuts; the desktop adds the ID and
// the icon to the current user's shortcuts that run this install, and points
// them, the `wingman` and `edith` commands and the installer's .cmd
// launchers, at the runtime it runs on (a node.exe shortcut, or a runtime an
// update replaced). Beside an `edith` command that runs this install it adds
// `wingman` (#762), unless that name is taken. It changes nothing else.
//
// Wingman was called EDITH before 5.5. The AppUserModelID and the data
// folder keep the old name so existing installs, pins and notification
// settings carry on (src/legacy-names.js); a shortcut an earlier version made
// (EDITH.lnk) is renamed to Wingman.lnk and gets the new icon.
import { copyFileSync, existsSync, lstatSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isElectronExecutable, samePath } from "../launcher-executable.js";
import { readEnv } from "../env-names.js";

export const APP_USER_MODEL_ID = "EDITH.Desktop";
export const ICON_ICO = fileURLToPath(new URL("./icons/wingman.ico", import.meta.url));
export const ICON_PNG = fileURLToPath(new URL("./icons/wingman.png", import.meta.url));
const SHORTCUT = "Wingman.lnk";
// The name versions before 5.5 gave their shortcuts.
const OLD_SHORTCUT = "EDITH.lnk";
export const SHORTCUT_DESCRIPTION = "Wingman desktop";
// The copies in ~/.edith that shortcuts and menu entries point at. A new
// name, not the one earlier versions used: Windows caches a shortcut's icon
// by path, so the old path would keep showing the old icon.
const STABLE_ICON_NAME = "wingman.ico";
export const STABLE_PNG_NAME = "wingman.png";

const sameSize = (a, b) => { try { return statSync(a).size === statSync(b).size; } catch { return false; } };

const sameFile = (a, b) => sameSize(a, b) && readFileSync(a).equals(readFileSync(b));

// The icon a shortcut or a pin points at must outlast this release: updates
// install side by side and old releases are removed, and the launcher
// folder keeps the icon of the release first installed. So this release's
// icon is copied into ~/.edith, and refreshed when a release brings a new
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
// EDITH. Its script stays this install's src\main.js. launcher (Windows: the
// desktop runtime this desktop runs on) becomes its target when it starts
// another program: node.exe, or a runtime an update replaced.
export function shortcutUpdate(link, { launcherRoot, icon, appId = APP_USER_MODEL_ID, launcher = null }) {
  if (!startsThisInstall(link, launcherRoot)) return null;
  const update = {};
  if (launcher && !samePath(link.target, launcher)) {
    Object.assign(update, { target: launcher, args: launcherArguments(launcherRoot, launcher).map(quoteWindowsArgument).join(" "), description: SHORTCUT_DESCRIPTION });
  }
  if (/\bEDITH\b/.test(String(link.description ?? ""))) update.description = SHORTCUT_DESCRIPTION;
  if (!update.target && !isElectronExecutable(link.target) && !/--detach\s*$/i.test(String(link.args))) {
    update.args = launcherArguments(launcherRoot, link.target).map(quoteWindowsArgument).join(" ");
  }
  if (link.appUserModelId !== appId) update.appUserModelId = appId;
  if (icon && (!link.icon || !samePath(link.icon, icon) || reachedThroughLink(link.icon))) Object.assign(update, { icon, iconIndex: 0 });
  return Object.keys(update).length ? update : null;
}

// Renames this install's EDITH.lnk in a folder to Wingman.lnk. A rename
// keeps everything the installer set (the minimized console, the working
// folder), which writing a new shortcut through Electron would lose. When
// both exist, the old one is a leftover and goes. Returns true when the
// old shortcut was moved or removed.
function renameOldShortcut(folder, { read, launcherRoot }) {
  const oldPath = join(folder, OLD_SHORTCUT), path = join(folder, SHORTCUT);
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
// shortcut now carries the ID (Windows then shows Wingman's notifications).
// otherFolders are only read (the all-users folders, writable by
// administrators only). pinFolders (the taskbar's pinned shortcuts) only get
// the ID, the icon and the launcher: renaming a pin would unpin it.
// launcher: see shortcutUpdate. Each step is best effort.
export function refreshShortcuts({ shell, folders, startMenuFolders, otherFolders = [], pinFolders = [], launcherRoot, icon, appId = APP_USER_MODEL_ID, launcher = null }) {
  const read = (path) => { try { return existsSync(path) ? shell.readShortcutLink(path) : null; } catch { return null; } };
  let registered = false, updated = 0;
  for (const folder of folders) {
    if (renameOldShortcut(folder, { read, launcherRoot })) updated++;
    const path = join(folder, SHORTCUT);
    const link = read(path);
    const update = link && shortcutUpdate(link, { launcherRoot, icon, appId, launcher });
    let current = link;
    if (update) {
      try { if (writeShortcut(shell, path, link, update)) { updated++; current = { ...link, ...update }; } } catch { /* left as it was */ }
    }
    if (startMenuFolders.some((menu) => samePath(menu, folder)) && current?.appUserModelId === appId && startsThisInstall(current, launcherRoot)) registered = true;
  }
  for (const folder of otherFolders) {
    for (const name of [SHORTCUT, OLD_SHORTCUT]) {
      const link = read(join(folder, name));
      if (link?.appUserModelId === appId && startsThisInstall(link, launcherRoot)) registered = true;
    }
  }
  // A pin has either name: Wingman.lnk since 5.5, EDITH.lnk before (#680).
  for (const folder of pinFolders) {
    for (const name of [SHORTCUT, OLD_SHORTCUT]) {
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

// Windows: where scripts/install-wingman.ps1 may not create a .lnk it writes a
// launcher file in its place (Wingman.cmd; EDITH.cmd before 5.5). Its one
// line that starts the desktop names the program by full path.
const LAUNCHER_COMMANDS = ["Wingman.cmd", "EDITH.cmd"];
const LAUNCHER_START = /^start "[^"]*"(?: \/min)? "([^"]+)" "([^"]+)" desktop(?: --detach)?\s*$/im;

export function launcherCommandText({ executable, launcherRoot }) {
  return ["@echo off", "set ELECTRON_RUN_AS_NODE=", 'cd /d "%USERPROFILE%"', `start "Wingman" "${executable}" "${join(launcherRoot, "src", "main.js")}" desktop`, ""].join("\r\n");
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
      const match = LAUNCHER_START.exec(readFileSync(path, "utf8"));
      if (!match || !LAUNCHERS.test(basename(match[1])) || !samePath(match[2], join(launcherRoot, "src", "main.js")) || samePath(match[1], executable)) continue;
      writeFileSync(path, launcherCommandText({ executable, launcherRoot }));
      updated++;
    } catch { /* not there, or left as it was */ }
  }
  return updated;
}

// The terminal command's names: `wingman`, and `edith`, which every install
// before 27.1 made and which keeps working.
export const TERMINAL_COMMAND_NAMES = Object.freeze(["wingman", "edith"]);

// Where a Windows terminal command is (name: wingman or edith):
// WINGMAN_BIN_DIR (or EDITH_BIN_DIR), else the per-user WindowsApps folder,
// which Windows puts on every user's PATH.
export function terminalCommandPath(env = process.env, name = "edith") {
  const directory = readEnv(env, "BIN_DIR")?.trim() || (env.LOCALAPPDATA?.trim() ? join(env.LOCALAPPDATA.trim(), "Microsoft", "WindowsApps") : null);
  return directory ? join(directory, `${name}.cmd`) : null;
}

// Where the macOS and Linux terminal commands are: WINGMAN_BIN_DIR (or
// EDITH_BIN_DIR), else ~/.local/bin, as the website's install.sh puts them.
export function posixCommandPath(env, home, name = "edith") {
  return join(readEnv(env, "BIN_DIR")?.trim() || join(home, ".local", "bin"), name);
}

// Windows: the terminal commands scripts/install-wingman.ps1 writes
// (wingman.cmd and edith.cmd in a folder on PATH, with this one text). It
// runs the launcher with the desktop runtime as Node, and a console waits
// for it there (it would not for a windowed program run by hand). Its
// mark names the installer by its name before 27.1: every release's
// installer knows its own command by that exact line (src/legacy-names.js).
export function terminalCommandText({ executable, launcherRoot }) {
  return ["@echo off", "rem Wingman's terminal interface, on the desktop runtime's own Node.js (scripts\\install-edith.ps1).",
    "setlocal", "set ELECTRON_RUN_AS_NODE=1", `"${executable}" "${join(launcherRoot, "src", "main.js")}" %*`, "exit /b %ERRORLEVEL%", ""].join("\r\n");
}

// Points one of this install's terminal commands at executable (the runtime
// this desktop runs on). Only a command that runs this install is changed; returns
// true when it was rewritten.
export function refreshTerminalCommand({ path, launcherRoot, executable }) {
  let text;
  try { text = readFileSync(path, "utf8"); } catch { return false; }
  if (!text.toLowerCase().includes(`"${join(launcherRoot, "src", "main.js")}"`.toLowerCase())) return false;
  const next = terminalCommandText({ executable, launcherRoot });
  if (next === text) return false;
  try { writeFileSync(path, next); return true; } catch { return false; }
}

// Whether a terminal command's text runs the launcher at launcherRoot. On
// Windows paths are compared without case; install.sh writes them with
// printf %q, so a backslash before a character is read away first.
export function commandRunsInstall(text, launcherRoot, platform = process.platform) {
  const main = join(launcherRoot, "src", "main.js");
  if (platform === "win32") return String(text).toLowerCase().includes(`"${main}"`.toLowerCase());
  return String(text).includes(main) || String(text).replace(/\\(.)/g, "$1").includes(main);
}

// Adds the `wingman` command beside an `edith` command that runs this
// install: a copy an installer before 27.1 set up gets the new name too.
// Nothing is written when `wingman` is already there (this install's, kept
// current by refreshTerminalCommand, or another program's, left alone), or
// when `edith` is missing or another install's. paths: { wingman, edith }.
// text: the new command's text on Windows (terminalCommandText; skipped when
// a .cmd file cannot hold its characters); elsewhere `edith`'s own text.
// Returns true when it was written.
export function addWingmanCommand({ paths, launcherRoot, text = null, platform = process.platform }) {
  if (!paths?.wingman || !paths?.edith || existsSync(paths.wingman)) return false;
  let edithText;
  try { edithText = readFileSync(paths.edith, "utf8"); } catch { return false; }
  if (!commandRunsInstall(edithText, launcherRoot, platform)) return false;
  const next = text ?? edithText;
  if (platform === "win32" && /[^\x20-\x7E\r\n]/.test(next)) return false;
  try {
    // wx: never over a file that appeared meanwhile.
    writeFileSync(paths.wingman, next, { flag: "wx", mode: statSync(paths.edith).mode & 0o777 });
    return true;
  } catch { return false; }
}

// Linux: the applications-menu entry scripts/install-wingman.sh writes
// (edith.desktop; the file name stays, it is the entry's ID) shows the new
// name and icon. Only an entry that runs this install is changed. Returns
// true when it was rewritten.
export function refreshMenuEntry({ path, launcherRoot, icon }) {
  let text;
  try { text = readFileSync(path, "utf8"); } catch { return false; }
  const exec = /^Exec=(.*)$/m.exec(text)?.[1] ?? "";
  if (!exec.includes(join(launcherRoot, "src", "main.js"))) return false;
  let next = text.replace(/^Name=EDITH$/m, "Name=Wingman");
  if (icon) next = next.replace(/^Icon=.*$/m, `Icon=${icon}`);
  if (next === text) return false;
  try { writeFileSync(path, next); return true; } catch { return false; }
}
