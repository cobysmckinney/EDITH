import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fixturePath = new URL('./fixtures/scheduler-kill-child.js', import.meta.url);
function launch(home, mode) {
  const child = fork(fixturePath, [mode], { env: { ...process.env, HOME: home, USERPROFILE: home }, silent: true });
  const messages = [];
  child.on('message', message => messages.push(message));
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { child, messages, exited };
}
function waitFor(run, type) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${type}; messages ${JSON.stringify(run.messages)}`)), 5000);
    const poll = () => {
      const found = run.messages.find(message => message.type === type);
      if (found) { clearTimeout(timeout); resolve(found); }
      else setTimeout(poll, 10);
    };
    poll();
  });
}

test('SIGKILL retains the claimed slot and stale lock; contenders cannot replay', async () => {
  const root = mkdtempSync(join(tmpdir(), 'edith-scheduler-kill-'));
  const home = join(root, 'home');
  const config = join(home, '.edith');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'schedule.json'), JSON.stringify({ jobs: [{ id: 'kill-fixture', name: 'Research', schedule: 'every 1h', prompt: 'read only', enabled: true,
    next_run_at: new Date(Date.now() - 60000).toISOString(), last_run_at: null, runs: 0 }] }));
  const owner = launch(home, 'active');
  try {
    await waitFor(owner, 'entered');
    const concurrent = launch(home, 'contender');
    const first = await waitFor(concurrent, 'done');
    assert.equal(first.job.last_status, 'running');
    assert.equal(concurrent.messages.some(message => message.type === 'duplicate'), false);
    await concurrent.exited;
    owner.child.kill('SIGKILL');
    assert.equal((await owner.exited).signal, 'SIGKILL');
    const restart = launch(home, 'contender');
    const second = await waitFor(restart, 'done');
    assert.equal(second.job.last_status, 'running');
    assert.equal(second.status.blocked, true);
    assert.equal(second.job.runs, 0);
    assert.equal(restart.messages.some(message => message.type === 'duplicate'), false);
    await restart.exited;
    assert.equal(JSON.parse(readFileSync(join(config, 'schedule.json'), 'utf8')).jobs[0].last_status, 'running');
    assert.equal(JSON.parse(readFileSync(join(config, 'scheduler.lock'), 'utf8')).pid, owner.child.pid);
    // The fixture has no surviving job child. Only now emulate an operator's
    // inspected/manual lock clearance; the already claimed slot stays spent.
    rmSync(join(config, 'scheduler.lock'));
    const recovered = launch(home, 'contender');
    await waitFor(recovered, 'done');
    assert.equal(recovered.messages.some(message => message.type === 'duplicate'), false);
    await recovered.exited;
    assert.equal(JSON.parse(readFileSync(join(config, 'schedule.json'), 'utf8')).jobs[0].runs, 0);
  } finally { owner.child.kill('SIGKILL'); rmSync(root, { recursive: true, force: true }); }
});

test('concurrent stale-owner contenders retain the original lock and never dispatch the slot', async () => {
  const root = mkdtempSync(join(tmpdir(), 'edith-scheduler-stale-'));
  const home = join(root, 'home');
  const config = join(home, '.edith');
  mkdirSync(config, { recursive: true });
  const lock = { pid: 2147483647, owner: 'dead-owner', started: '2000-01-01T00:00:00.000Z' };
  writeFileSync(join(config, 'scheduler.lock'), JSON.stringify(lock));
  writeFileSync(join(config, 'schedule.json'), JSON.stringify({ jobs: [{ id: 'race-fixture', name: 'Research', schedule: 'every 1h', prompt: 'read only', enabled: true,
    next_run_at: new Date(Date.now() - 60000).toISOString(), last_run_at: null, runs: 0 }] }));
  const contenders = Array.from({ length: 8 }, () => launch(home, 'contender'));
  try {
    await Promise.all(contenders.map(run => waitFor(run, 'done')));
    await Promise.all(contenders.map(run => run.exited));
    assert.deepEqual(JSON.parse(readFileSync(join(config, 'scheduler.lock'), 'utf8')), lock);
    assert.equal(contenders.some(run => run.messages.some(message => message.type === 'duplicate')), false);
    assert.equal(JSON.parse(readFileSync(join(config, 'schedule.json'), 'utf8')).jobs[0].runs, 0);
  } finally {
    for (const run of contenders) run.child.kill('SIGKILL');
    rmSync(root, { recursive: true, force: true });
  }
});

test('SIGKILL of scheduled child owner closes the IPC fence before the orphan effect', async () => {
  const root = mkdtempSync(join(tmpdir(), 'edith-scheduler-orphan-'));
  const effect = join(root, 'effect');
  const owner = fork(fixturePath, ['child-owner', effect], { silent: true });
  const armed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Child never armed')), 5000);
    owner.on('message', message => { if (message.type === 'armed') { clearTimeout(timer); resolve(message); } });
  });
  let grandchild;
  try {
    grandchild = (await armed).pid;
    owner.kill('SIGKILL');
    await new Promise(resolve => owner.once('exit', resolve));
    await new Promise(resolve => setTimeout(resolve, 750));
    assert.equal(existsSync(effect), false);
    assert.throws(() => process.kill(grandchild, 0), { code: 'ESRCH' });
  } finally {
    owner.kill('SIGKILL');
    if (grandchild) { try { process.kill(grandchild, 'SIGKILL'); } catch {} }
    rmSync(root, { recursive: true, force: true });
  }
});
