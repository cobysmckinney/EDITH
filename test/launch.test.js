// Starting EDITH: the launcher's entry guard, the desktop runtime shared by
// several launches, and restarting into an update.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { relaunchCommand, resolveElectronExecutable } from '../src/desktop/launch.js';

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

// --- Several launches preparing the desktop runtime --------------------------

// A stand-in runtime in its own temporary cache folder (never the per-user
// one). "Unpacking" copies the archive bytes into electron.exe beside a
// second file, and download(gate) waits for the gate before it delivers.
function runtimeFixture(t) {
  const root = folder(t, 'edith-launch-runtime-');
  const archiveBytes = Buffer.from('electron fixture');
  const manifest = { platform: 'win32', arch: 'x64', version: '44.4.5', archive: 'electron-v44.4.5-win32-x64.zip',
    url: 'https://releases.example.invalid/electron/electron-v44.4.5-win32-x64.zip',
    size: archiveBytes.length, sha256: createHash('sha256').update(archiveBytes).digest('hex') };
  const manifestPath = join(root, 'electron-runtime.json');
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const calls = { download: 0, unpack: 0 };
  const download = (gate = Promise.resolve()) => async (m, path) => { calls.download++; await gate; writeFileSync(path, archiveBytes); };
  const unpack = (archive, destination) => {
    calls.unpack++;
    mkdirSync(destination, { recursive: true });
    writeFileSync(join(destination, 'chrome_100_percent.pak'), 'resources');
    writeFileSync(join(destination, 'electron.exe'), readFileSync(archive));
    writeFileSync(join(destination, 'version'), 'v44.4.5');
  };
  const cacheDirectory = join(root, 'cache');
  const options = { env: {}, platform: 'win32', arch: 'x64', manifestPath, archiveDirectory: null, cacheDirectory, unpack };
  return { calls, cacheDirectory, download, options };
}

const RUNTIME_FILES = ['chrome_100_percent.pak', 'electron.exe', 'electron.exe.sha256', 'version'];

test('a launch whose download ends after another launch prepared the runtime uses that runtime untouched', async t => {
  const { calls, cacheDirectory, download, options } = runtimeFixture(t);
  let deliver;
  const slow = resolveElectronExecutable({ ...options, download: download(new Promise(resolve => { deliver = resolve; })) });
  const first = await resolveElectronExecutable({ ...options, download: download() });
  // The first launch is running from its folder by now.
  writeFileSync(join(dirname(first), 'written-while-running'), 'kept');
  deliver();
  assert.equal(await slow, first);
  assert.deepEqual(calls, { download: 2, unpack: 1 }, 'the second launch does not unpack over a finished runtime');
  assert.deepEqual(readdirSync(dirname(first)).sort(), [...RUNTIME_FILES, 'written-while-running'].sort());
  assert.deepEqual(readdirSync(cacheDirectory), [basename(dirname(first))], 'no staging folder is left');
});

test('two launches that unpack at the same moment both end with the one complete runtime', async t => {
  const { calls, cacheDirectory, download, options } = runtimeFixture(t);
  let deliver;
  const gate = new Promise(resolve => { deliver = resolve; });
  const launches = [resolveElectronExecutable({ ...options, download: download(gate) }), resolveElectronExecutable({ ...options, download: download(gate) })];
  deliver();
  const [one, two] = await Promise.all(launches);
  assert.equal(one, two);
  assert.equal(calls.download, 2);
  assert.deepEqual(readdirSync(dirname(one)).sort(), RUNTIME_FILES);
  assert.equal(readFileSync(one, 'utf8'), 'electron fixture');
  assert.equal(readdirSync(cacheDirectory).length, 1, 'no staging folder is left');
});

// Starts a program that idles (this Node.js, or a copy of it) and resolves a
// function that ends it and waits until it is gone.
async function startIdleProgram(executable, cwd) {
  const child = spawn(executable, ['-e', 'setTimeout(() => {}, 120000)'], { cwd, stdio: 'ignore', windowsHide: true });
  const exited = new Promise(resolve => child.once('exit', resolve));
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  return () => { child.kill(); return exited; };
}

const windowsOnly = { skip: process.platform !== 'win32' && 'Windows locks files and folders in use' };
const IN_USE = /Could not put the desktop runtime in place \((EPERM|EBUSY|EACCES)\)[^]*A running EDITH may be using that folder/;

// The runtime's electron.exe no longer matches its recorded hash, so the next
// launch wants to replace the folder; `use` starts what is using it.
async function assertRuntimeInUseIsKept(t, use) {
  const { download, options } = runtimeFixture(t);
  const executable = await resolveElectronExecutable({ ...options, download: download() });
  const release = await use(executable);
  try {
    await assert.rejects(resolveElectronExecutable({ ...options, download: download() }), IN_USE);
    assert.deepEqual(readdirSync(dirname(executable)).sort(), RUNTIME_FILES, 'every file is still there');
  } finally { await release(); }
}

test('a runtime whose electron.exe is running is never left half-deleted', windowsOnly, t => assertRuntimeInUseIsKept(t, executable => {
  copyFileSync(process.execPath, executable);
  return startIdleProgram(executable, tmpdir());
}));

test('a runtime folder that is a running program\'s working folder is never left half-deleted', windowsOnly, t => assertRuntimeInUseIsKept(t, executable => {
  writeFileSync(executable, 'changed');
  return startIdleProgram(process.execPath, dirname(executable));
}));
