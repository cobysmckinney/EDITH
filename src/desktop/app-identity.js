// EDITH's own identity on the desktop: its icon, and on Windows its
// AppUserModelID, which the window, the taskbar, a pin and notifications use.
//
// EDITH runs from source with Node.js: the thing a shortcut or a taskbar pin
// starts is always `node <install folder>\src\main.js desktop --detach`
// (--detach: the Node console closes once the window is up). Windows shows a
// notification from an app without a package only when a Start Menu shortcut
// carries the app's AppUserModelID. scripts/install-edith.ps1 makes the
// shortcuts; the desktop adds the ID and the icon to the current user's EDITH
// shortcuts that run this install, and changes nothing else about them.
import { copyFileSync, existsSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const APP_USER_MODEL_ID = "EDITH.Desktop";
export const ICON_ICO = fileURLToPath(new URL("./icons/edith.ico", import.meta.url));
export const ICON_PNG = fileURLToPath(new URL("./icons/edith.png", import.meta.url));
const ICON_IN_TREE = join("src", "desktop", "icons", "edith.ico");
const SHORTCUT = "EDITH.lnk";

const sameSize = (a, b) => { try { return statSync(a).size === statSync(b).size; } catch { return false; } };

// The icon a shortcut or a pin points at must outlast this release: updates
// install side by side and old releases are removed. The launcher folder's
// copy stays; an install made before the icon shipped has none, so a copy
// in ~/.edith stands in. Returns null when neither can be had.
export function stableIconPath({ launcherRoot, configDir, source = ICON_ICO }) {
  const launcherCopy = join(launcherRoot, ICON_IN_TREE);
  if (existsSync(launcherCopy)) return launcherCopy;
  const copy = join(configDir, "edith.ico");
  try {
    if (!sameSize(source, copy)) copyFileSync(source, copy);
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
// the ID, the icon, and --detach. Its target stays node and its script stays
// this install's src\main.js.
export function shortcutUpdate(link, { launcherRoot, icon, appId = APP_USER_MODEL_ID }) {
  if (!startsThisInstall(link, launcherRoot)) return null;
  const update = {};
  if (!/--detach\s*$/i.test(String(link.args))) update.args = launcherArguments(launcherRoot).map(quoteWindowsArgument).join(" ");
  if (link.appUserModelId !== appId) update.appUserModelId = appId;
  if (icon && (!link.icon || !samePath(link.icon, icon))) Object.assign(update, { icon, iconIndex: 0 });
  return Object.keys(update).length ? update : null;
}

// Brings the current user's EDITH shortcuts (folders: Desktop and Start Menu
// Programs) up to date with Electron's shell, and reports whether a Start Menu
// shortcut now carries the ID (Windows then shows EDITH's notifications).
// otherFolders are only read (the all-users folders, writable by
// administrators only). Each step is best effort.
export function refreshShortcuts({ shell, folders, startMenuFolders, otherFolders = [], launcherRoot, icon, appId = APP_USER_MODEL_ID }) {
  const read = (path) => { try { return existsSync(path) ? shell.readShortcutLink(path) : null; } catch { return null; } };
  let registered = false, updated = 0;
  for (const folder of folders) {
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
    const link = read(join(folder, SHORTCUT));
    if (link?.appUserModelId === appId && startsThisInstall(link, launcherRoot)) registered = true;
  }
  return { registered, updated };
}
