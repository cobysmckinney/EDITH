import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { needsSignature, signArguments, signingEnvironment, signingIdentity, signingIdentityWarning, signingSetup, signScripts, TIMESTAMP_URL } from '../scripts/code-signing.js';
import { signingMode, signReleaseScripts } from '../scripts/release-ftp.js';

const SETUP = { signtool: 'C:\\tools\\signtool.exe', dlib: 'C:\\tools\\dlib.dll', metadata: 'C:\\tools\\metadata.json', dotnetRoot: null };
const BLOCK = '\r\n# SIG # Begin signature block\r\n# fixture\r\n# SIG # End signature block\r\n';

function cache(t) {
  const directory = mkdtempSync(join(tmpdir(), 'edith-sign-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// Stands in for signtool.exe: "sign" appends a signature block to each file,
// "verify" accepts files that have one.
function fakeSigntool({ signs = [], verify = () => true, sign = (path) => appendFileSync(path, BLOCK) } = {}) {
  return (command, args) => {
    assert.equal(command, SETUP.signtool);
    if (args[0] === 'sign') {
      const paths = args.slice(signArguments(SETUP, []).length);
      signs.push(paths);
      for (const path of paths) sign(path);
      return { status: 0, stdout: 'Successfully signed' };
    }
    if (args[0] === 'verify') return verify(args.at(-1)) ? { status: 0 } : { status: 1, stderr: 'not signed' };
    throw new Error(`unexpected ${args[0]}`);
  };
}

const files = () => [
  { path: 'scripts/install-edith.ps1', content: Buffer.from('Write-Output 1\r\n') },
  { path: 'src/main.js', content: Buffer.from('console.log(1)\n') },
  { path: 'site/public/install.PS1', content: Buffer.from('Write-Output 2\r\n') },
];

test('only PowerShell scripts are signed', () => {
  assert.deepEqual(['a.ps1', 'b.PSM1', 'c.psd1', 'd.js', 'e.cmd', 'ps1'].map(needsSignature), [true, true, true, false, false, false]);
});

test('SignTool timestamps with SHA-256 through the Artifact Signing dlib', () => {
  assert.deepEqual(signArguments(SETUP, ['x.ps1']), ['sign', '/fd', 'SHA256', '/tr', TIMESTAMP_URL, '/td', 'SHA256',
    '/dlib', SETUP.dlib, '/dmdf', SETUP.metadata, 'x.ps1']);
});

test('scripts are signed in one SignTool run and other files are left alone', (t) => {
  const signs = [];
  const input = files();
  const result = signScripts(input, SETUP, { cacheDirectory: cache(t), run: fakeSigntool({ signs }), env: {} });
  assert.equal(signs.length, 1);
  assert.equal(signs[0].length, 2);
  assert.equal(result.signed, 2);
  assert.equal(result.reused, 0);
  assert.equal(result.files[1], input[1]);
  assert.equal(result.files[0].content.toString(), `Write-Output 1\r\n${BLOCK}`);
  assert.equal(result.files[2].content.toString(), `Write-Output 2\r\n${BLOCK}`);
});

test('a script signed before is reused from the cache with the same bytes', (t) => {
  const directory = cache(t);
  const first = signScripts(files(), SETUP, { cacheDirectory: directory, run: fakeSigntool(), env: {} });
  const signs = [];
  const second = signScripts(files(), SETUP, { cacheDirectory: directory, run: fakeSigntool({ signs }), env: {} });
  assert.equal(signs.length, 0);
  assert.equal(second.reused, 2);
  assert.deepEqual(second.files.map((file) => file.content), first.files.map((file) => file.content));
});

test('a cached copy that no longer verifies is signed again', (t) => {
  const directory = cache(t);
  signScripts(files(), SETUP, { cacheDirectory: directory, run: fakeSigntool(), env: {} });
  const signs = [];
  let verifies = 0;
  const run = fakeSigntool({ signs, verify: () => (verifies += 1) > 2 });
  const result = signScripts(files(), SETUP, { cacheDirectory: directory, run, env: {} });
  assert.equal(signs.length, 1);
  assert.equal(result.reused, 0);
  assert.equal(readdirSync(directory).length, 2);
});

test('signing that changes more than the end of a script is refused', (t) => {
  const run = fakeSigntool({ sign: (path) => writeFileSync(path, `# changed\r\n${BLOCK}`) });
  assert.throws(() => signScripts(files(), SETUP, { cacheDirectory: cache(t), run, env: {} }), /beyond appending a signature/);
});

test('a signature SignTool does not verify stops the release', (t) => {
  const run = fakeSigntool({ verify: () => false });
  assert.throws(() => signScripts(files(), SETUP, { cacheDirectory: cache(t), run, env: {} }), /does not verify/);
});

test('a failed SignTool run stops the release', (t) => {
  const run = () => ({ status: 1, stdout: 'SignTool Error: 403' });
  assert.throws(() => signScripts(files(), SETUP, { cacheDirectory: cache(t), run, env: {} }), /could not sign[\s\S]*403/);
});

test('the signing tools are found in EDITH_SIGNING_DIR, newest SignTool first', () => {
  const directory = 'D:\\signing';
  const present = new Set([directory, join(directory, 'metadata.json'), join(directory, 'client', 'bin', 'x64', 'Azure.CodeSigning.Dlib.dll'),
    join(directory, 'sdk-buildtools', 'bin', '10.0.9999.0', 'x64', 'signtool.exe'),
    join(directory, 'sdk-buildtools', 'bin', '10.0.28000.0', 'x64', 'signtool.exe'), join(directory, 'dotnet', 'dotnet.exe')]);
  const setup = signingSetup({ env: { EDITH_SIGNING_DIR: directory }, platform: 'win32', exists: (path) => present.has(path),
    list: () => ['10.0.9999.0', '10.0.28000.0', 'readme'] });
  assert.equal(setup.signtool, join(directory, 'sdk-buildtools', 'bin', '10.0.28000.0', 'x64', 'signtool.exe'));
  assert.equal(setup.dotnetRoot, join(directory, 'dotnet'));
  assert.equal(setup.missing, undefined);
});

test('missing signing tools are named', () => {
  assert.match(signingSetup({ platform: 'linux' }).missing, /only on Windows/);
  assert.match(signingSetup({ env: { LOCALAPPDATA: 'C:\\L' }, platform: 'win32', exists: () => false }).missing, /ArtifactSigning/);
  const partial = signingSetup({ env: { EDITH_SIGNING_DIR: 'D:\\s' }, platform: 'win32', exists: (path) => path === 'D:\\s', list: () => [] });
  assert.match(partial.missing, /metadata\.json, the Artifact Signing dlib, signtool\.exe/);
});

test('SignTool gets the bundled .NET runtime', () => {
  const env = signingEnvironment({ ...SETUP, dotnetRoot: 'D:\\s\\dotnet' }, { PATH: 'C:\\bin' }, () => false, null);
  assert.equal(env.DOTNET_ROOT, 'D:\\s\\dotnet');
  assert.equal(env.PATH, 'C:\\bin');
  assert.equal(env.AZURE_CLIENT_ID, undefined);
});

const IDENTITY_FILE = { AZURE_TENANT_ID: 'tenant', AZURE_CLIENT_ID: 'client', AZURE_CLIENT_CERTIFICATE_PATH: 'C:\\k\\cert.pem', expires: '2028-12-01T00:00:00Z', other: 'ignored', PATH: 'ignored' };
const readIdentity = (content) => signingIdentity({ home: 'C:\\Users\\u', read: () => content });

test('the signing identity is the AZURE_ variables of the file beside the release key', () => {
  const identity = readIdentity(`\uFEFF${JSON.stringify(IDENTITY_FILE)}`);
  assert.deepEqual(identity.variables, { AZURE_TENANT_ID: 'tenant', AZURE_CLIENT_ID: 'client', AZURE_CLIENT_CERTIFICATE_PATH: 'C:\\k\\cert.pem' });
  assert.equal(identity.expires, '2028-12-01T00:00:00Z');
  assert.match(identity.path, /\.edith-release.azure-signing\.json$/);
  // No file, or one whose client id is not filled in yet: sign in as before.
  assert.equal(signingIdentity({ home: 'C:\\Users\\u', read: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } }), null);
  assert.equal(readIdentity(JSON.stringify({ ...IDENTITY_FILE, AZURE_CLIENT_ID: '' })), null);
  // A file that cannot be read is an error, not a silent fall back to az login.
  assert.throws(() => readIdentity('{'), /Could not read the signing identity/);
});

test('SignTool signs as the identity unless the environment names one', () => {
  const identity = readIdentity(JSON.stringify(IDENTITY_FILE));
  const env = signingEnvironment(SETUP, { PATH: 'C:\\bin' }, () => false, identity);
  assert.equal(env.AZURE_CLIENT_ID, 'client');
  assert.equal(env.AZURE_CLIENT_CERTIFICATE_PATH, 'C:\\k\\cert.pem');
  assert.equal(env.PATH, 'C:\\bin');
  const own = signingEnvironment(SETUP, { PATH: 'C:\\bin', AZURE_CLIENT_ID: 'mine' }, () => false, identity);
  assert.equal(own.AZURE_CLIENT_ID, 'mine');
  assert.equal(own.AZURE_CLIENT_CERTIFICATE_PATH, undefined);
});

test('an identity whose credential ends within 30 days is announced', () => {
  const identity = readIdentity(JSON.stringify(IDENTITY_FILE));
  assert.equal(signingIdentityWarning(identity, Date.parse('2028-10-01T00:00:00Z')), '');
  assert.match(signingIdentityWarning(identity, Date.parse('2028-11-21T00:00:00Z')), /ends in 10 days \(2028-12-01T00:00:00Z\).*azure-signing\.json/);
  assert.match(signingIdentityWarning(identity, Date.parse('2028-12-02T00:00:00Z')), /ended on 2028-12-01/);
  assert.equal(signingIdentityWarning(null), '');
  assert.equal(signingIdentityWarning({ ...identity, expires: null }), '');
});

test('release signing mode: --sign requires, --no-sign skips, otherwise when available', async () => {
  assert.equal(signingMode(['node', 'x']), 'auto');
  assert.equal(signingMode(['node', 'x', '--sign']), 'required');
  assert.equal(signingMode(['node', 'x', '--no-sign']), 'off');
  assert.throws(() => signingMode(['--sign', '--no-sign']), /not both/);
  const input = files();
  const missing = () => ({ missing: 'no tools' });
  const logs = [];
  assert.equal(await signReleaseScripts(input, 'auto', { setup: missing, log: (line) => logs.push(line) }), input);
  assert.match(logs[0], /2 PowerShell scripts ship unsigned: no tools/);
  await assert.rejects(signReleaseScripts(input, 'required', { setup: missing, log: () => {} }), /--sign: cannot sign/);
  let called = false;
  assert.equal(await signReleaseScripts(input, 'off', { setup: () => { called = true; return SETUP; }, log: () => {} }), input);
  assert.equal(called, false);
  const said = [];
  const signed = await signReleaseScripts(input, 'required', { setup: () => SETUP, log: (line) => said.push(line),
    environment: async () => ({ PREPARED: '1' }),
    identity: () => ({ path: 'C:\\k\\azure-signing.json', variables: {}, expires: '2020-01-01T00:00:00Z' }),
    sign: (list, tools, options) => ({ files: list.map((file) => ({ ...file, signed: options.env.PREPARED })), signed: 2, reused: 0 }) });
  assert.ok(signed.every((file) => file.signed === '1'), 'signing runs in the environment prepared for the tools');
  assert.match(said[0], /signing identity's credential ended on 2020-01-01/);
  assert.match(said[1], /Signed 2 PowerShell scripts/);
});
