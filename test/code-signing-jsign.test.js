// The release server's signer (scripts/code-signing-jsign.js): jsign through
// Azure Artifact Signing, checked with osslsigncode. Neither tool nor Azure is
// reachable here, so stand-ins play them; what is checked is what Wingman
// hands them and what it accepts back.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createPublicKey, verify } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accessToken, assertSameReading, clientAssertion, jsignArguments, jsignEnvironment, jsignSetup, readCertificateCredential, readSigningMetadata, SIGNING_SCOPE, TOKEN_VARIABLE, verifyArguments } from '../scripts/code-signing-jsign.js';
import { scriptSigningEnvironment, scriptSigningSetup, signScripts } from '../scripts/code-signing.js';
import { everyPowerShell, spawnPowerShellSync } from './powershells.js';

const root = new URL('../', import.meta.url);
const SETUP = { backend: 'jsign', directory: '/etc/wingman-release/signing', metadata: '/etc/wingman-release/signing/metadata.json',
  roots: '/etc/wingman-release/signing/roots.pem', jsign: ['/usr/local/bin/jsign'], osslsigncode: '/usr/bin/osslsigncode' };
const METADATA = JSON.stringify({ Endpoint: 'https://wus2.codesigning.azure.net/', CodeSigningAccountName: 'wingmansigning', CertificateProfileName: 'WingmanPublic' });
// What a signature block looks like: comment lines of base64 after a blank line.
const BLOCK = `\r\n# SIG # Begin signature block\r\n${Array.from({ length: 6 }, () => `# ${'MIIq'.padEnd(64, 'A')}\r\n`).join('')}# SIG # End signature block\r\n`;

function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(), 'wingman-jsign-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// Stands in for jsign (appends a block to the one script it is given) and
// osslsigncode (accepts a script that has one).
function fakeTools({ calls = [], verify = (path) => readFileSync(path, 'utf8').includes('# SIG # End signature block') } = {}) {
  return (command, args, options) => {
    calls.push({ command, args, env: options.env });
    if (command === SETUP.jsign[0]) { appendFileSync(args.at(-1), BLOCK); return { status: 0, stdout: 'Adding Authenticode signature' }; }
    if (command === SETUP.osslsigncode) return verify(args[2]) ? { status: 0, stdout: 'Succeeded' } : { status: 1, stdout: 'Signature verification: failed' };
    throw new Error(`unexpected ${command}`);
  };
}

// The setup with a metadata.json of its own.
function setupIn(t) {
  const metadata = join(temporary(t), "metadata.json");
  writeFileSync(metadata, METADATA);
  return { ...SETUP, metadata };
}

test('the jsign tools are found in the signing folder and on PATH, and missing ones are named', () => {
  const present = new Set(['/s', '/s/metadata.json', '/s/roots.pem', '/usr/bin/jsign', '/usr/bin/osslsigncode']);
  const setup = jsignSetup({ env: { EDITH_SIGNING_DIR: '/s', PATH: '/usr/bin' }, exists: (path) => present.has(path.replaceAll('\\', '/')) });
  assert.equal(setup.backend, 'jsign');
  assert.deepEqual(setup.jsign.map((part) => part.replaceAll('\\', '/')), ['/usr/bin/jsign']);
  // jsign.jar in the folder runs with java.
  const jar = new Set([...present, '/s/jsign.jar', '/usr/bin/java']);
  const fromJar = jsignSetup({ env: { EDITH_SIGNING_DIR: '/s', PATH: '/usr/bin' }, exists: (path) => jar.has(path.replaceAll('\\', '/')) });
  assert.deepEqual(fromJar.jsign.map((part) => part.replaceAll('\\', '/')), ['/usr/bin/java', '-jar', '/s/jsign.jar']);
  assert.match(jsignSetup({ env: { EDITH_SIGNING_DIR: '/none' }, exists: () => false }).missing, /no signing folder \(\/none/);
  const bare = jsignSetup({ env: { EDITH_SIGNING_DIR: '/s', PATH: '' }, exists: (path) => path === '/s' });
  assert.match(bare.missing, /metadata\.json in \/s, roots\.pem in \/s, jsign, osslsigncode not found/);
  assert.match(jsignSetup({ home: '/home/u', env: { PATH: '' }, exists: () => false }).missing, /\.edith-release.signing/);
});

test('scripts are signed with SignTool on Windows and jsign elsewhere, and jsign only as a service principal', () => {
  assert.match(scriptSigningSetup({ platform: 'win32', env: { EDITH_SIGNING_DIR: 'D:\\none' }, exists: () => false }).missing, /D:\\none/);
  const present = new Set(['/s', '/s/metadata.json', '/s/roots.pem', '/usr/bin/jsign', '/usr/bin/osslsigncode']);
  const options = { platform: 'linux', exists: (path) => present.has(path.replaceAll('\\', '/')) };
  const env = { EDITH_SIGNING_DIR: '/s', PATH: '/usr/bin' };
  assert.match(scriptSigningSetup({ ...options, env, identity: () => null }).missing, /no signing identity/);
  assert.equal(scriptSigningSetup({ ...options, env, identity: () => ({ variables: { AZURE_CLIENT_ID: 'c' } }) }).backend, 'jsign');
  assert.equal(scriptSigningSetup({ ...options, env: { ...env, AZURE_CLIENT_ID: 'c' }, identity: () => null }).backend, 'jsign');
});

test('the account and certificate profile come from the metadata.json SignTool uses', () => {
  assert.deepEqual(readSigningMetadata('m', () => `\uFEFF${METADATA}`), { host: 'wus2.codesigning.azure.net', alias: 'wingmansigning/WingmanPublic' });
  assert.equal(readSigningMetadata('m', () => JSON.stringify({ ...JSON.parse(METADATA), Endpoint: 'wus2.codesigning.azure.net' })).host, 'wus2.codesigning.azure.net');
  for (const bad of [{ Endpoint: 'https://x/../y' }, { CodeSigningAccountName: 'a b' }, { CertificateProfileName: '' }]) {
    assert.throws(() => readSigningMetadata('m', () => JSON.stringify({ ...JSON.parse(METADATA), ...bad })), /needs Endpoint/);
  }
  assert.throws(() => readSigningMetadata('m', () => '{'), /Could not read m/);
});

test('jsign signs with SHA-256 and an RFC 3161 timestamp, and reads the token from its environment', () => {
  const args = jsignArguments(SETUP, { host: 'wus2.codesigning.azure.net', alias: 'a/p' }, 'x.ps1');
  assert.deepEqual(args, ['--storetype', 'TRUSTEDSIGNING', '--keystore', 'wus2.codesigning.azure.net', '--storepass', `env:${TOKEN_VARIABLE}`,
    '--alias', 'a/p', '--alg', 'SHA-256', '--tsaurl', 'http://timestamp.acs.microsoft.com', '--tsmode', 'RFC3161', 'x.ps1']);
  assert.deepEqual(jsignArguments({ ...SETUP, jsign: ['/usr/bin/java', '-jar', '/s/jsign.jar'] }, { host: 'h.example', alias: 'a/p' }, 'x.ps1').slice(0, 3),
    ['-jar', '/s/jsign.jar', '--storetype']);
  assert.deepEqual(verifyArguments(SETUP, 'x.ps1'), ['verify', '-in', 'x.ps1', '-CAfile', SETUP.roots, '-TSA-CAfile', SETUP.roots]);
});

const files = () => [
  { path: 'scripts/install-edith.ps1', content: Buffer.from('Write-Output 1\r\n') },
  { path: 'src/main.js', content: Buffer.from('console.log(1)\n') },
  { path: 'src/script-check-worker.ps1', content: Buffer.from('Write-Output 2\r\n') },
];

test('with jsign, each script is signed once with the token in the environment, and checked with osslsigncode', (t) => {
  const calls = [];
  const env = { PATH: '/usr/bin', [TOKEN_VARIABLE]: 'token' };
  const original = files();
  const result = signScripts(original, setupIn(t), { cacheDirectory: temporary(t), run: fakeTools({ calls }), env });
  assert.equal(result.signed, 2);
  assert.equal(result.files[1], original[1]);
  assert.equal(result.files[0].content.toString(), `Write-Output 1\r\n${BLOCK}`);
  const signs = calls.filter((call) => call.command === SETUP.jsign[0]);
  assert.equal(signs.length, 2);
  assert.ok(calls.every((call) => call.env[TOKEN_VARIABLE] === 'token'));
  assert.ok(signs.every((call) => !call.args.includes('token')), 'the token is never on a command line');
  assert.equal(calls.filter((call) => call.command === SETUP.osslsigncode).length, 2);
});

test('a signature osslsigncode does not accept, or a jsign failure, stops the release', (t) => {
  const env = { [TOKEN_VARIABLE]: 'token' };
  assert.throws(() => signScripts(files(), setupIn(t), { cacheDirectory: temporary(t), run: fakeTools({ verify: () => false }), env }), /does not verify/);
  const refused = (command, args) => (command === SETUP.jsign[0] ? { status: 1, stderr: 'HTTP 403 Forbidden' } : { status: 0 });
  assert.throws(() => signScripts(files(), setupIn(t), { cacheDirectory: temporary(t), run: refused, env }), /jsign could not sign[\s\S]*403/);
});

test('a script that is not ASCII is signed only with a byte-order mark', () => {
  assert.doesNotThrow(() => assertSameReading('a.ps1', Buffer.from('Write-Output 1\r\n\t# ok\n')));
  assert.throws(() => assertSameReading('a.ps1', Buffer.from('Write-Output "caf\u00e9"\r\n')), /a\.ps1 has characters other than ASCII and no byte-order mark/);
  assert.doesNotThrow(() => assertSameReading('a.ps1', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('Write-Output "caf\u00e9"')])));
});

// A stand-in for Microsoft Entra ID's token endpoint.
function entra(answer = { access_token: 'the-token', token_type: 'Bearer' }, status = 200) {
  const requests = [];
  const fetcher = async (url, options) => {
    requests.push({ url, form: new URLSearchParams(options.body) });
    return { ok: status === 200, status, json: async () => answer };
  };
  return { requests, fetcher };
}

test('a service principal with a secret gets an Artifact Signing token', async () => {
  const { requests, fetcher } = entra();
  const token = await accessToken({ AZURE_TENANT_ID: 'tenant-1', AZURE_CLIENT_ID: 'client-1', AZURE_CLIENT_SECRET: 'secret-1' }, { fetcher });
  assert.equal(token, 'the-token');
  assert.equal(requests[0].url, 'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token');
  assert.deepEqual(Object.fromEntries(requests[0].form), { grant_type: 'client_credentials', client_id: 'client-1', scope: SIGNING_SCOPE, client_secret: 'secret-1' });
});

test('a refused or unreachable sign-in is reported without the secret', async () => {
  const variables = { AZURE_TENANT_ID: 't', AZURE_CLIENT_ID: 'c', AZURE_CLIENT_SECRET: 'secret-1' };
  const refused = entra({ error: 'invalid_client', error_description: 'AADSTS7000215: Invalid client secret provided.\r\nTrace ID: x' }, 401);
  await assert.rejects(accessToken(variables, { fetcher: refused.fetcher }), (error) => /AADSTS7000215: Invalid client secret provided\.$/.test(error.message) && !error.message.includes('secret-1'));
  await assert.rejects(accessToken(variables, { fetcher: async () => { throw new Error('getaddrinfo ENOTFOUND'); } }), /Could not reach Microsoft Entra ID[^\n]*ENOTFOUND/);
  await assert.rejects(accessToken({ AZURE_TENANT_ID: 't/../x', AZURE_CLIENT_ID: 'c', AZURE_CLIENT_SECRET: 's' }), /needs AZURE_TENANT_ID/);
  await assert.rejects(accessToken({ AZURE_TENANT_ID: 't', AZURE_CLIENT_ID: 'c' }), /CERTIFICATE_PATH or AZURE_CLIENT_SECRET/);
  await assert.rejects(jsignEnvironment(null), /No signing identity/);
});

test('jsign is given the token for the identity file, or for AZURE_ variables already set', async () => {
  const { requests, fetcher } = entra();
  const identity = { variables: { AZURE_TENANT_ID: 't', AZURE_CLIENT_ID: 'from-file', AZURE_CLIENT_SECRET: 's' } };
  const env = await scriptSigningEnvironment(SETUP, { env: { PATH: '/usr/bin' }, identity, fetcher });
  assert.equal(env[TOKEN_VARIABLE], 'the-token');
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.AZURE_CLIENT_SECRET, undefined, 'jsign does not get the credential itself');
  await scriptSigningEnvironment(SETUP, { env: { AZURE_TENANT_ID: 't', AZURE_CLIENT_ID: 'from-env', AZURE_CLIENT_SECRET: 's' }, identity, fetcher });
  assert.equal(requests[1].form.get('client_id'), 'from-env');
});

// A throwaway self-signed certificate made by openssl, where it is installed.
function makeCertificate(t) {
  const directory = temporary(t);
  const key = join(directory, 'key.pem'), cert = join(directory, 'cert.pem');
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=wingman-test'], { encoding: 'utf8' });
  if (made.error || made.status !== 0) return null;
  const both = join(directory, 'both.pem');
  writeFileSync(both, `${readFileSync(cert, 'utf8')}${readFileSync(key, 'utf8')}`);
  return { both, cert: readFileSync(cert, 'utf8'), key: readFileSync(key, 'utf8') };
}

test('a service principal with a certificate signs in with a client assertion Microsoft Entra ID can check', async (t) => {
  const made = makeCertificate(t);
  if (!made) { t.skip('openssl is not installed'); return; }
  const { requests, fetcher } = entra();
  await accessToken({ AZURE_TENANT_ID: 'tenant-1', AZURE_CLIENT_ID: 'client-1', AZURE_CLIENT_CERTIFICATE_PATH: made.both }, { fetcher, now: Date.parse('2027-01-01T00:00:00Z') });
  const form = requests[0].form;
  assert.equal(form.get('client_assertion_type'), 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
  assert.equal(form.get('client_secret'), null);
  const [header, claims, signature] = form.get('client_assertion').split('.');
  const decoded = (part) => JSON.parse(Buffer.from(part, 'base64url').toString());
  assert.equal(decoded(header).alg, 'RS256');
  assert.match(decoded(header).x5t, /^[A-Za-z0-9_-]{27}$/, 'the SHA-1 thumbprint');
  assert.deepEqual({ ...decoded(claims), jti: 'id' }, { aud: 'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token', iss: 'client-1', sub: 'client-1', jti: 'id',
    nbf: 1798761600, iat: 1798761600, exp: 1798762200 });
  assert.ok(verify('sha256', Buffer.from(`${header}.${claims}`), createPublicKey(made.cert), Buffer.from(signature, 'base64url')));
  // The certificate and its key may be in either order; a key that is not the certificate's is refused.
  assert.ok(readCertificateCredential(`${made.key}${made.cert}`).thumbprint);
  const other = makeCertificate(t);
  assert.throws(() => readCertificateCredential(`${made.cert}${other.key}`), /not the certificate's/);
  assert.throws(() => readCertificateCredential(made.cert), /certificate and its private key/);
  assert.equal(clientAssertion({ clientId: 'c', audience: 'a', thumbprint: 'x', id: 'i', now: 0, privateKey: readCertificateCredential(readFileSync(made.both, 'utf8')).privateKey }).split('.').length, 3);
});

// test/site.test.js checks the installers' code for syntax only one
// PowerShell has, with comments left out: a signature block is comments
// only, so a signed script is the same code. Where PowerShell is installed,
// each one this computer has parses the signed scripts without an error.
const SHIPPED = ['scripts/install-edith.ps1', 'site/public/install.ps1', 'src/script-check-worker.ps1'];
const code = (text) => text.replace(/<#[\s\S]*?#>/g, '').split(/\r?\n/).filter((line) => !/^\s*#/.test(line)).join('\n');

test('the shipped scripts signed are the same code, and parse in each PowerShell', (t) => {
  const directory = temporary(t);
  const original = SHIPPED.map((path) => ({ path, content: readFileSync(new URL(path, root)) }));
  const { files: signed } = signScripts(original, setupIn(t), { cacheDirectory: join(directory, 'cache'), run: fakeTools(), env: {} });
  for (const [index, file] of signed.entries()) {
    assert.equal(code(file.content.toString('utf8')).trimEnd(), code(original[index].content.toString('utf8')).trimEnd(), file.path);
  }
  if (process.platform !== 'win32') return;
  for (const host of everyPowerShell()) {
    for (const file of signed) {
      const path = join(directory, file.path.replaceAll('/', '_'));
      writeFileSync(path, file.content);
      const parse = spawnPowerShellSync(host, ['-NoProfile', '-NonInteractive', '-Command',
        `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${path.replaceAll("'", "''")}', [ref]$null, [ref]$e); $e.Count`], { encoding: 'utf8', timeout: 60_000 });
      assert.equal(parse.stdout.trim(), '0', `${file.path} in ${host.image}: ${parse.stderr}`);
    }
  }
});
