import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import config from '../electron-builder.config.cjs';

const supported = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch);
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'edith-installer-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home with spaces');
  mkdirSync(home);
  const script = join(root, 'install-edith.sh');
  copyFileSync(new URL('../scripts/install-edith.sh', import.meta.url), script);
  const image = join(root, `EDITH-1.2.3-application-linux-${process.arch}.AppImage`);
  writeFileSync(image, '#!/bin/sh\nprintf "EDITH fixture"\n');
  const run = (args = [], extraEnv = {}) => spawnSync('bash', [script, ...args], {
    cwd: home, encoding: 'utf8', env: { ...process.env, HOME: home, XDG_DATA_HOME: '', ...extraEnv },
  });
  return { root, home, image, run };
}

test('installer adds a runnable application and menu entry, and replaces an earlier version', { skip: !supported }, t => {
  const { home, image, run } = fixture(t);
  const installed = join(home, '.local/share/edith/EDITH.AppImage');
  const desktop = join(home, '.local/share/applications/edith.desktop');
  let result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(installed, 'utf8'), readFileSync(image, 'utf8'));
  assert.equal(statSync(installed).mode & 0o777, 0o755);
  assert.equal(spawnSync(installed, [], { encoding: 'utf8' }).stdout, 'EDITH fixture');
  assert.ok(readFileSync(desktop, 'utf8').includes(`Exec="${installed}"`));
  writeFileSync(image, '#!/bin/sh\nprintf "updated fixture"\n');
  result = run([image]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(spawnSync(installed, [], { encoding: 'utf8' }).stdout, 'updated fixture');
  assert.deepEqual(readdirSync(join(home, '.local/share/edith')), ['EDITH.AppImage']);
});

test('installer honors XDG paths and escapes desktop Exec special characters', { skip: !supported }, t => {
  const { root, run } = fixture(t);
  const dataHome = join(root, 'data "quote" $dollar `tick` \\slash %field');
  const result = run([], { XDG_DATA_HOME: dataHome });
  assert.equal(result.status, 0, result.stderr);
  const desktop = join(dataHome, 'applications/edith.desktop');
  const exec = readFileSync(desktop, 'utf8').split('\n').find(line => line.startsWith('Exec='));
  assert.ok(exec.includes('\\\\"quote\\\\"'));
  assert.ok(exec.includes('\\\\$dollar'));
  assert.ok(exec.includes('\\\\`tick\\\\`'));
  assert.ok(exec.includes('\\\\\\\\slash %%field'));
  const validation = spawnSync('desktop-file-validate', [desktop], { encoding: 'utf8' });
  if (validation.error?.code !== 'ENOENT') assert.equal(validation.status, 0, validation.stdout + validation.stderr);
});

test('installer rejects ambiguous images, wrong architectures and invalid paths without installing', { skip: !supported }, t => {
  const { root, home, image, run } = fixture(t);
  const second = join(root, `EDITH-2.0.0-application-linux-${process.arch}.AppImage`);
  copyFileSync(image, second);
  assert.match(run().stderr, /Expected one/);
  assert.match(run([join(root, 'missing.AppImage')]).stderr, /missing, empty or unreadable/);
  const wrong = join(root, `EDITH-1.2.3-application-linux-${process.arch === 'x64' ? 'arm64' : 'x64'}.AppImage`);
  copyFileSync(image, wrong);
  assert.match(run([wrong]).stderr, /This machine needs/);
  assert.match(run([image], { XDG_DATA_HOME: 'relative' }).stderr, /absolute path/);
  assert.equal(existsSync(join(home, '.local')), false);
});

test('application packaging includes the installer only when an AppImage is built', async t => {
  const root = mkdtempSync(join(tmpdir(), 'edith-installer-hook-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(await config.afterAllArtifactBuild({ outDir: root, artifactPaths: ['EDITH.dmg'] }), []);
  assert.equal(existsSync(join(root, 'install-edith.sh')), false);
  assert.deepEqual(await config.afterAllArtifactBuild({ outDir: root, artifactPaths: ['EDITH.AppImage'] }), [join(root, 'install-edith.sh')]);
  assert.equal(readFileSync(join(root, 'install-edith.sh'), 'utf8'), readFileSync(new URL('../scripts/install-edith.sh', import.meta.url), 'utf8'));
});
