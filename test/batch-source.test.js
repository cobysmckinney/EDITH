import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collectCsvBatch } from '../src/document-extraction.js';

test('collect exact bounded CSV IDs with original source hash and refuse edits', () => {
  const dir = mkdtempSync(join(tmpdir(), 'edith-batch-'));
  try {
    const path = join(dir, 'rows.csv');
    writeFileSync(path, 'id,text\na,"one\ntwo"\nb,three\n');
    const first = collectCsvBatch({ path, id_column: 'id' });
    assert.equal(first.source.length, 2);
    assert.deepEqual(first.source.map(row => row.id), ['a', 'b']);
    assert.match(first.sha, /^[a-f0-9]{64}$/);
    assert.match(first.source[0].content, /one\\ntwo/);
    writeFileSync(path, 'id,text\na,changed\nb,three\n');
    assert.notEqual(collectCsvBatch({ path, id_column: 'id' }).sha, first.sha);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CSV batch refuses duplicate IDs, missing ID column and more than 100 rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'edith-batch-'));
  try {
    const path = join(dir, 'rows.csv');
    for (const [text, column] of [['id,text\na,x\na,y\n', 'id'], ['other,text\na,x\n', 'id'],
      [`id,text\n${Array.from({ length: 101 }, (_, i) => `r${i},x`).join('\n')}\n`, 'id']]) {
      writeFileSync(path, text);
      assert.throws(() => collectCsvBatch({ path, id_column: column }));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a refused batch call says what was wrong with it', async () => {
  const { default: feature } = await import('../src/features/batch-ledger.js');
  const dir = mkdtempSync(join(tmpdir(), 'edith-batch-'));
  try {
    const path = join(dir, 'rows.csv');
    const context = () => ({ taskId: 'task-1', signal: new AbortController().signal, state: {} });
    const begin = (text, overrides = {}, at = context()) => {
      writeFileSync(path, text);
      return feature.handlers.batch_begin({ path, id_column: 'id', method_version: 'v1', parameters: '{}', ...overrides }, at);
    };
    const hundredAndOne = `id,text\n${Array.from({ length: 101 }, (_, i) => `r${i},x`).join('\n')}\n`;
    for (const [result, reason] of [
      [begin(hundredAndOne), /unique CSV header and at most 100 data rows/],
      [begin('id,text\na b,x\n'), /invalid or duplicate source IDs/],
      [begin('id,id\na,x\n'), /unique CSV header/],
      [begin('other,text\na,x\n'), /ID column is missing/],
      [begin('id,text\na,"x\n'), /Malformed CSV: unclosed quote near line 2/],
      [begin('id,text\na,x\n', { parameters: '{' }), /Invalid batch parameters: not valid JSON/],
      [begin('id,text\na,x\n', { parameters: 7 }), /Invalid batch parameters/],
      [begin('id,text\na,x\n', { path: join(dir, 'missing.csv') }), /ENOENT|no such file/i],
    ]) {
      assert.match(result.error, reason);
      assert.match(result.error, /\. Batch not started; no state changed\.$/);
    }
    // The other tools name their own outcome.
    const started = context();
    assert.equal(begin('id,text\na,x\n', {}, started).action, 'batch_started');
    const args = { path, id_column: 'id', method_version: 'v1', parameters: '{}' };
    assert.equal(feature.handlers.batch_report({ ...args, revision: 'wrong' }, started).error, 'Batch revision mismatch. Batch not reported; no state changed.');
    assert.equal(feature.handlers.batch_read({ ...args, revision: 'wrong', start: 1 }, started).error, 'Invalid batch read. Batch page not read; no state changed.');
    assert.match(feature.handlers.batch_interpret({ ...args, revision: 'wrong', max_items: 1 }, started).error, /^Batch revision mismatch\. Batch interpretation invalid; no state changed\.$/);
    // Cancellation is not a mismatch: it is left for the dispatcher to report.
    const controller = new AbortController();
    controller.abort(new Error('stopped by the user'));
    assert.throws(() => begin('id,text\na,x\n', {}, { taskId: 'task-1', signal: controller.signal, state: {} }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});