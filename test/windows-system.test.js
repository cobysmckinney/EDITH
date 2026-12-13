// The PowerShell resolver (src/windows-system.js): PowerShell 7 from Program
// Files when installed, else Windows PowerShell 5.1, never a pwsh from a
// folder the user can change. Pure: the file checks are stand-ins.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { powerShellHost, powerShellPath, powerShell7, readWindowsFolder, windowsFolder, windowsPowerShell, windowsSystemTool } from "../src/windows-system.js";
import { windowsSystemTool as installerSystemTool } from "../site/public/install.mjs";

const env = { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\someone\\AppData\\Local",
  PATH: "C:\\Users\\someone\\bin;C:\\Users\\someone\\AppData\\Local\\Microsoft\\WindowsApps" };
const PWSH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
const DESKTOP = `${windowsFolder()}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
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
  assert.equal(windowsPowerShell(), DESKTOP);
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

// --- System32 comes from Windows, never from %SystemRoot% (#940) -------------

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const KERNEL_LINK = "\\\\?\\GLOBALROOT\\SystemRoot";

test("the Windows folder is the real path of the kernel's \\SystemRoot link", () => {
  const asked = [];
  const resolve = (value) => { asked.push(value); return "D:\\WinNT\\"; };
  assert.equal(readWindowsFolder({ resolve, platform: "win32" }), "D:\\WinNT");
  assert.deepEqual(asked, [KERNEL_LINK]);
  // Only a drive-letter folder is accepted; anything else is "cannot say".
  for (const odd of ["\\\\?\\Volume{1234}\\Windows", "\\\\server\\share\\Windows", "Windows", "", "C:\\"]) {
    assert.equal(readWindowsFolder({ resolve: () => odd, platform: "win32" }), null, odd);
  }
  assert.equal(readWindowsFolder({ resolve: () => { throw Object.assign(new Error("no"), { code: "ENOENT" }); }, platform: "win32" }), null);
  // Elsewhere nothing is looked up.
  assert.equal(readWindowsFolder({ resolve: () => { throw new Error("must not be asked"); }, platform: "linux" }), null);
});

test("the installer finds System32 the same way", () => {
  assert.equal(installerSystemTool("tar.exe", () => "E:\\Windows"), join("E:\\Windows", "System32", "tar.exe"));
  assert.equal(installerSystemTool("curl.exe", () => { throw new Error("unreadable"); }), join("C:\\Windows", "System32", "curl.exe"));
  assert.equal(installerSystemTool("tar.exe", () => "\\\\attacker\\share"), join("C:\\Windows", "System32", "tar.exe"));
});

test("%SystemRoot% and %windir% do not move System32, in Wingman or the installer", (t) => {
  const planted = mkdtempSync(join(tmpdir(), "wingman-systemroot-"));
  t.after(() => rmSync(planted, { recursive: true, force: true }));
  const script = `
    const system = await import(${JSON.stringify(pathToFileURL(join(ROOT, "src", "windows-system.js")).href)});
    const installer = await import(${JSON.stringify(pathToFileURL(join(ROOT, "site", "public", "install.mjs")).href)});
    console.log(JSON.stringify([system.windowsSystemTool("tar.exe"), system.windowsPowerShell(), installer.windowsSystemTool("curl.exe")]));`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script],
    { encoding: "utf8", env: { ...process.env, SystemRoot: planted, windir: planted, SYSTEMROOT: planted, WINDIR: planted }, timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  const paths = JSON.parse(result.stdout.trim());
  for (const path of paths) assert.ok(!path.toLowerCase().startsWith(planted.toLowerCase()), path);
  // The same folder this process found, so the variables made no difference.
  assert.deepEqual(paths, [windowsSystemTool("tar.exe"), windowsPowerShell(), installerSystemTool("curl.exe")]);
});

test("on Windows the folder read from the kernel holds the system's own files", { skip: process.platform !== "win32" }, () => {
  const folder = readWindowsFolder();
  assert.ok(folder, "Windows reports its folder");
  assert.equal(windowsFolder(), folder);
  assert.ok(statSync(join(folder, "System32")).isDirectory());
  assert.ok(existsSync(windowsSystemTool("ntdll.dll")));
});

// Code that starts a Windows program never builds its path from an
// environment variable (install-wingman.cmd has no other way and runs only from
// the user's own prompt; command-safety reads the names, it starts nothing).
test("no code builds a System32 path from %SystemRoot%, %windir% or %ComSpec%", () => {
  const allowed = new Set(["scripts/install-wingman.cmd", "src/command-safety.js"]);
  const files = [];
  const walk = (folder) => {
    for (const entry of readdirSync(join(ROOT, folder), { withFileTypes: true })) {
      const path = `${folder}/${entry.name}`;
      if (entry.isDirectory()) { if (!["node_modules", "dist", "demo", "vendor"].includes(entry.name)) walk(path); }
      else if (/\.(m?js|ps1|cmd|sh)$/.test(entry.name)) files.push(path);
    }
  };
  for (const folder of ["src", "scripts", "bin"]) if (existsSync(join(ROOT, folder))) walk(folder);
  files.push("site/public/install.mjs", "site/public/install.ps1");
  const pattern = /(?:env\.|\$env:|%)(?:SystemRoot|windir|ComSpec)\b/i;
  const found = files.filter((file) => !allowed.has(relative(ROOT, join(ROOT, file)).replace(/\\/g, "/")))
    .filter((file) => readFileSync(join(ROOT, file), "utf8").split("\n").some((line) => pattern.test(line) && !/^\s*(\/\/|#|rem )/i.test(line)));
  assert.deepEqual(found, []);
});
