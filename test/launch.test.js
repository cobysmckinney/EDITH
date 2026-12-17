// Starting Wingman: the launcher's entry guard, the desktop runtime shared by
// several launches, and restarting into an update.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { removeTree } from './helpers/fixture-home.js';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { probeWindowsLaunch, relaunchCommand, resolveElectronExecutable, createGracefulStop, unpackElectronArchive } from '../src/desktop/launch.js';
import { isEntryPoint } from '../src/entry-point.js';
import { extractZip } from '../src/update/updater.js';
import { machineFolders, powerShellHost, powerShellPath, windowsFolder, windowsPowerShell, windowsSystemTool } from '../src/windows-system.js';

function folder(t, prefix = 'edith-launch-test-') {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => removeTree(directory));
  return directory;
}

// --- Restart to update -------------------------------------------------------

test('"Restart to update" starts the new window in the folder Wingman was started in', t => {
  const workspace = folder(t);
  const [file, args, options] = relaunchCommand({ node: '/usr/bin/node', root: join('/opt', 'edith'), cwd: () => workspace });
  assert.equal(file, '/usr/bin/node');
  // Detached: the launcher exits once the window has started.
  assert.deepEqual(args, [join('/opt', 'edith', 'src', 'main.js'), 'desktop', '--detach']);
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

// electron.exe.verified: the size and time the executable had when its hash last matched.
const RUNTIME_FILES = ['chrome_100_percent.pak', 'electron.exe', 'electron.exe.sha256', 'electron.exe.verified', 'version'];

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
const IDLE_NODE = ['-e', 'process.stdout.write("ready"); setTimeout(() => {}, 120000)'];
async function startIdleProgram(executable, cwd, args = IDLE_NODE) {
  // Windows can still rename the working folder after the spawn event,
  // before the child has opened it. Wait for the child to run its script.
  const stdio = args === IDLE_NODE ? ['ignore', 'pipe', 'ignore'] : 'ignore';
  const child = spawn(executable, args, { cwd, stdio, windowsHide: true });
  const exited = new Promise(resolve => child.once('exit', resolve));
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => reject(new Error('The idle program exited before it was ready.')));
    if (child.stdout) child.stdout.once('data', resolve);
    else child.once('spawn', resolve);
  });
  return () => { child.kill(); return exited; };
}

const windowsOnly = { skip: process.platform !== 'win32' && 'Windows locks files and folders in use' };
const IN_USE = /Could not put the desktop runtime in place \((EPERM|EBUSY|EACCES)\)[^]*A running Wingman may be using that folder/;

// The runtime's electron.exe no longer matches its recorded hash, so the next
// launch wants to replace the folder; `use` starts what is using it.
async function assertRuntimeInUseIsKept(t, use) {
  const { download, options } = runtimeFixture(t);
  const executable = await resolveElectronExecutable({ ...options, download: download() });
  const release = await use(executable);
  try {
    await assert.rejects(resolveElectronExecutable({ ...options, download: download() }), IN_USE);
    // Every file is still there. (A copy of Electron, when the tests run on
    // it, may add its own debug.log beside itself.)
    const present = readdirSync(dirname(executable));
    assert.deepEqual(RUNTIME_FILES.filter(name => !present.includes(name)), [], 'every file is still there');
  } finally { await release(); }
}

// A program that runs alone from a copy: this Node.js; when the tests run on
// the desktop runtime's Node, ping.exe, since a lone copy of electron.exe
// cannot start without the files beside it.
const lonePrograms = () => process.versions.electron
  ? { source: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'PING.EXE'), args: ['-n', '120', '127.0.0.1'] }
  : { source: process.execPath, args: IDLE_NODE };

test('a runtime whose electron.exe is running is never left half-deleted', windowsOnly, t => assertRuntimeInUseIsKept(t, executable => {
  const program = lonePrograms();
  copyFileSync(program.source, executable);
  return startIdleProgram(executable, tmpdir(), program.args);
}));

test('a runtime folder that is a running program\'s working folder is never left half-deleted', windowsOnly, t => assertRuntimeInUseIsKept(t, executable => {
  writeFileSync(executable, 'changed');
  return startIdleProgram(process.execPath, dirname(executable));
}));

// --- Started through a link ----------------------------------------------------

// A link to a folder of the repository: an NTFS junction on Windows (needs
// no privilege), a symbolic link elsewhere. Afterwards the link is removed by
// itself, and its folder only once it is gone: cleanup must never reach
// through the link into the repository.
function linkTo(t, target) {
  const parent = mkdtempSync(join(tmpdir(), 'edith-launch-link-'));
  const link = join(parent, 'linked');
  symlinkSync(fileURLToPath(new URL(target, import.meta.url)), link, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => {
    try { unlinkSync(link); } catch { /* already gone */ }
    if (!existsSync(link)) removeTree(parent);
  });
  return link;
}

const linkedCheckout = t => linkTo(t, '../');

function runNode(args, { home, env = {} }) {
  return spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000, windowsHide: true, cwd: home,
    env: { ...process.env, HOME: home, USERPROFILE: home, ...env } });
}

test('a module knows it is the entry point when it was started through a linked folder', t => {
  const link = linkedCheckout(t);
  const real = new URL('../src/main.js', import.meta.url);
  assert.equal(isEntryPoint(real, fileURLToPath(real)), true);
  assert.equal(isEntryPoint(real, join(link, 'src', 'main.js')), true, 'Node.js gives the module its real path and argv[1] the typed one');
  assert.equal(isEntryPoint(real, join(link, 'src', 'cli.js')), false);
  assert.equal(isEntryPoint(real, join(link, 'src', 'missing.js')), false);
  assert.equal(isEntryPoint(real, undefined), false, 'imported, for example with node -e');
});

test('the launcher runs when Wingman is started through a linked folder', t => {
  const link = linkedCheckout(t);
  const home = folder(t);
  // An Electron path that does not exist: the desktop mode stops with its own
  // message before anything starts, which shows the launcher ran.
  const result = runNode([join(link, 'src', 'main.js'), 'desktop'], { home, env: { EDITH_ELECTRON_PATH: join(home, 'no-electron') } });
  assert.match(result.stderr, /Wingman: EDITH_ELECTRON_PATH does not point to an Electron executable/);
  assert.equal(result.status, 1);
});

test('the desktop runtime check runs when started through a linked folder', t => {
  const link = linkedCheckout(t);
  const home = folder(t);
  // This Node.js stands in for the runtime: it starts and answers --version.
  const result = runNode([join(link, 'src', 'desktop', 'launch.js'), '--check'], { home, env: { EDITH_ELECTRON_PATH: process.execPath } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Desktop runtime v\d+\.\d+\.\d+ starts: /);
});

test('the installer runs when its file is reached through a linked folder, as in macOS temporary folders', t => {
  const home = folder(t);
  const link = linkTo(t, '../site/public/');
  // Without --dir it stops with its usage line; it must not exit silently with 0.
  const result = runNode([join(link, 'install.mjs')], { home });
  assert.match(result.stderr, /Wingman install failed: Usage: node install\.mjs --dir/);
  assert.equal(result.status, 1);
});

// --- Windows' own programs are started by their full path ---------------------

test('system programs resolve under the Windows folder by full path, never by bare name', () => {
  const system32 = `${windowsFolder()}\\System32`;
  assert.equal(windowsSystemTool('rundll32.exe'), `${system32}\\rundll32.exe`);
  assert.equal(windowsPowerShell(), `${system32}\\WindowsPowerShell\\v1.0\\powershell.exe`);
});

// The unpack fallbacks run in the elevated update too: their PowerShell 7 is
// under the Program Files Windows names, never %ProgramW6432% (#945).
test('the update unpack fallback and the launch probe start PowerShell 7 from Program Files, else System32\'s Windows PowerShell', t => {
  const env = { SystemRoot: String.raw`D:\Windows`, ProgramW6432: String.raw`D:\Program Files`,
    PSModulePath: String.raw`D:\Program Files\PowerShell\7\Modules;D:\Windows\system32\WindowsPowerShell\v1.0\Modules` };
  const planted = String.raw`D:\Program Files\PowerShell\7\pwsh.exe`;
  const pwsh = win32.join(machineFolders().programFiles, 'PowerShell', '7', 'pwsh.exe');
  const desktop = windowsPowerShell();
  const started = [];
  const run = (command, args, options) => { started.push({ command, env: options?.env }); return { status: 0, stdout: '{"started":true}' }; };
  const onlyPwsh = (path) => path === pwsh;
  assert.equal(extractZip('release.zip', join(folder(t), 'out'), { run, env, platform: 'win32', exists: (path) => path === planted }), 'Expand-Archive');
  assert.equal(unpackElectronArchive('runtime.zip', join(folder(t), 'runtime'), { run, env, exists: (path) => path === planted || path === desktop }), 'Expand-Archive');
  assert.deepEqual(started.splice(0).map((call) => call.command), [desktop, desktop], 'never a pwsh where the environment points');
  assert.equal(extractZip('release.zip', join(folder(t), 'out'), { run, env, platform: 'win32', exists: onlyPwsh }), 'Expand-Archive');
  assert.equal(unpackElectronArchive('runtime.zip', join(folder(t), 'runtime'), { run, env, exists: onlyPwsh }), 'Expand-Archive');
  for (const call of started.splice(0)) {
    assert.equal(call.command, pwsh);
    assert.equal(call.env.PSModulePath, env.PSModulePath, 'pwsh keeps its own module folders');
  }
  // Without PowerShell 7: Windows PowerShell 5.1, without PowerShell 7's module folders.
  assert.equal(extractZip('release.zip', join(folder(t), 'out'), { run, env, platform: 'win32', exists: () => false }), 'Expand-Archive');
  assert.equal(unpackElectronArchive('runtime.zip', join(folder(t), 'runtime'), { run, env, exists: () => false }), 'Expand-Archive');
  for (const call of started.splice(0)) {
    assert.equal(call.command, desktop);
    assert.equal(call.env.PSModulePath, String.raw`D:\Windows\system32\WindowsPowerShell\v1.0\Modules`);
  }
  assert.deepEqual(probeWindowsLaunch('electron.exe', run, powerShellHost(env, (path) => path === planted)), { started: true });
  assert.equal(started.pop().command, planted, 'the probe runs as the user: their own PowerShell 7');
  assert.deepEqual(probeWindowsLaunch('electron.exe', run), { started: true });
  assert.equal(started.pop().command, powerShellPath(process.env));
  assert.match(powerShellPath(process.env), /([\\/]PowerShell[\\/]7[\\/]pwsh\.exe|[\\/]System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe)$/);
});

// With Windows' default settings a bare program name is looked for in the
// current folder first. NoDefaultCurrentDirectoryInExePath turns that off,
// so it is removed here to test the default.
test('a powershell.exe or pwsh.exe planted in the folder Wingman was started in is not the one that runs', windowsOnly, t => {
  const planted = folder(t);
  copyFileSync(process.execPath, join(planted, 'powershell.exe'));
  copyFileSync(process.execPath, join(planted, 'pwsh.exe'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'nodefaultcurrentdirectoryinexepath'));
  const script = `import { probeWindowsLaunch } from ${JSON.stringify(new URL('../src/desktop/launch.js', import.meta.url).href)};
    console.log(JSON.stringify(probeWindowsLaunch(process.execPath)));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: planted, env, encoding: 'utf8', timeout: 60_000, windowsHide: true });
  // The planted file is this Node.js, which would reject PowerShell's arguments and print nothing.
  assert.equal(JSON.parse(result.stdout)?.started, true, result.stderr);
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeChild() {
  const child = new EventEmitter();
  child.exitCode = null; child.signalCode = null; child.connected = true;
  child.sent = []; child.kills = [];
  child.send = (message) => child.sent.push(message);
  child.kill = (signal) => { child.kills.push(signal); return true; };
  return child;
}

test("Ctrl+C asks Electron to quit gracefully and only force-kills after a grace period or a second signal", async () => {
  const quiet = { log: () => {} };
  const child = fakeChild();
  const windows = createGracefulStop(child, { ...quiet, platform: "win32", graceMs: 30 });
  windows.stop("SIGINT");
  assert.deepEqual(child.sent, [{ type: "wingman:quit" }]);
  assert.deepEqual(child.kills, [], "no immediate TerminateProcess on Windows");
  await delay(60);
  assert.deepEqual(child.kills, ["SIGKILL"], "a hung app is killed after the grace period");

  const second = fakeChild();
  const repeat = createGracefulStop(second, { ...quiet, platform: "win32", graceMs: 10_000 });
  repeat.stop("SIGINT"); repeat.stop("SIGINT");
  assert.deepEqual(second.kills, ["SIGKILL"], "a second Ctrl+C forces it");
  repeat.dispose();

  const posix = fakeChild();
  const term = createGracefulStop(posix, { ...quiet, platform: "linux", graceMs: 10_000 });
  term.stop("SIGTERM");
  assert.deepEqual(posix.kills, ["SIGTERM"], "SIGTERM is forwarded where it is graceful");
  posix.exitCode = 0;
  term.dispose();
});
