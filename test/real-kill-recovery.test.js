import test from 'node:test';
import assert from 'node:assert/strict';
import { recoveryProcess } from './helpers/recovery-process.js';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { removeTree } from './helpers/fixture-home.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const childRun = recoveryProcess(new URL('./fixtures/recovery-kill-child.js', import.meta.url));

test('SIGKILL after durable pre-dispatch checkpoint preserves unknown effect and monotonic action IDs', async () => {
  const root = mkdtempSync(join(tmpdir(), 'edith-real-kill-'));
  let first, second;
  try {
    first = childRun('hang', root);
    assert.deepEqual(await first.next('dispatched'), { event: 'dispatched' });
    const sessions = join(root, 'home', '.edith', 'sessions');
    const files = readdirSync(sessions).filter(name => name.endsWith('.json'));
    assert.equal(files.length, 1, 'checkpoint must exist before adapter entry');
    const saved = JSON.parse(readFileSync(join(sessions, files[0]), 'utf8'));
    assert.equal(saved.recovery, true);
    assert.equal(saved.owner.pid, first.child.pid);
    assert.equal(saved.taskEvidence.actions.length, 1);
    assert.equal(saved.taskEvidence.actions[0].state, 'outcome_unknown');
    assert.equal(saved.taskEvidence.actions[0].id, `${saved.taskEvidence.taskId}:1`);
    first.child.kill('SIGKILL');
    const death = await first.exit();
    assert.equal(death.signal, 'SIGKILL', death.errors);
    second = childRun('restart', root, files[0].slice(0, -5));
    const resumed = await second.next('restored');
    const completed = await second.exit();
    assert.equal(completed.code, 0, completed.errors);
    assert.equal(resumed.event, 'restored');
    assert.match(resumed.events.join('\n'), /Nothing from it was run again/);
    const { evidence } = resumed;
    assert.equal(evidence.actions[0].state, 'outcome_unknown');
    assert.deepEqual(evidence.actions.map(item => item.id), [`${evidence.taskId}:1`, `${evidence.taskId}:2`], JSON.stringify(resumed));
    assert.equal(evidence.actions[1].name, 'fixture_safe');
    assert.equal(evidence.nextSerial, 2);
    assert.equal(readFileSync(join(root, 'safe-dispatches'), 'utf8'), 'one\n');
    assert.equal(readFileSync(join(root, 'unknown-dispatches'), 'utf8'), 'one\n', 'the unknown operation must never be replayed');
  } finally {
    await Promise.all([first?.stop(), second?.stop()]);
    removeTree(root);
  }
});
