import test from 'node:test';
import assert from 'node:assert/strict';
import { runShellTool, shellForPlatform } from '../src/shell.js';

test('shell selection follows the host platform', () => {
  assert.equal(shellForPlatform('win32').executable, 'powershell.exe');
  assert.equal(shellForPlatform('linux').executable, 'bash');
  assert.equal(shellForPlatform('darwin').executable, 'bash');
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
