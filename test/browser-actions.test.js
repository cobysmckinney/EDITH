import test from 'node:test';
import assert from 'node:assert/strict';
import { installCuaTestDriver, runCuaOperation, shutdownCua } from '../src/computer/cua.js';
import { computerOperationEffect, validateComputerOperation } from '../src/computer/operations.js';
import { getToolEffect } from '../src/tool-definitions.js';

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
