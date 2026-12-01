import test from 'node:test';
import assert from 'node:assert/strict';
import { runShellTool, shellForPlatform, withoutPowerShell7ModulePaths } from '../src/shell.js';
import { windowsPowerShell } from '../src/windows-system.js';

test('shell selection follows the host platform', () => {
  // By full path: a bare name is looked up in the child's working folder first.
  assert.equal(shellForPlatform('win32').executable, windowsPowerShell());
  assert.match(shellForPlatform('win32').executable, /^[A-Z]:\\.*\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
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
  const env = shellEnvironment({ EDITH_PS_BOOT: 'x' }, { PATH: '/bin', API_KEY: 'sk-fixture', Api_Key: 'sk-fixture', SEARCH_API_KEY: 'search-fixture', OPENAI_API_KEY: 'the-users-own', MODEL: 'm' });
  assert.deepEqual(env, { PATH: '/bin', OPENAI_API_KEY: 'the-users-own', MODEL: 'm', EDITH_PS_BOOT: 'x' });

  const saved = { key: process.env.API_KEY, search: process.env.SEARCH_API_KEY, kept: process.env.EDITH_FIXTURE_KEPT };
  process.env.API_KEY = 'sk-fixture-not-a-secret';
  process.env.SEARCH_API_KEY = 'search-fixture-not-a-secret';
  process.env.EDITH_FIXTURE_KEPT = 'kept';
  try {
    const command = process.platform === 'win32'
      ? 'Write-Output "[$env:API_KEY|$env:SEARCH_API_KEY|$env:EDITH_FIXTURE_KEPT]"'
      : 'printf "[%s|%s|%s]\\n" "$API_KEY" "$SEARCH_API_KEY" "$EDITH_FIXTURE_KEPT"';
    const result = await runShellTool({ command });
    assert.equal(result.exit_code, 0, JSON.stringify(result));
    assert.equal(result.stdout.trim(), '[||kept]');
  } finally {
    for (const [name, value] of [['API_KEY', saved.key], ['SEARCH_API_KEY', saved.search], ['EDITH_FIXTURE_KEPT', saved.kept]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});
