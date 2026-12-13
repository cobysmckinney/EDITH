import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { ensureElectronArchive } from '../scripts/bundle.js';
import { assertRuntimePublished, isZipFile, modulesFileName, npmCiArgs, parsePlatforms, readTar, releaseFiles, releaseNotes, SOURCE_ARCHIVE_TIME, sourceArchive, zipDirectory } from '../scripts/release-build.js';
import { uploadArgs } from '../scripts/release-ftp.js';
import { dosDateTime, zipFiles } from '../scripts/zip.js';
import { checkReleaseTree, extractZip } from '../src/update/updater.js';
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
  assert.match(name, /^Wingman-1\.2\.3-vendored-[a-f0-9]+\.zip$/);
  const archive = readFileSync(join(directory, name));
  assert.ok(archive.includes(Buffer.from('committed-source-fixture')));
  assert.ok(archive.includes(Buffer.from('vendored-electron-fixture')));
  assert.ok(archive.includes(Buffer.from(`Wingman/vendor/electron/${ARCHIVE}`)), 'the archive sits where the launcher looks for a local copy');
  assert.ok(archive.includes(Buffer.from('Wingman/src/desktop/electron-runtime.json')));
  assert.ok(!archive.includes(Buffer.from('Wingman/release/')), 'the download cache itself is not bundled');
  assert.ok(!archive.includes(Buffer.from('untracked-secret-fixture')));
  assert.match(result.stdout, /SHA-256: [a-f0-9]{64}/);
  // The commands it prints can be pasted into PowerShell as they are.
  assert.ok(result.stdout.includes(`(Get-FileHash .\\${name} -Algorithm SHA256).Hash`), result.stdout);
  assert.ok(result.stdout.includes(`Expand-Archive .\\${name} -DestinationPath .`), result.stdout);
  assert.ok(result.stdout.includes('.\\Wingman\\scripts\\install-wingman.cmd'), result.stdout);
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

// #547: a release never names a desktop runtime the server does not have.
test('a release checks the desktop runtime it names is on the server, whole, before uploading', async () => {
  const runtime = JSON.parse(readFileSync(new URL('../src/desktop/electron-runtime.json', import.meta.url), 'utf8'));
  const asked = [];
  const answer = (status, length) => async (url) => { asked.push(url); return new Response(null, { status, headers: length === undefined ? {} : { 'content-length': String(length) } }); };
  await assertRuntimePublished(runtime, { head: answer(200, runtime.size) });
  assert.deepEqual(asked, [runtime.url]);
  await assert.rejects(assertRuntimePublished(runtime, { head: answer(404, 0) }), /not on the server: .*electron-v.*\.zip answered HTTP 404\. Upload it/);
  await assert.rejects(assertRuntimePublished(runtime, { head: answer(200, runtime.size - 1) }), new RegExp(`is ${runtime.size - 1} bytes, not the ${runtime.size}`));
  await assert.rejects(assertRuntimePublished(runtime, { head: answer(200) }), /did not say its size/);
  await assert.rejects(assertRuntimePublished(runtime, { head: async () => { throw new Error('getaddrinfo ENOTFOUND'); } }), /Could not check .*ENOTFOUND.*Nothing was uploaded/);
});

// #539: the same commit gives the same release bytes and renderer build from
// any clone: LF everywhere (even with core.autocrlf=true), CRLF only where a
// Windows script needs it.
test("a release does not depend on the clone's line endings", () => {
  const archived = (autocrlf) => readTar(execFileSync('git', ['-c', `core.autocrlf=${autocrlf}`, 'archive', '--format=tar', 'HEAD',
    'src/main.js', 'src/desktop/renderer/pcm-capture-worklet.js', 'scripts/install-wingman.ps1', 'scripts/install-edith.ps1'], { maxBuffer: 100_000_000 }));
  const crlf = archived('true'), lf = archived('false');
  for (const path of ['src/main.js', 'src/desktop/renderer/pcm-capture-worklet.js']) {
    assert.ok(!crlf.get(path).includes(13), `${path} is LF in a CRLF clone's archive`);
    assert.ok(crlf.get(path).equals(lf.get(path)), path);
  }
  for (const script of ['scripts/install-wingman.ps1', 'scripts/install-edith.ps1']) assert.match(crlf.get(script).toString(), /^<#\r\n/, script);
  assert.match(readFileSync(new URL('../.gitattributes', import.meta.url), 'utf8'), /^\* text=auto eol=lf\r?$/m);
});

// Installed copies never run the tests, and network filters refuse to deliver
// the ones that quote malicious commands (test/command-safety.test.js). The
// design boards (design/, mostly screenshots) are not read by an installed
// copy either: shipped, they made the source archive about ten times larger.
test('a release holds every tracked file except the tests and the design boards', () => {
  const tracked = execFileSync('git', ['ls-tree', '-r', '--name-only', '-z', 'HEAD'], { encoding: 'utf8', maxBuffer: 100_000_000 }).split('\0').filter(Boolean);
  const released = releaseFiles().map(file => file.path);
  const left = (path) => path.startsWith('test/') || path.startsWith('design/');
  assert.ok(tracked.some(path => path.startsWith('test/')), 'the tests are tracked');
  assert.deepEqual(released.filter(left), []);
  assert.deepEqual([...released].sort(), tracked.filter(path => !left(path)).sort());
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

// #682: Windows' tar.exe -a picks the format from the archive's name. Built
// as "<name>.zip.part" the dependencies archive came out as a tar, which
// only tar.exe unpacks; it is built under a name that ends in .zip, and
// checked before it is used.
test('a dependencies archive is used only when it is a zip', t => {
  const directory = mkdtempSync(join(tmpdir(), 'edith-modules-zip-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const zip = join(directory, 'deps.zip'), tar = join(directory, 'tar.zip'), short = join(directory, 'short.zip');
  writeFileSync(zip, zipFiles([{ path: 'node_modules/dep/index.js', content: Buffer.from('export default 1;') }]));
  // A pax tar starts with its first entry's name.
  writeFileSync(tar, Buffer.concat([Buffer.from('PaxHeader/node_modules'), Buffer.alloc(490)]));
  writeFileSync(short, 'PK');
  assert.equal(isZipFile(zip), true);
  assert.equal(isZipFile(tar), false);
  assert.equal(isZipFile(short), false);
  assert.equal(isZipFile(join(directory, 'missing.zip')), false);
  const script = readFileSync(new URL('../scripts/release-build.js', import.meta.url), 'utf8');
  assert.match(script, /const building = join\(modulesCache, `building-\$\{name\}`\);/, 'the name it is built under ends in .zip');
  assert.match(script, /zipDirectory\(work, "node_modules", building,[^\n]*\n\s*if \(!isZipFile\(building\)\) throw/);
  assert.equal(script.includes('`${cached}.part`'), false);
});

// Runs the tool the release script zips with: zip on Linux and macOS,
// tar.exe -a on Windows.
test('the tool that builds the dependencies archive writes a zip the installs unpack', t => {
  if (process.platform !== 'win32' && spawnSync('zip', ['-v']).error) return t.skip('no zip tool on this computer');
  const directory = mkdtempSync(join(tmpdir(), 'edith-modules-zip-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'work', 'node_modules', 'dep'), { recursive: true });
  mkdirSync(join(directory, 'work', 'node_modules', '.bin'));
  writeFileSync(join(directory, 'work', 'node_modules', 'dep', 'index.js'), 'export default 1;');
  writeFileSync(join(directory, 'work', 'node_modules', '.bin', 'dep'), '#!/bin/sh');
  const archive = join(directory, 'building-deps.zip');
  zipDirectory(join(directory, 'work'), 'node_modules', archive);
  assert.equal(isZipFile(archive), true);
  extractZip(archive, join(directory, 'out'));
  assert.equal(readFileSync(join(directory, 'out', 'node_modules', 'dep', 'index.js'), 'utf8'), 'export default 1;');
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

// What the release script publishes as source/<sha256>.zip unpacks, with the
// installs' own tool, to exactly the files the manifest lists. Its entries
// carry one constant time, not the commit's or the release's (#725), so the
// same tree always gives the same archive, whichever commit it is built from.
test('the source archive holds every release file, byte for byte, and the same tree gives the same archive', async t => {
  const files = releaseFiles();
  const archive = sourceArchive(files);
  assert.equal(archive.file, `source/${archive.sha256}.zip`);
  assert.equal(archive.size, archive.bytes.length);
  assert.ok(archive.size < files.reduce((sum, file) => sum + file.content.length, 0), 'compressed');
  assert.ok(sourceArchive(releaseFiles()).bytes.equals(archive.bytes), 'building the same tree again gives byte-identical bytes');
  const { time, date } = dosDateTime(SOURCE_ARCHIVE_TIME);
  assert.deepEqual([archive.bytes.readUInt16LE(10), archive.bytes.readUInt16LE(12)], [time, date], 'the first entry carries the constant time');
  const script = readFileSync(new URL('../scripts/release-build.js', import.meta.url), 'utf8');
  assert.equal(script.includes('sourceArchive(files, '), false, 'nothing passes a release time to the archive');
  const directory = mkdtempSync(join(tmpdir(), 'edith-source-archive-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'source.zip'), archive.bytes);
  extractZip(join(directory, 'source.zip'), join(directory, 'release'));
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
  await checkReleaseTree(join(directory, 'release'), files.map(file => ({ path: file.path, size: file.content.length, sha256: sha(file.content) })));
});

test('release uploads require TLS and never put the password on the command line', () => {
  const args = uploadArgs('release/ftp/edith/channels/stable.json', 'ftp://agent.ascii.computer:2121/content/channels/stable.json');
  assert.ok(args.includes('--ssl-reqd'));
  assert.deepEqual(args.slice(args.indexOf('--tls-max'), args.indexOf('--tls-max') + 2), ['--tls-max', '1.2'], 'the server drops TLS 1.3 uploads');
  assert.deepEqual(args.slice(args.indexOf('-K'), args.indexOf('-K') + 2), ['-K', '-'], 'the account comes from stdin');
  assert.ok(!args.some(arg => /^(-u|--user)$/.test(arg)));
});
