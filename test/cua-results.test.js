// How the computer tool reports what the Cua SDK returned: refusals that
// arrive without isError, and the typed action's numeric enums.
// The fakes use the shapes the pinned SDK (0.28.2) returns from callTool:
// lowercase names in structuredJson, numbers in the typed `action`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installCuaTestDriver, runCuaOperation, shutdownCua } from '../src/computer/cua.js';
import { CUA_ACTION_ENUM_NAMES, describeAction, refusedByCua } from '../src/computer/cua-results.js';
import { createTaskEvidence } from '../src/task-evidence.js';

const reply = (data, extras = {}) => ({ text: '', structuredJson: JSON.stringify(data), images: [], isError: false, ...extras });
const TAB = { target_id: 'bt-1', tab_id: 'tab-1' };
const TAB_CLOSED = { status: 'refused', refusal: { code: 'browser_tab_not_found', message: 'tab closed' } };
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

test('a browser action refused without isError is not reported as done', () => withDriver(async () => reply(TAB_CLOSED), async () => {
  const calls = { browser_click: { ...TAB, ref: 'p1:0' }, browser_navigate: { ...TAB, url: 'https://example.test/' },
    browser_type: { ...TAB, ref: 'p1:0', text: 'hello' }, browser_scroll: { ...TAB, ref: 'p1:0', delta_y: 100 } };
  for (const [operation, args] of Object.entries(calls)) {
    const result = await runCuaOperation(operation, args);
    assert.equal(result.ok, undefined, `${operation} must not read as done`);
    assert.match(result.error, /tab closed/);
    assert.equal(result.code, 'browser_tab_not_found');
    assert.equal(result.operation, operation);
    assert.equal(result.outcome_unknown, true, 'same result as a refusal that sets isError');
    assert.equal(result.diagnostic, 'uncertain_action_effect');
  }
}));

test('task evidence does not count a refused action as submitted', () => withDriver(async () => reply(TAB_CLOSED), async () => {
  const args = { operation: 'browser_click', arguments: { ...TAB, ref: 'p1:0' } };
  const result = await runCuaOperation(args.operation, args.arguments);
  const evidence = createTaskEvidence('task-refused');
  evidence.record('computer', args, result, 'mutating');
  assert.equal(evidence.snapshot().actions[0].state, 'outcome_unknown');
}));

test('each refusal shape the driver schema allows is recognised without isError', () => {
  assert.equal(refusedByCua({}, { status: 'refused' }), true);
  assert.equal(refusedByCua({}, { refusal: { code: 'browser_ref_stale', message: 'stale' } }), true);
  assert.equal(refusedByCua({}, { effect: 'refused', route: 'trusted_input' }), true);
  assert.equal(refusedByCua({ action: { effect: 4, route: 5 } }, {}), true);
  for (const data of [{}, { status: 'ok' }, { status: 'unsatisfied' }, { refusal: null }, { effect: 'suspected_noop' }, 'plain text', null]) {
    assert.equal(refusedByCua({}, data), false, JSON.stringify(data));
  }
  assert.equal(refusedByCua({ action: CONFIRMED }, { effect: 'confirmed' }), false);
});

test('an action whose typed effect is refused is an error that names the effect', () => withDriver(
  async () => reply({ effect: 'refused', route: 'trusted_input' }, { action: { effect: 4, route: 5 } }), async () => {
    const result = await runCuaOperation('browser_click', { ...TAB, ref: 'p1:0' });
    assert.equal(result.ok, undefined);
    assert.equal(typeof result.error, 'string');
    assert.equal(result.effect, 'refused');
    assert.equal(result.route, 'trusted_input');
    assert.equal(result.outcome_unknown, true);
  }));

test('a refused read is an error with the refusal code, and is not an uncertain action', () => withDriver(
  async () => reply({ status: 'refused', refusal: { code: 'stale_ref', message: 'snapshot expired' } }), async () => {
    const result = await runCuaOperation('get_browser_state', TAB);
    assert.equal(result.ok, undefined);
    assert.equal(result.code, 'stale_ref');
    assert.equal(result.diagnostic, 'stale_reference');
    assert.equal(result.outcome_unknown, undefined);
  }));

test('the SDK error code wins over the one in the refusal body', () => withDriver(
  async () => reply(TAB_CLOSED, { isError: true, errorCode: 'browser_binding_stale' }), async () => {
    assert.equal((await runCuaOperation('browser_click', { ...TAB, ref: 'p1:0' })).code, 'browser_binding_stale');
  }));

// The pinned SDK answers an unmet predicate with isError false and
// status "unsatisfied": a status other than "ok" is not always a refusal.
test('an unsatisfied verify_state stays a completed read that verified nothing', () => withDriver(
  async () => reply({ status: 'unsatisfied', stable: false, samples: 1, predicates: [{ index: 0, status: 'unsatisfied' }] },
    { verification: { status: 1, stable: false } }), async () => {
    const result = await runCuaOperation('verify_state', { window: await firstWindow(), expect: [{ window: { exists: true } }] });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.verified, false);
    assert.equal(result.data.status, 'unsatisfied');
  }));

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
// The enums are generated JavaScript, but the package root also opens the
// native library, which fails on a Linux without libX11 (a headless server).
// Then they are read from the installed package's generated contract module.
async function installedSdkEnums() {
  try { return await import('@trycua/cua-driver'); }
  catch { return import(new URL('./native/cua_driver_contract.js', import.meta.resolve('@trycua/cua-driver')).href); }
}

test('the names match the installed SDK\'s enums, value for value', async () => {
  const sdk = await installedSdkEnums();
  const wireName = (name) => name.replace(/[A-Z]/g, (letter, index) => `${index ? '_' : ''}${letter.toLowerCase()}`);
  for (const [enumName, names] of Object.entries(CUA_ACTION_ENUM_NAMES)) {
    const members = Object.entries(sdk[enumName]).filter(([, value]) => typeof value === 'number');
    assert.equal(members.length, names.length, enumName);
    for (const [name, value] of members) assert.equal(names[value], wireName(name), `${enumName}.${name}`);
  }
});
