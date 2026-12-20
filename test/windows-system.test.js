// The PowerShell resolver (src/windows-system.js): PowerShell 7 from Program
// Files when installed, else Windows PowerShell 5.1, never a pwsh from a
// folder the user can change. Pure: the file checks are stand-ins.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { temporaryFolder } from "./helpers/fixture-home.js";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { elevatedPowerShellHost, knownMachineFolders, machineFolders, powerShellHost, powerShellPath, powerShell7, readMachineFolders, readMachineFoldersAsync, readWindowsFolder, standardMachineFolders,
  windowsFolder, windowsPowerShell, windowsSystemTool } from "../src/windows-system.js";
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
  const planted = temporaryFolder("wingman-systemroot-", t);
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
// environment variable (install-orion.cmd has no other way and runs only from
// the user's own prompt; command-safety reads the names, it starts nothing).
test("no code builds a System32 path from %SystemRoot%, %windir% or %ComSpec%", () => {
  const allowed = new Set(["scripts/install-orion.cmd", "src/command-safety.js"]);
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

// --- Program Files and ProgramData come from Windows, never from the environment (#945)

// reg.exe as Windows prints a value: the name, its type and the value.
const regAnswer = (values) => (program, args) => {
  const name = args[args.indexOf("/v") + 1];
  if (!(name in values)) return { status: 1, stdout: "", stderr: "ERROR: The system was unable to find the specified registry key or value." };
  const [type, value] = values[name];
  return { status: 0, stdout: `\r\n${args[1]}\r\n    ${name}    ${type}    ${value}\r\n\r\n`, stderr: "" };
};

test("Program Files and ProgramData are read from the registry by System32's reg.exe, in its 64-bit view", () => {
  const asked = [];
  const answer = regAnswer({ ProgramFilesDir: ["REG_SZ", "D:\\Program Files"], ProgramData: ["REG_EXPAND_SZ", "%SystemDrive%\\ProgramData"] });
  const run = (program, args, options) => { asked.push({ program, args }); return answer(program, args, options); };
  assert.deepEqual(readMachineFolders({ run, platform: "win32", windows: "D:\\WinNT" }), { programFiles: "D:\\Program Files", programData: "D:\\ProgramData" });
  for (const call of asked) {
    assert.equal(call.program, "D:\\WinNT\\System32\\reg.exe");
    assert.equal(call.args.at(-1), "/reg:64");
  }
  assert.deepEqual(asked.map((call) => call.args[1]), ["HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion", "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList"]);
});

test("a value that is not a plain folder is not used; elsewhere nothing is asked", () => {
  const read = (values) => readMachineFolders({ run: regAnswer(values), platform: "win32", windows: "C:\\Windows" });
  // Another variable than %SystemDrive%, a share, a relative path, ..: unreadable.
  for (const odd of ["%USERPROFILE%\\Programs", "\\\\server\\share", "Programs", "C:\\Program Files\\..\\Users", "C:\\a\"b", ""]) {
    assert.deepEqual(read({ ProgramFilesDir: ["REG_SZ", odd], ProgramData: ["REG_SZ", odd] }), { programFiles: null, programData: null }, odd);
  }
  assert.deepEqual(read({}), { programFiles: null, programData: null });
  assert.deepEqual(readMachineFolders({ run: () => { throw new Error("reg.exe missing"); }, platform: "win32" }), { programFiles: null, programData: null });
  assert.deepEqual(readMachineFolders({ run: () => { throw new Error("must not be asked"); }, platform: "linux" }), { programFiles: null, programData: null });
  // Where the registry cannot say: the standard folders on Windows' own drive.
  assert.deepEqual(standardMachineFolders("E:\\Windows"), { programFiles: "E:\\Program Files", programData: "E:\\ProgramData" });
});

test("an environment is never taken for the folders, whatever the case of its names", () => {
  assert.equal(knownMachineFolders(process.env), machineFolders());
  assert.equal(knownMachineFolders({ ProgramFiles: "D:\\Planted", ProgramData: "D:\\Planted" }), machineFolders());
  assert.equal(knownMachineFolders({ programFiles: "D:\\PF" }), machineFolders(), "both or neither");
  const folders = { programFiles: "D:\\PF", programData: "D:\\PD" };
  assert.equal(knownMachineFolders(folders), folders);
  assert.ok(Object.isFrozen(machineFolders()));
  // The elevated PowerShell 7 is under that Program Files, not %ProgramW6432%.
  const planted = "D:\\Planted\\PowerShell\\7\\pwsh.exe";
  assert.equal(elevatedPowerShellHost((path) => path === planted || path === DESKTOP).path, DESKTOP);
  assert.equal(elevatedPowerShellHost(() => true, folders).path, "D:\\PF\\PowerShell\\7\\pwsh.exe");
});

test("on Windows the folders read from the registry are the system's own, whatever the environment says", { skip: process.platform !== "win32" }, (t) => {
  const read = readMachineFolders();
  assert.ok(read.programFiles && read.programData, "Windows says where they are");
  assert.deepEqual(machineFolders(), read);
  assert.ok(statSync(read.programFiles).isDirectory() && statSync(read.programData).isDirectory());
  const planted = temporaryFolder("wingman-programfiles-", t);
  const script = `
    const system = await import(${JSON.stringify(pathToFileURL(join(ROOT, "src", "windows-system.js")).href)});
    console.log(JSON.stringify(system.machineFolders()));`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 60_000,
    env: { ...process.env, ProgramFiles: planted, ProgramW6432: planted, ProgramData: planted, ALLUSERSPROFILE: planted, SystemDrive: "Z:" } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), read);
});

// --- The desktop launcher's warm-up of those reads (warmMachineFolders) ------

// regAnswer as execFile answers: a non-zero exit is an error.
const regAnswerAsync = (values, { asked = [], held = null } = {}) => (program, args, options, done) => {
  asked.push({ program, args, options });
  const answer = () => {
    const result = regAnswer(values)(program, args);
    done(result.status === 0 ? null : Object.assign(new Error(result.stderr), { code: result.status }), result.stdout, result.stderr);
  };
  if (held) held.push(answer); else setImmediate(answer);
};
const REG_VALUES = { ProgramFilesDir: ["REG_SZ", "D:\\Program Files"], ProgramData: ["REG_EXPAND_SZ", "%SystemDrive%\\ProgramData"] };

test("the folders are also read without blocking: the same reg.exe, values and checks, both at once", async () => {
  const asked = [], held = [];
  const reading = readMachineFoldersAsync({ runAsync: regAnswerAsync(REG_VALUES, { asked, held }), platform: "win32", windows: "D:\\WinNT" });
  const sync = [];
  readMachineFolders({ run: (program, args, options) => { sync.push({ program, args, options }); return regAnswer(REG_VALUES)(program, args); },
    platform: "win32", windows: "D:\\WinNT" });
  assert.equal(held.length, 2, "both started before either answers");
  held.forEach((answer) => answer());
  assert.deepEqual(await reading, { programFiles: "D:\\Program Files", programData: "D:\\ProgramData" });
  assert.deepEqual(asked, sync);
});

test("a read without blocking that is not complete and plain is no answer, and elsewhere nothing is asked", async () => {
  const read = (runAsync) => readMachineFoldersAsync({ runAsync, platform: "win32", windows: "C:\\Windows" });
  assert.equal(await read(regAnswerAsync({ ProgramFilesDir: REG_VALUES.ProgramFilesDir })), null, "one missing");
  assert.equal(await read(regAnswerAsync({ ...REG_VALUES, ProgramData: ["REG_SZ", "%USERPROFILE%\\Data"] })), null, "not plain");
  assert.equal(await read((program, args, options, done) => done(null, "unexpected\r\n")), null, "unexpected output");
  assert.equal(await read(() => { throw new Error("reg.exe missing"); }), null);
  assert.equal(await read((program, args, options, done) => done(new Error("timed out"))), null);
  assert.equal(await readMachineFoldersAsync({ runAsync: () => assert.fail("must not be asked"), platform: "linux" }), null);
});

// Each case in a process of its own: the warm-up runs once per process.
function warmupCase(body) {
  const script = `
    const system = await import(${JSON.stringify(pathToFileURL(join(ROOT, "src", "windows-system.js")).href)});
    const regAnswer = ${regAnswer.toString()};
    const regAnswerAsync = ${regAnswerAsync.toString()};
    const REG_VALUES = ${JSON.stringify(REG_VALUES)};
    ${body}`;
  const guard = pathToFileURL(join(ROOT, "test", "helpers", "machine-guard.js")).href;
  const result = spawnSync(process.execPath, ["--import", guard, "--input-type=module", "-e", script], { encoding: "utf8", timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim());
}

test("a complete warm-up fills machineFolders() once, and only once a process", () => {
  const out = warmupCase(`
    const asked = [];
    const options = { runAsync: regAnswerAsync(REG_VALUES, { asked }), platform: "win32", windows: "D:\\\\WinNT" };
    const first = system.warmMachineFolders(options);
    const again = system.warmMachineFolders(options);
    const filled = await first;
    console.log(JSON.stringify({ filled, same: first === again, folders: system.machineFolders(), frozen: Object.isFrozen(system.machineFolders()),
      asked: asked.length, later: await system.warmMachineFolders(options), askedLater: asked.length }));`);
  assert.deepEqual(out, { filled: true, same: true, folders: { programFiles: "D:\\Program Files", programData: "D:\\ProgramData" }, frozen: true,
    asked: 2, later: true, askedLater: 2 });
});

test("off Windows the warm-up starts nothing, and a failed one fills nothing", () => {
  const out = warmupCase(`
    const asked = [];
    const elsewhere = await system.warmMachineFolders({ runAsync: regAnswerAsync(REG_VALUES, { asked }), platform: "linux" });
    const after = await system.warmMachineFolders({ runAsync: regAnswerAsync(REG_VALUES, { asked }), platform: "win32", windows: "C:\\\\Windows" });
    console.log(JSON.stringify({ elsewhere, after, asked: asked.length }));`);
  assert.deepEqual(out, { elsewhere: false, after: false, asked: 0 });
  // Wrong or missing answers leave machineFolders() to read for itself.
  for (const values of [{}, { ...REG_VALUES, ProgramFilesDir: ["REG_SZ", "\\\\server\\share"] }]) {
    assert.deepEqual(warmupCase(`
      const filled = await system.warmMachineFolders({ runAsync: regAnswerAsync(${JSON.stringify(values)}), platform: "win32", windows: "C:\\\\Windows" });
      console.log(JSON.stringify({ filled }));`), { filled: false });
  }
});

test("a warm-up that answers after machineFolders() read for itself changes nothing", { skip: process.platform !== "win32" }, () => {
  const out = warmupCase(`
    const held = [];
    const warming = system.warmMachineFolders({ runAsync: regAnswerAsync(REG_VALUES, { held }), platform: "win32", windows: "D:\\\\WinNT" });
    const read = system.machineFolders();
    held.forEach((answer) => answer());
    console.log(JSON.stringify({ filled: await warming, kept: system.machineFolders() === read }));`);
  assert.equal(out.filled, false);
  assert.equal(out.kept, true);
});

// Code that may run as an administrator or SYSTEM (the update path, what the
// elevated update runs, uninstalling, the installers' elevated steps) finds
// Program Files and ProgramData through Windows (#945). install.ps1's
// Find-Node runs as the user, for a release's setup from before #565.
test("no update, uninstall or installer code finds Program Files or ProgramData through the environment", () => {
  const files = readdirSync(join(ROOT, "src", "update")).filter((name) => name.endsWith(".js")).map((name) => `src/update/${name}`);
  files.push("src/desktop/launch.js", "site/public/install.mjs", "site/public/install.ps1", "scripts/install-orion.ps1");
  const pattern = /(?:env\.|env\[["']|\$env:|readEnv\([^)]*["'])(?:ProgramFiles|ProgramW6432|ProgramData|ALLUSERSPROFILE)\b/i;
  const found = [];
  for (const file of files) {
    let text = readFileSync(join(ROOT, file), "utf8");
    if (file === "site/public/install.ps1") text = text.replace(/function Find-Node \{[\s\S]*?\n {2}\}\r?\n/, "");
    for (const line of text.split("\n")) if (pattern.test(line) && !/^\s*(\/\/|#)/.test(line)) found.push(`${file}: ${line.trim()}`);
  }
  assert.deepEqual(found, []);
});

// The admin session (run_shell_elevated, admin_session and the change tools'
// "Runs as Administrator") and the two administrator-prompt installers start
// PowerShell elevated: they choose it with elevatedPowerShellHost, never
// powerShellHost, whose PowerShell 7 is under %ProgramW6432% or %ProgramFiles%,
// which the user can point at a folder of their own (#981).
test("the admin session and the administrator-prompt installers choose PowerShell without the environment", () => {
  for (const file of ["src/elevation.js", "scripts/install-windows.js"]) {
    const code = readFileSync(join(ROOT, file), "utf8").split("\n").filter((line) => !/^\s*\/\//.test(line)).join("\n");
    assert.match(code, /\belevatedPowerShellHost\(/, file);
    assert.doesNotMatch(code, /\b(?:powerShellHost|powerShellPath)\(/, file);
    assert.doesNotMatch(code, /\bpowerShell7\(\)/, file);
  }
  const cmd = readFileSync(join(ROOT, "scripts", "install-orion.cmd"), "utf8").split(/\r?\n/);
  const commands = cmd.filter((line) => line.trim() && !/^\s*rem\b/i.test(line));
  assert.deepEqual(commands.filter((line) => /%(?:ProgramFiles|ProgramW6432|ProgramFiles\(x86\))%/i.test(line)), []);
  // Program Files is ProgramFilesDir in HKLM's 64-bit view, as machineFolders reads it.
  const query = commands.find((line) => /reg\.exe" query /i.test(line));
  assert.ok(query, "install-orion.cmd reads Program Files from the registry");
  assert.match(query, /"HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion" \/v ProgramFilesDir \/reg:64/);
  assert.match(query, /set "ORION_PROGRAM_FILES=%%B"/);
  const unread = commands.findIndex((line) => /^if not defined ORION_PROGRAM_FILES/i.test(line));
  assert.ok(unread > commands.indexOf(query) && commands.slice(unread).some((line) => /exit \/b 1/i.test(line)), "an unreadable registry stops the install");
  assert.ok(commands.findIndex((line) => line.includes("%ORION_PROGRAM_FILES%\\PowerShell\\7\\pwsh.exe")) > unread);
});
