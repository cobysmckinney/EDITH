import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTree } from './helpers/fixture-home.js';

const fixturePath = new URL('./fixtures/scheduler-kill-child.js', import.meta.url);
function launch(home, mode) {
  const child = fork(fixturePath, [mode], { env: { ...process.env, HOME: home, USERPROFILE: home }, silent: true });
  const messages = [];
  child.on('message', message => messages.push(message));
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { child, messages, exited };
}
// Several concurrent contenders start full runtimes. A short polling loop
// could time out under load and keep the test process alive indefinitely.
function waitFor(run, type) {
  const arrived = run.messages.find(message => message.type === type);
  if (arrived) return Promise.resolve(arrived);
  return new Promise((resolve, reject) => {
    const finish = (error, message) => {
      clearTimeout(timer);
      run.child.off('message', received);
      run.child.off('error', finish);
      error ? reject(error) : resolve(message);
    };
    const received = message => { if (message.type === type) finish(null, message); };
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for ${type}`)), 45_000);
    run.child.on('message', received);
    run.child.once('error', finish);
    run.exited.then(({ code, signal }) => finish(new Error(`Fixture exited before ${type} (${signal ?? code})`)));
  });
}

test('SIGKILL spends the claimed slot; a contender reclaims the dead lock, marks the job interrupted and never replays it', async () => {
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
    assert.equal(JSON.parse(readFileSync(join(config, 'scheduler.lock'), 'utf8')).pid, owner.child.pid);
    const restart = launch(home, 'contender');
    const second = await waitFor(restart, 'done');
    // The dead owner had no surviving job child, so its lock is reclaimed and
    // the slot it claimed is recorded as interrupted rather than re-run.
    assert.equal(second.job.last_status, 'Interrupted');
    assert.match(second.job.last_error, /not retried/);
    assert.equal(second.status.blocked, false);
    assert.equal(second.status.self, true);
    assert.equal(second.job.runs, 0);
    assert.ok(Date.parse(second.job.next_run_at) > Date.now());
    assert.equal(restart.messages.some(message => message.type === 'duplicate'), false);
    await restart.exited;
    assert.equal(existsSync(join(config, 'scheduler.lock')), false);
    const recovered = launch(home, 'contender');
    await waitFor(recovered, 'done');
    assert.equal(recovered.messages.some(message => message.type === 'duplicate'), false);
    await recovered.exited;
    assert.equal(JSON.parse(readFileSync(join(config, 'schedule.json'), 'utf8')).jobs[0].runs, 0);
  } finally { owner.child.kill('SIGKILL'); removeTree(root); }
});

test('concurrent stale-owner contenders: exactly one reclaims the dead lock and the due slot dispatches once', async () => {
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
    const dispatches = contenders.flatMap(run => run.messages.filter(message => message.type === 'duplicate'));
    assert.equal(dispatches.length, 1);
    assert.equal(existsSync(join(config, 'scheduler.lock')), false);
    const job = JSON.parse(readFileSync(join(config, 'schedule.json'), 'utf8')).jobs[0];
    assert.equal(job.runs, 1);
    assert.equal(job.last_status, 'Finished');
  } finally {
    for (const run of contenders) run.child.kill('SIGKILL');
    removeTree(root);
  }
});

test('a dead owner whose job child is still alive stays blocked with a reason; reclaim follows once the child exits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'edith-scheduler-orphan-lock-'));
  const home = join(root, 'home');
  const config = join(home, '.edith');
  mkdirSync(config, { recursive: true });
  const orphan = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    writeFileSync(join(config, 'scheduler.lock'), JSON.stringify({ pid: 2147483647, owner: 'dead-owner', started: new Date().toISOString() }));
    writeFileSync(join(config, 'schedule.json'), JSON.stringify({ jobs: [{ id: 'orphan-fixture', name: 'Research', schedule: 'every 1h', prompt: 'read only', enabled: true, // markStarted already advanced the slot
      next_run_at: new Date(Date.now() + 3600000).toISOString(), last_run_at: new Date().toISOString(), last_status: 'running', runs: 0,
      child_pid: orphan.pid, child_started: Date.now() }] }));
    const blocked = launch(home, 'contender');
    const first = await waitFor(blocked, 'done');
    await blocked.exited;
    assert.equal(first.status.blocked, true);
    assert.match(first.status.reason, new RegExp(`pid ${orphan.pid}`));
    assert.equal(first.job.last_status, 'running');
    assert.equal(blocked.messages.some(message => message.type === 'duplicate'), false);
    orphan.kill('SIGKILL');
    await new Promise(resolve => orphan.once('exit', resolve));
    const reclaimed = launch(home, 'contender');
    const second = await waitFor(reclaimed, 'done');
    await reclaimed.exited;
    assert.equal(second.job.last_status, 'Interrupted');
    assert.equal(second.job.child_pid, undefined);
    assert.equal(second.status.self, true);
    // The interrupted slot is spent; it is not replayed.
    assert.equal(reclaimed.messages.some(message => message.type === 'duplicate'), false);
  } finally {
    orphan.kill('SIGKILL');
    removeTree(root);
  }
});

test('SIGKILL of scheduled child owner closes the IPC fence before the orphan effect', async () => {
  const root = mkdtempSync(join(tmpdir(), 'edith-scheduler-orphan-'));
  const effect = join(root, 'effect');
  const owner = fork(fixturePath, ['child-owner', effect], { silent: true });
  const armed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Child never armed')), 30_000);
    owner.on('message', message => { if (message.type === 'armed') { clearTimeout(timer); resolve(message); } });
  });
  let grandchild;
  try {
    grandchild = (await armed).pid;
    owner.kill('SIGKILL');
    await new Promise(resolve => owner.once('exit', resolve));
    writeFileSync(effect + '.due', '');
    await new Promise(resolve => setTimeout(resolve, 750));
    assert.equal(existsSync(effect), false);
    assert.throws(() => process.kill(grandchild, 0), { code: 'ESRCH' });
  } finally {
    owner.kill('SIGKILL');
    if (grandchild) { try { process.kill(grandchild, 'SIGKILL'); } catch {} }
    removeTree(root);
  }
});
