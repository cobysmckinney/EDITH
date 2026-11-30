import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { needsSignature, signArguments, signingEnvironment, signingSetup, signScripts, TIMESTAMP_URL } from '../scripts/code-signing.js';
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
  const env = signingEnvironment({ ...SETUP, dotnetRoot: 'D:\\s\\dotnet' }, { PATH: 'C:\\bin' }, () => false);
  assert.equal(env.DOTNET_ROOT, 'D:\\s\\dotnet');
  assert.equal(env.PATH, 'C:\\bin');
});

test('release signing mode: --sign requires, --no-sign skips, otherwise when available', () => {
  assert.equal(signingMode(['node', 'x']), 'auto');
  assert.equal(signingMode(['node', 'x', '--sign']), 'required');
  assert.equal(signingMode(['node', 'x', '--no-sign']), 'off');
  assert.throws(() => signingMode(['--sign', '--no-sign']), /not both/);
  const input = files();
  const missing = () => ({ missing: 'no tools' });
  const logs = [];
  assert.equal(signReleaseScripts(input, 'auto', { setup: missing, log: (line) => logs.push(line) }), input);
  assert.match(logs[0], /2 PowerShell scripts ship unsigned: no tools/);
  assert.throws(() => signReleaseScripts(input, 'required', { setup: missing, log: () => {} }), /--sign: cannot sign/);
  let called = false;
  assert.equal(signReleaseScripts(input, 'off', { setup: () => { called = true; return SETUP; }, log: () => {} }), input);
  assert.equal(called, false);
  const signed = signReleaseScripts(input, 'required', { setup: () => SETUP, log: () => {},
    sign: (list) => ({ files: list.map((file) => ({ ...file, signed: true })), signed: 2, reused: 0 }) });
  assert.ok(signed.every((file) => file.signed));
});
