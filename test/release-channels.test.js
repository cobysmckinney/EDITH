import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function fixture(t, { missingPart = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'edith-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'vendor/electron/win32-x64'), { recursive: true });
  cpSync(new URL('../scripts/bundle.js', import.meta.url), join(root, 'scripts/bundle.js'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', version: '1.2.3' }));
  writeFileSync(join(root, 'vendor/electron/win32-x64/manifest.json'), JSON.stringify({ version: '44.4.5', parts: ['part-00'] }));
  if (!missingPart) writeFileSync(join(root, 'vendor/electron/win32-x64/part-00'), 'vendored-electron-fixture');
  writeFileSync(join(root, 'source.js'), 'committed-source-fixture');
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init');
  git('add', '.');
  git('-c', 'user.name=Release Test', '-c', 'user.email=release@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
  return { root, run: () => spawnSync(process.execPath, ['scripts/bundle.js'], { cwd: root, encoding: 'utf8' }) };
}

test('vendored release contains committed source and runtime, never untracked local files', t => {
  const { root, run } = fixture(t);
  writeFileSync(join(root, 'local-secret.txt'), 'untracked-secret-fixture');
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const directory = join(root, 'release/vendored');
  const [name] = readdirSync(directory);
  assert.match(name, /^EDITH-1\.2\.3-vendored-[a-f0-9]+\.zip$/);
  const archive = readFileSync(join(directory, name));
  assert.ok(archive.includes(Buffer.from('committed-source-fixture')));
  assert.ok(archive.includes(Buffer.from('vendored-electron-fixture')));
  assert.ok(!archive.includes(Buffer.from('untracked-secret-fixture')));
  assert.match(result.stdout, /SHA-256: [a-f0-9]{64}/);
});

test('vendored release rejects edits that would be silently omitted', t => {
  const { root, run } = fixture(t);
  writeFileSync(join(root, 'source.js'), 'uncommitted change');
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Commit or stash/);
});

test('vendored release rejects an incomplete runtime in the commit', t => {
  const { run } = fixture(t, { missingPart: true });
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Electron parts missing/);
});
