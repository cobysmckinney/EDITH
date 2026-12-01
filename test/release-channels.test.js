import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { ensureElectronArchive } from '../scripts/bundle.js';
import { modulesFileName, npmCiArgs, parsePlatforms, readTar, releaseFiles, releaseNotes, uploadArgs } from '../scripts/release-ftp.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ARCHIVE = 'electron-v44.4.5-win32-x64.zip';
const ARCHIVE_BYTES = Buffer.from('vendored-electron-fixture');

function electronManifest(bytes = ARCHIVE_BYTES) {
  return { version: '44.4.5', platform: 'win32', arch: 'x64', archive: ARCHIVE,
    url: `https://releases.example.invalid/pub/edith/electron/${ARCHIVE}`,
    size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

// The Electron archive is already in the ignored download cache, so the
// bundle script never goes to the network.
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'edith-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'src/desktop'), { recursive: true });
  mkdirSync(join(root, 'release/cache/electron'), { recursive: true });
  cpSync(new URL('../scripts/bundle.js', import.meta.url), join(root, 'scripts/bundle.js'));
  writeFileSync(join(root, '.gitignore'), 'release/\n');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', version: '1.2.3' }));
  writeFileSync(join(root, 'src/desktop/electron-runtime.json'), JSON.stringify(electronManifest()));
  writeFileSync(join(root, 'release/cache/electron', ARCHIVE), ARCHIVE_BYTES);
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
  assert.ok(archive.includes(Buffer.from(`EDITH/vendor/electron/${ARCHIVE}`)), 'the archive sits where the launcher looks for a local copy');
  assert.ok(archive.includes(Buffer.from('EDITH/src/desktop/electron-runtime.json')));
  assert.ok(!archive.includes(Buffer.from('EDITH/release/')), 'the download cache itself is not bundled');
  assert.ok(!archive.includes(Buffer.from('untracked-secret-fixture')));
  assert.match(result.stdout, /SHA-256: [a-f0-9]{64}/);
  // The commands it prints can be pasted into PowerShell as they are.
  assert.ok(result.stdout.includes(`(Get-FileHash .\\${name} -Algorithm SHA256).Hash`), result.stdout);
  assert.ok(result.stdout.includes(`Expand-Archive .\\${name} -DestinationPath .`), result.stdout);
  assert.ok(result.stdout.includes('.\\EDITH\\scripts\\install-edith.cmd'), result.stdout);
});

test('vendored release rejects edits that would be silently omitted', t => {
  const { root, run } = fixture(t);
  writeFileSync(join(root, 'source.js'), 'uncommitted change');
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Commit or stash/);
});

test('the vendored release downloads the Electron archive into its cache only when it is missing or wrong', async t => {
  const cacheDirectory = mkdtempSync(join(tmpdir(), 'edith-electron-cache-'));
  t.after(() => rmSync(cacheDirectory, { recursive: true, force: true }));
  const manifest = electronManifest();
  let downloads = 0;
  const download = async (m, path) => { downloads++; assert.equal(m.url, manifest.url); writeFileSync(path, ARCHIVE_BYTES); };
  const options = { cacheDirectory, download, log: () => {} };
  const path = await ensureElectronArchive(manifest, options);
  assert.equal(path, join(cacheDirectory, ARCHIVE));
  assert.equal(downloads, 1);
  await ensureElectronArchive(manifest, options);
  assert.equal(downloads, 1, 'a verified cached archive is reused');
  writeFileSync(path, 'corrupted');
  await ensureElectronArchive(manifest, options);
  assert.equal(downloads, 2);
  assert.deepEqual(readFileSync(path), ARCHIVE_BYTES);
  await assert.rejects(ensureElectronArchive(electronManifest(Buffer.from('other bytes')), options), /did not match the size and SHA-256/);
  assert.equal(existsSync(path), false, 'a download that does not match is deleted');
});

test('the channel release reads every file from git archive, long paths and CRLF endings included', t => {
  const root = mkdtempSync(join(tmpdir(), 'edith-release-tar-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const long = `${'nested-directory-name/'.repeat(6)}file-with-a-long-name.js`;
  mkdirSync(join(root, long, '..'), { recursive: true });
  writeFileSync(join(root, long), 'long\n');
  writeFileSync(join(root, 'run.cmd'), '@echo off\necho hi\n');
  writeFileSync(join(root, '.gitattributes'), '*.cmd text eol=crlf\n');
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  git('init'); git('add', '.');
  git('-c', 'user.name=Release Test', '-c', 'user.email=release@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
  const files = readTar(execFileSync('git', ['-c', 'core.autocrlf=false', 'archive', '--format=tar', 'HEAD'], { cwd: root, maxBuffer: 100_000_000 }));
  assert.equal(long.length > 100, true);
  assert.equal(files.get(long).toString(), 'long\n');
  assert.equal(files.get('run.cmd').toString(), '@echo off\r\necho hi\r\n');
  assert.deepEqual([...files.keys()].sort(), ['.gitattributes', long, 'run.cmd'].sort());
  assert.equal(typeof releaseNotes, 'function');
});

// Installed copies never run the tests, and network filters refuse to deliver
// the ones that quote malicious commands (test/command-safety.test.js).
test('a release holds every tracked file except the tests', () => {
  const tracked = execFileSync('git', ['ls-tree', '-r', '--name-only', '-z', 'HEAD'], { encoding: 'utf8', maxBuffer: 100_000_000 }).split('\0').filter(Boolean);
  const released = releaseFiles().map(file => file.path);
  assert.ok(tracked.some(path => path.startsWith('test/')), 'the tests are tracked');
  assert.deepEqual(released.filter(path => path.startsWith('test/')), []);
  assert.deepEqual([...released].sort(), tracked.filter(path => !path.startsWith('test/')).sort());
  assert.ok(released.includes('src/main.js') && released.includes('package-lock.json'));
});

// The upload skips files a published manifest already names, so a name must
// mean one content: the desktop and CI build different archives for one lockfile.
test('the dependencies archive is named by its content', () => {
  const build = { fingerprint: 'f'.repeat(64), platform: 'win32-x64' };
  const name = modulesFileName(build, 'a'.repeat(64));
  assert.equal(name, `${'f'.repeat(64)}-win32-x64-${'a'.repeat(16)}.zip`);
  assert.notEqual(name, modulesFileName(build, 'b'.repeat(64)));
  assert.match(`modules/${name}`, /^modules\/[A-Za-z0-9._-]{1,160}\.zip$/, 'a name installers and the updater accept');
});

// The release server is Linux and builds the Windows dependencies with npm's
// platform selection; the publishing computer's own platform installs as before.
test('dependencies are built for the platforms asked for', () => {
  assert.deepEqual(parsePlatforms('win32-x64, linux-x64,win32-x64'), ['win32-x64', 'linux-x64']);
  assert.deepEqual(parsePlatforms(undefined), [`${process.platform}-${process.arch}`]);
  for (const bad of ['', 'windows-x64', 'win32-ia32', 'win32-x64;rm']) assert.throws(() => parsePlatforms(bad), /--platform/);
  assert.deepEqual(npmCiArgs('win32-x64', 'win32-x64'), ['ci', '--omit=dev', '--no-audit', '--no-fund']);
  assert.deepEqual(npmCiArgs('win32-x64', 'linux-x64'), ['ci', '--omit=dev', '--no-audit', '--no-fund', '--os=win32', '--cpu=x64']);
});

test('release uploads require TLS and never put the password on the command line', () => {
  const args = uploadArgs('release/ftp/edith/channels/stable.json', 'ftp://agent.ascii.computer:2121/content/channels/stable.json');
  assert.ok(args.includes('--ssl-reqd'));
  assert.deepEqual(args.slice(args.indexOf('-K'), args.indexOf('-K') + 2), ['-K', '-'], 'the account comes from stdin');
  assert.ok(!args.some(arg => /^(-u|--user)$/.test(arg)));
});
