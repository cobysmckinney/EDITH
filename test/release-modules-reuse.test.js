// #543: a release reuses the dependencies archive a published, signed
// manifest already lists for the same lockfile, instead of building and
// uploading a second copy; an unreachable server stops the release.
import test from 'node:test';
import assert from 'node:assert/strict';
import { modulesBuilds, publishedManifest, publishedModules } from '../scripts/release-build.js';
import { generateReleaseKeyPair, signRelease } from '../src/update/signing.js';

const BASE = 'https://content.example.invalid/content/';
const FINGERPRINT = 'f'.repeat(64);
const keys = generateReleaseKeyPair();
const quiet = () => {};

const build = (platform, hash = 'a') => ({ file: `modules/${FINGERPRINT}-${platform}-${hash.repeat(16)}.zip`, size: 1234, sha256: hash.repeat(64) });

function manifest(channel, modules) {
  return { format: 2, name: 'EDITH', channel, version: '9.9.9', commit: 'abcdef1234567', releasedAt: '2026-11-20T10:00:00.000Z',
    expires: '2027-05-20T10:00:00.000Z', notes: 'test', files: [['src/main.js', 'c'.repeat(64), 10]], ...(modules ? { modules } : {}) };
}

function notFound(url) { return Object.assign(new Error(`${url} was not found on the update server.`), { notFound: true }); }

// A fake server: path -> bytes; anything else is not found.
function server(files) {
  const asked = [];
  const download = async (url) => {
    asked.push(url);
    const path = url.slice(BASE.length);
    if (!(path in files)) throw notFound(url);
    return Buffer.from(files[path]);
  };
  return { asked, download };
}

function signed(channel, value, privateKey = keys.privateKey) {
  const bytes = Buffer.from(JSON.stringify(value));
  return { [`channels/${channel}.json`]: bytes, [`channels/${channel}.json.sig`]: signRelease(bytes, privateKey) };
}

const options = (download, logs = []) => ({ base: BASE, download, publicKeys: [keys.publicKey], log: (line) => logs.push(line) });

test('a published manifest is read only when the release key signed it', async () => {
  const modules = { fingerprint: FINGERPRINT, builds: { 'win32-x64': build('win32-x64') } };
  const { download } = server(signed('beta', manifest('beta', modules)));
  const read = await publishedManifest('beta', options(download));
  assert.equal(read.commit, 'abcdef1234567');
  assert.deepEqual(read.modules, modules);

  // Never published: null, and the release goes on.
  assert.equal(await publishedManifest('stable', options(download)), null);

  // Signed by another key, or with no signature: not trusted, said so, replaced.
  const other = generateReleaseKeyPair();
  for (const files of [signed('beta', manifest('beta', modules), other.privateKey), { 'channels/beta.json': JSON.stringify(manifest('beta', modules)) }]) {
    const logs = [];
    assert.equal(await publishedManifest('beta', options(server(files).download, logs)), null);
    assert.match(logs.join('\n'), /ignoring the published beta manifest/);
  }
});

test('an unreachable or failing server stops the release instead of looking like "never published"', async () => {
  const failures = [new Error('Could not reach the update server content.example.invalid: ECONNREFUSED'),
    new Error('The update server answered HTTP 503 for x.'), new DOMException('The update server sent nothing for 30 seconds.', 'TimeoutError')];
  for (const failure of failures) {
    await assert.rejects(publishedManifest('stable', options(async () => { throw failure; })), /Could not read the published stable manifest .*Nothing was uploaded/);
  }
  // The manifest arrives but its signature cannot be fetched: stop too.
  const files = signed('stable', manifest('stable'));
  const download = async (url) => { if (url.endsWith('.sig')) throw new Error('ECONNRESET'); return Buffer.from(files['channels/stable.json']); };
  await assert.rejects(publishedManifest('stable', options(download)), /ECONNRESET.*Nothing was uploaded/);
});

const answer = (status, length) => {
  const asked = [];
  const head = async (url) => { asked.push(url); return new Response(null, { status, headers: length === undefined ? {} : { 'content-length': String(length) } }); };
  return { asked, head };
};

test('the published dependencies archive for the same lockfile and platform is reused when the server has it whole', async () => {
  const win = build('win32-x64');
  const previous = [manifest('stable', { fingerprint: FINGERPRINT, builds: { 'win32-x64': win } }), null];
  const server = answer(200, win.size);
  assert.deepEqual(await publishedModules(previous, FINGERPRINT, 'win32-x64', { base: BASE, head: server.head, log: quiet }), win);
  assert.deepEqual(server.asked, [`${BASE}${win.file}`]);

  // Another lockfile, another platform, or no manifest at all: nothing to reuse, nothing asked.
  const none = answer(200, win.size);
  assert.equal(await publishedModules(previous, 'e'.repeat(64), 'win32-x64', { base: BASE, head: none.head, log: quiet }), null);
  assert.equal(await publishedModules(previous, FINGERPRINT, 'linux-x64', { base: BASE, head: none.head, log: quiet }), null);
  assert.equal(await publishedModules([null, null], FINGERPRINT, 'win32-x64', { base: BASE, head: none.head, log: quiet }), null);
  assert.deepEqual(none.asked, []);

  // Listed but missing or cut short on the server: built again, and said why.
  for (const [status, length] of [[404, 0], [200, win.size - 1], [200, undefined]]) {
    const logs = [];
    assert.equal(await publishedModules(previous, FINGERPRINT, 'win32-x64', { base: BASE, head: answer(status, length).head, log: (line) => logs.push(line) }), null);
    assert.match(logs.join('\n'), /Not reusing modules\//);
  }
  // A server that cannot be asked stops the release.
  await assert.rejects(publishedModules(previous, FINGERPRINT, 'win32-x64', { base: BASE, head: async () => { throw new Error('getaddrinfo ENOTFOUND'); }, log: quiet }),
    /Could not check that modules\/.* is on the server .*ENOTFOUND.*Nothing was uploaded/);
});

test('a release builds only the platforms no published manifest has, and names those by their content', async () => {
  const win = build('win32-x64');
  const previous = [manifest('stable', { fingerprint: FINGERPRINT, builds: { 'win32-x64': win } }),
    manifest('beta', { fingerprint: FINGERPRINT, builds: { 'win32-x64': win } })];
  const built = [];
  const made = { path: '/tmp/linux.zip', size: 99, sha256: 'b'.repeat(64) };
  const result = await modulesBuilds(previous, FINGERPRINT, ['win32-x64', 'linux-x64'], {
    base: BASE, head: answer(200, win.size).head, log: quiet, build: async (platform) => { built.push(platform); return made; },
  });
  assert.deepEqual(built, ['linux-x64'], 'the published win32-x64 archive is not built again');
  assert.deepEqual(result.builds, {
    'win32-x64': win,
    // A new archive also names its GitHub release asset: the release of its lockfile's fingerprint.
    'linux-x64': { file: `modules/${FINGERPRINT}-linux-x64-${'b'.repeat(16)}.zip`, size: 99, sha256: 'b'.repeat(64),
      asset: `deps-${FINGERPRINT.slice(0, 12)}-r4/modules-linux-x64-${'b'.repeat(16)}.zip` },
  });
  assert.deepEqual(result.local, { [`modules/${FINGERPRINT}-linux-x64-${'b'.repeat(16)}.zip`]: made.path }, 'only the new archive is copied and uploaded');
});

// The release workflow reads the channels from the release-state branch:
// an archive is reused there only when a GitHub release holds it (it has an
// asset and an address), and it is checked at that address.
test('with requireAsset, only an archive a GitHub release holds is reused, checked at its asset address', async () => {
  const win = build('win32-x64');
  const formatTwo = manifest('stable', { fingerprint: FINGERPRINT, builds: { 'win32-x64': win } });
  const asked = [];
  const head = async (url) => { asked.push(url); return answer(200, win.size).head(url); };
  assert.equal(await publishedModules([formatTwo], FINGERPRINT, 'win32-x64', { base: BASE, head, log: quiet, requireAsset: true }), null);
  assert.deepEqual(asked, [], 'a format-2 archive is not even checked');
  const asset = `deps-${FINGERPRINT.slice(0, 12)}-r4/modules-win32-x64-${'a'.repeat(16)}.zip`;
  const url = `https://github.com/cobysmckinney/orion/releases/download/${asset}`;
  const formatThree = manifest('stable', { fingerprint: FINGERPRINT, builds: { 'win32-x64': { ...win, asset, url } } });
  assert.deepEqual(await publishedModules([formatThree], FINGERPRINT, 'win32-x64', { base: BASE, head, log: quiet, requireAsset: true }), { ...win, asset });
  assert.deepEqual(asked, [url]);
});

// The published archive of this lockfile made the older way (with source
// maps, TypeScript files and the canvas package) is built again, not reused.
test('an archive in the dependencies release of an older recipe is not reused', async () => {
  const win = build('win32-x64');
  const asset = `deps-${FINGERPRINT.slice(0, 12)}/modules-win32-x64-${'a'.repeat(16)}.zip`;
  const older = manifest('stable', { fingerprint: FINGERPRINT, builds: { 'win32-x64': { ...win, asset, url: `https://github.com/cobysmckinney/orion/releases/download/${asset}` } } });
  const asked = [];
  const head = async (url) => { asked.push(url); return answer(200, win.size).head(url); };
  assert.equal(await publishedModules([older], FINGERPRINT, 'win32-x64', { base: BASE, head, log: quiet, requireAsset: true }), null);
  assert.deepEqual(asked, []);
});
