import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NEW_APPROVAL_FLAG, checkSigningAllowed, officialArchiveUrl, officialSource, portableExecutables, runtimeReleaseTag, signedFolder, signedRuntimeManifest } from '../scripts/sign-electron.js';
import { runtimeRelease } from '../scripts/release-assets.js';
import { defaultManifestPath, readRuntimeManifest } from '../src/desktop/launch.js';

const OFFICIAL = { version: '44.4.5', platform: 'win32', arch: 'x64', archive: 'electron-v44.4.5-win32-x64.zip',
  url: 'https://agent.ascii.computer/content/electron/electron-v44.4.5-win32-x64.zip', size: 158184819,
  sha256: '11c395820a5aaa8ebcc0686b476d0ac98a730274ebfbdc8cf5538a7c2815cb5d' };
const SIGNED_SHA = 'ab'.repeat(32);

test('the official archive is the manifest itself until a signed build names its source', () => {
  assert.deepEqual(officialSource(OFFICIAL), { url: officialArchiveUrl('44.4.5', OFFICIAL.archive), size: OFFICIAL.size, sha256: OFFICIAL.sha256 });
  assert.equal(officialArchiveUrl('44.4.5', OFFICIAL.archive), 'https://github.com/electron/electron/releases/download/v44.4.5/electron-v44.4.5-win32-x64.zip');
  const source = { url: 'https://example.invalid/x/electron-v44.4.5-win32-x64.zip', size: 1, sha256: 'cd'.repeat(32) };
  assert.equal(officialSource({ ...OFFICIAL, source }), source);
});

test('a signed build keeps the archive name in a release of its own, and the manifest stays valid', (t) => {
  const manifest = signedRuntimeManifest(OFFICIAL, { size: 123, sha256: SIGNED_SHA, signedFiles: ['vulkan-1.dll', 'electron.exe'] });
  assert.equal(signedFolder(SIGNED_SHA), 'signed-abababababab');
  assert.equal(manifest.archive, OFFICIAL.archive);
  assert.equal(manifest.url, `https://github.com/cobysmckinney/EDITH/releases/download/runtime-electron-v44.4.5-signed-abababababab/${OFFICIAL.archive}`);
  // The release scripts/release-assets.js keeps it in has the same tag.
  assert.equal(runtimeReleaseTag(manifest.version, manifest.sha256), runtimeRelease(manifest).tag);
  assert.deepEqual(manifest.signedFiles, ['electron.exe', 'vulkan-1.dll']);
  assert.equal(manifest.source.sha256, OFFICIAL.sha256);
  // A second build from the signed manifest still names the official archive.
  assert.deepEqual(signedRuntimeManifest(manifest, { size: 1, sha256: 'ef'.repeat(32), signedFiles: [] }).source, manifest.source);
  const directory = mkdtempSync(join(tmpdir(), 'edith-sign-electron-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'electron-runtime.json'), JSON.stringify(manifest));
  assert.equal(readRuntimeManifest(join(directory, 'electron-runtime.json')).sha256, SIGNED_SHA);
});

test('the committed runtime is a signed build of the official archive', () => {
  const manifest = readRuntimeManifest(defaultManifestPath);
  assert.ok(manifest.signedFiles.includes('electron.exe'));
  assert.equal(manifest.source.url, officialArchiveUrl(manifest.version, manifest.archive));
  assert.match(manifest.source.sha256, /^[a-f0-9]{64}$/);
  // The runtime release (decision E): runtime-electron-v<version>-signed-<sha256, 12>.
  assert.ok(manifest.url.endsWith(`/${runtimeReleaseTag(manifest.version, manifest.sha256)}/${manifest.archive}`));
  assert.equal(signedRuntimeManifest(manifest, manifest).url, manifest.url, 'a build of the committed bytes names the committed address');
});

test('programs and libraries are found in every folder', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'edith-sign-electron-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'resources', 'native'), { recursive: true });
  for (const name of ['electron.exe', 'ffmpeg.DLL', 'icudtl.dat', 'version', 'resources/native/addon.node', 'resources/app.asar']) {
    writeFileSync(join(directory, name), 'x');
  }
  assert.deepEqual(portableExecutables(directory), ['electron.exe', 'ffmpeg.DLL', 'resources/native/addon.node']);
});

// #827: the approved runtime is not signed again without a new approval.
test('a manifest that names a signed build is signed again only with --new-approval', () => {
  const signed = signedRuntimeManifest(OFFICIAL, { size: 123, sha256: SIGNED_SHA, signedFiles: ['electron.exe'] });
  assert.throws(() => checkSigningAllowed(signed, ['node', 'sign-electron.js']), /already names the approved signed runtime.*--new-approval/s);
  assert.throws(() => checkSigningAllowed(readRuntimeManifest(defaultManifestPath), ['node', 'sign-electron.js']), /whitelisting/);
  assert.doesNotThrow(() => checkSigningAllowed(signed, ['node', 'sign-electron.js', NEW_APPROVAL_FLAG]));
  assert.doesNotThrow(() => checkSigningAllowed(OFFICIAL, ['node', 'sign-electron.js']));
});
