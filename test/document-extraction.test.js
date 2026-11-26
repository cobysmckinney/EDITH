import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { TOOL_REGISTRY } from '../src/tools.js';
import { TOOL_DEFINITIONS, getToolEffect } from '../src/tool-definitions.js';

const root = mkdtempSync(join(tmpdir(), 'edith-doc-'));
test.after(() => rmSync(root, { recursive: true, force: true }));
function source(name, content) { const path = join(root, name); writeFileSync(path, content); return path; }
const hash = (value) => createHash('sha256').update(value).digest('hex');

test('text extraction has hashed line provenance and a bounded continuation handle', () => {
  const path = source('lines.txt', 'first\nsecond\nthird');
  const result = TOOL_REGISTRY.extract_document({ path, max_items: 1 });
  assert.equal(result.source_sha256, hash('first\nsecond\nthird'));
  assert.equal(result.format, 'text');
  assert.equal(result.method, 'utf8-lines');
  assert.equal(result.complete, true);
  assert.deepEqual(result.items, [{ line: 1, text: 'first' }]);
  assert.equal(result.has_more, true);
  const next = TOOL_REGISTRY.read_document_excerpt({ handle: result.handle, start: 2, max_items: 2 });
  assert.deepEqual(next.items, [{ line: 2, text: 'second' }, { line: 3, text: 'third' }]);
  assert.equal(next.source_sha256, result.source_sha256);
  assert.equal(next.has_more, false);
  assert.equal(getToolEffect('extract_document'), 'read-only');
  assert.equal(getToolEffect('read_document_excerpt'), 'read-only');
  assert(TOOL_DEFINITIONS.some((item) => item.function.name === 'extract_document'));
});

test('CSV keeps quoted multiline cells, escaped quotes, empty cells and physical row lines', () => {
  const input = 'Name,Note,Amount\r\n"A,B","first\r\nsecond",12\r\n"Q""Z",,0\r\n';
  const result = TOOL_REGISTRY.extract_document({ path: source('table.csv', input), max_items: 1 });
  assert.equal(result.source_sha256, hash(input));
  assert.equal(result.format, 'csv');
  assert.deepEqual(result.header, ['Name', 'Note', 'Amount']);
  assert.deepEqual(result.items, [{ row: 2, start_line: 2, end_line: 3, cells: ['A,B', 'first\r\nsecond', '12'] }]);
  const next = TOOL_REGISTRY.read_document_excerpt({ handle: result.handle, start: 2 });
  assert.deepEqual(next.items, [{ row: 3, start_line: 4, end_line: 4, cells: ['Q"Z', '', '0'] }]);
  assert.equal(next.complete, true);
});

test('malformed, unsupported, binary, oversized and empty input fail or disclose gaps', async () => {
  for (const input of ['a,b\n"unterminated,x', 'a,b\n1', 'a,b\n"x"junk,z']) {
    const result = TOOL_REGISTRY.extract_document({ path: source(`bad-${hash(input)}.csv`, input) });
    assert.equal(result.complete, false);
    assert.match(result.error, /Malformed CSV/);
    assert.equal(result.handle, undefined);
  }
  assert.match(TOOL_REGISTRY.extract_document({ path: source('binary.txt', Buffer.from([0, 1])) }).error, /Binary/);
  assert.match((await TOOL_REGISTRY.extract_document({ path: source('bad.pdf', 'fake') })).error, /Malformed PDF/);
  assert.match(TOOL_REGISTRY.extract_document({ path: source('big.txt', 'x'.repeat(1_000_001)) }).error, /limit/);
  const empty = TOOL_REGISTRY.extract_document({ path: source('empty.csv', '') });
  assert.deepEqual(empty.items, []);
  assert.equal(empty.complete, true);
  assert.deepEqual(empty.warnings, ['No extractable content.']);
});

test('TSV keeps empty columns and text retains blank line locations', () => {
  const tsv = TOOL_REGISTRY.extract_document({ path: source('tab.tsv', 'ID\tValue\n1\t\n2\ttext') });
  assert.deepEqual(tsv.header, ['ID', 'Value']);
  assert.deepEqual(tsv.items.map(item => item.cells), [['1', ''], ['2', 'text']]);
  const text = TOOL_REGISTRY.extract_document({ path: source('blank.md', 'a\n\nb\n') });
  assert.deepEqual(text.items, [{ line: 1, text: 'a' }, { line: 2, text: '' }, { line: 3, text: 'b' }]);
});

test('wide header cannot bypass bounded tool output', () => {
  const result = TOOL_REGISTRY.extract_document({ path: source('wide.csv', `${'h'.repeat(8_000)},${'z'.repeat(8_000)}\n1,2`) });
  assert(result.error || JSON.stringify(result).length <= 12_500);
});

test('excerpt rejects changed sources, cancellation and invalid bounds without leaking content', () => {
  const path = source('private.txt', 'SENSITIVE CONTENT');
  const original = TOOL_REGISTRY.extract_document({ path });
  writeFileSync(path, 'ALTERED SENSITIVE CONTENT');
  assert.match(TOOL_REGISTRY.read_document_excerpt({ handle: original.handle }).error, /Source changed/);
  const cancelled = new AbortController(); cancelled.abort();
  for (const result of [TOOL_REGISTRY.extract_document({ path }, { signal: cancelled.signal }),
    TOOL_REGISTRY.read_document_excerpt({ handle: original.handle }, { signal: cancelled.signal }),
    TOOL_REGISTRY.extract_document({ path, max_items: 10_001 })]) {
    assert.equal(result.complete, false);
    assert.doesNotMatch(JSON.stringify(result), /SENSITIVE/);
  }
});
