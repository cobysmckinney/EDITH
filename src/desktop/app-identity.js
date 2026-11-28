// Wingman's own identity on the desktop: its icon, and on Windows its
// AppUserModelID, which the window, the taskbar, a pin and notifications use.
//
// Wingman runs from source with Node.js: the thing a shortcut or a taskbar pin
// starts is always `node <install folder>\src\main.js desktop --detach`
// (--detach: the Node console closes once the window is up). Windows shows a
// notification from an app without a package only when a Start Menu shortcut
// carries the app's AppUserModelID. scripts/install-edith.ps1 makes the
// shortcuts; the desktop adds the ID and the icon to the current user's
// shortcuts that run this install, and changes nothing else about them.
//
// Wingman was called EDITH before 5.5. The AppUserModelID, the icon files'
// names and ~/.edith keep the old name so existing installs, pins and
// notification settings carry on; a shortcut an earlier version made
// (EDITH.lnk) is renamed to Wingman.lnk and gets the new icon.
import { copyFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const APP_USER_MODEL_ID = "EDITH.Desktop";
export const ICON_ICO = fileURLToPath(new URL("./icons/edith.ico", import.meta.url));
export const ICON_PNG = fileURLToPath(new URL("./icons/edith.png", import.meta.url));
export const SHORTCUT = "Wingman.lnk";
// The name versions before 5.5 gave their shortcuts.
export const OLD_SHORTCUT = "EDITH.lnk";
export const SHORTCUT_DESCRIPTION = "Wingman desktop (runs from source with Node.js)";
// The copies in ~/.edith that shortcuts and menu entries point at. A new
// name, not the one earlier versions used: Windows caches a shortcut's icon
// by path, so the old path would keep showing the old icon.
export const STABLE_ICON_NAME = "wingman.ico";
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

// What a taskbar pin runs: the install folder's launcher, detached.
export function launcherArguments(root) {
  return [join(root, "src", "main.js"), "desktop", "--detach"];
}
export function relaunchCommandLine({ node, root }) {
  return [node, ...launcherArguments(root)].map(quoteWindowsArgument).join(" ");
}

const samePath = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
const LAUNCH_ARGUMENTS = /^\s*(?:"([^"]+)"|(\S+))\s+desktop(?:\s+--detach)?\s*$/i;

// Whether a shortcut (Electron's readShortcutLink) starts this install:
// node running <launcherRoot>\src\main.js desktop, nothing else.
export function startsThisInstall(link, launcherRoot) {
  if (!link || typeof link.target !== "string" || !/^node(?:\.exe)?$/i.test(basename(link.target))) return false;
  const match = LAUNCH_ARGUMENTS.exec(String(link.args ?? ""));
  return Boolean(match) && samePath(match[1] ?? match[2], join(launcherRoot, "src", "main.js"));
}

// The changes that bring one of this install's shortcuts up to date, or null:
// the ID, the icon, --detach and a description that still says EDITH. Its
// target stays node and its script stays this install's src\main.js.
export function shortcutUpdate(link, { launcherRoot, icon, appId = APP_USER_MODEL_ID }) {
  if (!startsThisInstall(link, launcherRoot)) return null;
  const update = {};
  if (/\bEDITH\b/.test(String(link.description ?? ""))) update.description = SHORTCUT_DESCRIPTION;
  if (!/--detach\s*$/i.test(String(link.args))) update.args = launcherArguments(launcherRoot).map(quoteWindowsArgument).join(" ");
  if (link.appUserModelId !== appId) update.appUserModelId = appId;
  if (icon && (!link.icon || !samePath(link.icon, icon))) Object.assign(update, { icon, iconIndex: 0 });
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

// Brings the current user's shortcuts (folders: Desktop and Start Menu
// Programs) up to date with Electron's shell, and reports whether a Start Menu
// shortcut now carries the ID (Windows then shows Wingman's notifications).
// otherFolders are only read (the all-users folders, writable by
// administrators only). pinFolders (the taskbar's pinned shortcuts) only get
// the ID and the icon: renaming a pin would unpin it. Each step is best effort.
export function refreshShortcuts({ shell, folders, startMenuFolders, otherFolders = [], pinFolders = [], launcherRoot, icon, appId = APP_USER_MODEL_ID }) {
  const read = (path) => { try { return existsSync(path) ? shell.readShortcutLink(path) : null; } catch { return null; } };
  let registered = false, updated = 0;
  for (const folder of folders) {
    if (renameOldShortcut(folder, { read, launcherRoot })) updated++;
    const path = join(folder, SHORTCUT);
    const link = read(path);
    const update = link && shortcutUpdate(link, { launcherRoot, icon, appId });
    let current = link;
    if (update) {
      try { if (shell.writeShortcutLink(path, "update", update)) { updated++; current = { ...link, ...update }; } } catch { /* left as it was */ }
    }
    if (startMenuFolders.some((menu) => samePath(menu, folder)) && current?.appUserModelId === appId && startsThisInstall(current, launcherRoot)) registered = true;
  }
  for (const folder of otherFolders) {
    for (const name of [SHORTCUT, OLD_SHORTCUT]) {
      const link = read(join(folder, name));
      if (link?.appUserModelId === appId && startsThisInstall(link, launcherRoot)) registered = true;
    }
  }
  for (const folder of pinFolders) {
    const path = join(folder, OLD_SHORTCUT);
    const link = read(path);
    const update = link && shortcutUpdate(link, { launcherRoot, icon, appId });
    if (!update) continue;
    delete update.description;
    try { if (Object.keys(update).length && shell.writeShortcutLink(path, "update", update)) updated++; } catch { /* left as it was */ }
  }
  return { registered, updated };
}

// Linux: the applications-menu entry scripts/install-edith.sh wrote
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
