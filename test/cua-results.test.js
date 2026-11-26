// How the computer tool reports what the Cua SDK returned: the typed
// action's numeric enums.
// The fakes use the shapes the pinned SDK (0.28.2) returns from callTool:
// lowercase names in structuredJson, numbers in the typed `action`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installCuaTestDriver, runCuaOperation, shutdownCua } from '../src/computer/cua.js';
import { CUA_ACTION_ENUM_NAMES, describeAction } from '../src/computer/cua-results.js';

const reply = (data, extras = {}) => ({ text: '', structuredJson: JSON.stringify(data), images: [], isError: false, ...extras });
const CONFIRMED = { effect: 0, route: 0, delivery: { mode: 0 } };

async function withDriver(callTool, fn) {
  process.env.EDITH_TEST_CUA = '1';
  installCuaTestDriver({
    listWindows: async () => ({ windows: [{ pid: 42, windowId: 7n, title: 'Editor' }] }),
    callTool: async (name, json) => callTool(name, JSON.parse(json)),
    endSession: async () => ({}), startSession: async () => ({}), shutdown: async () => {}, uniffiDestroy: () => {},
  });
  try { await fn(); } finally { await shutdownCua(); delete process.env.EDITH_TEST_CUA; }
}
const firstWindow = async () => (await runCuaOperation('list_windows', {})).data.windows[0].handle;

test('a typed action is reported with the driver\'s names, not enum numbers', () => withDriver(
  async () => reply({ effect: 'confirmed', route: 'accessibility', delivery: { mode: 'background' } }, { action: CONFIRMED }), async () => {
    const result = await runCuaOperation('click', { window: await firstWindow(), x: 5, y: 6 });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.effect, 'confirmed');
    assert.equal(result.route, 'accessibility');
    assert.equal(result.delivery, 'background');
  }));

test('a background delivery is recorded in the capability profile; a foreground one is not', async () => {
  const support = (mode) => withDriver(async () => reply({}, { action: { effect: 2, route: 1, delivery: { mode } } }), async () => {
    const window = await firstWindow();
    assert.equal((await runCuaOperation('capability_profile', { window })).data.support.background_input, 'unknown');
    await runCuaOperation('click', { window, x: 5, y: 6 });
    support.seen = (await runCuaOperation('capability_profile', { window })).data.support.background_input;
  });
  await support(0);
  assert.equal(support.seen, 'observed');
  await support(1);
  assert.equal(support.seen, 'unknown');
});

test('describeAction never guesses: missing parts are left out and unknown values say so', () => {
  assert.deepEqual(describeAction(undefined), {});
  assert.deepEqual(describeAction({ effect: 3, route: 2 }), { effect: 'suspected_noop', route: 'global_input' });
  assert.deepEqual(describeAction({ effect: 1, route: 4, delivery: { mode: 2 } }), { effect: 'partial', route: 'dom', delivery: 'not_applicable' });
  assert.deepEqual(describeAction({ effect: 9, route: -1, delivery: { mode: 7 } }), { effect: 'unknown', route: 'unknown', delivery: 'unknown' });
  assert.deepEqual(describeAction({ effect: 'confirmed', route: 'dom', delivery: { mode: 'Background' } }),
    { effect: 'confirmed', route: 'dom', delivery: 'unknown' });
});

// Guards the table against a different enum order in another SDK version.
test('the names match the installed SDK\'s enums, value for value', async () => {
  const sdk = await import('@trycua/cua-driver');
  const wireName = (name) => name.replace(/[A-Z]/g, (letter, index) => `${index ? '_' : ''}${letter.toLowerCase()}`);
  for (const [enumName, names] of Object.entries(CUA_ACTION_ENUM_NAMES)) {
    const members = Object.entries(sdk[enumName]).filter(([, value]) => typeof value === 'number');
    assert.equal(members.length, names.length, enumName);
    for (const [name, value] of members) assert.equal(names[value], wireName(name), `${enumName}.${name}`);
  }
});
