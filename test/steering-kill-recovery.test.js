import test from 'node:test';
import assert from 'node:assert/strict';
import { recoveryProcess } from './helpers/recovery-process.js';
import { mkdtempSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { removeTree } from './helpers/fixture-home.js';
const childRun = recoveryProcess(new URL('./fixtures/steering-kill-child.js', import.meta.url));

for (const state of ['queued', 'applied']) {
  test(`SIGKILL restores ${state} correction and rejects old proposal on explicit continuation`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'edith-steering-kill-'));
    let first, second;
    try {
      first = childRun(state, root);
      assert.deepEqual(await first.next('inference'), { event: 'inference' });
      first.child.send('update');
      const update = await first.next('received');
      assert.equal(update.event, 'received');
      assert.equal(update.update.status, 'received');
      if (state === 'applied') {
        first.child.send('release');
        assert.deepEqual(await first.next('released'), { event: 'released' });
        assert.deepEqual(await first.next('applied-inference'), { event: 'applied-inference' });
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
      assert.equal((await first.exit()).signal, 'SIGKILL');
      second = childRun('restart', root, files[0].slice(0, -5));
      const resumed = await second.next('restored');
      const completed = await second.exit();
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
      await Promise.all([first?.stop(), second?.stop()]);
      removeTree(root);
    }
  });
}
