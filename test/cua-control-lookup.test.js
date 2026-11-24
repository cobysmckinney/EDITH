import test from 'node:test';
import assert from 'node:assert/strict';
import { installCuaTestDriver, runCuaOperation, shutdownCua } from '../src/computer/cua.js';
import { validateComputerOperation, computerOperationEffect } from '../src/computer/operations.js';

const field = (token, label = 'Search') => ({ elementIndex: 2n, role: 'textbox', label, elementToken: token });
const state = (overrides = {}) => ({ pid: 42, windowId: 7n, snapshotId: 'snap-a',
  elements: [field('token-a')], elementsComplete: true, truncated: false, degraded: false,
  totalElementCount: 1n, returnedElementCount: 1n, images: [], ...overrides });
async function fixture(fn, getWindowState) {
  process.env.EDITH_TEST_CUA = '1';
  const calls = [];
  installCuaTestDriver({
    listWindows: async () => ({ windows: [{ pid: 42, windowId: 7n, title: 'Editor' }] }),
    getWindowState: async (input, options) => { calls.push({ input, options }); return getWindowState?.(input, options) ?? state(); },
    callTool: async () => { throw new Error('lookup must not use generic action dispatch'); },
    endSession: async () => ({}), shutdown: async () => {}, uniffiDestroy: () => {},
  });
  try { await fn(calls); } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
}
const lookup = window => ({ window, role: 'textbox', label: 'Search', max_elements: 50 });
const prepare = window => ({ ...lookup(window) });

test('fill preparation only observes a unique empty enabled control and exposes no mutation', async () => fixture(async calls => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  const result = await runCuaOperation('prepare_window_fill', prepare(window));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.data.element_token, 'token-a');
  assert.equal(result.data.snapshot_id, 'snap-a');
  assert.equal(result.data.initial_value, '');
  assert.equal(computerOperationEffect('prepare_window_fill'), 'read-only');
  assert.equal(calls.length, 1);
}, () => state({ elements: [{ ...field('token-a'), value: '', enabled: true }] })));

test('fill preparation preserves pre-existing unsaved text and refuses unknown value', async () => fixture(async () => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  for (const value of ['draft not saved', undefined]) {
    const result = await runCuaOperation('prepare_window_fill', prepare(window));
    assert.equal(result.diagnostic, 'incomplete_observation');
    assert.equal(result.data?.element_token, undefined);
  }
}, (() => { let i = 0; return () => state({ elements: [{ ...field('token-a'), enabled: true, value: ['draft not saved', undefined][i++] }] }); })()));

test('fill preparation refuses duplicate exact controls and stale snapshot', async () => fixture(async calls => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  assert.equal((await runCuaOperation('prepare_window_fill', prepare(window))).diagnostic, 'incomplete_observation');
  assert.equal((await runCuaOperation('prepare_window_fill', { ...prepare(window), snapshot_id: 'old' })).diagnostic, 'stale_reference');
  await runCuaOperation('list_windows', {});
  assert.equal((await runCuaOperation('prepare_window_fill', prepare(window))).diagnostic, 'stale_reference');
  assert.equal(calls.length, 2);
}, (() => { let i = 0; return () => ++i === 1
  ? state({ elements: [{ ...field('one'), value: '', enabled: true }, { ...field('two'), value: '', enabled: true }], totalElementCount: 2n, returnedElementCount: 2n })
  : state({ elements: [{ ...field('token-a'), value: '', enabled: true }] }); })()));

test('fill preparation refuses duplicate SDK token even with one exact label', async () => fixture(async () => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  const result = await runCuaOperation('prepare_window_fill', prepare(window));
  assert.equal(result.diagnostic, 'incomplete_observation');
  assert.equal(result.data?.element_token, undefined);
}, () => state({ elements: [
  { ...field('same'), label: 'Other', value: '', enabled: true, elementIndex: 1n },
  { ...field('same'), value: '', enabled: true, elementIndex: 2n }], totalElementCount: 2n, returnedElementCount: 2n })));

test('cancelled fill preparation never yields a token even if SDK completes', async () => {
  const controller = new AbortController();
  await fixture(async () => {
    const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
    const result = await runCuaOperation('prepare_window_fill', prepare(window), controller.signal);
    assert.equal(result.data?.element_token, undefined);
    assert.equal(result.complete, false);
  }, async () => { controller.abort(); return state({ elements: [{ ...field('token-a'), value: '', enabled: true }] }); });
});

test('exact unique control lookup returns snapshot provenance without an action', async () => fixture(async calls => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  const result = await runCuaOperation('find_window_control', lookup(window));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.complete, true);
  assert.deepEqual(result.data, { window, snapshot_id: 'snap-a', role: 'textbox', label: 'Search', element_token: 'token-a', element_index: '2' });
  assert.deepEqual(calls[0].input, { pid: 42, windowId: 7n, session: calls[0].input.session, includeAccessibilityTree: true, includeScreenshot: false, maxElements: 50 });
  assert.match(calls[0].input.session, /^edith_/);
  assert.equal((await runCuaOperation('capability_profile', { window })).data.support.accessibility, 'observed');
  assert.equal(computerOperationEffect('find_window_control'), 'read-only');
}));

test('duplicate exact controls are ambiguous and never pick first', async () => fixture(async () => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  const result = await runCuaOperation('find_window_control', lookup(window));
  assert.equal(result.ok, undefined);
  assert.equal(result.diagnostic, 'incomplete_observation');
  assert.equal(result.match_count, 2);
  assert.equal(result.data?.element_token, undefined);
}, () => state({ elements: [field('one'), field('two')], totalElementCount: 2n, returnedElementCount: 2n })));

test('stale handle refuses dispatch', async () => fixture(async calls => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  await runCuaOperation('list_windows', {});
  const result = await runCuaOperation('find_window_control', lookup(window));
  assert.equal(result.diagnostic, 'stale_reference');
  assert.equal(result.not_executed, true);
  assert.equal(calls.length, 0);
}));

test('truncated or contradictory completeness cannot establish uniqueness or absence', async () => fixture(async () => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  for (const override of [{ elementsComplete: false }, { truncated: true }, { degraded: true },
    { totalElementCount: 2n }, { elementsComplete: undefined }, { snapshotId: undefined }]) {
    const result = await runCuaOperation('find_window_control', lookup(window));
    assert.equal(result.diagnostic, 'incomplete_observation');
    assert.equal(result.complete, false);
    assert.equal(result.data?.element_token, undefined);
  }
}, (() => { let i = 0; const overrides = [{ elementsComplete: false }, { truncated: true }, { degraded: true },
  { totalElementCount: 2n }, { elementsComplete: undefined }, { snapshotId: undefined }]; return () => state(overrides[i++]); })()));

test('wrong typed SDK target provenance cannot be promoted into a control', async () => fixture(async () => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  const result = await runCuaOperation('find_window_control', lookup(window));
  assert.equal(result.diagnostic, 'wrong_target');
  assert.equal(result.data?.element_token, undefined);
}, () => state({ windowId: 8n })));

test('aborted request never dispatches typed lookup', async () => fixture(async calls => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  const controller = new AbortController(); controller.abort();
  const result = await runCuaOperation('find_window_control', lookup(window), controller.signal);
  assert.equal(result.not_executed, true);
  assert.equal(calls.length, 0);
}));

test('cancellation during typed read discards even a complete matching response', async () => {
  const controller = new AbortController();
  await fixture(async calls => {
    const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
    const result = await runCuaOperation('find_window_control', lookup(window), controller.signal);
    assert.equal(calls.length, 1);
    assert.equal(result.ok, undefined);
    assert.equal(result.complete, false);
    assert.equal(result.data?.element_token, undefined);
  }, async () => { controller.abort(); return state(); });
});

test('missing exact match on a complete snapshot is reported, not substituted with a near match', async () => fixture(async () => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  const result = await runCuaOperation('find_window_control', lookup(window));
  assert.equal(result.match_count, 0);
  assert.equal(result.data?.element_token, undefined);
}, () => state({ elements: [field('other', 'Search box')] })));

test('unbounded SDK tokens cannot bypass the bounded tool result', async () => fixture(async () => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  const result = await runCuaOperation('find_window_control', lookup(window));
  assert.equal(result.diagnostic, 'incomplete_observation');
  assert.equal(result.data?.element_token, undefined);
}, () => state({ elements: [field('x'.repeat(50_000))] })));

test('typed SDK stale-reference refusal retains diagnostic without a control', async () => fixture(async () => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  const result = await runCuaOperation('find_window_control', lookup(window));
  assert.equal(result.diagnostic, 'stale_reference');
  assert.equal(result.data?.element_token, undefined);
}, () => { const error = new Error('snapshot expired'); error.code = 'stale_reference'; throw error; }));

test('selector and snapshot limits are validated before dispatch', () => {
  const window = `w_${'a'.repeat(32)}`;
  for (const args of [{ window, role: 'textbox', label: 'Search', max_elements: 0 },
    { window, role: '', label: 'Search' }, { window, role: 'textbox', label: '' },
    { window, role: 'textbox', label: 'Search', max_elements: 501 }]) {
    assert.throws(() => validateComputerOperation('find_window_control', args));
  }
});
