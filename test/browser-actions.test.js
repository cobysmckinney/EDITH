import test from 'node:test';
import assert from 'node:assert/strict';
import { installCuaTestDriver, runCuaOperation, shutdownCua } from '../src/computer/cua.js';
import { computerOperationEffect, validateComputerOperation } from '../src/computer/operations.js';
import { getToolEffect } from '../src/tool-definitions.js';
import { waitForBrowserCondition, snapshotHasText } from '../src/computer/browser-wait.js';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const reply = (data, extras = {}) => ({ structuredJson: JSON.stringify(data), images: [], isError: false, ...extras });
const TAB = { target_id: 'bt-1', tab_id: 'tab-1' };

async function withDriver(fn, callTool = async () => reply({ effect: 'unverifiable', route: 'trusted_input', delivery: { mode: 'background' } })) {
  process.env.EDITH_TEST_CUA = '1';
  const calls = [];
  installCuaTestDriver({
    listWindows: async () => ({ windows: [] }),
    callTool: async (name, json, options) => { const args = JSON.parse(json); calls.push({ name, args }); return callTool(name, args, options); },
    endSession: async () => ({}), startSession: async () => ({}), shutdown: async () => {}, uniffiDestroy: () => {},
  });
  try { await fn(calls); } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
}

test('browser_scroll dispatches Cua browser_pointer scroll on the exact tab', async () => withDriver(async calls => {
  const result = await runCuaOperation('browser_scroll', { ...TAB, ref: 'p1:0', delta_y: 600 });
  assert.equal(result.ok, true);
  assert.equal(result.data.effect, 'unverifiable');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'browser_pointer');
  assert.equal(calls[0].args.action, 'scroll');
  assert.equal(calls[0].args.target_id, 'bt-1');
  assert.equal(calls[0].args.tab_id, 'tab-1');
  assert.equal(calls[0].args.ref, 'p1:0');
  assert.equal(calls[0].args.delta_y, 600);
  assert.equal(typeof calls[0].args.session, 'string', 'browser_pointer requires the owning session label');
  await runCuaOperation('browser_scroll', { ...TAB, x: 10, y: 20, delta_x: -50 });
  assert.deepEqual([calls[1].args.x, calls[1].args.y, calls[1].args.delta_x], [10, 20, -50]);
}));

test('browser_scroll is refused before dispatch without an exact anchor or a bounded delta', async () => withDriver(async calls => {
  for (const args of [
    { ...TAB, delta_y: 100 },
    { ...TAB, x: 5, delta_y: 100 },
    { ...TAB, ref: 'p1:0', x: 1, y: 1, delta_y: 100 },
    { ...TAB, ref: '', delta_y: 100 },
    { ...TAB, ref: 'p1:0' },
    { ...TAB, ref: 'p1:0', delta_y: 0, delta_x: 0 },
    { ...TAB, ref: 'p1:0', delta_y: 20_001 },
    { ...TAB, ref: 'p1:0', delta_y: 100, action: 'drag' },
    { tab_id: 'tab-1', ref: 'p1:0', delta_y: 100 },
  ]) {
    const result = await runCuaOperation('browser_scroll', args);
    assert.equal(result.not_executed, true, JSON.stringify(args));
  }
  assert.equal(calls.length, 0);
}));

test('a refused or failed browser_scroll is reported as an uncertain effect', async () => withDriver(async () => {
  const result = await runCuaOperation('browser_scroll', { ...TAB, ref: 'p1:0', delta_y: 100 });
  assert.equal(result.outcome_unknown, true);
  assert.equal(result.diagnostic, 'uncertain_action_effect');
}, async () => ({ isError: true, errorCode: 'browser_ref_stale', structuredJson: '{}' })));

test('browser_scroll is a mutating action, so it goes through tool approval like browser_click', () => {
  assert.equal(computerOperationEffect('browser_scroll'), 'mutating');
  assert.equal(getToolEffect('computer', undefined, { operation: 'browser_scroll' }), getToolEffect('computer', undefined, { operation: 'browser_click' }));
  assert.doesNotThrow(() => validateComputerOperation('browser_scroll', { ...TAB, ref: 'p1:0', delta_y: -20_000 }));
});

function withUploadFixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'edith-upload-test-'));
  const file = join(dir, 'report.pdf');
  writeFileSync(file, 'data');
  return Promise.resolve(fn({ dir, file })).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('browser_upload assigns existing local files to the exact ref through browser_set_input_files', () => withUploadFixture(({ file }) => withDriver(async calls => {
  const result = await runCuaOperation('browser_upload', { ...TAB, ref: 'p1:4', files: [file] });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'browser_set_input_files');
  assert.deepEqual(calls[0].args.files, [file]);
  assert.equal(calls[0].args.ref, 'p1:4');
  assert.equal(calls[0].args.target_id, 'bt-1');
}, async () => reply({ status: 'ok' }))));

test('browser_upload refuses missing, relative, folder and repeated paths before dispatch without echoing them', () => withUploadFixture(({ dir, file }) => withDriver(async calls => {
  const missing = join(dir, 'secret-name.txt');
  for (const files of [[missing], ['report.pdf'], [dir], [file, file], [], Array(33).fill(file)]) {
    const result = await runCuaOperation('browser_upload', { ...TAB, ref: 'p1:4', files });
    assert.equal(result.not_executed, true, JSON.stringify(files));
    assert.doesNotMatch(result.error, /secret-name|edith-upload-test/);
  }
  assert.equal(calls.length, 0);
})));

test('a stale-ref refusal from browser_upload stays an uncertain mutating outcome', () => withUploadFixture(({ file }) => withDriver(async () => {
  const result = await runCuaOperation('browser_upload', { ...TAB, ref: 'p1:4', files: [file] });
  assert.equal(result.outcome_unknown, true);
  assert.equal(computerOperationEffect('browser_upload'), 'mutating');
}, async () => ({ isError: true, errorCode: 'browser_ref_stale', structuredJson: '{}' }))));

const semantic = (outline, url = 'https://example.com/', extra = {}) => reply({ status: 'ok', mode: 'snapshot', outline, page: { url },
  refs: [], content_refs: [], snapshot: { complete: true, total_nodes: 3 }, target_id: 'bt-1', tab_id: 'tab-1', ...extra });

test('browser_wait_for polls read-only semantic snapshots of the exact tab until the text appears', async () => {
  let polls = 0;
  await withDriver(async calls => {
    const result = await runCuaOperation('browser_wait_for', { ...TAB, text: 'order confirmed', timeout_ms: 3000 });
    assert.equal(result.ok, true);
    assert.equal(result.satisfied, true);
    assert.equal(result.samples, 2);
    assert.match(result.note, /refs from earlier snapshots are stale/);
    assert.ok(calls.every(c => c.name === 'get_browser_state'), 'only read-only observation is dispatched');
    assert.deepEqual([calls[0].args.target_id, calls[0].args.tab_id, calls[0].args.snapshot_format, calls[0].args.query],
      ['bt-1', 'tab-1', 'semantic_v2', 'order confirmed']);
  }, async () => semantic(++polls < 2 ? '- statictext "Loading"' : '- statictext "Order Confirmed #12"'));
});

test('browser_wait_for reports a timeout as not observed, never as absence', async () => withDriver(async () => {
  const result = await runCuaOperation('browser_wait_for', { ...TAB, url_contains: '/done', timeout_ms: 500 });
  assert.equal(result.ok, true);
  assert.equal(result.satisfied, false);
  assert.equal(result.timed_out, true);
  assert.equal(result.diagnostic, 'incomplete_observation');
  assert.match(result.result_notice, /does not prove/);
}, async () => semantic('- statictext "x"', 'https://example.com/start')));

test('browser_wait_for settled needs two matching samples and a refusal ends the wait', async () => {
  let polls = 0;
  await withDriver(async () => {
    const settled = await runCuaOperation('browser_wait_for', { ...TAB, settled: true, timeout_ms: 5000 });
    assert.equal(settled.satisfied, true);
    assert.equal(settled.samples, 3, 'the first two samples differ');
    assert.match(settled.note, /not a network-idle signal/);
  }, async () => semantic(++polls === 1 ? '- statictext "a"' : '- statictext "b"'));
  await withDriver(async calls => {
    const refused = await runCuaOperation('browser_wait_for', { ...TAB, text: 'x' });
    assert.equal(refused.ok, undefined);
    assert.equal(refused.code, 'browser_tab_not_found');
    assert.equal(refused.diagnostic, 'incomplete_observation');
    assert.equal(calls.length, 1);
  }, async () => reply({ status: 'refused', refusal: { code: 'browser_tab_not_found', message: 'tab closed' } }));
});

test('browser_wait_for is read-only and needs exactly one bounded condition', async () => withDriver(async calls => {
  assert.equal(computerOperationEffect('browser_wait_for'), 'read-only');
  for (const args of [{ ...TAB }, { ...TAB, text: 'a', url_contains: 'b' }, { ...TAB, settled: false }, { ...TAB, text: '' },
    { ...TAB, text: 'a', timeout_ms: 10_001 }, { ...TAB, text: 'a', timeout_ms: 0 }, { tab_id: 'tab-1', text: 'a' }]) {
    assert.equal((await runCuaOperation('browser_wait_for', args)).not_executed, true, JSON.stringify(args));
  }
  assert.equal(calls.length, 0);
}));

test('browser_wait_for stops when cancelled without claiming the condition', async () => {
  const controller = new AbortController();
  const result = await waitForBrowserCondition({ args: { ...TAB, text: 'never' }, signal: controller.signal,
    sample: async () => { controller.abort(); return { data: { outline: '' } }; } });
  assert.equal(result.satisfied, undefined);
  assert.equal(result.diagnostic, 'incomplete_observation');
  assert.equal(snapshotHasText({ refs: [{ name: 'Submit', value: 'Pay now' }] }, 'pay NOW'), true);
});
