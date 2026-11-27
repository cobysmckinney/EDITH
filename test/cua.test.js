// The Cua operation queue (src/computer/cua.js): quarantine after an aborted
// mutation, queued session resets, and stale screenshot folders.

process.env.TZ = 'America/New_York';
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const fixture = fs.mkdtempSync(join(tmpdir(), 'edith-cua-'));
const home = join(fixture, 'home');
fs.mkdirSync(home);
process.env.HOME = home; process.env.USERPROFILE = home; process.env.EDITH_LOG = '1'; process.env.EDITH_TEST_CUA = '1';
const { CONFIG_DIR } = await import('../src/constants.js');
const cua = await import('../src/computer/cua.js');
// These tests check Cua queue/quarantine ordering, not lock detection: pin the
// screen as unlocked so the real (asynchronous) tasklist probe never delays dispatch.
(await import('../src/screen-lock.js')).setScreenLocked(false, 'test');
fs.mkdirSync(CONFIG_DIR, { recursive: true });
after(() => fs.rmSync(fixture, { recursive: true, force: true }));
function cuaFake(callTool, extra = {}) {
  return {
    listWindows: async () => ({ windows: [{ windowId: 1n, pid: 42, appName: 'Fixture', title: 'Editor', bounds: { x: 0, y: 0, width: 10, height: 10 }, isOnScreen: true }] }),
    callTool, endSession: async () => ({}), startSession: async () => ({}), shutdown: async () => {}, uniffiDestroy: () => {}, isAvailable: () => true, ...extra,
  };
}

test('an aborted read-only Cua call does not quarantine; an aborted mutation does, and a session reset ends it', async () => {
  let release;
  cua.installCuaTestDriver(cuaFake(async (_name, _args, options) => {
    await new Promise(resolve => { release = resolve; });
    if (options.signal.aborted) throw Object.assign(new Error('aborted'), { code: 'cancelled' });
    return { structuredJson: '{}', text: '', images: [], isError: false };
  }));
  const handle = (await cua.runCuaOperation('list_windows', {})).data.windows[0].handle;
  const read = new AbortController();
  const reading = cua.runCuaOperation('get_window_state', { window: handle }, read.signal);
  await new Promise(resolve => setImmediate(resolve));
  read.abort(); release();
  assert.equal((await reading).outcome_unknown, undefined);
  assert.equal(cua.getCuaState().quarantined, false);

  const write = new AbortController();
  const clicking = cua.runCuaOperation('click', { window: handle, x: 1, y: 1 }, write.signal);
  await new Promise(resolve => setImmediate(resolve));
  write.abort(); release();
  assert.equal((await clicking).outcome_unknown, true);
  assert.equal(cua.getCuaState().quarantined, true);
  assert.equal((await cua.runCuaOperation('click', { window: handle, x: 1, y: 1 })).not_executed, true);

  await cua.resetCuaSession();
  assert.deepEqual(cua.getCuaState(), { driver: 'not_started', quarantined: false, closing: false });
});

test('a session reset is queued: it waits for the in-flight operation and later operations wait for it', async () => {
  let release;
  let calls = 0;
  const order = [];
  cua.installCuaTestDriver(cuaFake(async () => {
    const call = ++calls;
    order.push(`call-${call}-start`);
    if (call === 1) await new Promise(resolve => { release = resolve; });
    order.push(`call-${call}-end`);
    return { structuredJson: '{}', text: '', images: [], isError: false };
  }, {
    endSession: async () => { order.push('end-session'); await new Promise(resolve => setTimeout(resolve, 10)); return {}; },
    startSession: async () => { order.push('start-session'); return {}; },
  }));
  const handle = (await cua.runCuaOperation('list_windows', {})).data.windows[0].handle;
  const inFlight = cua.runCuaOperation('get_window_state', { window: handle });
  await new Promise(resolve => setImmediate(resolve));
  const reset = cua.resetCuaSession();
  const later = cua.runCuaOperation('clipboard_read', {});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(order, ['call-1-start']);
  release();
  await Promise.all([inFlight, reset, later]);
  assert.deepEqual(order, ['call-1-start', 'call-1-end', 'end-session', 'start-session', 'call-2-start', 'call-2-end']);
  await cua.shutdownCua();
});

test('stale edith-cua-* temp folders are removed; fresh and differently named ones are kept', () => {
  const directory = fs.mkdtempSync(join(fixture, 'tmp-'));
  const old = Date.now() / 1000 - 3 * 86_400;
  for (const name of ['edith-cua-abc123', 'edith-cua-fresh1', 'edith-cua-keep-me', 'other-abc123']) fs.mkdirSync(join(directory, name));
  for (const name of ['edith-cua-abc123', 'edith-cua-keep-me', 'other-abc123']) fs.utimesSync(join(directory, name), old, old);
  cua.pruneStaleImageDirectories(directory);
  assert.deepEqual(fs.readdirSync(directory).sort(), ['edith-cua-fresh1', 'edith-cua-keep-me', 'other-abc123']);
});
