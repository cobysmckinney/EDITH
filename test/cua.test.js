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

// ---------------------------------------------------------------------------
// Wingman's own windows (#639). Here this process stands for a scheduled run
// (or the terminal) and its parent's pid for the desktop app's main process:
// another, running, Wingman process.
const ownWindows = await import('../src/computer/own-windows.js');
const desktopPid = process.ppid;
const rendererPid = 3_999_001;
const desktopWindows = (calls = []) => cuaFake(async (name) => { calls.push(name); return { structuredJson: '{}', text: '', images: [], isError: false }; }, {
  listWindows: async () => ({ windows: [
    { windowId: 1n, pid: 42, appName: 'Fixture', title: 'Editor', bounds: { x: 0, y: 0, width: 10, height: 10 }, isOnScreen: true },
    { windowId: 2n, pid: desktopPid, appName: 'Wingman', title: 'Wingman', bounds: { x: 0, y: 0, width: 10, height: 10 }, isOnScreen: true },
    { windowId: 3n, pid: rendererPid, appName: 'Wingman', title: 'Approval', bounds: { x: 0, y: 0, width: 10, height: 10 }, isOnScreen: true },
  ] }),
});
const listedPids = async () => (await cua.runCuaOperation('list_windows', {})).data.windows.map(window => window.pid);
const forgetRecords = () => fs.rmSync(ownWindows.OWN_WINDOWS_DIR, { recursive: true, force: true });

test("another Wingman process's windows are never listed: the desktop app records them and every process reads the record (#639)", async () => {
  forgetRecords();
  cua.installCuaTestDriver(desktopWindows());
  // Without a record this process cannot know the window is Wingman's (the finding).
  assert.deepEqual(await listedPids(), [42, desktopPid, rendererPid]);
  // The desktop app records its main and renderer pids; the run stops listing both.
  ownWindows.recordOwnWindowPids([rendererPid], { pid: desktopPid });
  assert.deepEqual(await listedPids(), [42]);
  assert.deepEqual([...ownWindows.recordedOwnWindowPids()].sort(), [desktopPid, rendererPid].sort());
  await cua.shutdownCua();
});

test('a handle listed before its window was known as Wingman\'s is dropped when used, and nothing reaches the driver (#639)', async () => {
  forgetRecords();
  const calls = [];
  cua.installCuaTestDriver(desktopWindows(calls));
  const listed = (await cua.runCuaOperation('list_windows', {})).data.windows;
  const handleOf = (pid) => listed.find(window => window.pid === pid).handle;
  ownWindows.recordOwnWindowPids([rendererPid], { pid: desktopPid });
  for (const pid of [desktopPid, rendererPid]) {
    for (const [operation, args] of [['click', { x: 1, y: 1 }], ['type_text', { text: 'y' }], ['get_window_state', {}]]) {
      const refused = await cua.runCuaOperation(operation, { window: handleOf(pid), ...args });
      assert.deepEqual([refused.not_executed, refused.diagnostic], [true, 'stale_reference'], `${operation} on ${pid}`);
      assert.match(refused.error, /Unknown or expired window handle/);
    }
  }
  assert.deepEqual(calls, []);
  // Another application's window still works.
  assert.equal((await cua.runCuaOperation('click', { window: handleOf(42), x: 1, y: 1 })).ok, true);
  assert.deepEqual(calls, ['click']);
  await cua.shutdownCua();
});

test('own-window records: an exited owner is forgotten, an unreadable record still hides its owner, unreadable records refuse (#639)', async () => {
  forgetRecords();
  const directory = ownWindows.OWN_WINDOWS_DIR;
  fs.mkdirSync(directory, { recursive: true });
  const exited = 3_999_002;
  fs.writeFileSync(join(directory, `${exited}.json`), JSON.stringify({ pid: exited, startedAt: Date.now(), pids: [exited, 42] }));
  // Half-written record of a running owner, and files that are not records.
  fs.writeFileSync(join(directory, `${desktopPid}.json`), '{"pid":');
  fs.writeFileSync(join(directory, 'notes.txt'), '42');
  fs.writeFileSync(join(directory, '0.json'), JSON.stringify({ pids: [42] }));
  const alive = (pid) => pid === desktopPid;
  assert.deepEqual([...ownWindows.recordedOwnWindowPids({ alive })], [desktopPid]);
  assert.equal(fs.existsSync(join(directory, `${exited}.json`)), false, 'the exited owner\'s record is removed');
  // Pids that are not process ids are ignored; the owner itself is always included.
  ownWindows.recordOwnWindowPids([rendererPid, -1, 1.5, 'x', null], { pid: desktopPid });
  assert.deepEqual(JSON.parse(fs.readFileSync(join(directory, `${desktopPid}.json`), 'utf8')).pids, [desktopPid, rendererPid]);
  // The real liveness check agrees for this run: the parent is alive, the made-up pid is not listed.
  cua.installCuaTestDriver(desktopWindows());
  assert.deepEqual(await listedPids(), [42]);
  // Records that cannot be listed: nothing is listed or operated.
  const handle = (await cua.runCuaOperation('list_windows', {})).data.windows[0].handle;
  forgetRecords();
  fs.writeFileSync(directory, 'not a folder');
  try {
    assert.throws(() => ownWindows.recordedOwnWindowPids(), { code: 'ENOTDIR' });
    for (const [operation, args] of [['list_windows', {}], ['click', { window: handle, x: 1, y: 1 }]]) {
      const refused = await cua.runCuaOperation(operation, args);
      assert.equal(refused.not_executed, true, operation);
      assert.match(refused.error, /could not read which windows are its own/, operation);
    }
  } finally { fs.rmSync(directory, { force: true }); }
  assert.deepEqual([...ownWindows.recordedOwnWindowPids()], [], 'no record folder: no Wingman window is open');
  await cua.shutdownCua();
});

test('the desktop app records its own pids when it excludes them, and keeps the record current (#639)', () => {
  forgetRecords();
  const record = () => JSON.parse(fs.readFileSync(join(ownWindows.OWN_WINDOWS_DIR, `${process.pid}.json`), 'utf8'));
  cua.setCuaExcludedPids([]);
  assert.deepEqual(record().pids, [process.pid]);
  cua.setCuaExcludedPids([rendererPid]);
  assert.deepEqual(record().pids, [process.pid, rendererPid]);
  assert.equal(record().pid, process.pid);
  // What any other Wingman process now reads.
  assert.deepEqual([...ownWindows.recordedOwnWindowPids()].sort(), [process.pid, rendererPid].sort());
  // A reloaded page has a new renderer: the old pid is no longer recorded.
  cua.setCuaExcludedPids([rendererPid + 1]);
  assert.deepEqual(record().pids, [process.pid, rendererPid + 1]);
  forgetRecords();
  cua.setCuaExcludedPids([]);
  forgetRecords();
});
