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