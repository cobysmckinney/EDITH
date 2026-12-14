// #982: what runs as an administrator never takes NODE_OPTIONS (or another
// Node.js setting that loads code) from the user's environment, and the
// installers run as one only the desktop runtime under Program
// Files\Wingman\electron. The generated PowerShell is run where a PowerShell
// is installed (pwsh on Linux and macOS too); its text is checked everywhere.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NODE_CODE_SETTINGS, adminTempLines, withAdminTemp } from "../src/update/admin-temp.js";
import { elevatedSteps } from "../src/update/elevate.js";
import { everyPowerShell, spawnPowerShellSync } from "./powershells.js";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const installPs1 = read("site/public/install.ps1");
const installWingmanPs1 = read("scripts/install-wingman.ps1");
const OUTPUT_ID = "00000000-0000-4000-8000-000000000001";
const PROGRAM = "C:\\Program Files\\Wingman\\electron\\x\\electron.exe";

// A PowerShell to run the generated lines in: every one Windows has, else pwsh where installed.
function powerShells() {
  if (process.platform === "win32") return everyPowerShell();
  const found = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "1"], { encoding: "utf8" });
  return found.status === 0 ? [{ path: "pwsh", image: "pwsh", edition: "core" }] : [];
}
const hosts = powerShells();
const noPowerShell = hosts.length ? false : "no PowerShell on this computer";

// Runs script (PowerShell) and returns what it printed as JSON.
function runScript(t, host, script, env = {}) {
  const folder = mkdtempSync(join(tmpdir(), "wingman-node-options-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "script.ps1");
  writeFileSync(file, `\uFEFF${script}`);
  const result = spawnPowerShellSync(host, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file],
    { encoding: "utf8", env: { ...process.env, ...env } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
}

const psLiteral = (text) => `'${String(text).replace(/'/g, "''")}'`;
// A function's whole definition, at any indent.
const psFunction = (text, name) => new RegExp(`^( *)function ${name}\\b[^\\r\\n]*\\{\\r?\\n[\\s\\S]*?\\r?\\n\\1\\}`, "m").exec(text)?.[0] ?? "";
// The PowerShell expression that makes one of the elevated lines, as written in install.ps1.
const elevatedLine = (start) => {
  const line = installPs1.split(/\r?\n/).find((entry) => entry.trimStart().startsWith(start));
  assert.ok(line, start);
  return line.trim().replace(/,$/, "");
};
const settingsLine = (text, name) => {
  const line = text.split(/\r?\n/).find((entry) => entry.trimStart().startsWith(`${name} = @(`));
  assert.ok(line, name);
  return line.trim();
};
const SET_SETTINGS = Object.fromEntries(NODE_CODE_SETTINGS.map((name) => [name, `--require planted-${name}.js`]));
const LEFT = `ConvertTo-Json -Compress @(${NODE_CODE_SETTINGS.map((name) => `[string]$env:${name}`).join(", ")})`;

test("Wingman's elevated steps remove the Node.js settings that load code before what they run", () => {
  assert.deepEqual([...NODE_CODE_SETTINGS], ["NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "NODE_ICU_DATA", "NODE_COMPILE_CACHE"]);
  const lines = adminTempLines();
  const clear = lines.findIndex((line) => line.startsWith("foreach ($nodeSetting in @("));
  assert.ok(clear > 0 && clear < lines.indexOf("$env:TEMP = $elevatedTemp"), lines.join("\n"));
  for (const name of NODE_CODE_SETTINGS) assert.ok(lines[clear].includes(`'${name}'`), name);
  const steps = withAdminTemp(elevatedSteps({ program: PROGRAM, args: ["update"], env: { ELECTRON_RUN_AS_NODE: "1" }, outputId: OUTPUT_ID }));
  assert.ok(steps.indexOf(lines[clear]) < steps.indexOf("$process = Start-Process"), "before the program starts");
  // A caller cannot hand one to the program either.
  for (const name of ["NODE_OPTIONS", "node_options", "NODE_PATH"]) {
    assert.throws(() => elevatedSteps({ program: PROGRAM, env: { [name]: "--require x.js" }, outputId: OUTPUT_ID }), /not given to a program run as an administrator/);
  }
});

test("install.ps1 and install-wingman.ps1 name the same Node.js settings as Wingman", () => {
  const list = `@(${NODE_CODE_SETTINGS.map((name) => `'${name}'`).join(", ")})`;
  assert.equal(settingsLine(installPs1, "$nodeCodeSettings"), `$nodeCodeSettings = ${list}`);
  assert.equal(settingsLine(installWingmanPs1, "$NodeCodeSettings"), `$NodeCodeSettings = ${list}`);
});

for (const host of hosts.length ? hosts : [{ image: "PowerShell" }]) {
test(`Wingman's elevated steps leave no Node.js setting that loads code (${host.image})`, { skip: noPowerShell }, (t) => {
  const clear = adminTempLines().find((line) => line.startsWith("foreach ($nodeSetting in @("));
  const left = runScript(t, host, `${clear}\n${LEFT}`, { ...SET_SETTINGS, NODE_EXTRA_CA_CERTS: "kept.pem" });
  assert.deepEqual(left, NODE_CODE_SETTINGS.map(() => ""));
});

// The lines Invoke-InstallerElevated writes for the administrator, made as
// install.ps1 makes them and run as the elevated PowerShell runs them.
test(`install.ps1's elevated steps run only the runtime under Program Files\\Wingman\\electron, without the user's Node.js settings (${host.image})`, { skip: noPowerShell }, (t) => {
  const folder = mkdtempSync(join(tmpdir(), "wingman-elevated-lines-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const wingman = join(folder, "Wingman"), output = join(folder, "output");
  mkdirSync(output);
  const check = elevatedLine("\"    if (-not ($(ConvertTo-Literal $runtime.Path) -like");
  const clear = elevatedLine("\"    foreach (`$nodeSetting in @(");
  const outside = [join(folder, "Users", "someone", "electron.exe"), join(wingman, "app", "electron.exe")];
  if (process.platform === "win32") outside.push(`${wingman}\\electron\\..\\..\\Planted\\electron.exe`);
  const cases = [join(wingman, "electron", "win32-x64-v1", "electron.exe"), ...outside];
  const script = [
    psFunction(installPs1, "ConvertTo-Literal"),
    settingsLine(installPs1, "$nodeCodeSettings"),
    `$wingmanFolder = ${psLiteral(wingman)}`, `$elevatedOutput = ${psLiteral(output)}`,
    "$results = @()",
    `foreach ($path in @(${cases.map(psLiteral).join(", ")})) {`,
    "  $runtime = @{ Path = $path }",
    "  Remove-Item -LiteralPath (Join-Path $elevatedOutput 'errors.txt') -ErrorAction SilentlyContinue",
    `  $steps = [ScriptBlock]::Create((${check}) + "\`n'ran'")`,
    "  $ran = & $steps",
    "  $results += @{ ran = ($ran -eq 'ran'); said = \"$(Get-Content -LiteralPath (Join-Path $elevatedOutput 'errors.txt') -ErrorAction SilentlyContinue)\" }",
    "}",
    `$clearing = ${clear}`,
    "Invoke-Expression $clearing",
    `$left = ${LEFT}`,
    "ConvertTo-Json -Compress -Depth 3 @{ results = $results; left = $left; clearing = $clearing }",
  ].join("\n");
  const { results, left, clearing } = runScript(t, host, script, SET_SETTINGS);
  assert.deepEqual(results[0], { ran: true, said: "" }, "the runtime under Program Files\\Wingman\\electron runs");
  for (const [index, result] of results.slice(1).entries()) {
    assert.deepEqual(result, { ran: false, said: "The desktop runtime is not under Program Files\\Wingman\\electron, so it was not run as an administrator." }, outside[index]);
  }
  assert.deepEqual(JSON.parse(left), NODE_CODE_SETTINGS.map(() => ""), clearing);
  // Both come before install.mjs starts, and the update task starts after it.
  const installer = psFunction(installPs1, "Invoke-InstallerElevated");
  const start = installer.indexOf("`$process = Start-Process");
  assert.ok(installer.indexOf(check) > 0 && installer.indexOf(check) < start && installer.indexOf(clear) > 0 && installer.indexOf(clear) < start, installer);
  // Before Windows is asked, the same rule, said in this console.
  assert.ok(installer.indexOf("if (-not ($runtime.Path -like (Join-Path $machineRuntimes '*\\electron.exe'))) {") < installer.indexOf("New-ElevatedOutput"), installer);
});

// install.ps1 run from an administrator console starts install.mjs itself
// (Invoke-AsNode): without the settings, which it puts back afterwards.
test(`install.ps1's own Node.js run drops the settings only as an administrator, and puts them back (${host.image})`, { skip: noPowerShell }, (t) => {
  const invoke = psFunction(installPs1, "Invoke-AsNode").replace(/\r?\n\s*\$null = \$process\.Handle[\s\S]*$/, "\n  return $seen }")
    .replace("try { $process = Start-Process -FilePath $Program -ArgumentList $quoted -NoNewWindow -PassThru }", `try { $seen = (${LEFT}) + '|' + $env:ELECTRON_RUN_AS_NODE }`);
  assert.match(invoke, /\$seen = \(ConvertTo-Json/, "the stand-in replaced Start-Process");
  const script = [settingsLine(installPs1, "$nodeCodeSettings"), invoke,
    "$administrator = $true; $asAdmin = Invoke-AsNode 'x' @('y')",
    "$administrator = $false; $asUser = Invoke-AsNode 'x' @('y')",
    `ConvertTo-Json -Compress @{ asAdmin = $asAdmin; asUser = $asUser; after = (${LEFT}); electron = [string]$env:ELECTRON_RUN_AS_NODE }`].join("\n");
  // Not set beforehand (the suite itself may run with ELECTRON_RUN_AS_NODE=1), so "put back" means unset.
  const seen = runScript(t, host, script, { ...SET_SETTINGS, ELECTRON_RUN_AS_NODE: "" });
  assert.equal(seen.asAdmin, `${JSON.stringify(NODE_CODE_SETTINGS.map(() => ""))}|1`);
  assert.equal(seen.asUser, `${JSON.stringify(NODE_CODE_SETTINGS.map((name) => SET_SETTINGS[name]))}|1`);
  assert.deepEqual(JSON.parse(seen.after), NODE_CODE_SETTINGS.map((name) => SET_SETTINGS[name]), "put back");
  assert.equal(seen.electron, "");
});

test(`install-wingman.ps1 runs the runtime as an administrator without the settings, and puts them back (${host.image})`, { skip: noPowerShell }, (t) => {
  const script = [settingsLine(installWingmanPs1, "$NodeCodeSettings"), psFunction(installWingmanPs1, "Set-NodeEnvironment"), psFunction(installWingmanPs1, "Restore-NodeEnvironment"),
    "$script:elevated = $true; function Test-Elevated { $script:elevated }",
    `$previous = Set-NodeEnvironment; $asAdmin = (${LEFT}) + '|' + $env:ELECTRON_RUN_AS_NODE; Restore-NodeEnvironment $previous`,
    `$after = ${LEFT}`,
    `$script:elevated = $false; $previous = Set-NodeEnvironment; $asUser = (${LEFT}) + '|' + $env:ELECTRON_RUN_AS_NODE; Restore-NodeEnvironment $previous`,
    "ConvertTo-Json -Compress @{ asAdmin = $asAdmin; asUser = $asUser; after = $after; electron = [string]$env:ELECTRON_RUN_AS_NODE }"].join("\n");
  const seen = runScript(t, host, script, { ...SET_SETTINGS, ELECTRON_RUN_AS_NODE: "" });
  assert.equal(seen.asAdmin, `${JSON.stringify(NODE_CODE_SETTINGS.map(() => ""))}|1`);
  assert.equal(seen.asUser, `${JSON.stringify(NODE_CODE_SETTINGS.map((name) => SET_SETTINGS[name]))}|1`);
  assert.deepEqual(JSON.parse(seen.after), NODE_CODE_SETTINGS.map((name) => SET_SETTINGS[name]));
  assert.equal(seen.electron, "");
  // Every start of the runtime goes through it.
  for (const name of ["Invoke-Node", "Invoke-Uninstall"]) {
    const body = psFunction(installWingmanPs1, name);
    assert.match(body, /\$previous = Set-NodeEnvironment\r?\n\s+try \{[\s\S]*?Start-Process[\s\S]*?finally \{ Restore-NodeEnvironment \$previous \}/, name);
  }
  assert.doesNotMatch(installWingmanPs1.replace(psFunction(installWingmanPs1, "Set-NodeEnvironment"), ""), /\$env:ELECTRON_RUN_AS_NODE = '1'/);
});

test(`install-wingman.ps1 as an administrator refuses a WINGMAN_ELECTRON_PATH outside Program Files\\Wingman\\electron (${host.image})`, { skip: noPowerShell }, (t) => {
  const folder = mkdtempSync(join(tmpdir(), "wingman-runtime-path-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const machine = join(folder, "Wingman", "electron"), user = join(folder, "Users", "someone");
  const inside = join(machine, "win32-x64-v1", "electron.exe"), outside = join(user, "electron.exe");
  for (const file of [inside, outside]) { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, ""); }
  const script = [psFunction(installWingmanPs1, "Get-WingmanSetting"), psFunction(installWingmanPs1, "Get-DesktopRuntime"),
    "function Stop-Setup([string]$Message, [string[]]$Reason = @()) { throw $Message }",
    "$script:elevated = $true; function Test-Elevated { $script:elevated }",
    `$MachineRuntimeDirectory = ${psLiteral(machine)}; $PerUserAdvice = 'per user'; $Runtime = ''`,
    "function Try-Runtime { try { (Get-DesktopRuntime 'repo').Path } catch { 'refused: ' + $_.Exception.Message } }",
    `$env:WINGMAN_ELECTRON_PATH = ${psLiteral(inside)}; $inside = Try-Runtime`,
    `$env:WINGMAN_ELECTRON_PATH = ${psLiteral(outside)}; $outside = Try-Runtime`,
    `$env:WINGMAN_ELECTRON_PATH = ''; $env:EDITH_ELECTRON_PATH = ${psLiteral(outside)}; $edith = Try-Runtime`,
    `$Runtime = ${psLiteral(outside)}; $given = Try-Runtime; $Runtime = ''`,
    "$script:elevated = $false; $asUser = Try-Runtime",
    "ConvertTo-Json -Compress @{ inside = $inside; outside = $outside; edith = $edith; given = $given; asUser = $asUser }"].join("\n");
  const seen = runScript(t, host, script, { WINGMAN_ELECTRON_PATH: "", EDITH_ELECTRON_PATH: "" });
  assert.equal(seen.inside, inside);
  assert.match(seen.outside, /^refused: WINGMAN_ELECTRON_PATH names a desktop runtime outside .*, which is not run as an administrator: /);
  assert.ok(seen.outside.endsWith(outside), seen.outside);
  assert.match(seen.edith, /^refused: EDITH_ELECTRON_PATH names a desktop runtime outside/);
  assert.equal(seen.given, outside, "-Runtime is the administrator's own choice, on the command line");
  assert.equal(seen.asUser, outside, "for this user alone, without an administrator, it runs as it is");
  // For every user, the runtime's folder is checked before it is run.
  const assertRuntime = installWingmanPs1.indexOf("if ($ForAllUsers) { Assert-AdminOnlyFolders @(Split-Path -Parent $setupRuntime.Path) }");
  assert.ok(assertRuntime > installWingmanPs1.indexOf("$setupRuntime = Get-DesktopRuntime $repo") && assertRuntime < installWingmanPs1.indexOf("$check = Test-DesktopRuntime"));
});
}
