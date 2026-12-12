import test from 'node:test';
import assert from 'node:assert/strict';
import { runShellTool, shellForPlatform, withoutPowerShell7ModulePaths, childModulePath, POWERSHELL_EXECUTABLE, POWERSHELL_HOST } from '../src/shell.js';
import { powerShellPath, powerShell7, windowsPowerShell, powerShellHost } from '../src/windows-system.js';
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
  ];
  // Windows PowerShell's own folders, plus 5.1 module folders that merely
  // contain a "PowerShell" folder (SQL Server's), must stay.
  const windowsPowerShell = [
    String.raw`C:\Modules\az_15.6.1`,
    String.raw`C:\Users\packer\Documents\WindowsPowerShell\Modules`,
    String.raw`C:\Program Files\WindowsPowerShell\Modules`,
    String.raw`C:\Windows\system32\WindowsPowerShell\v1.0\Modules`,
    String.raw`C:\Program Files\Microsoft SQL Server\130\Tools\PowerShell\Modules` + '\\',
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
