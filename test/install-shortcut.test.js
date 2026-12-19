import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { temporaryFolder } from './helpers/fixture-home.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { terminalCommandText } from '../src/desktop/app-identity.js';
import { powerShellHost } from '../src/windows-system.js';
import { everyPowerShell, spawnPowerShellSync } from './powershells.js';

const script = fileURLToPath(new URL('../scripts/install-orion.sh', import.meta.url));
const mainJs = fileURLToPath(new URL('../src/main.js', import.meta.url));
const icon = (extension) => fileURLToPath(new URL(`../src/desktop/icons/orion.${extension}`, import.meta.url));
// Windows' bash.exe can be the WSL launcher. These tests need a shell
// that sees Windows paths and runs the installer's Windows branch.
const candidates = process.platform === 'win32'
  ? [process.env.ProgramFiles && join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe'), 'bash']
  : ['bash'];
const bash = candidates.find(command => command && spawnSync(command, process.platform === 'win32'
  ? ['-c', 'case $(uname -s) in MINGW*|MSYS*|CYGWIN*) exit 0;; *) exit 1;; esac']
  : ['--version']).status === 0);
const supported = bash && ['win32', 'linux'].includes(process.platform);

// An inherited redirect must never point an installer test at a real shortcut or command.
const testEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(ORION|WINGMAN|EDITH)_(BIN_DIR|NODE|SHORTCUT_DIRS|ELECTRON_PATH|SETUP_NESTED)$/i.test(name)));

function run(args, dirs, extra = {}) {
  // Git Bash understands forward-slash Windows paths (C:/...) in variables.
  const toBash = (path) => path.replaceAll('\\', '/');
  return spawnSync(bash, [toBash(script), ...args], {
    encoding: 'utf8',
    env: { ...testEnvironment, EDITH_NODE: toBash(process.execPath), EDITH_SHORTCUT_DIRS: dirs.join(';'), ...extra },
  });
}

function readWindowsShortcut(path) {
  const result = spawnPowerShellSync(powerShellHost(), ['-NoProfile', '-NonInteractive', '-Command',
    '$l=(New-Object -ComObject WScript.Shell).CreateShortcut($env:EDITH_LNK); ' +
    '[Console]::Out.Write((@{target=$l.TargetPath;args=$l.Arguments;cwd=$l.WorkingDirectory;style=$l.WindowStyle;icon=$l.IconLocation} | ConvertTo-Json -Compress))'],
  { encoding: 'utf8', env: { ...testEnvironment, EDITH_LNK: path } });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('installer creates a Node.js shortcut for the desktop app and removes it again', { skip: !supported }, (t) => {
  const root = temporaryFolder('edith shortcut ', t);
  const dirs = [join(root, 'desktop'), join(root, 'menu')];
  const name = process.platform === 'win32' ? 'Orion.lnk' : 'edith.desktop';

  const created = run(['--no-deps'], dirs);
  assert.equal(created.status, 0, created.stderr);
  for (const dir of dirs) assert.ok(existsSync(join(dir, name)), `missing ${name} in ${dir}`);
  // Redirected output: a heading, then one plain line per finished step.
  assert.match(created.stdout, /^ {2}O R I O N\n {2}-{9}\n/m);
  assert.equal(created.stdout.match(/^ {2}\+ Shortcut {2}\S/gm)?.length, 2);
  assert.doesNotMatch(created.stdout, /[^\x0A\x20-\x7E]/, 'no symbols or colour codes when output is not a terminal');

  if (process.platform === 'win32') {
    const link = readWindowsShortcut(join(dirs[0], name));
    assert.equal(link.target.toLowerCase(), process.execPath.toLowerCase());
    assert.equal(link.args, `"${mainJs}" desktop --detach`);
    assert.equal(link.style, 7);
    assert.equal(link.icon.toLowerCase(), `${icon('ico')},0`.toLowerCase(), "Orion's icon, not node.exe's");
    assert.ok(existsSync(icon('ico')));
    assert.ok(!link.cwd.toLowerCase().startsWith(fileURLToPath(new URL('..', import.meta.url)).toLowerCase().replace(/\\$/, '')),
      'shortcut must not start inside the source tree');
  } else {
    const entry = readFileSync(join(dirs[0], name), 'utf8');
    assert.match(entry, /^Exec=".*node.*" ".*src\/main\.js" desktop$/m);
    assert.match(entry, /^Terminal=false$/m);
    assert.ok(entry.split('\n').includes(`Icon=${icon('png')}`), "Orion's icon");
    assert.ok(existsSync(icon('png')));
  }

  const removed = run(['--remove'], dirs);
  assert.equal(removed.status, 0, removed.stderr);
  for (const dir of dirs) assert.ok(!existsSync(join(dir, name)));
});

// #816: Node.js 24 is the minimum. It is never installed for you: the
// installer names the version needed and where to get it, and stops.
test('the shell installer leaves a conflicting shortcut alone on setup and removal', { skip: !supported }, (t) => {
  const dir = temporaryFolder('orion shell ', t);
  const name = process.platform === 'win32' ? 'Orion.lnk' : 'edith.desktop';
  const file = join(dir, name);
  const other = '[Desktop Entry]\nExec="some other program"\n';
  writeFileSync(file, other);
  assert.notEqual(run(['--no-deps'], [dir]).status, 0);
  assert.equal(readFileSync(file, 'utf8'), other);
  const removed = run(['--remove'], [dir]);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(readFileSync(file, 'utf8'), other);
});

test('install-orion.sh stops on Node.js 22 and says which version is needed', { skip: !supported }, (t) => {
  const root = temporaryFolder('edith shortcut ', t);
  const old = join(root, 'node');
  writeFileSync(old, '#!/usr/bin/env bash\nif [[ ${1:-} == -p ]]; then echo 22.13.0; fi\nexit 0\n', { mode: 0o755 });
  const dirs = [join(root, 'menu')];
  const result = run(['--no-deps'], dirs, { EDITH_NODE: old.replaceAll('\\', '/') });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /Orion needs Node\.js 24 or newer; found 22\.13\.0\./);
  assert.match(result.stderr, /https:\/\/nodejs\.org/);
  assert.equal(existsSync(dirs[0]), false, 'no shortcut is created');
});

// A menu entry starts without the installing shell's environment.
test('the Linux menu entry carries the Electron the installer was given', { skip: !(bash && process.platform === 'linux') }, (t) => {
  const root = temporaryFolder('edith shortcut ', t);
  const dirs = [join(root, 'menu')];
  const entry = (extra) => {
    const created = run(['--no-deps'], dirs, extra);
    assert.equal(created.status, 0, created.stderr);
    return readFileSync(join(dirs[0], 'edith.desktop'), 'utf8');
  };
  // The entry sets all names, so an older release's launcher finds it too (#762).
  const all = /^Exec=env "ORION_ELECTRON_PATH=\/opt\/my electron\/electron 100%%" "WINGMAN_ELECTRON_PATH=\/opt\/my electron\/electron 100%%" "EDITH_ELECTRON_PATH=\/opt\/my electron\/electron 100%%" ".*node.*" ".*src\/main\.js" desktop$/m;
  assert.match(entry({ EDITH_ELECTRON_PATH: '/opt/my electron/electron 100%' }), all);
  assert.match(entry({ WINGMAN_ELECTRON_PATH: '/opt/my electron/electron 100%' }), all);
  assert.match(entry({ WINGMAN_ELECTRON_PATH: '/opt/my electron/electron 100%', EDITH_ELECTRON_PATH: '/old' }), all);
  assert.match(entry({ ORION_ELECTRON_PATH: '/opt/my electron/electron 100%', WINGMAN_ELECTRON_PATH: '/previous', EDITH_ELECTRON_PATH: '/old' }), all);
  assert.match(entry({ EDITH_ELECTRON_PATH: '' }), /^Exec=".*node.*" ".*src\/main\.js" desktop$/m);
});

// What a launcher reads from Exec: first the string escapes of every value
// (\\ \s \n \t \r), then the Exec quoting of one quoted argument.
function readExecArgument(written) {
  const string = written.replace(/\\(.)/g, (_, c) => ({ s: ' ', n: '\n', t: '\t', r: '\r' })[c] ?? c);
  assert.match(string, /^"(?:[^"`$\\]|\\["`$\\])*"$/, `a valid quoted argument: ${string}`);
  return string.slice(1, -1).replace(/\\(.)/g, '$1').replaceAll('%%', '%');
}

test('Exec quoting survives the Desktop Entry string escapes', { skip: !bash }, () => {
  const source = readFileSync(script, 'utf8').replace(/\r\n/g, '\n');
  const quote = source.match(/^desktop_quote\(\) \{\n[\s\S]*?\n\}\n/m)[0];
  for (const value of ['/opt/plain/node', 'C:\\Users\\me\\node', '/home/a "b"/`c`/$HOME/100%/x\\y', '\\\\server\\share']) {
    const result = spawnSync(bash, ['-c', `${quote}\ndesktop_quote "$1"`, 'bash', value], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readExecArgument(result.stdout), value);
  }
});

test('installer rejects unknown options without creating anything', { skip: !supported }, (t) => {
  const root = temporaryFolder('edith-shortcut-', t);
  const result = run(['--bogus'], [join(root, 'x')]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unknown option/);
  assert.ok(!existsSync(join(root, 'x')));
});

test('no electron-builder or packaged-application tooling remains', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.devDependencies?.['electron-builder'], undefined);
  assert.equal(pkg.scripts['release:app'], undefined);
  assert.equal(pkg.scripts['verify:app'], undefined);
  for (const file of ['../electron-builder.config.cjs', '../scripts/verify-application.js', '../src/desktop/application.js']) {
    assert.ok(!existsSync(new URL(file, import.meta.url)), `${file} should be removed`);
  }
});

const ps1 = fileURLToPath(new URL('../scripts/install-orion.ps1', import.meta.url));
// The forwarders under the scripts' names before 27.1 (#767).
const scriptsFolder = fileURLToPath(new URL('../scripts/', import.meta.url));
const versions = (extension) => ['orion', 'wingman', 'edith'].map(name => 'install-' + name + '.' + extension);
const FORWARDERS = ['ps1', 'sh', 'cmd'].flatMap(ext => versions(ext).slice(1));
const INSTALLERS = ['install-orion.ps1', 'install-orion.sh', 'install-orion.cmd'];
// The "desktop runtime" these runs are given is this Node.js: setup runs
// scripts with it as it would with electron.exe (ELECTRON_RUN_AS_NODE, which
// node ignores), and nothing is downloaded.
// Each test runs under every PowerShell this computer has (test/powershells.js).
function runPowerShell(host, args, env = {}) {
  return spawnPowerShellSync(host, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Runtime', process.execPath, ...args],
    { encoding: 'utf8', env: { ...testEnvironment, ...env } });
}
const windowsOnly = { skip: process.platform !== 'win32' };

for (const host of everyPowerShell()) {

test(`the Windows installer creates and removes the shortcuts and all three terminal commands, which start the desktop runtime (${host.image})`, windowsOnly, (t) => {
  const root = temporaryFolder('edith ps1 shortcut ', t);
  const dirs = [join(root, 'desktop'), join(root, 'menu')];
  const bin = join(root, 'bin');
  // WINGMAN_BIN_DIR here, EDITH_BIN_DIR to remove them: both names are read (#762).
  const created = runPowerShell(host, ['-PerUser', '-SkipRuntimeCheck', '-ShortcutDirectories', dirs.join(';')], { WINGMAN_BIN_DIR: bin });
  assert.equal(created.status, 0, created.stdout + created.stderr);
  for (const dir of dirs) assert.ok(existsSync(join(dir, 'Orion.lnk')), `missing Orion.lnk in ${dir}`);
  const link = readWindowsShortcut(join(dirs[0], 'Orion.lnk'));
  assert.equal(link.target.toLowerCase(), process.execPath.toLowerCase());
  // The runtime itself runs this folder's src\main.js, in a normal window: it has no console to hide.
  assert.equal(link.args, `"${mainJs}" desktop`);
  assert.equal(link.style, 1);
  assert.equal(link.icon.toLowerCase(), `${icon('ico')},0`.toLowerCase(), "Orion's icon, not Electron's");
  assert.ok(!link.cwd.toLowerCase().startsWith(fileURLToPath(new URL('..', import.meta.url)).toLowerCase().replace(/\$/, '')),
    'shortcut must not start inside the source tree');
  // The commands run the launcher with the runtime as Node; the desktop writes the same text.
  for (const name of ['orion', 'wingman', 'edith']) {
    const command = readFileSync(join(bin, `${name}.cmd`), 'utf8');
    assert.equal(command, terminalCommandText({ executable: process.execPath, launcherRoot: join(mainJs, '..', '..') }));
    const ran = spawnSync('cmd.exe', ['/d', '/c', join(bin, `${name}.cmd`), '--version'], { encoding: 'utf8' });
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    assert.match(ran.stdout, /Orion/);
  }

  // Redirected output: a heading, then one plain line per finished step.
  assert.match(created.stdout, /^ {2}O R I O N\r?\n {2}-{9}\r?\n/m);
  assert.match(created.stdout, /^ {2}\+ Desktop runtime {2}from -Runtime\r?$/m);
  assert.doesNotMatch(created.stdout, /Node\.js \d/, 'Node.js is not looked for');
  assert.equal(created.stdout.match(/^ {2}\+ Shortcut {2}.*Orion\.lnk\r?$/gm)?.length, 2);
  assert.match(created.stdout, /^ {2}\+ orion command {2}.*orion\.cmd\r?$/m);
  assert.match(created.stdout, /^ {2}\+ wingman command {2}.*wingman\.cmd\r?$/m);
  assert.match(created.stdout, /^ {2}\+ edith command {2}.*edith\.cmd\r?$/m);
  assert.match(created.stdout, /The terminal interface \(a maintenance tool\): orion/);
  assert.doesNotMatch(created.stdout, /[^\x09\x0A\x0D\x20-\x7E]/, 'no symbols or colour codes when output is not a console');

  const removed = runPowerShell(host, ['-Remove', '-ShortcutDirectories', dirs.join(';')], { EDITH_BIN_DIR: bin });
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  for (const dir of dirs) assert.ok(!existsSync(join(dir, 'Orion.lnk')));
  assert.ok(!existsSync(join(bin, 'edith.cmd')));
  assert.ok(!existsSync(join(bin, 'wingman.cmd')));
  assert.ok(!existsSync(join(bin, 'orion.cmd')));
  assert.equal(removed.stdout.match(/^ {2}\+ Removed {2}.*Orion\.lnk\r?$/gm)?.length, 2);
});

test(`the Windows installer leaves another program's orion command alone and offers an available alias (${host.image})`, windowsOnly, (t) => {
  const root = temporaryFolder('orion ps1 command ', t);
  const dirs = [join(root, 'desktop')];
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const foreign = '@echo off\r\necho another program\r\n';
  writeFileSync(join(bin, 'orion.cmd'), foreign);
  // With all three set, ORION_BIN_DIR wins.
  const created = runPowerShell(host, ['-PerUser', '-SkipRuntimeCheck', '-ShortcutDirectories', dirs.join(';')], { ORION_BIN_DIR: bin, WINGMAN_BIN_DIR: join(root, 'elsewhere'), EDITH_BIN_DIR: join(root, 'elsewhere') });
  assert.equal(created.status, 0, created.stdout + created.stderr);
  assert.equal(readFileSync(join(bin, 'orion.cmd'), 'utf8'), foreign);
  assert.match(created.stdout, /orion command {2}not created: .*orion\.cmd is another program's/);
  assert.ok(existsSync(join(bin, 'edith.cmd')));
  assert.ok(!existsSync(join(root, 'elsewhere')));
  assert.match(created.stdout, /The terminal interface \(a maintenance tool\): wingman/);
  const removed = runPowerShell(host, ['-Remove', '-ShortcutDirectories', dirs.join(';')], { WINGMAN_BIN_DIR: bin });
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  assert.equal(readFileSync(join(bin, 'orion.cmd'), 'utf8'), foreign, 'only a command that runs this copy is removed');
  assert.ok(!existsSync(join(bin, 'edith.cmd')));
});

test(`setup only retires shortcuts for this installation and preserves unrelated names (${host.image})`, windowsOnly, (t) => {
  const root = temporaryFolder('orion shortcuts ', t);
  const folder = join(root, 'desktop');
  const link = join(folder, 'Orion.lnk'), before = join(folder, 'Wingman.lnk');
  const cmd = join(folder, 'Orion.cmd'), foreign = join(folder, 'EDITH.cmd');
  const setup = (...args) => runPowerShell(host, ['-PerUser', '-SkipRuntimeCheck', '-ShortcutDirectories', folder, ...args]);
  const success = (result) => assert.equal(result.status, 0, result.stdout + result.stderr);
  success(setup());
  renameSync(link, before);
  writeFileSync(foreign, 'another program');
  success(setup());
  assert.equal(existsSync(before), false);
  assert.equal(readWindowsShortcut(link).args, `"${mainJs}" desktop`);
  assert.equal(readFileSync(foreign, 'utf8'), 'another program');

  // An unreadable or unrelated .lnk must never be overwritten by a COM save.
  writeFileSync(link, 'another shortcut');
  success(setup());
  assert.match(readFileSync(cmd, 'utf8'), /start "Orion" .* desktop/);
  assert.equal(readFileSync(link, 'utf8'), 'another shortcut');
  writeFileSync(cmd, 'another launcher');
  assert.equal(setup().status, 1);
  success(setup('-Remove'));
  assert.equal(readFileSync(link, 'utf8'), 'another shortcut');
  assert.equal(readFileSync(cmd, 'utf8'), 'another launcher');
  assert.equal(readFileSync(foreign, 'utf8'), 'another program');
});

test(`the Windows installer says why the desktop runtime did not start, and still creates the shortcuts (${host.image})`, windowsOnly, (t) => {
  const root = temporaryFolder('edith ps1 runtime ', t);
  // A runtime that is not there: the check fails at once, with nothing downloaded.
  const env = { ...testEnvironment, EDITH_ELECTRON_PATH: join(root, 'missing', 'electron.exe') };
  const run = (extra = {}) => spawnPowerShellSync(host, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Runtime', process.execPath,
    '-PerUser', '-ShortcutDirectories', join(root, 'desktop')], { encoding: 'utf8', env: { ...env, ...extra } });
  const result = run();
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stdout, /^ {2}x Desktop runtime {2}could not start\r?\n {4}EDITH_ELECTRON_PATH does not point to an Electron executable/m);
  assert.doesNotMatch(result.stdout, /starting the desktop runtime/, 'progress lines are not part of the reason');
  assert.match(result.stdout, /The desktop runtime could not start on this computer/);
  assert.ok(existsSync(join(root, 'desktop', 'Orion.lnk')));
  // Run by the website's install.ps1, which prints the heading and the closing lines itself.
  const nested = run({ EDITH_SETUP_NESTED: '1' });
  assert.equal(nested.status, 2, nested.stdout + nested.stderr);
  assert.match(nested.stdout, /x Desktop runtime {2}could not start/);
  assert.doesNotMatch(nested.stdout, /O R I O N|Node\.js|could not start on this computer|Desktop runtime {2}from/);
});

test(`the Windows installer says when Windows will not start the desktop runtime (${host.image})`, windowsOnly, (t) => {
  const root = temporaryFolder('edith ps1 blocked ', t);
  // Not a program Windows can start: Start-Process fails, as it does for one a policy blocks.
  const runtime = join(root, 'electron.exe');
  writeFileSync(runtime, 'not a program');
  const result = spawnPowerShellSync(host, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Runtime', runtime,
    '-PerUser', '-ShortcutDirectories', join(root, 'desktop')], { encoding: 'utf8' });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stdout, /x Desktop runtime {2}Windows would not start it/);
  assert.match(result.stdout, /Runtime: .*electron\.exe/);
  assert.match(result.stdout, /publisher/);
  assert.ok(existsSync(join(root, 'desktop', 'Orion.lnk')), 'the shortcuts are still made');
});

// Setup is for every user unless -PerUser: the runtime then goes under
// Program Files, which needs an administrator.
test(`the Windows installer sets up for every user by default, and refuses without administrator rights (${host.image})`, windowsOnly, (t) => {
  const elevated = /S-1-16-12288/.test(spawnSync('whoami', ['/groups'], { encoding: 'utf8' }).stdout ?? '');
  if (elevated) return t.skip('running elevated');
  for (const scope of [[], ['-AllUsers']]) {
    const result = runPowerShell(host, [...scope, '-SkipRuntimeCheck', '-ShortcutDirectories', join(tmpdir(), 'edith-never-created')]);
    assert.doesNotMatch(result.stdout, /Desktop runtime/, 'nothing is downloaded or unpacked first');
    assert.equal(result.status, 1);
    assert.match(result.stdout, /every user needs an administrator PowerShell/);
    assert.match(result.stdout, /-PerUser/, 'it says how to set up without one');
    assert.ok(!existsSync(join(tmpdir(), 'edith-never-created')));
  }
});

// Every user's shortcut would run code from the folder: a folder other users
// can change is refused before anything is created (#382). Needs an
// administrator, as setup for every user does.
test(`an all-users install refuses a folder that other users can change (${host.image})`, windowsOnly, (t) => {
  const elevated = /S-1-16-12288/.test(spawnSync('whoami', ['/groups'], { encoding: 'utf8' }).stdout ?? '');
  if (!elevated) return t.skip('needs an administrator');
  const root = fakeInstalledCopy(t);
  // Users (by SID, in any language) may change what is in the folder.
  const granted = spawnSync('icacls', [root, '/grant', '*S-1-5-32-545:(OI)(CI)M'], { encoding: 'utf8' });
  assert.equal(granted.status, 0, granted.stdout + granted.stderr);
  const shortcuts = join(root, 'shortcuts');
  const result = spawnPowerShellSync(host, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts', 'install-orion.ps1'),
    '-Runtime', process.execPath, '-SkipRuntimeCheck', '-ShortcutDirectories', shortcuts], { encoding: 'utf8', cwd: root });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /every user needs a folder only administrators can change, but .* can be changed by .*Users/);
  assert.match(result.stdout, /-PerUser/, 'it says how to set up from this folder');
  // tmpdir() may be the 8.3 short name (C:\Users\RUNNER~1); the script names
  // the folder by its long name.
  const named = [root, realpathSync.native(root)];
  assert.ok(named.some((name) => result.stdout.includes(name)), `the install folder is named: ${result.stdout}`);
  assert.equal(existsSync(shortcuts), false, 'no shortcut is created');
});

}

// A stand-in installed copy (release.json, no .git) holding the real scripts,
// their forwarders, and a src/main.js that records how it was started.
function fakeInstalledCopy(t) {
  const root = temporaryFolder('edith installed ', t);
  mkdirSync(join(root, 'scripts')); mkdirSync(join(root, 'src'));
  for (const name of [...INSTALLERS, ...FORWARDERS]) copyFileSync(join(scriptsFolder, name), join(root, 'scripts', name));
  writeFileSync(join(root, 'release.json'), '{}\n');
  writeFileSync(join(root, 'package.json'), '{}\n');
  writeFileSync(join(root, 'src', 'main.js'), "import { writeFileSync } from 'node:fs';\n" +
    "writeFileSync(new URL('../started.json', import.meta.url), JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));\n");
  return root;
}

for (const host of everyPowerShell()) {
for (const name of versions('ps1')) {
test(`in an installed copy, ${name} -Remove runs src/main.js uninstall with the desktop runtime (${host.image})`, windowsOnly, (t) => {
  const root = fakeInstalledCopy(t);
  const result = spawnPowerShellSync(host, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts', name),
    '-Runtime', process.execPath, '-Remove', '-Data'], { encoding: 'utf8', cwd: root });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const started = JSON.parse(readFileSync(join(root, 'started.json'), 'utf8'));
  assert.deepEqual(started.args, ['uninstall', '--data']);
  assert.ok(!started.cwd.toLowerCase().startsWith(root.toLowerCase()), 'it runs from outside the folder it removes');
});
}

// #767: install-edith.ps1 is a forwarder. With any arguments it does what
// install-orion.ps1 does: the same output and exit code, whether setup
// succeeds (0), is refused (1) or the runtime cannot start (2).
test(`install-edith.ps1 behaves exactly like install-orion.ps1 (${host.image})`, windowsOnly, (t) => {
  const root = fakeInstalledCopy(t);
  const notAProgram = join(root, 'electron.exe');
  writeFileSync(notAProgram, 'not a program');
  const runAs = (name, args, env = {}) => {
    const shortcuts = join(root, `shortcuts-${name}`);
    const result = spawnPowerShellSync(host, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts', name), ...args(shortcuts)],
      { encoding: 'utf8', cwd: root, env: { ...testEnvironment, ...env } });
    // The shortcut folders differ by name only.
    return { status: result.status, stdout: result.stdout.split(shortcuts).join('<shortcuts>'), made: existsSync(join(shortcuts, 'Orion.lnk')) };
  };
  const cases = [
    ['setup for you alone', (shortcuts) => ['-Runtime', process.execPath, '-PerUser', '-ShortcutDirectories', shortcuts], {}],
    ['both scopes at once', (shortcuts) => ['-Runtime', process.execPath, '-PerUser', '-AllUsers', '-ShortcutDirectories', shortcuts], {}],
    ['a runtime Windows will not start', (shortcuts) => ['-Runtime', notAProgram, '-PerUser', '-ShortcutDirectories', shortcuts], {}],
    ['an unknown argument', (shortcuts) => ['-NoSuchOption', '-ShortcutDirectories', shortcuts], {}],
  ];
  const statuses = [];
  for (const [what, args, env] of cases) {
    const real = runAs('install-orion.ps1', args, env), forwarded = runAs('install-edith.ps1', args, env);
    assert.equal(forwarded.status, real.status, `${what}: ${forwarded.stdout}`);
    assert.equal(forwarded.made, real.made, what);
    if (what !== 'an unknown argument') assert.equal(forwarded.stdout, real.stdout, what);
    statuses.push(real.status);
  }
  assert.deepEqual(statuses.slice(0, 3), [0, 1, 2], 'the cases cover each exit code');
  assert.notEqual(statuses[3], 0, 'an unknown argument is refused');
});

}

for (const name of versions('sh')) {
test(`in an installed copy, ${name} --remove runs node src/main.js uninstall`, { skip: !supported }, (t) => {
  const root = fakeInstalledCopy(t);
  const toBash = (path) => path.replaceAll('\\', '/');
  const env = { ...testEnvironment, EDITH_NODE: toBash(process.execPath) };
  delete env.EDITH_SHORTCUT_DIRS;
  const result = spawnSync(bash, [toBash(join(root, 'scripts', name)), '--remove', '--data'], { encoding: 'utf8', env, cwd: root });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'started.json'), 'utf8')).args, ['uninstall', '--data']);
});
}

// The forwarder passes on install-orion.sh's exit status.
test('install-edith.sh exits as install-orion.sh does', { skip: !supported }, (t) => {
  const root = fakeInstalledCopy(t);
  const toBash = (path) => path.replaceAll('\\', '/');
  const statuses = versions('sh').map((name) => spawnSync(bash, [toBash(join(root, 'scripts', name)), '--no-such-option'], { encoding: 'utf8', cwd: root }));
  assert.notEqual(statuses[0].status, 0);
  for (const forwarded of statuses.slice(1)) {
    assert.equal(forwarded.status, statuses[0].status);
    assert.equal(forwarded.stdout + forwarded.stderr, statuses[0].stdout + statuses[0].stderr);
  }
});

// install-edith.cmd, which older bundles say to run, runs install-orion.cmd.
test('install-edith.cmd runs install-orion.cmd with the same arguments', windowsOnly, (t) => {
  const root = fakeInstalledCopy(t);
  // /s: cmd.exe takes what is inside the outer quotes as it is, so the
  // folder's spaces survive.
  const line = `"${join(root, 'scripts', 'install-edith.cmd')}" -Runtime "${process.execPath}" -Remove -Data`;
  const result = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { encoding: 'utf8', cwd: root, input: '\r\n', windowsVerbatimArguments: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'started.json'), 'utf8')).args, ['uninstall', '--data']);
});

// The names installed copies, the website's installers and older bundles run
// stay (#806, #767): the real scripts and the forwarders, which keep the
// real script's parameters.
test('the setup scripts exist under all names, and the forwarders take exactly the real parameters', () => {
  for (const name of [...INSTALLERS, ...FORWARDERS]) assert.ok(existsSync(join(scriptsFolder, name)), name);
  const params = (name) => /\[CmdletBinding\(\)\]\r?\nparam\([\s\S]*?\r?\n\)/.exec(readFileSync(join(scriptsFolder, name), 'utf8'))?.[0].replace(/\r\n/g, '\n');
  assert.ok(params('install-orion.ps1'));
  for (const name of versions('ps1').slice(1)) {
    assert.equal(params(name), params('install-orion.ps1'));
    assert.match(readFileSync(join(scriptsFolder, name), 'utf8'), /& \(Join-Path \$PSScriptRoot 'install-orion\.ps1'\) @PSBoundParameters\r?\nexit \$LASTEXITCODE/);
  }
});

for (const host of everyPowerShell()) {
// #523: setup checks the runtime through the launcher's check mode, which
// runs in the active release. #569: the copied-file mark is cleared only
// outside node_modules, versions and .git, and not at all when nested.
test(`setup checks the runtime through src/main.js check and clears the copied-file mark only where it matters (${host.image})`, windowsOnly, (t) => {
  const root = fakeInstalledCopy(t);
  const marked = (path) => existsSync(`${path}:Zone.Identifier`);
  const mark = (path) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, 'x\n'); writeFileSync(`${path}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n'); };
  const own = join(root, 'src', 'helper.ps1'), release = join(root, 'versions', '9.9.9', 'helper.ps1'), dependency = join(root, 'node_modules', 'dep', 'index.js');
  for (const path of [own, release, dependency]) mark(path);
  if (!marked(own)) return t.skip('this file system has no alternate data streams');
  const shortcuts = join(root, 'shortcuts');
  const setup = (env = {}) => spawnPowerShellSync(host, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts', 'install-orion.ps1'),
    '-Runtime', process.execPath, '-PerUser', '-ShortcutDirectories', shortcuts], { encoding: 'utf8', cwd: root, env: { ...testEnvironment, ...env } });
  const result = setup();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'started.json'), 'utf8')).args, ['check', '--every-percent']);
  assert.equal(marked(own), false, "Orion's own files are unblocked");
  assert.equal(marked(release), true, 'versions is not walked');
  assert.equal(marked(dependency), true, 'node_modules is not walked');
  mark(own);
  const nested = setup({ EDITH_SETUP_NESTED: '1' });
  assert.equal(nested.status, 0, nested.stdout + nested.stderr);
  assert.equal(marked(own), true, 'files install.mjs wrote carry no mark, so a nested run skips the step');
});
}
