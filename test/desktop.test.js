import test from 'node:test';
import assert from 'node:assert/strict';
import { createDesktopUI, APPEND_FLUSH_MS, riskFindings } from '../src/desktop/ui.js';
import { diagnosticEvents } from '../src/diagnostics.js';
import { createTelemetry } from '../src/telemetry.js';
import { createResponseView } from '../src/ui-helpers.js';
import { createProgressReporter, defaultManifestPath, downloadElectronArchive, hashFileSync, readRuntimeManifest, removeStaleStaging, resolveElectronExecutable,
  machineRuntimeDirectory, describeLaunchFailure, checkDesktopRuntime, unpackElectronArchive } from '../src/desktop/launch.js';
import { desktopSettingsSnapshot, desktopSettingsChanges } from '../src/desktop/settings.js';
import { withSearchKeyOwner } from '../src/search-key.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { removeTree, temporaryFolder } from './helpers/fixture-home.js';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { powerShellPath, standardMachineFolders } from '../src/windows-system.js';

function harness() {
  const events = [];
  const ui = createDesktopUI(event => events.push(structuredClone(event)));
  return { ui, events };
}

test('desktop settings expose key presence only and reject invalid writes', () => {
  const snapshot = desktopSettingsSnapshot({ API_URL: 'https://provider.example/v1', API_KEY: 'private-key', MODEL: 'fixture' }, {}, true);
  assert.equal(snapshot.keyConfigured, true);
  assert.equal(snapshot.toolMode, 'bridge', 'the default matches the runtime default');
  assert.equal(JSON.stringify(snapshot).includes('private-key'), false);
  assert.deepEqual(desktopSettingsChanges({ confirmTools: true, recoveryEnabled: false }),
    { CONFIRM_TOOLS: '1', RECOVERY_ENABLED: '0' });
  // Endpoint, key and tool mode are provider fields; general settings refuse them.
  for (const key of ['apiUrl', 'apiKey', 'toolMode']) assert.throws(() => desktopSettingsChanges({ [key]: 'x' }), /Invalid settings request/);
  assert.throws(() => desktopSettingsChanges({ searchKey: 'a\nINJECTED=1' }), /single-line/);
  assert.throws(() => desktopSettingsChanges({ unexpected: true }), /Invalid settings request/);
  const extended = desktopSettingsSnapshot({ SEARCH_PROVIDER: 'brave', SEARCH_API_KEY: 'private-search', PRICE_INPUT_PER_MTOK: '2.5' }, {}, true);
  assert.equal(extended.searchProvider, 'brave');
  assert.equal(extended.searchKeyConfigured, true);
  assert.equal(extended.priceInput, '2.5');
  assert.equal(JSON.stringify(extended).includes('private-search'), false);
  assert.deepEqual(desktopSettingsChanges({ searchProvider: 'tavily', searchKey: 'k', contextTokens: '', priceOutput: '10', compaction: 'deterministic', schedulerEnabled: false }),
    { SEARCH_PROVIDER: 'tavily', SEARCH_API_KEY: 'k', CONTEXT_TOKENS: '', PRICE_OUTPUT_PER_MTOK: '10', COMPACTION: 'deterministic', SCHEDULER_ENABLED: '0' });
  assert.throws(() => desktopSettingsChanges({ searchProvider: 'google' }), /search provider/);
  assert.throws(() => desktopSettingsChanges({ contextTokens: '12' }), /CONTEXT_TOKENS/);
  assert.throws(() => desktopSettingsChanges({ searchUrl: 'file:///x' }), /http/);
});

test('the search key is configured only for the provider it was saved for (#640)', () => {
  const configured = saved => desktopSettingsSnapshot(saved, {}, true).searchKeyConfigured;
  const braveKey = { SEARCH_API_KEY: 'brave-key', SEARCH_KEY_PROVIDER: 'brave' };
  assert.equal(configured({ ...braveKey, SEARCH_PROVIDER: 'brave' }), true);
  assert.equal(configured({ ...braveKey, SEARCH_PROVIDER: 'tavily' }), false, 'Tavily shows the empty key field');
  assert.equal(configured({ SEARCH_PROVIDER: 'tavily', SEARCH_API_KEY: 'old-key' }), true, 'a key from before the record keeps working where it is');
  // A new key is recorded for the provider the same save leaves in use.
  assert.deepEqual(withSearchKeyOwner({ SEARCH_API_KEY: 'k' }, { SEARCH_PROVIDER: 'tavily' }), { SEARCH_API_KEY: 'k', SEARCH_KEY_PROVIDER: 'tavily' });
  assert.deepEqual(withSearchKeyOwner({ SEARCH_API_KEY: 'k', SEARCH_PROVIDER: 'brave' }, { SEARCH_PROVIDER: 'tavily', ...braveKey }),
    { SEARCH_API_KEY: 'k', SEARCH_PROVIDER: 'brave', SEARCH_KEY_PROVIDER: 'brave' });
  // Changing the provider gives an unrecorded key to the provider it was used with.
  const switched = withSearchKeyOwner({ SEARCH_PROVIDER: 'tavily' }, { SEARCH_PROVIDER: 'brave', SEARCH_API_KEY: 'old-key' });
  assert.deepEqual(switched, { SEARCH_PROVIDER: 'tavily', SEARCH_KEY_PROVIDER: 'brave' });
  assert.equal(configured({ SEARCH_API_KEY: 'old-key', ...switched }), false);
  // A recorded key keeps its record, and other changes add nothing.
  assert.deepEqual(withSearchKeyOwner({ SEARCH_PROVIDER: 'tavily' }, { SEARCH_PROVIDER: 'brave', ...braveKey }), { SEARCH_PROVIDER: 'tavily' });
  assert.deepEqual(withSearchKeyOwner({ SEARCH_PROVIDER: 'brave' }, {}), { SEARCH_PROVIDER: 'brave' });
  assert.deepEqual(withSearchKeyOwner({ MAX_TOOL_ROUNDS: '9' }, { SEARCH_PROVIDER: 'brave', SEARCH_API_KEY: 'old-key' }), { MAX_TOOL_ROUNDS: '9' });
});

test('desktop launcher uses a local Electron executable without importing the download entrypoint', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'edith-electron-path-'));
  try {
    const executable = join(directory, 'dist', 'electron.exe');
    mkdirSync(join(directory, 'dist'));
    writeFileSync(executable, 'fixture');
    assert.equal(await resolveElectronExecutable({ packageDirectory: directory, platform: 'win32', manifestPath: null, env: {} }), executable);
    assert.equal(await resolveElectronExecutable({ packageDirectory: directory, platform: 'win32',
      env: { EDITH_ELECTRON_PATH: executable } }), executable);
    rmSync(executable);
    await assert.rejects(resolveElectronExecutable({ packageDirectory: directory, platform: 'win32', manifestPath: null, env: {} }),
      /Orion did not attempt a download/);
  } finally { removeTree(directory); }
});

test('the committed Electron manifest names an HTTPS download with its size and SHA-256', () => {
  const manifest = readRuntimeManifest(defaultManifestPath);
  assert.equal(manifest.version, '44.4.5');
  // Its GitHub Release (owner decision E; .github/workflows/release-assets.yml).
  assert.equal(manifest.url, `https://github.com/cobysmckinney/EDITH/releases/download/runtime-electron-v${manifest.version}-signed-${manifest.sha256.slice(0, 12)}/${manifest.archive}`);
  assert.match(manifest.sha256, /^[a-f0-9]{64}$/);
  // Built from Electron's official archive (scripts/sign-electron.js).
  assert.equal(manifest.source.size, 158184819);
  assert.equal(manifest.source.sha256, '11c395820a5aaa8ebcc0686b476d0ac98a730274ebfbdc8cf5538a7c2815cb5d');
  assert.equal('parts' in manifest, false);
});

// A fake runtime "archive": unpacking copies its bytes into electron.exe.
function runtimeFixture(t) {
  const root = temporaryFolder('edith-electron-runtime-', t);
  const archiveBytes = Buffer.from('electron fixture');
  const manifest = { platform: 'win32', arch: 'x64', version: '44.4.5', archive: 'electron-v44.4.5-win32-x64.zip',
    url: 'https://releases.example.invalid/pub/edith/electron/electron-v44.4.5-win32-x64.zip',
    size: archiveBytes.length, sha256: createHash('sha256').update(archiveBytes).digest('hex') };
  const manifestPath = join(root, 'electron-runtime.json');
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const calls = { download: 0, unpack: 0 };
  const download = async (m, path) => { calls.download++; writeFileSync(path, archiveBytes); };
  const unpack = (archive, destination) => {
    calls.unpack++;
    mkdirSync(destination, { recursive: true });
    writeFileSync(join(destination, 'electron.exe'), readFileSync(archive));
    writeFileSync(join(destination, 'version'), 'v44.4.5');
  };
  // Program Files is a stand-in passed as one: never %ProgramFiles% (#945).
  const programFiles = join(root, 'Program Files');
  const env = { LOCALAPPDATA: join(root, 'local') };
  const options = { env, programFiles, platform: 'win32', arch: 'x64', manifestPath, archiveDirectory: join(root, 'vendor'), download, unpack };
  return { root, manifest, archiveBytes, calls, env, programFiles, options };
}

test('the runtime is downloaded once, unpacked, and its electron.exe hash recorded and checked', async t => {
  const { manifest, calls, options } = runtimeFixture(t);
  const first = await resolveElectronExecutable(options);
  assert.deepEqual(calls, { download: 1, unpack: 1 });
  const recorded = readFileSync(join(dirname(first), 'electron.exe.sha256'), 'utf8').trim();
  assert.equal(recorded, manifest.sha256, 'the fixture exe holds the archive bytes, so the hashes agree');
  assert.equal(await resolveElectronExecutable(options), first);
  assert.deepEqual(calls, { download: 1, unpack: 1 }, 'a verified runtime is reused');
  // The version file still matches, but electron.exe changed: unpack again.
  writeFileSync(first, 'tampered');
  assert.equal(await resolveElectronExecutable(options), first);
  assert.deepEqual(calls, { download: 2, unpack: 2 });
  assert.equal(readFileSync(first, 'utf8'), 'electron fixture');
  // A folder without a recorded hash is not trusted on its version alone.
  rmSync(join(dirname(first), 'electron.exe.sha256'));
  await resolveElectronExecutable(options);
  assert.deepEqual(calls, { download: 3, unpack: 3 });
});

test('electron.exe is hashed again only when its size or time changed', async t => {
  const { calls, options } = runtimeFixture(t);
  const executable = await resolveElectronExecutable(options);
  const stampPath = join(dirname(executable), 'electron.exe.verified');
  const stamp = readFileSync(stampPath, 'utf8');
  const { size, mtimeNs } = statSync(executable, { bigint: true });
  assert.equal(stamp.trim(), `${readFileSync(join(dirname(executable), 'electron.exe.sha256'), 'utf8').trim()} ${size} ${mtimeNs}`);
  // Without the stamp the file is hashed, found intact, and stamped again.
  rmSync(stampPath);
  assert.equal(await resolveElectronExecutable(options), executable);
  assert.deepEqual(calls, { download: 1, unpack: 1 });
  assert.equal(readFileSync(stampPath, 'utf8'), stamp);
  // Same size, different bytes, a new time: the stamp no longer applies and the hash catches it.
  writeFileSync(executable, 'electron fixturE');
  utimesSync(executable, new Date(), new Date(Date.now() + 5_000));
  assert.equal(await resolveElectronExecutable(options), executable);
  assert.deepEqual(calls, { download: 2, unpack: 2 });
  assert.equal(readFileSync(executable, 'utf8'), 'electron fixture');
});

test('a verified local archive in vendor/electron is used instead of downloading', async t => {
  const { root, archiveBytes, calls, env, options } = runtimeFixture(t);
  mkdirSync(join(root, 'vendor'));
  writeFileSync(join(root, 'vendor', 'electron-v44.4.5-win32-x64.zip'), archiveBytes);
  await resolveElectronExecutable(options);
  assert.deepEqual(calls, { download: 0, unpack: 1 });
  writeFileSync(join(root, 'vendor', 'electron-v44.4.5-win32-x64.zip'), 'not the archive');
  removeTree(join(env.LOCALAPPDATA, 'edith-electron'));
  await assert.rejects(resolveElectronExecutable(options), /does not match the size and SHA-256/);
  assert.equal(calls.download, 0);
});

test('a download that fails its size or SHA-256 check is deleted and nothing is unpacked', async t => {
  const { manifest, calls, env, options } = runtimeFixture(t);
  const wrong = Buffer.from('a different archive');
  const downloads = { retrieve: async (url, onChunk) => { assert.equal(url, manifest.url); onChunk(wrong); return wrong.length; } };
  const download = (m, path, opts) => downloadElectronArchive(m, path, { ...opts, downloads });
  await assert.rejects(resolveElectronExecutable({ ...options, download }), /did not match the size and SHA-256/);
  assert.equal(calls.unpack, 0);
  assert.deepEqual(readdirSync(join(env.LOCALAPPDATA, 'edith-electron')), [], 'the partial download and staging folder are removed');
});

test('the Electron download goes through the updater transport and reports progress', async t => {
  const { root, manifest, archiveBytes } = runtimeFixture(t);
  const seen = [];
  const downloads = { retrieve: async (url, onChunk, opts) => {
    assert.equal(opts.maxBytes, manifest.size);
    onChunk(archiveBytes.subarray(0, 4)); onChunk(archiveBytes.subarray(4)); return archiveBytes.length;
  } };
  const path = join(root, 'download.zip');
  await downloadElectronArchive(manifest, path, { downloads, onProgress: p => seen.push(p.received) });
  assert.deepEqual(readFileSync(path), archiveBytes);
  assert.deepEqual(seen, [4, archiveBytes.length]);
  // curl.exe writes the file itself; it is hashed afterwards.
  const viaCurl = join(root, 'curl.zip');
  await downloadElectronArchive(manifest, viaCurl, { downloads: { downloadFile: async (url, partial) => writeFileSync(partial, archiveBytes) } });
  assert.deepEqual(readFileSync(viaCurl), archiveBytes);
  await assert.rejects(downloadElectronArchive(manifest, join(root, 'bad.zip'),
    { downloads: { downloadFile: async (url, partial) => writeFileSync(partial, 'short') } }), /did not match/);
  assert.equal(existsSync(join(root, 'bad.zip.part')), false);
  assert.equal(existsSync(join(root, 'bad.zip')), false);
});

test('the progress reporter writes a few lines when output is not a terminal', () => {
  const lines = [];
  const reporter = createProgressReporter({ isTTY: false, write: text => lines.push(text) });
  for (let received = 0; received <= 100; received += 5) reporter.progress({ received: received * 1_000_000, total: 100_000_000 });
  assert.deepEqual(lines.map(line => line.match(/(\d+)%/)[1]), ['0', '25', '50', '75', '100']);
  // Setup follows the download through these lines, so it asks for every percent.
  const fine = [];
  const followed = createProgressReporter({ isTTY: false, write: text => fine.push(text) }, { everyPercent: true });
  for (let received = 0; received <= 100; received += 5) followed.progress({ received: received * 1_000_000, total: 100_000_000 });
  assert.equal(fine.length, 21);
  assert.ok(fine.every(line => /^Orion: downloading the desktop runtime \d+% \(\d+ of 100 MB\)\n$/.test(line)), 'one whole line each');
});

test('the runtime is unpacked with tar.exe, falling back to Expand-Archive', t => {
  const root = temporaryFolder('edith-electron-unpack-', t);
  const env = { SystemRoot: 'C:\\Windows' };
  const tar = win32.join('C:\\Windows', 'System32', 'tar.exe');
  // The resolver's PowerShell, by full path: PowerShell 7 from Program Files
  // when it is there, else Windows PowerShell 5.1 from System32.
  const pwsh = win32.join('C:\\Program Files', 'PowerShell', '7', 'pwsh.exe');
  const powershell = win32.join('C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  assert.equal(powerShellPath(env, () => true), pwsh);
  assert.equal(powerShellPath(env, () => false), powershell);
  const commands = [];
  const run = results => (command, args) => { commands.push(command); if (command === tar) assert.deepEqual(args.slice(0, 2), ['-xf', 'a.zip']); return results.shift(); };
  assert.equal(unpackElectronArchive('a.zip', join(root, 'one'), { env, exists: () => true, run: run([{ status: 0 }]) }), 'tar');
  assert.deepEqual(commands.splice(0), [tar]);
  assert.equal(unpackElectronArchive('a.zip', join(root, 'two'), { env, exists: () => true, run: run([{ status: 1, stderr: 'bad' }, { status: 0 }]) }), 'Expand-Archive');
  assert.deepEqual(commands.splice(0), [tar, pwsh]);
  assert.equal(unpackElectronArchive('a.zip', join(root, 'three'), { env, exists: () => false, run: run([{ status: 0 }]) }), 'Expand-Archive');
  assert.deepEqual(commands.splice(0), [powershell]);
  assert.throws(() => unpackElectronArchive('a.zip', join(root, 'four'), { env, exists: () => true,
    run: run([{ status: 1, stderr: 'tar says no' }, { status: 1, stderr: 'ps says no' }]) }), /tar\.exe: tar says no; Expand-Archive: ps says no/);
});

test('staging folders left by a killed launch are removed once they are stale', t => {
  const root = temporaryFolder('edith-electron-staging-', t);
  for (const name of ['.extract-old', 'win32-x64-v44.4.5-abc', 'other']) mkdirSync(join(root, name));
  writeFileSync(join(root, '.extract-old', 'electron-v44.4.5-win32-x64.zip'), 'partial');
  removeStaleStaging(root);
  assert.deepEqual(readdirSync(root).sort(), ['.extract-old', 'other', 'win32-x64-v44.4.5-abc'], 'a recent one may belong to a running launch');
  removeStaleStaging(root, Date.now() + 7 * 60 * 60 * 1000);
  assert.deepEqual(readdirSync(root).sort(), ['other', 'win32-x64-v44.4.5-abc']);
  removeStaleStaging(join(root, 'missing'));
});

test('hashFileSync gives the size and SHA-256 of a file larger than one read block', t => {
  const root = temporaryFolder('edith-electron-hash-', t);
  const bytes = Buffer.alloc((8 << 20) + 123, 7);
  writeFileSync(join(root, 'big'), bytes);
  assert.deepEqual(hashFileSync(join(root, 'big')), { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
});

test('the launcher prefers a runtime an administrator unpacked under Program Files', async t => {
  const { env, programFiles, options } = runtimeFixture(t);
  const perUser = await resolveElectronExecutable({ ...options, cacheDirectory: join(env.LOCALAPPDATA, 'edith-electron') });
  assert.equal(await resolveElectronExecutable(options), perUser, 'without a machine copy, the per-user runtime is used');
  const machine = await resolveElectronExecutable({ ...options, cacheDirectory: join(programFiles, 'Wingman', 'electron') });
  assert.equal(await resolveElectronExecutable(options), machine);
  assert.equal(machineRuntimeDirectory({ programFiles }), join(programFiles, 'Wingman', 'electron'));
  // %ProgramFiles% is not where it looks (#945).
  assert.notEqual(await resolveElectronExecutable({ ...options, programFiles: undefined, env: { ...env, ProgramFiles: programFiles, ProgramW6432: programFiles } }), machine);
  if (process.platform === 'win32') assert.equal(machineRuntimeDirectory(process.env), join(standardMachineFolders().programFiles, 'Wingman', 'electron'));
  // scripts/install-orion.ps1 unpacks it in the same folder.
  assert.match(readFileSync(new URL('../scripts/install-orion.ps1', import.meta.url), 'utf8'), /\$MachineRuntimeDirectory = Join-Path \$ProgramFilesFolder 'Wingman\\electron'/);
  assert.equal(await resolveElectronExecutable({ ...options, cacheDirectory: join(env.LOCALAPPDATA, 'edith-electron') }), perUser,
    'an explicit runtime folder is the only one used');
  // A machine copy whose electron.exe no longer matches its recorded hash is skipped.
  writeFileSync(machine, 'tampered');
  assert.equal(await resolveElectronExecutable(options), perUser);
});

test('a refused desktop runtime is explained with the reason Windows gave and what to do', () => {
  const unknown = Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
  const exe = 'C:\\Users\\someone\\AppData\\Local\\edith-electron\\electron.exe';
  const policy = describeLaunchFailure(exe, unknown, { platform: 'win32',
    probe: () => ({ started: false, code: 1260, message: 'This program is blocked by group policy.', signature: 'NotSigned' }) });
  assert.match(policy.message, /Runtime: .*electron\.exe/);
  assert.match(policy.message, /Windows says: This program is blocked by group policy\. \(error 1260\)/);
  assert.match(policy.message, /AppLocker/);
  assert.match(policy.message, /install-orion\.ps1 as an administrator/);
  assert.equal(policy.windowsCode, 1260);
  // Constrained Language Mode gives a message without a code.
  const constrained = describeLaunchFailure(exe, unknown, { platform: 'win32',
    probe: () => ({ started: false, code: null, message: 'This command cannot be run due to the error: Your organization used Device Guard (Windows Defender Application Control) to block this app.' }) });
  assert.match(constrained.message, /file hash/);
  assert.equal(constrained.windowsCode, 4551);
  const antivirus = describeLaunchFailure(exe, unknown, { platform: 'win32', probe: () => ({ started: false, code: 225, message: 'Operation did not complete successfully because the file contains a virus.' }) });
  assert.match(antivirus.message, /Antivirus/);
  let probed = 0;
  const probe = () => { probed++; return null; };
  // On Windows the terminal runs on this same runtime (#565), so it is not offered as the way out.
  assert.doesNotMatch(describeLaunchFailure(exe, Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' }), { platform: 'win32', probe }).message, /npm start/);
  assert.match(describeLaunchFailure(exe, Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' }), { platform: 'linux', probe }).message, /npm start/);
  describeLaunchFailure(exe, unknown, { platform: 'linux', probe });
  assert.equal(probed, 0, 'only Windows refusals are probed');
  const passed = describeLaunchFailure(exe, unknown, { platform: 'win32', probe: () => ({ started: true }) });
  assert.match(passed.message, /Try again/);
});

test('the install-time check reports a runtime that will not start', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'edith-electron-check-'));
  try {
    const executable = join(directory, 'dist', 'electron.exe');
    mkdirSync(join(directory, 'dist'));
    writeFileSync(executable, 'fixture');
    const options = { packageDirectory: directory, platform: 'win32', manifestPath: null, env: {} };
    const started = await checkDesktopRuntime(options, { run: () => ({ status: 0, stdout: 'v44.4.5\n' }) });
    assert.deepEqual(started, { executable, version: 'v44.4.5' });
    const refused = Object.assign(new Error('spawnSync UNKNOWN'), { code: 'UNKNOWN' });
    await assert.rejects(checkDesktopRuntime(options, { run: () => ({ error: refused }), describe: (path, error) => new Error(`described ${error.code} ${path}`) }),
      /described UNKNOWN .*electron\.exe/);
    await assert.rejects(checkDesktopRuntime(options, { run: () => ({ status: 3 }) }), /exited with code 3/);
  } finally { removeTree(directory); }
});

test('desktop streams the agent response without exposing bridge tool requests', () => {
  const { ui, events } = harness();
  const hidden = createResponseView(ui);
  hidden.write('edith:'); hidden.write('{"tool":"computer"}'); hidden.finish('', true);
  assert.equal(events.length, 0);
  const reply = createResponseView(ui);
  reply.write('Hello '); reply.write('there'); reply.finish('Hello there', false);
  ui.flush();
  // Tokens are batched into one IPC message per entry and flush.
  assert.deepEqual(events.map(e => e.type), ['message', 'append']);
  assert.equal(events[1].text, 'Hello there');
  assert.equal(events[0].entry.role, 'ORION');
});

test('bridge replies stream a leading note and hide the requests, fenced or not', () => {
  const shown = (chunks, hasTools) => {
    let text = '';
    const view = createResponseView({ message: () => ({}), append: (_, part) => { text += part; } });
    for (const chunk of chunks) view.write(chunk);
    view.finish(chunks.join(''), hasTools);
    return text;
  };
  assert.equal(shown(['Let me ', 'check.\n', '\n```\nedi', 'th: read_file({"filename":"a"})\n```'], true), 'Let me check.\n');
  assert.equal(shown(['Checking.\nEDITH: list_files({})'], true), 'Checking.\n');
  assert.equal(shown(['Here:\n', '```js\n', 'let x = 1;\n', '```'], false), 'Here:\n```js\nlet x = 1;\n```');
  assert.equal(shown(['Here:\n```js\nx\n```\n'], false), 'Here:\n```js\nx\n```\n');
  assert.equal(shown(['tool: hammer\nok'], false), 'tool: hammer\nok');
});

test('setup masks previous secrets and rejects stale modal answers', async () => {
  const { ui, events } = harness();
  const first = ui.ask('Key', true, { initial: 'private-key' });
  const prompt = events.at(-1);
  assert.equal(prompt.secret, true);
  assert.equal(prompt.initial, '');
  assert.equal(ui.answer(prompt.id + 1, 'wrong'), false);
  assert.equal(ui.answer(prompt.id, 'new-key'), true);
  assert.equal(await first, 'new-key');
  assert.equal(ui.answer(prompt.id, 'replay'), false);
});

test('stopping a previous task in the same tick cannot dismiss a new prompt', async () => {
  const { ui, events } = harness();
  const first = new AbortController(), second = new AbortController();
  const question = ui.askUser({ question: 'First?', signal: first.signal });
  const approval = ui.confirmTool({ name: 'read_file' }, { signal: second.signal });
  first.abort();
  assert.equal(ui.answer(events.at(-1).id, 'approve'), true);
  const next = ui.requestCredential({ host: 'test' });
  second.abort();
  assert.equal(ui.prompting, true);
  assert.equal(ui.answerCredential(events.at(-1).id, null), true);
  assert.deepEqual(await Promise.all([question, approval, next]), [null, true, null]);
});

test('cancel and window close deny pending approvals', async () => {
  const { ui, events } = harness();
  const controller = new AbortController();
  const approval = ui.confirmTool({ name: 'computer', args: { action: 'click', text: 'Submit' } }, { signal: controller.signal });
  assert.match(events.at(-1).label, /Submit/);
  controller.abort();
  assert.equal(await approval, false);
  const second = ui.confirmTool({ name: 'delete_path', args: { path: 'file' } });
  ui.close(); assert.equal(await second, false);
  assert.equal(await ui.confirmTool({ name: 'test' }), false);
});

test('settings and guidance changes return to the existing agent interface', async () => {
  const { ui, events } = harness();
  const picker = ui.pickSetting([{ key: 'model', label: 'Model' }]);
  ui.answer(events.at(-1).id, 'model'); assert.equal(await picker, 'model');
  let saved;
  const edit = ui.editGuidance('Old', draft => { saved = draft; return draft; });
  ui.answer(events.at(-1).id, 'New'); assert.equal(await edit, 'New'); assert.equal(saved, 'New');
});

test('tool warnings stay in activity but failures remain visible and metadata is recorded', () => {
  const { ui, events } = harness();
  ui.toolFinished({ name: 'computer', args: { operation: 'get_window_state' } }, { warnings: ['private screen warning'], source: 'powershell' });
  assert.equal(events.at(-1).type, 'activity');
  ui.toolFinished({ name: 'computer', args: { operation: 'click' } }, { error: 'Unable to click' });
  const failure = events.findLast((event) => event.type === 'step-finish');
  assert.equal(failure.ok, false);
  assert.equal(failure.summary, 'Unable to click');
  assert.doesNotMatch(JSON.stringify(diagnosticEvents()), /private screen warning/);
});

test('each tool call is a step whose start and finish share an id, even when calls overlap', () => {
  const { ui, events } = harness();
  const read = { name: 'read_file', args: { filename: 'notes.md' } };
  const list = { name: 'list_files', args: { path: '.' } };
  ui.beginRun();
  ui.toolStarted(read); ui.toolStarted(list);
  ui.toolFinished(list, { files: [{ filename: 'a' }, { filename: 'b' }] });
  ui.toolFinished(read, { content: 'line one\n', total_lines: 1 });
  const starts = events.filter((event) => event.type === 'step-start');
  const finishes = events.filter((event) => event.type === 'step-finish');
  assert.equal(events[0].type, 'run-start');
  assert.deepEqual(starts.map((event) => event.label), ['Reading · notes.md', 'Listing files · .']);
  assert.deepEqual(finishes.map((event) => event.id), [starts[1].id, starts[0].id]);
  assert.deepEqual(finishes.map((event) => [event.ok, event.summary]), [[true, '2 entries'], [true, '1 line']]);
  assert.equal(finishes[1].detail, 'line one\n');
  assert(finishes.every((event) => Number.isInteger(event.duration_ms) && event.duration_ms >= 0));
  assert(!events.some((event) => event.type === 'message'), 'successful steps add no conversation messages');
});

test('step details are plain text and bounded', () => {
  const { ui, events } = harness();
  ui.toolFinished({ name: 'run_shell', args: { command: 'cat big' } }, { exit_code: 0, stdout: 'x'.repeat(10_000), stderr: '' });
  const { detail, summary } = events.at(-1);
  assert(detail.length < 4_100);
  assert.match(detail, /more characters\)$/);
  assert.equal(summary, 'x'.repeat(200));
});

test('a plain nonzero-exit shell failure shows its stderr, not a generic message, and different failures fingerprint differently', () => {
  const { ui, events } = harness();
  const telemetry = createTelemetry();
  const finish = (stderr) => {
    const tool = { name: 'run_shell', args: {} };
    const result = { exit_code: 1, stderr, duration_ms: 10 };
    telemetry.toolFinished(tool, result, 10);
    ui.toolFinished(tool, result);
  };
  finish('npm ERR! missing script: build');
  assert.equal(events.at(-1).summary, 'exit 1 · npm ERR! missing script: build');
  const firstFingerprint = diagnosticEvents().at(-1).error_fingerprint;
  assert.ok(firstFingerprint);

  finish('npm ERR! missing script: build');
  assert.equal(diagnosticEvents().at(-1).error_fingerprint, firstFingerprint,
    'the same stderr text must reproduce the same fingerprint');

  finish('git: not a git repository');
  assert.notEqual(diagnosticEvents().at(-1).error_fingerprint, firstFingerprint,
    'a different failure must not collapse into the same fingerprint as an unrelated one just because the exit code matches');
});

test('tool diagnostics record the browser operation name', () => {
  const telemetry = createTelemetry();
  const click = { name: 'browser', args: { operation: 'click', ref: 'e1' } };
  telemetry.toolStarted(click);
  assert.equal(diagnosticEvents().at(-1).action, 'click');
  telemetry.toolFinished(click, { ok: true }, 5);
  assert.equal(diagnosticEvents().at(-1).action, 'click');
  assert.equal(telemetry.snapshot().tool_timeline.at(-1).action, 'click');
});

// #407: the operation is recorded before the tool validates it, so free text never reaches the log.
test('tool diagnostics record only a known operation of that tool; any other text is "other"', () => {
  const telemetry = createTelemetry();
  const secret = 'https://bank.example/acct/123456';
  for (const tool of [
    { name: 'browser', args: { operation: secret } },
    { name: 'browser', args: { operation: '/home/user/private/report.pdf' } },
    { name: 'my_custom_tool', args: { operation: secret } },
    { name: 'browser', args: { operation: 'list_windows' } },
  ]) {
    telemetry.toolStarted(tool);
    assert.equal(diagnosticEvents().at(-1).action, 'other');
    telemetry.toolFinished(tool, { ok: true }, 5);
    assert.equal(diagnosticEvents().at(-1).action, 'other');
  }
  assert.ok(!JSON.stringify(diagnosticEvents()).includes('bank.example'));
  assert.ok(!JSON.stringify(telemetry.snapshot()).includes('bank.example'));
  telemetry.toolStarted({ name: 'browser', args: { operation: 'navigate' } });
  assert.equal(diagnosticEvents().at(-1).action, 'navigate');
  telemetry.toolStarted({ name: 'read_file', args: { path: 'x' } });
  assert.equal(diagnosticEvents().at(-1).action, undefined);
});

test("desktop settings reject model IDs that a slash command would reject", () => {
  assert.throws(() => desktopSettingsChanges({ model: "two words" }), /MODEL/);
  assert.throws(() => desktopSettingsChanges({ model: "bad\tmodel" }), /MODEL/);
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function desktopHarness() {
  const events = [];
  const ui = createDesktopUI((event) => events.push(structuredClone(event)));
  return { ui, events };
}

test("streamed tokens are batched per entry and flushed before any other event", async () => {
  const { ui, events } = desktopHarness();
  const entry = ui.message("EDITH", "");
  for (const token of ["a", "b", "c"]) ui.append(entry, token);
  assert.deepEqual(events.map((event) => event.type), ["message"], "nothing is sent per token");
  ui.activity("next");
  assert.deepEqual(events.map((event) => event.type), ["message", "append", "activity"]);
  assert.equal(events[1].text, "abc");
  ui.append(entry, "d");
  await delay(APPEND_FLUSH_MS * 4);
  assert.deepEqual(events.at(-1), { type: "append", id: entry.id, text: "d" }, "a timer flushes the rest");
  ui.append(entry, "e");
  ui.close();
  assert.equal(events.at(-1).text, "e", "closing flushes pending text");
  assert.equal(entry.text, "abcde");
});

test("the desktop UI forwards the risk findings, tool and description with a confirm prompt", async () => {
  const events = [];
  const ui = createDesktopUI((event) => events.push(structuredClone(event)));
  const risk = { findings: [{ category: "destructive", label: "Deletes files recursively", reason: "whole trees", extra: { nested: true } }] };
  const tool = { name: "run_shell", args: { command: "rm -rf ./build" }, risk };
  const approval = ui.confirmTool(tool, { allowAlways: true, risk });
  const prompt = events.at(-1);
  assert.equal(prompt.kind, "confirm");
  assert.equal(prompt.tool, "run_shell");
  assert.equal(prompt.description, "Running command");
  assert.deepEqual(prompt.risk, { findings: [{ category: "destructive", label: "Deletes files recursively", reason: "whole trees" }] });
  assert.match(prompt.label, /Risky command: Deletes files recursively/, "the label still leads with the warning");
  assert.equal(prompt.allowAlways, true);
  ui.answer(prompt.id, null);
  assert.equal(await approval, false);
  const safe = ui.confirmTool({ name: "read_file", args: { filename: "a.md" } });
  assert.equal(events.at(-1).risk, undefined);
  ui.close();
  assert.equal(await safe, false);
  assert.deepEqual(riskFindings({ findings: "nope" }), []);
  assert.equal(riskFindings({ findings: Array.from({ length: 50 }, () => ({ label: "x" })) }).length, 20);
});
