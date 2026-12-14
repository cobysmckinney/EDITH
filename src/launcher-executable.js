// The program that runs the install folder's launcher (src/main.js).
//
// On Windows that is the desktop runtime itself: the pinned, signed
// electron.exe contains Node.js, and with ELECTRON_RUN_AS_NODE=1 it behaves
// as Node (#565). Without that variable it starts as Electron, and the
// launcher then runs inside Electron's main process (the shortcuts, a
// taskbar pin and the sign-in entry, which cannot set a variable; see
// src/desktop/electron-launcher.js). On macOS and Linux it is Node.js.
//
// WINGMAN_NODE (or EDITH_NODE, the name an older release reads and sets;
// src/env-names.js) names this program for the desktop: the desktop starts the launcher
// with it again for "Restart to update", the taskbar pin and the sign-in
// entry. Node built-ins only.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

// Whether a path names an Electron executable (electron.exe on Windows),
// which needs ELECTRON_RUN_AS_NODE to run a script as Node.
export function isElectronExecutable(path) {
  const name = String(path ?? "").split(/[\\/]/).pop();
  return /^electron(?:\.exe)?$/i.test(name);
}

// The environment that makes executable run a script as Node.js.
export function asNodeEnvironment(executable, env = process.env) {
  return isElectronExecutable(executable) ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : { ...env };
}

// Whether this process is Electron's main process (not Electron run as Node).
export function insideElectronMain(proc = process) {
  return Boolean(proc.versions?.electron) && proc.type === "browser";
}

// Whether two paths name the same file: real paths where both exist, so a
// short (8.3) name and a long one, or a link, compare equal; else the
// paths themselves, ignoring case as Windows does.
export function samePath(a, b) {
  const real = (path) => { try { return realpathSync.native(path); } catch { return resolve(path); } };
  return real(a).toLowerCase() === real(b).toLowerCase();
}
