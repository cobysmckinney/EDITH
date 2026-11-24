import test from 'node:test';
import assert from 'node:assert/strict';
import { createDesktopUI } from '../src/desktop/ui.js';
import { diagnosticEvents } from '../src/diagnostics.js';
import { createTelemetry } from '../src/telemetry.js';
import { createResponseView } from '../src/ui-helpers.js';
import tool from '../src/computer.js';
import { assembleBundledElectronArchive, resolveElectronExecutable, machineRuntimeDirectory, describeLaunchFailure, checkDesktopRuntime } from '../src/desktop/launch.js';
import { desktopSettingsSnapshot, desktopSettingsChanges } from '../src/desktop/settings.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

test('desktop launcher uses a local Electron executable without importing the download entrypoint', () => {
  const directory = mkdtempSync(join(tmpdir(), 'edith-electron-path-'));
  try {
    const executable = join(directory, 'dist', 'electron.exe');
    mkdirSync(join(directory, 'dist'));
    writeFileSync(executable, 'fixture');
    assert.equal(resolveElectronExecutable({ packageDirectory: directory, platform: 'win32', bundleDirectory: null, env: {} }), executable);
    assert.equal(resolveElectronExecutable({ packageDirectory: directory, platform: 'win32',
      env: { EDITH_ELECTRON_PATH: executable } }), executable);
    rmSync(executable);
    assert.throws(() => resolveElectronExecutable({ packageDirectory: directory, platform: 'win32', bundleDirectory: null, env: {} }),
      /EDITH did not attempt a download/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('bundled Electron parts must reconstruct to the recorded SHA-256', () => {
  const directory = mkdtempSync(join(tmpdir(), 'edith-electron-bundle-'));
  try {
    const expected = Buffer.from('approved archive bytes');
    writeFileSync(join(directory, 'part-00'), expected.subarray(0, 8));
    writeFileSync(join(directory, 'part-01'), expected.subarray(8));
    const manifest = { parts: ['part-00', 'part-01'], size: expected.length,
      sha256: createHash('sha256').update(expected).digest('hex') };
    const archive = join(directory, 'archive.zip');
    assembleBundledElectronArchive(manifest, directory, archive);
    writeFileSync(join(directory, 'part-01'), 'changed');
    assert.throws(() => assembleBundledElectronArchive(manifest, directory, join(directory, 'bad.zip')),
      /SHA-256 check/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('the launcher prefers a runtime an administrator unpacked under Program Files', () => {
  const root = mkdtempSync(join(tmpdir(), 'edith-electron-machine-'));
  try {
    const sha256 = 'a'.repeat(64);
    const bundle = join(root, 'bundle');
    mkdirSync(bundle);
    writeFileSync(join(bundle, 'manifest.json'), JSON.stringify({ platform: 'win32', arch: 'x64', version: '44.4.5',
      archive: 'electron-v44.4.5-win32-x64.zip', sha256, size: 1, parts: ['part-00'] }));
    const prepare = directory => {
      const folder = join(directory, `win32-x64-v44.4.5-${sha256.slice(0, 12)}`);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'electron.exe'), 'fixture');
      writeFileSync(join(folder, 'version'), 'v44.4.5');
      return join(folder, 'electron.exe');
    };
    const env = { ProgramFiles: join(root, 'Program Files'), LOCALAPPDATA: join(root, 'local') };
    const options = { env, platform: 'win32', arch: 'x64', bundleDirectory: bundle };
    const perUser = prepare(join(env.LOCALAPPDATA, 'edith-electron'));
    assert.equal(resolveElectronExecutable(options), perUser, 'without a machine copy, the per-user runtime is used');
    const machine = prepare(join(env.ProgramFiles, 'EDITH', 'electron'));
    assert.equal(resolveElectronExecutable(options), machine);
    assert.equal(machineRuntimeDirectory(env), join(env.ProgramFiles, 'EDITH', 'electron'));
    assert.equal(resolveElectronExecutable({ ...options, cacheDirectory: join(env.LOCALAPPDATA, 'edith-electron') }), perUser,
      'an explicit runtime folder is the only one used');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a refused desktop runtime is explained with the reason Windows gave and what to do', () => {
  const unknown = Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
  const exe = 'C:\\Users\\someone\\AppData\\Local\\edith-electron\\electron.exe';
  const policy = describeLaunchFailure(exe, unknown, { platform: 'win32',
    probe: () => ({ started: false, code: 1260, message: 'This program is blocked by group policy.', signature: 'NotSigned' }) });
  assert.match(policy.message, /Runtime: .*electron\.exe/);
  assert.match(policy.message, /Windows says: This program is blocked by group policy\. \(error 1260\)/);
  assert.match(policy.message, /AppLocker/);
  assert.match(policy.message, /install-edith\.ps1 -AllUsers/);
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
  assert.match(describeLaunchFailure(exe, Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' }), { platform: 'win32', probe }).message, /npm start/);
  describeLaunchFailure(exe, unknown, { platform: 'linux', probe });
  assert.equal(probed, 0, 'only Windows refusals are probed');
  const passed = describeLaunchFailure(exe, unknown, { platform: 'win32', probe: () => ({ started: true }) });
  assert.match(passed.message, /Try again/);
});

test('the install-time check reports a runtime that will not start', () => {
  const directory = mkdtempSync(join(tmpdir(), 'edith-electron-check-'));
  try {
    const executable = join(directory, 'dist', 'electron.exe');
    mkdirSync(join(directory, 'dist'));
    writeFileSync(executable, 'fixture');
    const options = { packageDirectory: directory, platform: 'win32', bundleDirectory: null, env: {} };
    const started = checkDesktopRuntime(options, { run: () => ({ status: 0, stdout: 'v44.4.5\n' }) });
    assert.deepEqual(started, { executable, version: 'v44.4.5' });
    const refused = Object.assign(new Error('spawnSync UNKNOWN'), { code: 'UNKNOWN' });
    assert.throws(() => checkDesktopRuntime(options, { run: () => ({ error: refused }), describe: (path, error) => new Error(`described ${error.code} ${path}`) }),
      /described UNKNOWN .*electron\.exe/);
    assert.throws(() => checkDesktopRuntime(options, { run: () => ({ status: 3 }) }), /exited with code 3/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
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
  assert.equal(events[0].entry.role, 'EDITH');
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

test('computer contract exposes Cua operations and rejects retired Windows actions', async () => {
  assert.equal(tool.definition.function.parameters.properties.operation.type, 'string');
  assert.equal(tool.definition.function.parameters.properties.action, undefined);
  assert.match((await tool.execute({ action: 'tabs' })).error, /unsupported|unknown|invalid/i);
});

test('tool diagnostics record the computer operation name', () => {
  const telemetry = createTelemetry();
  const click = { name: 'computer', args: { operation: 'click', arguments: { window: 'w_fixture0001', x: 1, y: 1 } } };
  telemetry.toolStarted(click);
  assert.equal(diagnosticEvents().at(-1).action, 'click');
  telemetry.toolFinished(click, { ok: true }, 5);
  assert.equal(diagnosticEvents().at(-1).action, 'click');
  assert.equal(telemetry.snapshot().tool_timeline.at(-1).action, 'click');
});
