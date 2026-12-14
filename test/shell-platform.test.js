import test from 'node:test';
import assert from 'node:assert/strict';
import { runShellTool, shellForPlatform, withoutPowerShell7ModulePaths, childModulePath, POWERSHELL_EXECUTABLE, POWERSHELL_HOST } from '../src/shell.js';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { powerShellPath, powerShell7, windowsPowerShell, powerShellHost, powerShellChildEnv } from '../src/windows-system.js';
import { shellLabel, shellSyntaxNote, POWERSHELL_HOST as CONSTANTS_HOST } from '../src/constants.js';

test('shell selection follows the host platform', () => {
  // By full path: a bare name is looked up in the child's working folder first.
  // The resolver's PowerShell: 7 from Program Files, else 5.1 from System32.
  assert.equal(shellForPlatform('win32').executable, powerShellPath());
  assert.equal(POWERSHELL_EXECUTABLE, powerShellPath());
  assert.equal(POWERSHELL_HOST, CONSTANTS_HOST, 'one resolved host per process');
  assert.ok([powerShell7(), windowsPowerShell()].includes(POWERSHELL_EXECUTABLE));
  assert.match(shellForPlatform('win32').executable, /^[A-Z]:\\.+\\(pwsh|powershell)\.exe$/i);
  assert.equal(shellForPlatform('win32').label, POWERSHELL_HOST.label);
  assert.equal(shellForPlatform('linux').executable, 'bash');
  assert.equal(shellForPlatform('darwin').executable, 'bash');
});

// The PSModulePath a GitHub Actions step (started from pwsh 7) passes on.
test('Windows PowerShell children do not inherit PowerShell 7 module folders', () => {
  const powerShell7 = [
    String.raw`C:\Users\runneradmin\Documents\PowerShell\Modules`,
    String.raw`C:\Program Files\PowerShell\Modules`,
    String.raw`c:\program files\powershell\7\Modules`,
    String.raw`C:\Program Files\PowerShell\7-preview\Modules` + '\\',
    // The Microsoft Store's PowerShell 7 and its preview (#968): a package
    // folder under WindowsApps, on any drive, and Documents moved to OneDrive.
    String.raw`c:\program files\windowsapps\microsoft.powershell_7.7.1.0_x64__8wekyb3d8bbwe\Modules`,
    String.raw`D:\WindowsApps\Microsoft.PowerShellPreview_7.8.0.0_arm64__8wekyb3d8bbwe\Modules` + '\\',
    String.raw`C:\Users\someone\OneDrive\Documents\PowerShell\Modules`,
  ];
  // Windows PowerShell's own folders, plus 5.1 module folders that merely
  // contain a "PowerShell" folder (SQL Server's), must stay.
  const windowsPowerShell = [
    String.raw`C:\Modules\az_15.6.1`,
    String.raw`C:\Users\packer\Documents\WindowsPowerShell\Modules`,
    String.raw`C:\Program Files\WindowsPowerShell\Modules`,
    String.raw`C:\Windows\system32\WindowsPowerShell\v1.0\Modules`,
    String.raw`C:\Program Files\Microsoft SQL Server\130\Tools\PowerShell\Modules` + '\\',
    String.raw`C:\Users\someone\OneDrive\Documents\WindowsPowerShell\Modules`,
    String.raw`C:\Program Files\WindowsApps\Contoso.Tools_1.0.0.0_x64__abcdefghijklm\Modules`,
  ];
  const inherited = [...powerShell7, ...windowsPowerShell].join(';');
  assert.equal(withoutPowerShell7ModulePaths(inherited), windowsPowerShell.join(';'));
  assert.equal(withoutPowerShell7ModulePaths(undefined), undefined);
  assert.equal(withoutPowerShell7ModulePaths(''), '');

  // Only a Windows PowerShell 5.1 child loses them; PowerShell 7 puts its own
  // folders first and keeps what it was given.
  const desktop = powerShellHost({ SystemRoot: 'C:\\Windows' }, () => false);
  const core = powerShellHost({ ProgramFiles: 'C:\\Program Files' }, () => true);
  assert.equal(childModulePath(inherited, desktop, 'win32'), windowsPowerShell.join(';'));
  assert.equal(childModulePath(inherited, core, 'win32'), inherited);
  assert.equal(childModulePath(inherited, desktop, 'linux'), inherited);
});

// #968: started from the Microsoft Store's PowerShell 7, Windows PowerShell
// 5.1 inherits its module folder under WindowsApps and loads 7's copy of
// Microsoft.PowerShell.Utility, which fails: Get-FileHash is not recognized.
// A stand-in for that folder, and the real one where the Store's PowerShell
// is installed, first shows the failure, then that the child Wingman starts
// keeps Get-FileHash.
const UTILITY_FOR_POWERSHELL_7 = [
  "@{",
  "  GUID = '1da87e53-152b-403e-98dc-74d7b4d63d59'",
  "  ModuleVersion = '7.0.0.0'",
  "  CompatiblePSEditions = @('Core')",
  "  NestedModules = @('Microsoft.PowerShell.Commands.Utility.dll')",
  "  CmdletsToExport = @('Get-FileHash')",
  "  FunctionsToExport = @()",
  "}",
].join('\r\n');
const withWindowsPowerShell = { skip: (process.platform !== 'win32' || !existsSync(windowsPowerShell())) && 'needs Windows PowerShell 5.1' };
test('a Windows PowerShell 5.1 child started from the Store PowerShell 7 keeps Get-FileHash', withWindowsPowerShell, (t) => {
  const desktop = powerShellHost(process.env, (path) => path !== powerShell7());
  assert.equal(desktop.edition, 'desktop');
  const run = (env, script) => spawnSync(desktop.path, ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', env, windowsHide: true, timeout: 120_000 });
  const withModulePath = (modulePath) => ({
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'psmodulepath')),
    PSModulePath: modulePath,
  });
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const windowsPowerShellFolders = [join(programFiles, 'WindowsPowerShell', 'Modules'), join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules')];
  const hashScript = '(Get-FileHash -LiteralPath $env:ComSpec -Algorithm SHA256).Algorithm';

  const root = mkdtempSync(join(tmpdir(), 'wingman-store-pwsh-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const standIn = join(root, 'WindowsApps', 'Microsoft.PowerShell_7.9.0.0_x64__8wekyb3d8bbwe', 'Modules');
  mkdirSync(join(standIn, 'Microsoft.PowerShell.Utility'), { recursive: true });
  writeFileSync(join(standIn, 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1'), UTILITY_FOR_POWERSHELL_7);
  const storeFolders = [standIn];

  const found = run(withModulePath(windowsPowerShellFolders.join(';')), '(Get-AppxPackage -Name Microsoft.PowerShell).InstallLocation');
  const installed = found.status === 0 ? found.stdout.trim().split(/\r?\n/)[0] : '';
  if (installed && existsSync(join(installed, 'Modules'))) storeFolders.push(join(installed, 'Modules'));
  else t.diagnostic('the Microsoft Store PowerShell 7 is not installed here: only the stand-in is checked');

  for (const store of storeFolders) {
    const inherited = withModulePath([join(root, 'Documents', 'PowerShell', 'Modules'), store, ...windowsPowerShellFolders].join(';'));
    const broken = run(inherited, hashScript);
    assert.doesNotMatch(broken.stdout, /SHA256/, `${store} breaks a 5.1 child that keeps it`);
    assert.match(broken.stderr, /Get-FileHash/, broken.stderr);

    const childEnv = powerShellChildEnv(desktop, inherited);
    assert.equal(childEnv.PSModulePath, windowsPowerShellFolders.join(';'), "5.1's own folders stay");
    const child = run(childEnv, hashScript);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.trim(), 'SHA256', store);
  }
});

test('the model is told which PowerShell syntax works', () => {
  const core = powerShellHost({ ProgramFiles: 'C:\\Program Files' }, () => true);
  const desktop = powerShellHost({ SystemRoot: 'C:\\Windows' }, () => false);
  assert.match(shellSyntaxNote('win32', core), /^PowerShell 7 syntax works: && and \|\|, \?\? and \?\?=, and the ternary a \? b : c\.$/);
  assert.match(shellSyntaxNote('win32', desktop), /Windows PowerShell 5\.1: &&, \|\|, \?\? and the ternary operator are parse errors/);
  // A fresh env object is resolved on its own; these paths do not exist here.
  assert.equal(shellLabel('win32', { ProgramFiles: 'Z:\\none', SystemRoot: 'Z:\\none' }), 'Windows PowerShell 5.1 (powershell.exe)');
  assert.equal(shellSyntaxNote('linux'), '');
  assert.equal(shellLabel('linux'), 'bash');
  // The process's own note matches the process's own host.
  assert.match(shellSyntaxNote('win32'), POWERSHELL_HOST.edition === 'core' ? /PowerShell 7 syntax works: && and \|\|/ : /Windows PowerShell 5\.1/);
  assert.equal(shellLabel('win32'), POWERSHELL_HOST.label);
});

test('bash reports output, exit status, and the selected shell', { skip: process.platform === 'win32' }, async () => {
  const success = await runShellTool({ command: 'printf "fixture\\n"' });
  assert.equal(success.exit_code, 0, JSON.stringify(success));
  assert.equal(success.stdout, 'fixture\n');
  assert.equal(success.shell, 'bash');

  const failure = await runShellTool({ command: 'exit 7' });
  assert.equal(failure.exit_code, 7, JSON.stringify(failure));
});

test('bash cancellation ends a running command', { skip: process.platform === 'win32' }, async () => {
  const controller = new AbortController();
  const result = runShellTool({ command: 'sleep 30', timeout_ms: 30000 }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  const stopped = await result;
  assert.equal(stopped.cancelled, true);
  assert.match(stopped.error, /termination was requested/);
});

// Wingman keeps its configuration, API key included, in process.env.
test('commands run for the model do not inherit Wingman\'s API keys', async () => {
  const { shellEnvironment } = await import('../src/shell-environment.js');
  const env = shellEnvironment({ WINGMAN_PS_BOOT: 'x' }, { PATH: '/bin', API_KEY: 'sk-fixture', Api_Key: 'sk-fixture', SEARCH_API_KEY: 'search-fixture', OPENAI_API_KEY: 'the-users-own', MODEL: 'm' });
  // PowerShell 7 sends no telemetry and checks for no update in a child.
  assert.deepEqual(env, { PATH: '/bin', OPENAI_API_KEY: 'the-users-own', MODEL: 'm', POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off', WINGMAN_PS_BOOT: 'x' });
  assert.equal(shellEnvironment({}, { POWERSHELL_TELEMETRY_OPTOUT: '0' }).POWERSHELL_TELEMETRY_OPTOUT, '1');

  const saved = { key: process.env.API_KEY, search: process.env.SEARCH_API_KEY, kept: process.env.WINGMAN_TEST_FIXTURE_KEPT };
  process.env.API_KEY = 'sk-fixture-not-a-secret';
  process.env.SEARCH_API_KEY = 'search-fixture-not-a-secret';
  process.env.WINGMAN_TEST_FIXTURE_KEPT = 'kept';
  try {
    const command = process.platform === 'win32'
      ? 'Write-Output "[$env:API_KEY|$env:SEARCH_API_KEY|$env:WINGMAN_TEST_FIXTURE_KEPT]"'
      : 'printf "[%s|%s|%s]\\n" "$API_KEY" "$SEARCH_API_KEY" "$WINGMAN_TEST_FIXTURE_KEPT"';
    const result = await runShellTool({ command });
    assert.equal(result.exit_code, 0, JSON.stringify(result));
    assert.equal(result.stdout.trim(), '[||kept]');
  } finally {
    for (const [name, value] of [['API_KEY', saved.key], ['SEARCH_API_KEY', saved.search], ['WINGMAN_TEST_FIXTURE_KEPT', saved.kept]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});
