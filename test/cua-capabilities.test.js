import test from 'node:test';
import assert from 'node:assert/strict';
import { installCuaTestDriver, runCuaOperation, resetCuaSession, shutdownCua } from '../src/computer/cua.js';

const reply = (data, extras = {}) => ({ structuredJson: JSON.stringify(data), images: [], isError: false, ...extras });
function fixture(overrides = {}) {
  const calls = [];
  const fake = {
    listWindows: async () => ({ windows: [{ pid: 42, windowId: 7n, title: 'Browser' }] }),
    callTool: async (name, json) => { calls.push({ name, args: JSON.parse(json) });
      if (name === 'browser_prepare') return reply({ target_id: 'browser-1' });
      if (name === 'get_browser_state') return reply({ target_id: 'browser-1', tab_id: 'tab-1', snapshot_id: 'snap-1' });
      if (name === 'get_window_state') return reply({ accessibility_tree: { nodes: [] } }, { images: [{ mimeType: 'image/png', dataBase64: '' }] });
      return reply({}); },
    endSession: async () => ({}), startSession: async () => ({}), shutdown: async () => {}, uniffiDestroy: () => {}, ...overrides,
  };
  return { fake, calls };
}
async function withDriver(fn, overrides) {
  process.env.EDITH_TEST_CUA = '1';
  const { fake, calls } = fixture(overrides);
  installCuaTestDriver(fake);
  try { await fn(calls); } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
}

test('capability profile starts unknown and only records exact observed browser/tab binding', async () => withDriver(async calls => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  const initial = await runCuaOperation('capability_profile', { window });
  assert.deepEqual(initial.data.support, { browser_binding: 'unknown', accessibility: 'unknown', screenshots: 'unknown', background_input: 'unknown', verification: 'unknown' });
  await runCuaOperation('browser_prepare', { window });
  const bound = await runCuaOperation('capability_profile', { window });
  assert.equal(bound.data.support.browser_binding, 'observed');
  assert.equal(bound.data.target_id, 'browser-1');
  assert.equal(bound.data.tab_id, undefined);
  await runCuaOperation('get_browser_state', { window, target_id: 'browser-1', tab_id: 'tab-1' });
  assert.equal((await runCuaOperation('capability_profile', { window, target_id: 'browser-1', tab_id: 'tab-1' })).data.tab_id, 'tab-1');
  assert.equal(calls.filter(c => c.name === 'capability_profile').length, 0, 'host profile never calls an unsupported SDK operation');
  assert.equal((await runCuaOperation('capability_profile', { window, target_id: 'browser-2' })).diagnostic, 'wrong_target');
}));

test('profile and handles invalidate on target discovery and session reset, without fallback dispatch', async () => withDriver(async calls => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  await runCuaOperation('browser_prepare', { window });
  await runCuaOperation('list_windows', {});
  const stale = await runCuaOperation('capability_profile', { window });
  assert.equal(stale.diagnostic, 'stale_reference');
  assert.equal(stale.not_executed, true);
  const next = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  assert.equal((await runCuaOperation('capability_profile', { window: next })).data.support.browser_binding, 'unknown');
  await resetCuaSession();
  assert.equal((await runCuaOperation('capability_profile', { window: next })).diagnostic, 'stale_reference');
  assert.deepEqual(calls.map(c => c.name), ['browser_prepare']);
}));

test('taxonomy separates incomplete observation, auth refusal, stale ref, unavailable transport and uncertain action', async () => withDriver(async () => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  assert.equal((await runCuaOperation('get_browser_state', { window })).diagnostic, 'incomplete_observation');
  assert.equal((await runCuaOperation('browser_prepare', { window })).diagnostic, 'authentication_prompt');
  assert.equal((await runCuaOperation('browser_click', { target_id: 'x', tab_id: 't', ref: 'stale' })).diagnostic, 'uncertain_action_effect');
  assert.equal((await runCuaOperation('capability_profile', { window })).data.support.browser_binding, 'unknown');
}, { callTool: async name => name === 'get_browser_state' ? reply({ continuation: 'next' })
  : { isError: true, errorCode: name === 'browser_prepare' ? 'authorization_required' : 'stale_ref', structuredJson: '{}' } }));

test('rebound browser target invalidates prior tab while observed window support remains scoped to window', async () => withDriver(async () => {
  const window = (await runCuaOperation('list_windows', {})).data.windows[0].handle;
  await runCuaOperation('browser_prepare', { window });
  await runCuaOperation('get_browser_state', { window, target_id: 'browser-1', tab_id: 'tab-1' });
  await runCuaOperation('get_window_state', { window, include_accessibility_tree: true });
  let profile = (await runCuaOperation('capability_profile', { window })).data;
  assert.equal(profile.support.accessibility, 'observed');
  assert.equal(profile.support.screenshots, 'unknown', 'invalid image is not screenshot evidence');
  await runCuaOperation('browser_prepare', { window });
  profile = (await runCuaOperation('capability_profile', { window })).data;
  assert.equal(profile.target_id, 'browser-2');
  assert.equal(profile.tab_id, undefined);
  assert.equal(profile.support.accessibility, 'observed');
  assert.equal((await runCuaOperation('capability_profile', { window, target_id: 'browser-1' })).diagnostic, 'wrong_target');
  assert.equal((await runCuaOperation('capability_profile', { window, target_id: 'browser-2', tab_id: 'tab-1' })).diagnostic, 'wrong_target');
}, { callTool: (() => { let binding = 0; return async name => name === 'browser_prepare' ? reply({ target_id: `browser-${++binding}` })
  : name === 'get_browser_state' ? reply({ target_id: 'browser-1', tab_id: 'tab-1' })
  : reply({ accessibility_tree: { nodes: [] } }); })() }));


test('failed discovery with unspecified cause remains incomplete observation, not session expiry or transport proof', async () => withDriver(async () => {
  const result = await runCuaOperation('list_windows', {});
  assert.equal(result.diagnostic, 'incomplete_observation');
  assert.equal(result.not_executed, true);
}, { listWindows: async () => { throw new Error('transport down'); } }));
