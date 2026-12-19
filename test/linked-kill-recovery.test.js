import test from 'node:test';
import assert from 'node:assert/strict';
import { recoveryProcess } from './helpers/recovery-process.js';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { removeTree } from './helpers/fixture-home.js';
const run = recoveryProcess(new URL('./fixtures/linked-kill-child.js', import.meta.url));

for (const mode of ['native', 'bridge']) test(`${mode} kill after linked checkpoint before receipt refuses replay and preserves zero applied`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'edith-linked-kill-'));
  let first, second;
  try {
    first = run('hang', root, '', mode);
    assert.deepEqual(await first.next('checkpoint-window'), { event: 'checkpoint-window' });
    const dir = join(root, 'home', '.edith', 'sessions');
    const files = readdirSync(dir).filter(name => name.endsWith('.json'));
    assert.equal(files.length, 1);
    const saved = JSON.parse(readFileSync(join(dir, files[0]), 'utf8'));
    assert.equal(saved.taskBatch.rows[0].effect.actionId, saved.taskEvidence.actions[0].id);
    assert.equal(saved.taskBatch.rows[0].effect.state, 'unknown');
    assert.equal(saved.taskEvidence.actions[0].state, 'outcome_unknown');
    first.child.kill('SIGKILL');
    assert.equal((await first.exit()).signal, 'SIGKILL');
    second = run('restart', root, files[0].slice(0, -5), mode);
    const result = await second.next('restored');
    assert.equal((await second.exit()).code, 0, JSON.stringify(result));
    assert.equal(result.event, 'restored');
    assert.equal(result.exists, false);
    assert.equal(result.calls, 1, 'retry proposed but never dispatched');
    assert.deepEqual(result.state.taskEvidence.actions.map(action => action.id), [saved.taskEvidence.actions[0].id]);
    assert.equal(result.state.taskBatch.rows[0].effect.state, 'unknown');
    const { accountBatch } = await import('../src/features/batch-accounting.js');
    assert.deepEqual(accountBatch(result.state.taskBatch), { collected: 1, interpreted: 1, proposed: 1, applied: 0, verified: 0, deferred: 0, untouched: 0 });
  } finally {
    await Promise.all([first?.stop(), second?.stop()]);
    removeTree(root);
  }
});
