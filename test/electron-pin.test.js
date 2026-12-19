// The approved desktop runtime (#827).
//
// On the owner's managed computers application whitelisting allows Electron
// only as this exact signed build, at exactly this path:
//   Program Files\Wingman\electron\win32-x64-v44.4.5-8ea7670d94e5\electron.exe
// The folder name holds the archive's SHA-256, so a new version, and even
// re-signing or repacking 44.4.5, moves electron.exe and Wingman stops
// starting there. These tests fail when the pin, the folder name or the way
// processes find the runtime changes. Change them only together with a new
// approval that the owner has arranged (AGENTS.md; docs/maintaining.md, "The
// pinned desktop runtime").
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TESTED_ELECTRON_VERSION, defaultManifestPath, machineRuntimeDirectory, preparedDesktopRuntime, readRuntimeManifest,
  resolveElectronExecutable, runtimeFolderName } from '../src/desktop/launch.js';
import { relaunchCommandLine, shortcutUpdate } from '../src/desktop/app-identity.js';
import { signInCommand } from '../src/desktop/autostart.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path) => readFileSync(join(root, path), 'utf8');

const NEEDS_APPROVAL = 'The approved desktop runtime changed. On whitelisted computers only the signed Electron 44.4.5 at ' +
  'Program Files\\Wingman\\electron\\win32-x64-v44.4.5-8ea7670d94e5\\electron.exe may run. Do not change the pin, re-sign or repack ' +
  'Electron unless the owner has arranged approval of the new runtime first; then update this test with it (AGENTS.md, docs/maintaining.md).';

const APPROVED_MANIFEST = Object.freeze({
  version: '44.4.5',
  platform: 'win32',
  arch: 'x64',
  archive: 'electron-v44.4.5-win32-x64.zip',
  // Owner decision E (2026-12-12, docs/github-releases-plan.md 6.3): only the
  // address moved, to the runtime's GitHub Release. The bytes, size, SHA-256
  // and install folder are those that were approved.
  url: 'https://github.com/cobysmckinney/EDITH/releases/download/runtime-electron-v44.4.5-signed-8ea7670d94e5/electron-v44.4.5-win32-x64.zip',
  size: 158141617,
  sha256: '8ea7670d94e57c064a9fca38a83c4c58d4de72003518f8b70fd15d3f7fcc67f5',
  source: {
    url: 'https://github.com/electron/electron/releases/download/v44.4.5/electron-v44.4.5-win32-x64.zip',
    size: 158184819,
    sha256: '11c395820a5aaa8ebcc0686b476d0ac98a730274ebfbdc8cf5538a7c2815cb5d',
  },
  signedFiles: ['dxcompiler.dll', 'electron.exe', 'ffmpeg.dll', 'vk_swiftshader.dll', 'vulkan-1.dll'],
});
const APPROVED_FOLDER = 'win32-x64-v44.4.5-8ea7670d94e5';
const APPROVED_PATH = 'C:\\Program Files\\Wingman\\electron\\win32-x64-v44.4.5-8ea7670d94e5\\electron.exe';

test('electron-runtime.json still pins the approved signed Electron 44.4.5', () => {
  assert.deepEqual(JSON.parse(read('src/desktop/electron-runtime.json')), APPROVED_MANIFEST, NEEDS_APPROVAL);
  assert.equal(TESTED_ELECTRON_VERSION, APPROVED_MANIFEST.version, NEEDS_APPROVAL);
});

// The address the runtime had when it was approved. Decision E moved only the
// url: every other byte of the manifest is what it was.
const APPROVED_CONTENT_URL = 'https://agent.ascii.computer/content/electron/signed-8ea7670d94e5/electron-v44.4.5-win32-x64.zip';
const APPROVED_MANIFEST_SHA256 = '441b620e1034aa6625540e74206993b8fa91d689abe0e41af66c5566adbe343a';

test('only the runtime archive\'s address moved (decision E); everything else is byte for byte as approved', () => {
  const text = read('src/desktop/electron-runtime.json').replace(/\r\n/g, '\n');
  assert.ok(text.includes(`"url": "${APPROVED_MANIFEST.url}"`), 'the manifest names the runtime release');
  const asApproved = text.replace(`"url": "${APPROVED_MANIFEST.url}"`, `"url": "${APPROVED_CONTENT_URL}"`);
  assert.equal(createHash('sha256').update(asApproved).digest('hex'), APPROVED_MANIFEST_SHA256, NEEDS_APPROVAL);
  // The new address is the runtime's own release in Wingman's repository,
  // named like its install folder, under the archive's own name.
  const { url, version, sha256, archive } = JSON.parse(text);
  assert.equal(url, `https://github.com/cobysmckinney/EDITH/releases/download/runtime-electron-v${version}-signed-${sha256.slice(0, 12)}/${archive}`);
});

test('the runtime unpacks into the approved folder under Program Files\\Wingman\\electron', () => {
  const manifest = readRuntimeManifest(defaultManifestPath);
  assert.equal(runtimeFolderName(manifest), APPROVED_FOLDER, NEEDS_APPROVAL);
  const machine = machineRuntimeDirectory({ programFiles: 'C:\\Program Files' });
  assert.equal(machine, join('C:\\Program Files', 'Wingman', 'electron'), NEEDS_APPROVAL);
  if (process.platform === 'win32') assert.equal(join(machine, runtimeFolderName(manifest), 'electron.exe'), APPROVED_PATH, NEEDS_APPROVAL);
  // Without a stand-in: the Program Files Windows has on its own drive, never
  // %ProgramFiles% (#945). On a normal machine (Windows on C:) that is the
  // approved path.
  if (process.platform === 'win32' && /^C:/i.test(process.env.SystemRoot ?? '')) {
    assert.equal(join(machineRuntimeDirectory(), runtimeFolderName(manifest), 'electron.exe'), APPROVED_PATH, NEEDS_APPROVAL);
  }
});

// Both installers unpack the runtime themselves, before any JavaScript runs.
test('the installers name the runtime folder and its Program Files home the same way', () => {
  const setup = read('scripts/install-wingman.ps1');
  assert.ok(setup.includes("$MachineRuntimeDirectory = Join-Path $ProgramFilesFolder 'Wingman\\electron'"), NEEDS_APPROVAL);
  assert.ok(setup.includes('"win32-x64-v$($Manifest.version)-$("$($Manifest.sha256)".Substring(0, 12))"'), NEEDS_APPROVAL);
  const site = read('site/public/install.ps1');
  assert.ok(site.includes("$machineFolder = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Wingman'"), NEEDS_APPROVAL);
  assert.ok(site.includes("$machineRuntimes = Join-Path $machineFolder 'electron'"), NEEDS_APPROVAL);
  assert.ok(site.includes('$runtimeName = "win32-x64-v$($runtimePin.Version)-$($runtimePin.Sha256.Substring(0, 12))"'), NEEDS_APPROVAL);
});

// A Program Files folder and a per-user cache, each with the pinned runtime
// unpacked as Wingman unpacks it.
function unpackedRuntimes(t) {
  const base = mkdtempSync(join(tmpdir(), 'edith-electron-pin-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const programFiles = join(base, 'Program Files');
  const env = { LOCALAPPDATA: join(base, 'Local') };
  const folders = [join(programFiles, 'Wingman', 'electron'), join(env.LOCALAPPDATA, 'edith-electron')];
  for (const folder of folders) {
    const destination = join(folder, APPROVED_FOLDER);
    mkdirSync(destination, { recursive: true });
    writeFileSync(join(destination, 'electron.exe'), `stand-in for ${folder}`);
    writeFileSync(join(destination, 'version'), `v${APPROVED_MANIFEST.version}`);
    const sha256 = createHash('sha256').update(readFileSync(join(destination, 'electron.exe'))).digest('hex');
    writeFileSync(join(destination, 'electron.exe.sha256'), `${sha256}\n`);
  }
  return { env, programFiles, approved: join(folders[0], APPROVED_FOLDER, 'electron.exe') };
}

test('the desktop starts the runtime under Program Files when it is there, also with a per-user copy', async (t) => {
  const { env, programFiles, approved } = unpackedRuntimes(t);
  assert.equal(preparedDesktopRuntime({ env, programFiles, platform: 'win32', arch: 'x64' }), approved);
  const download = () => { throw new Error('nothing may be downloaded'); };
  assert.equal(await resolveElectronExecutable({ env, programFiles, platform: 'win32', arch: 'x64', archiveDirectory: null, download }), approved);
});

// Shortcuts, a taskbar pin, the edith command, the sign-in entry, "Restart to
// update" and the elevated update all run the program the desktop runs on
// (EDITH_NODE, process.execPath): started from the approved electron.exe,
// they keep starting it.
test('shortcuts, the sign-in entry and relaunch run the runtime the desktop runs on', () => {
  const install = 'C:\\Program Files\\Wingman\\app';
  assert.equal(signInCommand({ node: APPROVED_PATH, root: install, platform: 'win32' })[0], APPROVED_PATH);
  assert.ok(relaunchCommandLine({ node: APPROVED_PATH, root: install }).startsWith(`"${APPROVED_PATH}" `));
  // Shortcuts are Windows .lnk files, read with Windows paths: elsewhere the
  // path module cannot take this one apart, so the shortcut is checked on Windows.
  if (process.platform !== 'win32') return;
  const perUser = 'C:\\Users\\me\\AppData\\Local\\edith-electron\\win32-x64-v44.4.5-8ea7670d94e5\\electron.exe';
  const link = { target: perUser, args: `"${join(install, 'src', 'main.js')}" desktop`, appUserModelId: 'EDITH.Desktop' };
  assert.equal(shortcutUpdate(link, { launcherRoot: install, launcher: APPROVED_PATH })?.target, APPROVED_PATH);
});

// Every place that starts the desktop runtime, or chooses which program runs
// Wingman, and how it ends up at the approved electron.exe. A new one fails
// here: check that it starts that electron.exe (never the npm electron
// package, a per-user copy chosen over Program Files, or a path of its own),
// then add it here and to the checklist in docs/maintaining.md.
const RUNTIME_STARTS = {
  'scripts/install-wingman.ps1': 'unpacks the pinned runtime under Program Files\\Wingman\\electron; shortcuts and edith.cmd run that electron.exe',
  'scripts/install-wingman.sh': 'macOS and Linux: Node.js, no pinned runtime',
  'scripts/upgrade-e2e.js': 'the upgrade test (GitHub Actions only): the prepared runtime, copied to where 6.4\'s installer finds it, runs every Wingman process',
  'scripts/upgrade-e2e-probe.js': 'the upgrade test\'s probe: 6.4\'s elevated update of the installed electron.exe, as its desktop runs it',
  'site/public/install.ps1': 'unpacks the pinned runtime (its own copy of the pin, test/site.test.js) under Program Files\\Wingman\\electron',
  'site/public/install.sh': 'macOS and Linux: Node.js, no pinned runtime',
  'src/artifacts/pdf-runtime.js': 'PDF printing: resolveElectronExecutable',
  'src/cli.js': 'scheduler --detach: process.execPath',
  'src/console-input.js': 'comment only',
  'src/data-transfer.js': 'the import command shown to the user: EDITH_NODE',
  'src/dictation/transcriber.js': 'the speech worker outside the desktop: child_process.fork, which runs process.execPath',
  'src/desktop/app-identity.js': 'shortcuts, pins, .cmd launchers, the edith command: the runtime the desktop runs on',
  'src/desktop/autostart.js': 'sign-in entry: EDITH_NODE',
  'src/desktop/electron-launcher.js': 'runs the desktop in process.execPath, or restarts the launcher with it',
  'src/desktop/launch.js': 'resolves the pinned runtime, Program Files first',
  'src/desktop/main.js': 'dictation utility process (same electron.exe); runtime preparation for updates',
  'src/desktop/updates.js': 'elevated update and update-task on: EDITH_NODE, only from under Program Files',
  'src/launcher-executable.js': 'helpers',
  'src/model-runtimes/common.js': 'model app servers: process.execPath',
  'src/scheduler.js': 'job processes: process.execPath',
  'src/update/install-release.js': 'release installs: process.execPath; a release\'s runtime goes to the runtime folder given',
  'src/update/system-task.js': 'the SYSTEM update task: the electron.exe the active release pins under Program Files\\Wingman\\electron, refused anywhere else',
  'src/update/updater.js': 'npm ci for a release: EDITH_NODE',
};
// The NODE variable is read and set by either name (src/env-names.js, #855).
const STARTS_RUNTIME = /ELECTRON_RUN_AS_NODE|asNodeEnvironment\(|utilityProcess\.fork|resolveElectronExecutable\(|preparedDesktopRuntime\(|(?:EDITH|WINGMAN|ORION)_NODE|(?:childEnv|readEnv|setEnv|envSource)\([^)]*["']NODE["']|isElectronExecutable\(|\.commandLine\.appendSwitch|child_process['"]\)?\.fork|\bfork\(/;

function sourceFiles(directory, pattern, skip = () => false) {
  const found = [];
  const walk = (folder) => {
    for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
      const path = `${folder}/${entry.name}`;
      if (skip(path)) continue;
      if (entry.isDirectory()) walk(path);
      else if (pattern.test(entry.name)) found.push(path);
    }
  };
  walk(directory);
  return found;
}

const runtimeSources = () => [
  ...sourceFiles('src', /\.(?:js|mjs|cjs)$/, (path) => path === 'src/desktop/dist' || path === 'src/desktop/renderer'),
  ...sourceFiles('scripts', /\.(?:js|mjs|ps1|sh)$/),
  ...sourceFiles('site/public', /^install\.(?:ps1|sh|mjs)$/),
];

test('every process start that picks the desktop runtime is on the reviewed list', () => {
  const starting = runtimeSources().filter((path) => STARTS_RUNTIME.test(read(path))).sort();
  // page-hardening.js only sets switches of the running process (checked below).
  const unreviewed = starting.filter((path) => !(path in RUNTIME_STARTS) && path !== 'src/desktop/page-hardening.js');
  assert.deepEqual(unreviewed, [], 'Check that these start the approved electron.exe, then list them in RUNTIME_STARTS and docs/maintaining.md');
  const gone = Object.keys(RUNTIME_STARTS).filter((path) => !starting.includes(path));
  assert.deepEqual(gone, [], 'These no longer start the runtime: remove them from RUNTIME_STARTS and docs/maintaining.md');
});

// Wingman's pages stay sandboxed and site-isolated (#827): nothing may turn
// that off, and every Chromium switch is reviewed.
test('no code weakens the sandbox, site isolation or web security of Wingman\'s pages', () => {
  const weakening = [/\bsandbox:\s*false/, /\bwebSecurity:\s*false/, /\bcontextIsolation:\s*false/, /\bnodeIntegration(?:InSubFrames|InWorker)?:\s*true/,
    /\ballowRunningInsecureContent:\s*true/, /\bexperimentalFeatures:\s*true/, /\benableBlinkFeatures\b/, /\bwebviewTag:\s*true/];
  const sources = sourceFiles('src', /\.(?:js|mjs|cjs)$/, (path) => path === 'src/desktop/dist');
  const found = sources.flatMap((path) => weakening.filter((pattern) => pattern.test(read(path))).map((pattern) => `${path}: ${pattern}`));
  assert.deepEqual(found, []);
  const switches = sources.flatMap((path) => [...read(path).matchAll(/appendSwitch\(\s*['"]([^'"]+)['"]/g)].map((match) => `${path}: ${match[1]}`));
  assert.deepEqual(switches, ['src/desktop/page-hardening.js: disable-features'],
    'A new Chromium switch must not turn off the sandbox or site isolation (no-sandbox, disable-site-isolation-trials, disable-web-security, ...)');
});
