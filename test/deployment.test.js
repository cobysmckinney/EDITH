// Deploying Orion in an organization (#737): install.ps1 picks the mode
// (for every user when the account can be an administrator, otherwise for
// this user, and stops with what to ask IT for when a policy blocks the
// runtime in the user's own folder), the detection value in
// HKLM\SOFTWARE\Wingman (written on install and update, removed on
// uninstall), and docs/deploying.md, whose commands are the ones checked here.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { everyPowerShell, spawnPowerShell, spawnPowerShellSync } from "./powershells.js";
import { DETECTION_KEY, DETECTION_KEY_POWERSHELL, DETECTION_VALUE, SET_DETECTION_VERSION, detectionRemovalLine, detectionScript, detectionUpdateLines, writeDetectionVersion } from "../src/update/detection.js";
import { elevatedSteps } from "../src/update/elevate.js";
import { adminRemovalScript, runUninstall } from "../src/update/uninstall.js";
import { UPDATE_TASK_USAGE } from "../src/update/update-cli.js";
import { parseMachinePolicy, toolDisabled } from "../src/machine-policy.js";
import { removeTreeSync } from "../src/core/remove-tree.js";

const installPs1 = readFileSync(new URL("../site/public/install.ps1", import.meta.url), "utf8");
const setupPs1 = readFileSync(new URL("../scripts/install-orion.ps1", import.meta.url), "utf8");
const page = readFileSync(new URL("../docs/deploying.md", import.meta.url), "utf8");
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const runtimePin = JSON.parse(readFileSync(new URL("../src/desktop/electron-runtime.json", import.meta.url), "utf8"));
const windowsOnly = { skip: process.platform !== "win32" && "install.ps1 runs in PowerShell on Windows" };

const folders = [];
test.after(() => { for (const path of folders) removeTreeSync(path, { maxRetries: 3, retryDelay: 200 }); });
const scratch = () => { const path = mkdtempSync(join(tmpdir(), "wingman-deploy-")); folders.push(path); return path; };

// A function's body in install.ps1 (the text an elevated PowerShell runs).
const psFunctionBody = (name) => new RegExp(`^( *)function ${name}(?:\\([^\\r\\n]*\\))? \\{\\r?\\n([\\s\\S]*?)\\r?\\n\\1\\}`, "m").exec(installPs1)?.[2] ?? "";
const psLiteral = (text) => `'${String(text).replaceAll("'", "''")}'`;
const runText = (host, script) => spawnPowerShellSync(host, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
  "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8" });
// Consume each whole fence, including examples in another language. The
// closing fence of the policy sample must not start the first command.
const fences = [...page.matchAll(/^```([^\r\n]*)\r?\n([\s\S]*?)\r?\n```$/gm)];
const pageCommands = fences.filter(([, language]) => !language).map(([, , body]) => body.trim());

test("the deployment example is a working Windows policy", () => {
  const policy = parseMachinePolicy(JSON.parse(fences.find(([, language]) => language === "json")[2]));
  assert.ok(policy.managed && !policy.invalid);
  assert.equal(toolDisabled("run_shell_elevated", policy), true);
  assert.equal(toolDisabled("run_remote", policy), false);
  assert.deepEqual(policy.requireApproval, ["run_remote"]);
  assert.ok(policy.disableCustomTools && policy.disableScheduledRuns);
});

test("the page is in the README's documentation index", () => {
  assert.match(readme, /^- \[Deploying in an organization\]\(docs\/deploying\.md\): /m);
  assert.match(page, /^# Deploying Orion in an organization$/m);
});

test("the page lists the hosts to allow, as install.ps1 and the plan name them", () => {
  for (const host of ["agent.ascii.computer", "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"]) {
    assert.ok(page.includes(`\`${host}\``), host);
  }
  assert.match(installPs1, /agent\.ascii\.computer, github\.com and release-assets\.githubusercontent\.com/);
});

test("the command IT is asked to run is the page's, and install.ps1 prints it when a policy blocks the runtime", () => {
  const itCommand = /\$itCommand = '([^']+)'/.exec(installPs1)?.[1];
  assert.equal(itCommand, "irm https://agent.ascii.computer/install.ps1 | iex");
  assert.ok(pageCommands.includes(itCommand), "the page's command for one computer");
  assert.ok(page.includes(`Your organization only allows programs from Program Files.\nAsk IT to run, in PowerShell as an administrator:\n  ${itCommand}`), "the page shows the message as printed");
  const stop = psFunctionBody("Stop-PolicyBlocked");
  assert.ok(stop.includes("Stop-Install 'Your organization only allows programs from Program Files.' @('Ask IT to run, in PowerShell as an administrator:', \"  $itCommand\","), stop);
});

test("the page's silent install commands run install.ps1 from a file, in 64-bit PowerShell by its full path", () => {
  const installs = pageCommands.filter((command) => command.includes("-ExecutionPolicy Bypass") && command.includes("install.ps1"));
  assert.equal(installs.length, 4, installs.join("\n"));
  for (const command of installs) {
    assert.match(command, /^(%SystemRoot%\\(Sysnative|System32)\\WindowsPowerShell\\v1\.0\\powershell\.exe|"%ProgramW6432%\\PowerShell\\7\\pwsh\.exe") -NoProfile -NonInteractive -ExecutionPolicy Bypass /, command);
    assert.match(command, /-File \.\\install\.ps1$|& \.\\install\.ps1; exit \$LASTEXITCODE"$/, "its exit code reaches the deployment tool");
  }
  // The option set in the example is one install.ps1 reads.
  assert.match(installs.at(-1), /\$env:ORION_CHANNEL = 'beta'/);
  assert.match(installPs1, /\$chosenChannel = Get-Setting 'CHANNEL'/);
  // A 32-bit PowerShell stops, and says to use Sysnative.
  assert.match(installPs1, /if \(-not \[Environment\]::Is64BitProcess\) \{\r?\n\s+Stop-Install 'This is 32-bit PowerShell: run the installer in 64-bit PowerShell\.'/);
  assert.match(installPs1, /'Sysnative\\WindowsPowerShell\\v1\.0\\powershell\.exe'/);
});

test("the page's detection rule is the value install.ps1, updates and uninstalls keep", () => {
  assert.ok(page.includes(`\`HKEY_LOCAL_MACHINE\\SOFTWARE\\Wingman\` (\`${DETECTION_KEY}\`)`), "the key");
  assert.ok(page.includes(`Value: \`${DETECTION_VALUE}\``), "the value");
  assert.ok(SET_DETECTION_VERSION.includes(`$key = '${DETECTION_KEY_POWERSHELL}'`));
  assert.ok(SET_DETECTION_VERSION.some((line) => line.includes(`-Name '${DETECTION_VALUE}'`)));
  assert.equal(detectionRemovalLine(), `Remove-Item -LiteralPath '${DETECTION_KEY_POWERSHELL}' -Recurse -Force -ErrorAction SilentlyContinue`);
});

// The page points IT to the update task (#952) rather than to re-running the installer.
test("the page's update-task command turns the task on with this copy's launcher on the pinned runtime", () => {
  const command = pageCommands.find((entry) => entry.includes(" update-task on"));
  const folder = `win32-x64-v${runtimePin.version}-${runtimePin.sha256.slice(0, 12)}`;
  assert.equal(command, `%SystemRoot%\\System32\\cmd.exe /d /s /c "set ELECTRON_RUN_AS_NODE=1&& "%ProgramW6432%\\Wingman\\electron\\${folder}\\electron.exe" "%ProgramW6432%\\Wingman\\app\\src\\main.js" update-task on --runtime-dir "%ProgramW6432%\\Wingman\\electron""`);
  assert.ok(UPDATE_TASK_USAGE.includes("update-task on --runtime-dir <folder>"), "the arguments update-task takes");
  assert.ok(page.includes("`\\Wingman\\Update`") && page.includes("installing.md#automatic-updates-under-program-files"));
  assert.doesNotMatch(page, /does not yet register an update task/);
});

test("the page's silent uninstall runs this copy's uninstall on the pinned runtime under Program Files", async () => {
  const command = pageCommands.find((entry) => entry.includes(" uninstall"));
  const folder = `win32-x64-v${runtimePin.version}-${runtimePin.sha256.slice(0, 12)}`;
  assert.equal(command, `%SystemRoot%\\System32\\cmd.exe /d /s /c "set ELECTRON_RUN_AS_NODE=1&& "%ProgramW6432%\\Wingman\\electron\\${folder}\\electron.exe" "%ProgramW6432%\\Wingman\\app\\src\\main.js" uninstall --yes"`);
  // The same folder install.ps1 unpacks the runtime into.
  assert.ok(installPs1.includes('$runtimeName = "win32-x64-v$($runtimePin.Version)-$($runtimePin.Sha256.Substring(0, 12))"'));
  // Its arguments are ones uninstall takes: --yes asks nothing.
  const lines = [];
  const code = await runUninstall(["--yes", "--help"], { write: (text) => lines.push(text) });
  assert.equal(code, 0);
  assert.match(lines.join("\n"), /--yes {4}do not ask \(for scripts\)/);
});

test("Set-DetectionVersion is the same text in install.ps1 and in the elevated update", () => {
  const trimmed = (lines) => lines.map((line) => line.trim()).filter(Boolean);
  assert.deepEqual(trimmed(psFunctionBody("Set-DetectionVersion").split(/\r?\n/)), trimmed(SET_DETECTION_VERSION));
  // It stands on its own: an elevated PowerShell runs its text.
  assert.doesNotMatch(psFunctionBody("Set-DetectionVersion"), /Stop-Install|Write-Running|Write-StepLine|\$runtimePin|\$marks|\$directory\b|\$env:/);
  assert.ok(installPs1.includes('"function Set-DetectionVersion {${function:Set-DetectionVersion}}",'), "given to the elevated install");
  assert.ok(installPs1.includes("(Set-DetectionVersion $(ConvertTo-Literal $directory))"), "run there once installed");
  assert.match(installPs1, /if \(-not \$installNeedsAdmin\) \{ try \{ \$script:detected = Set-DetectionVersion \$directory \} catch \{ \} \}/, "or here, as an administrator");
  const steps = elevatedSteps({ program: "C:\\Program Files\\Wingman\\electron\\electron.exe", args: ["update"], outputId: randomUUID(),
    after: detectionUpdateLines("C:\\Program Files\\Wingman\\app") }).split("\r\n");
  const written = steps.findIndex((line) => line.includes("exit-code.txt"));
  const detected = steps.findIndex((line) => line.startsWith("if ($process.ExitCode -eq 0 -or $process.ExitCode -eq 3) { try { $null = Set-DetectionVersion 'C:\\Program Files\\Wingman\\app' }"));
  assert.ok(written > 0 && detected > written, "after the update, once its exit code is saved");
  const updates = readFileSync(new URL("../src/desktop/updates.js", import.meta.url), "utf8");
  assert.match(updates, /after: detectionUpdateLines\(root\) \}\);/, "Settings, Updates passes them");
});

test("install-orion.ps1 counts SYSTEM as an administrator, so a deployment tool's setup is for every user", () => {
  assert.ok(setupPs1.includes("Join-Path ([Environment]::GetFolderPath('System')) 'whoami.exe'"));
  assert.ok(setupPs1.includes("return [bool]((& $whoami /groups) -match 'S-1-16-(12288|16384)')"));
  assert.match(setupPs1, /\[switch\]\$AllUsers/);
  assert.ok(installPs1.includes("if ($administrator -and -not $perUser -and $setupText -match '\\[switch\\]\\$AllUsers') { $setupArguments += '-AllUsers' }"));
  // A setup whose runtime would not start fails a run from a file (exit 1).
  assert.match(installPs1, /\} elseif \(\$setupCode -eq 2\) \{[\s\S]*?throw \$stopped\r?\n  \} else \{/);
});

test("uninstalling a copy for every user removes the detection value once its folder is gone", () => {
  const script = adminRemovalScript(["C:\\Program Files\\Wingman\\electron"], 4321, { detectionRoot: "C:\\Program Files\\Wingman\\app" });
  assert.ok(script.includes("$detectionMain = Join-Path 'C:\\Program Files\\Wingman\\app' 'src\\main.js'"), script);
  assert.ok(script.includes(`if (-not (Test-Path -LiteralPath $detectionMain)) { ${detectionRemovalLine()} }`), script);
  assert.match(script, /\$signInName = 'Orion scheduler'/);
  assert.ok(script.includes("HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run"));
  assert.ok(script.includes("[regex]::Escape($detectionMain)"));
  assert.match(script, /Remove-ItemProperty -LiteralPath \$signInKey -Name \$signInName/);
  assert.doesNotMatch(adminRemovalScript(["C:\\Program Files\\Wingman\\electron"], 4321), /HKLM/, "only for a copy for every user");
});

// An installed copy under a stand-in Program Files.
function programFilesCopy() {
  const base = scratch();
  const programFiles = join(base, "PF");
  const root = join(programFiles, "Wingman", "app");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(programFiles, "Wingman", "electron", "win32-x64-v1"), { recursive: true });
  writeFileSync(join(root, "src", "main.js"), "// launcher\n");
  writeFileSync(join(root, "release.json"), "{}\n");
  const home = join(base, "home");
  mkdirSync(home);
  // Program Files and ProgramData as Windows names them: stand-ins, never the environment (#945).
  return { base, root, home, programFiles, systemFolders: { programFiles, programData: join(base, "PD") }, env: { LOCALAPPDATA: join(base, "Local") } };
}

test("uninstall lists the detection value for a copy under Program Files, and asks Windows for an administrator", async () => {
  const fixture = programFilesCopy();
  const lines = [], asked = [], direct = [];
  const code = await runUninstall(["--yes"], { root: fixture.root, home: fixture.home, env: fixture.env, systemFolders: fixture.systemFolders, folders: [], readLnk: () => new Map(), processes: [], removeSignIn: async () => false,
    platform: "win32", canChange: (path) => !path.startsWith(fixture.programFiles), later: () => {}, write: (text) => lines.push(text),
    elevate: async (options) => { asked.push(options); return { approved: true }; }, runAdmin: async (options) => { direct.push(options); return { approved: true }; } });
  assert.equal(code, 0, lines.join("\n"));
  assert.match(lines.join("\n"), /And, as an administrator \(Windows asks first[\s\S]*Detection value for deployment tools: HKLM:\\SOFTWARE\\Wingman/);
  assert.equal(asked.length, 1);
  assert.equal(direct.length, 0);
  assert.ok(asked[0].script.includes(detectionRemovalLine()));
  assert.doesNotMatch(asked[0].script, /foreach \(\$path in @\([^)]*HKLM/, "the key is not among the paths removed as files");
});

test("run as an administrator already (SYSTEM, from a deployment tool), uninstall asks nobody", async () => {
  const fixture = programFilesCopy();
  const lines = [], asked = [], direct = [];
  const code = await runUninstall(["--yes"], { root: fixture.root, home: fixture.home, env: fixture.env, systemFolders: fixture.systemFolders, folders: [], readLnk: () => new Map(), processes: [], removeSignIn: async () => false,
    platform: "win32", canChange: () => true, later: () => {}, remove: () => {}, write: (text) => lines.push(text),
    elevate: async (options) => { asked.push(options); return { approved: true }; }, runAdmin: async (options) => { direct.push(options); return { approved: true }; } });
  assert.equal(code, 0, lines.join("\n"));
  assert.equal(asked.length, 0, "no prompt");
  assert.equal(direct.length, 1);
  assert.match(direct[0].script, /Wait-Process -Id \d+ /);
  assert.ok(direct[0].script.includes(detectionRemovalLine()));
  assert.match(lines.join("\n"), /And, as the administrator this runs as/);
  assert.doesNotMatch(lines.join("\n"), /Windows asks for an administrator/);
});


// #984: a standard user who runs the installer again over a copy installed
// for every user updates that copy (Windows asks for an administrator), and
// says so; only ORION_PER_USER, ORION_INSTALL_DIR or a copy of their own
// puts it elsewhere.
test("install.ps1 looks for a copy for every user before installing one for this user alone", () => {
  const lines = [
    "$installMode = Select-InstallMode -PerUser \"$(Get-Setting 'PER_USER')\" -Groups $tokenGroups",
    "$perUser = $installMode -eq 'user'",
    "$machineCopy = Find-MachineCopy -PerUser \"$(Get-Setting 'PER_USER')\" -Mode $installMode -Chosen \"$chosenDirectory\" -Earlier \"$earlier\" -MachineCopy (Join-Path $machineFolder 'app')",
    "if ($machineCopy) { $perUser = $false; $perUserChosen = $false }",
    "$default = if ($earlier) { $earlier } elseif ($perUser) { $userCopy } else { Join-Path $machineFolder 'app' }",
    "$runtimes = if ($perUser) { $userRuntimes } else { $machineRuntimes }",
    "$installNeedsAdmin = -not (Test-CanChange $directory)",
    "$runtime = Get-DesktopRuntime",
  ];
  let at = -1;
  for (const line of lines) {
    const found = installPs1.indexOf(line);
    assert.ok(found > at, `${line} (in this order: before anything is downloaded)`);
    at = found;
  }
  assert.ok(installPs1.indexOf("$earlier = @(") < installPs1.indexOf("$machineCopy = Find-MachineCopy"));
  assert.match(installPs1, /if \(\$machineCopy\) \{\r?\n\s+Write-Host '    For every user: Orion is installed under Program Files, so Windows asks for an administrator to update it\.'/);
});

test("a one-prompt machine setup uses the release in Program Files and avoids duplicate personal shortcuts", () => {
  const install = psFunctionBody("Invoke-InstallerElevated");
  assert.ok(install.includes("$machineApp = Join-Path $orionFolder ''app''"));
  assert.ok(install.includes("Join-Path (Get-ActiveCopy $machineApp) ''scripts\\install-orion.ps1''"));
  assert.ok(install.indexOf("$process.ExitCode -eq 0") < install.indexOf("& `$sharedSetup -AllUsers -SharedLaunchersOnly"));
  assert.ok(install.includes("$LASTEXITCODE -ne 0 -or $result[-1] -ne ''Orion shared launchers installed''"));
  assert.ok(setupPs1.includes("return 'Orion shared launchers installed'"));
  assert.ok(installPs1.indexOf("function Get-ActiveCopy {") < installPs1.indexOf("function Invoke-InstallerElevated("));
  assert.ok(installPs1.includes("$script:sharedLaunchers -and $setupText -match"));
  assert.match(setupPs1, /if \(\$SharedLaunchersOnly\) \{\s+Install-SharedLaunchers \$root \$repo \$Runtime\s+return/);
  assert.doesNotMatch(setupPs1, /\$env:PUBLIC|\(whoami /i);
});

for (const host of everyPowerShell()) {
test("machine setup keeps its protections without a second elevation (" + host.image + ")", windowsOnly, () => {
  // Exercise the real decisions in isolation. Never start a process, write a
  // registry value or touch an installation on the machine running the test.
  const route = installPs1.match(/^  \$installNeedsAdmin = [\s\S]+?(?=^  \$pending = @\{ Archive)/m)?.[0];
  const launch = psFunctionBody("Invoke-Elevated");
  const flags = launch.match(/^    \$elevation = @\{\}[\s\S]+?(?=^    try \{ \$process = Start-Process)/m)?.[0];
  const installer = psFunctionBody("Invoke-InstallerElevated");
  const check = installer.match(/^    \$expectedRuntime = [\s\S]+?(?=^    \$work = Join-Path)/m)?.[0];
  assert.ok(route && flags && check);
  assert.ok(installPs1.includes("if ($installNeedsAdmin) { $code = Invoke-InstallerElevated $installer $arguments }"));
  assert.match(launch, /Start-Process -FilePath \$program\.Path [^\r\n]*@elevation /);
  assert.ok(installer.includes("'update-task', 'on', '--runtime-dir'"));
  const result = runText(host, [
    "$ErrorActionPreference = 'Stop'",
    "function Test-CanChange { $writable }",
    "function Get-Route($administrator, $perUser, $directory, $writable) {",
    route, flags,
    "  '{0}/{1}' -f $installNeedsAdmin, $elevation.Verb",
    "}",
    "$machineFolder = 'C:\\Program Files\\Example'",
    "$app = Join-Path $machineFolder 'app'",
    "Get-Route $true $false $app $true",
    "Get-Route $true $true $app $true",
    "Get-Route $true $false 'C:\\Custom' $true",
    "Get-Route $false $false $app $false",
    "Get-Route $false $true 'C:\\Personal' $true",
    "function Get-Setting {}",
    "function Stop-Install { throw 'refused' }",
    "function Check-Runtime($path) {",
    "  $runtime = @{ Path = $path }",
    check,
    "  'accepted'",
    "}",
    "$machineRuntimes = Join-Path $machineFolder 'electron'",
    "$runtimeName = 'pinned'",
    "Check-Runtime (Join-Path $machineRuntimes 'pinned\\electron.exe')",
    "try { Check-Runtime (Join-Path $machineRuntimes 'other\\electron.exe') } catch { $_.Exception.Message }",
  ].join("\r\n"));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), ["True/", "False/", "False/", "True/RunAs", "False/RunAs", "accepted", "refused"]);
});

test("uninstall only unregisters this installed launcher after removal (" + host.image + ")", windowsOnly, () => {
  const script = adminRemovalScript([], 4321, { detectionRoot: "C:\\Program Files\\Wingman\\app" });
  // Isolate the exact check from the uninstaller, replacing both registry
  // cmdlets with test helpers before PowerShell sees the program.
  const cleanup = script.match(/^if \(\$detectionMain -ieq [\s\S]*?^\}/m)?.[0];
  assert.ok(cleanup);
  const fixture = cleanup.replaceAll("Get-ItemProperty", "Read-TestStartup").replaceAll("Remove-ItemProperty", "Remove-TestStartup");
  const result = runText(host, [
    "$ErrorActionPreference = 'Stop'",
    "function Test-Path { $exists }",
    "function Read-TestStartup { @{ 'Orion scheduler' = $value } }",
    "function Remove-TestStartup { Write-Host $case }",
    "function Check-Registration {",
    fixture,
    "}",
    "foreach ($installParent in @('C:\\Program Files\\Wingman', 'C:\\Apps\\Wingman')) {",
    "  $detectionMain = Join-Path $installParent 'app\\src\\main.js'",
    "  $run = Join-Path $installParent 'electron\\pinned\\electron.exe'",
    "  $argsText = (@($run, $detectionMain) | ForEach-Object { if ($_ -match '\\s') { '\"' + $_ + '\"' } else { $_ } }) -join ' '",
    "  $command = $argsText + ' desktop --hidden'",
    "  $case = 'still installed'; $exists = $true; $value = $command; Check-Registration",
    "  $case = 'removed ' + $installParent; $exists = $false; Check-Registration",
    "  $case = 'different executable'; $value = $command.Replace('electron.exe', 'other.exe'); Check-Registration",
    "  $case = 'different copy'; $value = $command.Replace('app\\src', 'other\\src'); Check-Registration",
    "  $case = 'different arguments'; $value = $command + ' --custom'; Check-Registration",
    "}",
  ].join("\r\n"));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), ["removed C:\\Program Files\\Wingman", "removed C:\\Apps\\Wingman"]);
});

test(`shared launcher setup checks the runtime and registers only the installed copy (${host.image})`, windowsOnly, () => {
  const setup = setupPs1.match(/^function Set-OrionSignIn \{[\s\S]*?^function Install-SharedLaunchers \{[\s\S]*?^\}/m)?.[0];
  assert.ok(setup);
  // The actual setup functions, with no filesystem or registry writes.
  const script = [
    "$ErrorActionPreference = 'Stop'",
    setup,
    "$ProgramFilesFolder = 'C:\\Program Files'; $AllUsers = $true; $installed = $true",
    "$machine = Join-Path $ProgramFilesFolder 'Wingman\\app'; $personal = 'C:\\Users\\A\\Programs\\Orion'",
    "$runtimeDir = 'C:\\Program Files\\Wingman\\electron\\pinned'; $exe = Join-Path $runtimeDir 'electron.exe'",
    "function Get-RuntimeFolder { $runtimeDir }",
    "function Read-RuntimeManifest { 'pinned' }",
    "function Assert-AdminOnlyFolders { if ($args[0].Count -ne 2) { throw 'unchecked' } }",
    "function Get-ShortcutFolders { if (-not $args[0]) { throw 'personal folder' }; 'desktop','programs' }",
    "function New-OrionShortcut { Write-Host ('shortcut ' + $args[0]) }",
    "function Test-InstalledCopy { $installed }",
    "function Test-Path { $true }",
    "function New-Item { throw 'no writes' }",
    "function New-ItemProperty { param($LiteralPath, $Name, $Value) Write-Host ($LiteralPath + '|' + $Name + '|' + $Value) }",
    "try { Install-SharedLaunchers $machine $machine 'C:\\Users\\A\\electron.exe'; exit 8 } catch { Write-Host 'refused wrong runtime' }",
    "try { Install-SharedLaunchers $personal $machine $exe; exit 9 } catch { Write-Host 'refused wrong root' }",
    "Install-SharedLaunchers $machine $machine $exe",
    "Set-OrionSignIn $machine $exe $machine $false",
    "Set-OrionSignIn $personal $exe $personal $false",
    "$installed = $false; Set-OrionSignIn $machine $exe $machine $true",
  ].join("\r\n");
  const result = runText(host, script);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
    'refused wrong runtime', 'refused wrong root', 'shortcut desktop', 'shortcut programs',
    'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run|Orion scheduler|"C:\\Program Files\\Wingman\\electron\\pinned\\electron.exe" "C:\\Program Files\\Wingman\\app\\src\\main.js" desktop --hidden',
    'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run|Orion scheduler|"C:\\Program Files\\Wingman\\electron\\pinned\\electron.exe" C:\\Users\\A\\Programs\\Orion\\src\\main.js desktop --hidden',
  ]);
});

// Select-InstallMode's text, run in this PowerShell with each account.
test(`install.ps1 picks for every user when the account can be an administrator, else for this user (${host.image})`, windowsOnly, () => {
  const body = psFunctionBody("Select-InstallMode");
  assert.match(body, /^\s*param\(/);
  const groups = {
    elevated: '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Mandatory group, Enabled by default, Enabled group, Group owner" "Mandatory Label\\High Mandatory Level","Label","S-1-16-12288",""',
    system: '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Enabled by default, Enabled group, Group owner" "Mandatory Label\\System Mandatory Level","Label","S-1-16-16384",""',
    canElevate: '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only" "Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""',
    standard: '"BUILTIN\\Users","Alias","S-1-5-32-545","Mandatory group, Enabled by default, Enabled group" "Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""',
  };
  const cases = [
    ["", groups.elevated, "machine"], ["", groups.system, "machine"], ["", groups.canElevate, "machine"], ["", groups.standard, "user"],
    ["", "", "machine"], ["1", groups.elevated, "user"], ["yes", groups.system, "user"], ["0", groups.standard, "machine"], ["false", groups.standard, "machine"],
  ];
  const script = [`function Select-InstallMode {\r\n${body}\r\n}`,
    ...cases.map(([setting, list]) => `Write-Output (Select-InstallMode -PerUser ${psLiteral(setting)} -Groups ${psLiteral(list)})`)].join("\r\n");
  const result = runText(host, script);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), cases.map(([, , mode]) => mode));
});

// #984: Find-MachineCopy's text, run in this PowerShell over a stand-in
// Program Files\Wingman\app.
test(`install.ps1 brings a copy for every user up to date, not a second one, where this account is not an administrator (${host.image})`, windowsOnly, () => {
  const body = psFunctionBody("Find-MachineCopy");
  assert.match(body, /^\s*param\(/);
  const machine = join(scratch(), "Program Files", "Wingman", "app");
  const missing = join(scratch(), "Program Files", "Wingman", "app");
  mkdirSync(join(machine, "src"), { recursive: true });
  writeFileSync(join(machine, "src", "main.js"), "// installed");
  const own = "C:\\Users\\someone\\AppData\\Local\\Programs\\Wingman";
  const cases = [
    [["", "user", "", "", machine], machine],
    [["", "machine", "", "", machine], ""],
    [["1", "user", "", "", machine], ""],
    [["", "user", "D:\\Apps\\Wingman", "", machine], ""],
    [["", "user", "", own, machine], ""],
    [["", "user", "", "", missing], ""],
  ];
  const script = [`function Find-MachineCopy {\r\n${body}\r\n}`,
    ...cases.map(([[perUser, mode, chosen, earlier, copy]]) =>
      `Write-Output ('[' + (Find-MachineCopy -PerUser ${psLiteral(perUser)} -Mode ${psLiteral(mode)} -Chosen ${psLiteral(chosen)} -Earlier ${psLiteral(earlier)} -MachineCopy ${psLiteral(copy)}) + ']')`)].join("\r\n");
  const result = runText(host, script);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), cases.map(([, found]) => `[${found}]`));
});

test(`install.ps1 tells a policy block from other refusals (${host.image})`, windowsOnly, () => {
  const body = psFunctionBody("Get-PolicyBlock");
  const cases = [[1260, "", "folder"], [4551, "", "control"], [4556, "", "control"], [0, "This program is blocked by group policy.", "folder"],
    [0, "An Application Control policy has blocked this file.", "control"], [5, "Access is denied.", ""], [0, "The file is missing.", ""]];
  const script = [`function Get-PolicyBlock {\r\n${body}\r\n}`,
    ...cases.map(([code, message]) => `Write-Output ('[' + (Get-PolicyBlock -Code ${code} -Message ${psLiteral(message)}) + ']')`)].join("\r\n");
  const result = runText(host, script);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), cases.map(([, , block]) => `[${block}]`));
});

// The Wingman Update task's writer (#952): the same text, run through
// powerShellHost, with the same stand-ins.
test(`the update task writes the detection value with Set-DetectionVersion, through powerShellHost (read back by ${host.image})`, windowsOnly, (t) => {
  const programFiles = join(scratch(), "Program Files");
  const root = join(programFiles, "Wingman", "app");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "release.json"), JSON.stringify({ version: "27.1.3" }));
  const key = `HKCU:\\Software\\OrionDetectionTest-${randomUUID()}`;
  t.after(() => runText(host, `Remove-Item -LiteralPath ${psLiteral(key)} -Recurse -Force -ErrorAction SilentlyContinue`));
  const script = detectionScript(root, { key, programFiles });
  assert.ok(script.includes(SET_DETECTION_VERSION[0]) && !script.includes("HKLM:"), "Set-DetectionVersion's own lines, on the stand-in key");
  assert.equal(writeDetectionVersion(root, { script }), "27.1.3");
  const read = runText(host, `(Get-ItemProperty -LiteralPath ${psLiteral(key)} -Name 'Version').Version`);
  assert.equal(read.stdout.trim(), "27.1.3");
  // A copy outside Program Files: nothing written, nothing returned.
  const outside = join(scratch(), "Apps", "Wingman");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "release.json"), JSON.stringify({ version: "27.1.4" }));
  assert.equal(writeDetectionVersion(outside, { script: detectionScript(outside, { key, programFiles }) }), null);
  assert.equal(runText(host, `(Get-ItemProperty -LiteralPath ${psLiteral(key)} -Name 'Version').Version`).stdout.trim(), "27.1.3");
});

// Set-DetectionVersion's own text, with HKLM swapped for a key of this
// user's and Program Files for a folder of the test's.
test(`Set-DetectionVersion records the version the copy runs, only under Program Files (${host.image})`, windowsOnly, (t) => {
  const programFiles = join(scratch(), "Program Files");
  const root = join(programFiles, "Wingman", "app");
  const commit = "0123456789abcdef0123456789abcdef01234567";
  mkdirSync(join(root, "versions", commit), { recursive: true });
  writeFileSync(join(root, "release.json"), JSON.stringify({ version: "27.1.0" }));
  writeFileSync(join(root, "versions", commit, "release.json"), JSON.stringify({ version: "27.1.2" }));
  writeFileSync(join(root, "versions", commit, ".complete"), "");
  writeFileSync(join(root, "versions", "active.json"), JSON.stringify({ channel: "stable", stable: commit, beta: null }));
  const outside = join(scratch(), "Apps", "Wingman");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "release.json"), JSON.stringify({ version: "27.1.0" }));
  const key = `HKCU:\\Software\\OrionDetectionTest-${randomUUID()}`;
  t.after(() => runText(host, `Remove-Item -LiteralPath ${psLiteral(key)} -Recurse -Force -ErrorAction SilentlyContinue`));
  const body = psFunctionBody("Set-DetectionVersion")
    .replace("[Environment]::GetFolderPath('ProgramFiles')", psLiteral(programFiles))
    .replace(`'${DETECTION_KEY_POWERSHELL}'`, psLiteral(key));
  assert.ok(body.includes(psLiteral(key)) && body.includes(psLiteral(programFiles)));
  const read = `(Get-ItemProperty -LiteralPath ${psLiteral(key)} -Name 'Version' -ErrorAction SilentlyContinue).Version`;
  const script = [`$ErrorActionPreference = 'Stop'`, `function Set-DetectionVersion {\r\n${body}\r\n}`,
    `Write-Output ('outside:' + (Set-DetectionVersion ${psLiteral(outside)}) + ':' + (Test-Path -LiteralPath ${psLiteral(key)}))`,
    `Write-Output ('active:' + (Set-DetectionVersion ${psLiteral(root)}) + ':' + ${read})`,
    // A release whose version is not one Orion stamps is not recorded.
    `Set-Content -LiteralPath ${psLiteral(join(root, "versions", commit, "release.json"))} -Value '{"version":"not a version"}'`,
    `Write-Output ('odd:' + (Set-DetectionVersion ${psLiteral(root)}) + ':' + ${read})`,
    // Without versions\\active.json, the install folder's own copy.
    `Remove-Item -LiteralPath ${psLiteral(join(root, "versions", "active.json"))}`,
    `Write-Output ('own:' + (Set-DetectionVersion ${psLiteral(root)}) + ':' + ${read})`].join("\r\n");
  const result = runText(host, script);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), ["outside::False", "active:27.1.2:27.1.2", "odd::27.1.2", "own:27.1.0:27.1.0"]);
});
}

// install.ps1 run against a stand-in site, with its account's groups and,
// for a policy block, Windows' refusal stood in for. This Node.js stands in
// for the desktop runtime (EDITH_ELECTRON_PATH); nothing is downloaded but
// the stand-in installer, which says it ran.
async function runInstall(t, host, { groups, refuse = null, previous = null, env: extra = {} }) {
  const listener = http.createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "text/javascript" });
    response.end(`// EDITH installer (test stand-in)\nconsole.log("STAND-IN RAN " + process.argv.slice(2).join(" "));\nprocess.exit(${previous ? 0 : 1});\n`);
  });
  await new Promise((done) => listener.listen(0, "127.0.0.1", done));
  t.after(() => listener.close());
  const directory = scratch();
  if (previous) {
    const copy = join(directory, "Local", "Programs", previous);
    mkdirSync(join(copy, "src"), { recursive: true });
    mkdirSync(join(copy, "scripts"));
    writeFileSync(join(copy, "src", "main.js"), "// earlier install");
    // A signed release may predate either rename. It must receive the same
    // runtime and nested-setup flag, no matter which names it reads.
    writeFileSync(join(copy, "scripts", `install-${previous.toLowerCase()}.ps1`), [
      "param([string]$Runtime)",
      'if ($env:ORION_SETUP_NESTED -ne "1" -or $env:WINGMAN_SETUP_NESTED -ne "1" -or $env:EDITH_SETUP_NESTED -ne "1") { exit 1 }',
      'if ($Runtime -ne $env:ORION_ELECTRON_PATH -or $Runtime -ne $env:WINGMAN_ELECTRON_PATH -or $Runtime -ne $env:EDITH_ELECTRON_PATH) { exit 1 }',
      `Write-Output "SETUP ${previous}"`,
    ].join("\r\n"));
  }
  // Program Files is found through Windows (#945): the stand-in goes in its place.
  const machineFolder = "$machineFolder = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Wingman'";
  assert.ok(installPs1.includes(machineFolder));
  let local = installPs1.replace("$site = 'https://agent.ascii.computer'", `$site = 'http://127.0.0.1:${listener.address().port}'`)
    .replace(machineFolder, `$machineFolder = Join-Path ${psLiteral(join(directory, "Program Files"))} 'Wingman'`)
    .replace("$tokenGroups = Get-TokenGroups", `$tokenGroups = ${psLiteral(groups)}`);
  if (refuse !== null) {
    local = local.replace("  function Invoke-AsNode([string]$Program, [string[]]$Arguments) {\r\n",
      `  function Invoke-AsNode([string]$Program, [string[]]$Arguments) {\r\n    throw (New-Object System.ComponentModel.Win32Exception ${refuse})\r\n`);
    assert.ok(local.includes("Win32Exception"), "Windows' refusal is stood in for");
  }
  writeFileSync(join(directory, "install.ps1"), local);
  mkdirSync(join(directory, "Temp"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(EDITH|WINGMAN|ORION)_/i.test(name)));
  const child = spawnPowerShell(host, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(directory, "install.ps1")],
    { env: { ...env, EDITH_ELECTRON_PATH: process.execPath, EDITH_CHANNEL: "stable", LOCALAPPDATA: join(directory, "Local"),
      TEMP: join(directory, "Temp"), TMP: join(directory, "Temp"), ...extra },
    windowsHide: true });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text) => { output += text; });
  const status = await new Promise((done) => child.once("close", done));
  return { status, output: output.replace(/\s+/g, " "), directory };
}

const STANDARD = '"BUILTIN\\Users","Alias","S-1-5-32-545","Mandatory group, Enabled by default, Enabled group" "Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""';
const ADMIN = '"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only" "Mandatory Label\\Medium Mandatory Level","Label","S-1-16-8192",""';

for (const host of everyPowerShell()) {
test(`install.ps1 installs for this user when the account cannot be an administrator, and says so (${host.image})`, windowsOnly, async (t) => {
  const { output, directory } = await runInstall(t, host, { groups: STANDARD });
  assert.match(output, /For you alone: this account is not an administrator of this computer/);
  assert.ok(output.includes(`STAND-IN RAN --dir ${join(directory, "Local", "Programs", "Orion")} --channel stable`), output);
});

for (const previous of ["EDITH", "Wingman", "Orion"]) {
  test(`install.ps1 updates an existing ${previous} copy in place and runs its own setup (${host.image})`, windowsOnly, async t => {
    const { output, directory, status } = await runInstall(t, host, {
      groups: STANDARD, previous, env: { ORION_CHANNEL: "beta", WINGMAN_CHANNEL: "stable" },
    });
    assert.equal(status, 0, output);
    assert.ok(output.includes(`STAND-IN RAN --dir ${join(directory, "Local", "Programs", previous)} --channel beta`), output);
    assert.ok(output.includes(`SETUP ${previous}`), output);
    assert.match(output, /Orion is updated\./);
  });
}

test(`install.ps1 installs for every user when the account can be an administrator (${host.image})`, windowsOnly, async (t) => {
  const { output, directory } = await runInstall(t, host, { groups: ADMIN });
  assert.doesNotMatch(output, /For you alone/);
  // The stand-in Program Files is this account's to change, so nothing asks.
  assert.ok(output.includes(`STAND-IN RAN --dir ${join(directory, "Program Files", "Wingman", "app")} --channel stable`), output);
});

test(`install.ps1 stops with the command for IT when a policy blocks the runtime in the user's own folder (${host.image})`, windowsOnly, async (t) => {
  const { status, output } = await runInstall(t, host, { groups: STANDARD, refuse: 1260 });
  assert.notEqual(status, 0);
  assert.match(output, /Your organization only allows programs from Program Files\. Ask IT to run, in PowerShell as an administrator: irm https:\/\/agent\.ascii\.computer\/install\.ps1 \| iex/);
  assert.match(output, /Nothing was installed\./);
  assert.doesNotMatch(output, /STAND-IN RAN/);
  const control = await runInstall(t, host, { groups: STANDARD, refuse: 4551 });
  assert.match(control.output, /application control does not allow the desktop runtime in your own folder\. Ask IT to allow it by its publisher/);
  // For every user, a refusal is reported as before: there is nowhere else to put it.
  const machine = await runInstall(t, host, { groups: ADMIN, refuse: 1260 });
  assert.match(machine.output, /Windows would not start the desktop runtime\./);
  assert.doesNotMatch(machine.output, /Ask IT to run/);
  // WINGMAN_PER_USER=1 is this user's install too.
  const forced = await runInstall(t, host, { groups: ADMIN, refuse: 1260, env: { WINGMAN_PER_USER: "1" } });
  assert.match(forced.output, /Your organization only allows programs from Program Files\./);
});
}

test("the runtime a policy blocks in the user's folder is removed, never one elsewhere", () => {
  const stop = psFunctionBody("Stop-PolicyBlocked");
  assert.ok(stop.includes('if ("$folder".ToLower().StartsWith("$userRuntimes\\".ToLower())) { Remove-TreeNoFollow $folder }'), stop);
  assert.ok(existsSync(new URL("../docs/deploying.md", import.meta.url)));
  assert.equal(readdirSync(new URL("../docs/", import.meta.url)).includes("deploying.md"), true);
});
