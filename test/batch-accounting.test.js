import test from 'node:test';
import assert from 'node:assert/strict';
import { createBatch, interpretBatch, accountBatch, validateBatch, resumeBatch } from '../src/features/batch-accounting.js';

const source = [{ id: 'a', content: 'one' }, { id: 'b', content: 'two' }, { id: 'c', content: 'three' }];
const start = () => createBatch({ taskId: 'task-1', methodVersion: 'triage-v1', parameters: { scope: 'inbox' }, source });

test('host preserves source order and revision, accepts reordered exact model coverage and counts stages', () => {
  const initial = start();
  assert.deepEqual(initial.sourceIds, ['a', 'b', 'c']);
  assert.match(initial.inputRevision, /^[a-f0-9]{64}$/);
  assert.match(initial.batchId, /^[a-f0-9-]{36}$/);
  assert.notEqual(initial.batchId, start().batchId);
  assert.equal(Object.isFrozen(initial.sourceIds), true);
  const interpreted = interpretBatch(initial, ['a', 'b', 'c'], { results: [
    { id: 'c', decision: 'defer' }, { id: 'b', decision: 'propose', label: 'reply' }, { id: 'a', decision: 'propose', label: 'archive' },
  ] });
  assert.deepEqual(interpreted.rows.map(row => row.id), ['a', 'b', 'c']);
  assert.deepEqual(accountBatch(interpreted), { collected: 3, interpreted: 3, proposed: 2, applied: 0, verified: 0, deferred: 1, untouched: 0 });
});

test('missing, duplicate, unexpected, malformed and capped responses reject atomically', () => {
  const initial = start();
  const cases = [
    { results: [{ id: 'a', decision: 'defer' }] },
    { results: [{ id: 'a', decision: 'defer' }, { id: 'a', decision: 'defer' }, { id: 'c', decision: 'defer' }] },
    { results: [{ id: 'a', decision: 'defer' }, { id: 'b', decision: 'defer' }, { id: 'z', decision: 'defer' }] },
    { results: [{ id: 'a', decision: 'defer' }, { id: 'b', decision: 'propose' }, { id: 'c', decision: 'defer' }] },
    { results: [{ id: 'a', decision: 'defer' }, { id: 'b', decision: 'defer' }, { id: 'c', decision: 'defer' }], total: 3 },
    { results: 'not an array' },
  ];
  for (const response of cases) assert.throws(() => interpretBatch(initial, ['a', 'b', 'c'], response), /batch|coverage|schema/i);
  assert.equal(accountBatch(initial).untouched, 3);
});

test('a response cannot interpret IDs outside the requested window or overwrite completed rows', () => {
  const initial = start();
  assert.throws(() => interpretBatch(initial, ['a'], { results: [{ id: 'b', decision: 'defer' }] }), /coverage/i);
  const next = interpretBatch(initial, ['a'], { results: [{ id: 'a', decision: 'defer' }] });
  assert.throws(() => interpretBatch(next, ['a'], { results: [{ id: 'a', decision: 'defer' }] }), /interpreted/i);
  assert.deepEqual(accountBatch(next), { collected: 3, interpreted: 1, proposed: 0, applied: 0, verified: 0, deferred: 1, untouched: 2 });
});

test('source edits, parameters and method changes prevent resume without erasing prior output', () => {
  const prior = interpretBatch(start(), ['a'], { results: [{ id: 'a', decision: 'defer' }] });
  for (const change of [
    { source: [{ id: 'a', content: 'changed' }, ...source.slice(1)] },
    { parameters: { scope: 'other' } }, { methodVersion: 'triage-v2' }, { taskId: 'task-2' },
  ]) assert.throws(() => resumeBatch(prior, { taskId: 'task-1', methodVersion: 'triage-v1', parameters: { scope: 'inbox' }, source, ...change }), /mismatch/i);
  assert.equal(resumeBatch(prior, { taskId: 'task-1', methodVersion: 'triage-v1', parameters: { scope: 'inbox' }, source }).rows[0].decision, 'defer');
});

test('restored ledger rejects cursor/output disagreement and forged revision', () => {
  const state = interpretBatch(start(), ['a'], { results: [{ id: 'a', decision: 'defer' }] });
  assert.throws(() => validateBatch({ ...state, cursor: 2 }), /cursor/i);
  assert.throws(() => validateBatch({ ...state, inputRevision: '0'.repeat(64) }), /revision/i);
  assert.throws(() => validateBatch({ ...state, rows: [] }), /rows/i);
});
