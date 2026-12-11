// The PowerShell resolver (src/windows-system.js): PowerShell 7 from Program
// Files when installed, else Windows PowerShell 5.1, never a pwsh from a
// folder the user can change. Pure: the file checks are stand-ins.
import test from "node:test";
import assert from "node:assert/strict";
import { powerShellHost, powerShellPath, powerShell7, windowsPowerShell } from "../src/windows-system.js";

const env = { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local",
  PATH: "C:\\Users\\someone\\bin;C:\\Users\\someone\\AppData\\Local\\Microsoft\\WindowsApps" };
const PWSH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
const DESKTOP = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const only = (...paths) => (path) => paths.includes(path);

test("PowerShell 7 in Program Files is chosen when installed", () => {
  const host = powerShellHost(env, only(PWSH, DESKTOP));
  assert.deepEqual(host, { edition: "core", image: "pwsh.exe", label: "PowerShell 7 (pwsh.exe)", path: PWSH, installed: true });
  assert.equal(powerShellPath(env, only(PWSH)), PWSH);
});

test("Windows PowerShell 5.1 is the fallback on a machine without PowerShell 7", () => {
  const host = powerShellHost(env, only(DESKTOP));
  assert.deepEqual(host, { edition: "desktop", image: "powershell.exe", label: "Windows PowerShell 5.1 (powershell.exe)", path: DESKTOP, installed: true });
});

test("with neither installed the 5.1 path is reported as not installed", () => {
  const host = powerShellHost(env, () => false);
  assert.equal(host.edition, "desktop");
  assert.equal(host.path, DESKTOP);
  assert.equal(host.installed, false);
});

test("the 64-bit Program Files (ProgramW6432) is preferred, so a 32-bit process finds the 64-bit pwsh", () => {
  const wow = { ...env, ProgramFiles: "C:\\Program Files (x86)", ProgramW6432: "C:\\Program Files" };
  assert.equal(powerShell7(wow), PWSH);
  const host = powerShellHost(wow, only(PWSH, "C:\\Program Files (x86)\\PowerShell\\7\\pwsh.exe"));
  assert.equal(host.path, PWSH);
  // Without either variable the default Program Files is used.
  assert.equal(powerShell7({}), PWSH);
  assert.equal(windowsPowerShell({}), DESKTOP);
  assert.equal(windowsPowerShell({ windir: "D:\\Win" }), "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
});

test("a pwsh only on PATH or as a Store alias in WindowsApps is never chosen", () => {
  const asked = [];
  const userFolders = only("C:\\Users\\someone\\bin\\pwsh.exe", "C:\\Users\\someone\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe", DESKTOP);
  const host = powerShellHost(env, (path) => { asked.push(path); return userFolders(path); });
  assert.equal(host.edition, "desktop");
  assert.equal(host.path, DESKTOP);
  // Only the two fixed locations are ever looked at.
  assert.deepEqual(asked, [PWSH, DESKTOP]);
  assert.equal(powerShellHost(env, only("C:\\Users\\someone\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe")).installed, false);
});
