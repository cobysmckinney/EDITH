// Starting EDITH: the launcher's entry guard, the desktop runtime shared by
// several launches, and restarting into an update.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { relaunchCommand } from '../src/desktop/launch.js';

function folder(t, prefix = 'edith-launch-test-') {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return directory;
}

// --- Restart to update -------------------------------------------------------

test('"Restart to update" starts the new window in the folder EDITH was started in', t => {
  const workspace = folder(t);
  const [file, args, options] = relaunchCommand({ node: '/usr/bin/node', root: join('/opt', 'edith'), cwd: () => workspace });
  assert.equal(file, '/usr/bin/node');
  assert.deepEqual(args, [join('/opt', 'edith', 'src', 'main.js'), 'desktop']);
  assert.deepEqual(options, { detached: true, stdio: 'ignore', windowsHide: true, cwd: workspace });
});

test('a start folder that no longer exists falls back to the home folder', t => {
  const gone = join(folder(t), 'removed');
  assert.equal(relaunchCommand({ node: 'node', root: '/opt/edith', cwd: () => gone })[2].cwd, homedir());
  const unreadable = () => { throw Object.assign(new Error('ENOENT: no such file or directory, uv_cwd'), { code: 'ENOENT' }); };
  assert.equal(relaunchCommand({ node: 'node', root: '/opt/edith', cwd: unreadable })[2].cwd, homedir());
});
