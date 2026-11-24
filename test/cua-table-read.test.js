import test from 'node:test';
import assert from 'node:assert/strict';
import { installCuaTestDriver, runCuaOperation, shutdownCua } from '../src/computer/cua.js';
import { computerOperationEffect } from '../src/computer/operations.js';
const el = (index, role, label, parentIndex, value) => ({ elementIndex: BigInt(index), depth: parentIndex === undefined ? 0 : 1, role, label, parentIndex: parentIndex === undefined ? undefined : BigInt(parentIndex), value });
const elements = [el(1, 'table', 'Records'), el(2, 'row', 'First', 1), el(3, 'cell', 'A', 2, 'one'), el(4, 'row', 'Second', 1), el(5, 'cell', 'B', 4, 'two')];
const state = (patch = {}) => ({ pid: 42, windowId: 7n, snapshotId: 'snap-a', elements, elementsComplete: true, truncated: false, degraded: false, totalElementCount: 5n, returnedElementCount: 5n, images: [], ...patch });
async function fixture(fn, stateFor = () => state()) {
  process.env.EDITH_TEST_CUA = '1'; const calls = [];
  installCuaTestDriver({ listWindows: async () => ({ windows: [{ pid: 42, windowId: 7n }] }),
    getWindowState: async (input, opts) => { calls.push({ input, opts }); return stateFor(input, opts); },
    callTool: async () => { throw Error('not generic dispatch'); }, endSession: async () => ({}), shutdown: async () => {}, uniffiDestroy: () => {} });
  try { const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle; await fn(window, calls); }
  finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
}
const args = window => ({ window, label: 'Records', page_size: 1 });
test('table rows paginate from a complete exact typed snapshot without actions', async () => fixture(async (window, calls) => {
  const first = await runCuaOperation('read_window_table', args(window));
  assert.equal(first.ok, true, first.error);
  assert.deepEqual(first.data.rows, [{ cells: ['one'] }]);
  assert.equal(first.data.total_rows, 2);
  assert.equal(first.data.next_offset, 1);
  assert.equal(first.data.snapshot_id, 'snap-a');
  const next = await runCuaOperation('read_window_table', { ...args(window), offset: 1, snapshot_id: first.data.snapshot_id });
  assert.deepEqual(next.data.rows, [{ cells: ['two'] }]);
  assert.equal(next.data.next_offset, null);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].input.includeScreenshot, false);
  assert.equal(calls[0].input.maxElements, 500);
  assert.equal(computerOperationEffect('read_window_table'), 'read-only');
}));
test('duplicate tables never silently select first', async () => fixture(async window => {
  const result = await runCuaOperation('read_window_table', args(window));
  assert.equal(result.diagnostic, 'incomplete_observation'); assert.equal(result.data, undefined);
}, () => state({ elements: [...elements, el(6, 'table', 'Records')], totalElementCount: 6n, returnedElementCount: 6n })));
test('oversized page refuses output instead of bypassing result bound', async () => fixture(async window => {
  const result = await runCuaOperation('read_window_table', { window, label: 'Records', page_size: 20 });
  assert.equal(result.ok, undefined);
  assert.equal(result.diagnostic, 'incomplete_observation');
  assert.equal(result.data, undefined);
}, () => {
  const many = [el(1, 'table', 'Records')];
  for (let r = 0; r < 20; r++) {
    const row = 2 + r * 21; many.push(el(row, 'row', `Row ${r}`, 1));
    for (let c = 0; c < 20; c++) many.push(el(row + c + 1, 'cell', `Cell ${c}`, row, 'x'.repeat(500)));
  }
  return state({ elements: many, totalElementCount: BigInt(many.length), returnedElementCount: BigInt(many.length) });
}));
test('incomplete snapshot refuses rows', async () => fixture(async window => {
  const result = await runCuaOperation('read_window_table', args(window));
  assert.equal(result.diagnostic, 'incomplete_observation'); assert.equal(result.data, undefined);
}, () => state({ truncated: true })));
test('changed snapshot refuses next page', async () => fixture(async (window) => {
  const result = await runCuaOperation('read_window_table', { ...args(window), offset: 1, snapshot_id: 'old' });
  assert.equal(result.diagnostic, 'stale_reference'); assert.equal(result.data, undefined);
}, () => state({ snapshotId: 'new' })));
test('expired handle and pre-dispatch cancellation never reach SDK', async () => fixture(async (window, calls) => {
  const controller = new AbortController(); controller.abort();
  assert.equal((await runCuaOperation('read_window_table', args(window), controller.signal)).not_executed, true);
  await runCuaOperation('list_windows', {});
  assert.equal((await runCuaOperation('read_window_table', args(window))).diagnostic, 'stale_reference');
  assert.equal(calls.length, 0);
}));
test('in-flight cancellation drops rows', async () => {
  const controller = new AbortController();
  await fixture(async window => {
    const result = await runCuaOperation('read_window_table', args(window), controller.signal);
    assert.equal(result.data, undefined); assert.equal(result.complete, false);
  }, () => { controller.abort(); return state(); });
});
