import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { removeTree } from './helpers/fixture-home.js';
const fixture = new URL('./fixtures/steering-kill-child.js', import.meta.url);
function childRun(phase, root, recoveryId = '') {
  const child = fork(fixture, [phase, root, recoveryId], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], execArgv: [] });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk.toString(); });
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal, errors })));
  const messages = [], waiters = [];
  child.on('message', message => { const waiter = waiters.shift(); if (waiter) waiter(message); else messages.push(message); });
  const next = () => messages.length ? Promise.resolve(messages.shift()) : new Promise(resolve => waiters.push(resolve));
  return { child, exit, next };
}
function bounded(promise) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('Steering child timed out')), 15_000).unref())]);
}
for (const state of ['queued', 'applied']) {
  test(`SIGKILL restores ${state} correction and rejects old proposal on explicit continuation`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'edith-steering-kill-'));
    let first, second;
    try {
      first = childRun(state, root);
      assert.deepEqual(await bounded(first.next()), { event: 'inference' });
      const received = first.next(); first.child.send('update');
      const update = await bounded(received);
      assert.equal(update.event, 'received');
      assert.equal(update.update.status, 'received');
      if (state === 'applied') {
        const next = first.next(); first.child.send('release');
        assert.deepEqual(await bounded(next), { event: 'released' });
        assert.deepEqual(await bounded(Promise.race([first.next(), first.exit.then(exit => { throw new Error(`Child exited before applied inference: ${JSON.stringify(exit)}`); })])), { event: 'applied-inference' });
      }
      const sessions = join(root, 'home', '.edith', 'sessions');
      const files = readdirSync(sessions).filter(name => name.endsWith('.json'));
      assert.equal(files.length, 1);
      const saved = JSON.parse(readFileSync(join(sessions, files[0]), 'utf8'));
      assert.equal(saved.owner.pid, first.child.pid);
      assert.equal(saved.taskUpdate.status, state === 'queued' ? 'received' : 'applied');
      assert.equal(saved.taskUpdate.taskId, update.taskId);
      assert.equal(saved.taskUpdate.text, 'Use corrected destination');
      assert.equal(saved.taskEvidence.actions.length, 0, 'old model proposal never dispatched');
      first.child.kill('SIGKILL');
      assert.equal((await bounded(first.exit)).signal, 'SIGKILL');
      second = childRun('restart', root, files[0].slice(0, -5));
      const resumed = await bounded(second.next());
      const completed = await bounded(second.exit);
      assert.equal(completed.code, 0, completed.errors);
      assert.equal(resumed.event, 'restored');
      assert.equal(resumed.before.status, state === 'queued' ? 'received' : 'applied');
      assert.equal(resumed.after.status, 'applied');
      assert.equal(resumed.evidence.taskId, update.taskId);
      assert.deepEqual(resumed.evidence.actions.map(action => action.name), ['corrected_action']);
      assert.match(resumed.events.join('\n'), /Nothing from it was run again/);
      assert.equal(existsSync(join(root, 'stale_action-dispatches')), false);
      assert.equal(readFileSync(join(root, 'corrected_action-dispatches'), 'utf8'), 'one\n');
    } finally {
      first?.child.kill('SIGKILL'); second?.child.kill('SIGKILL');
      removeTree(root);
    }
  });
}
