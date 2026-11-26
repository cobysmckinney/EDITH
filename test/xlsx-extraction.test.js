import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { TOOL_REGISTRY } from '../src/tools.js';
import { xlsxZip } from './fixtures/xlsx-package.js';
import { readFileSync } from 'node:fs';
import { zipParts } from '../src/docx-extraction.js';
import { docxZip } from './fixtures/docx-package.js';
const root = mkdtempSync(join(tmpdir(), 'edith-xlsx-'));
test.after(() => rmSync(root, { recursive: true, force: true }));
const XML = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKGREL = 'http://schemas.openxmlformats.org/package/2006/relationships';
function source(name, bytes) { const path = join(root, name); writeFileSync(path, bytes); return path; }
test('XLSX preserves sheet identities, exact addresses and cell kinds across pages', () => {
  const bytes = xlsxZip([
    '<row r="3"><c r="B3" t="inlineStr"><is><t>Label</t></is></c><c r="D3"><v>1.234567890123456789</v></c><c r="F3" t="b"><v>1</v></c><c r="G3"><f>D3*2</f><v>2.469</v></c><c r="H3"><f>NOW()</f></c></row>',
    '<row r="9"><c r="AA9" t="inlineStr"><is><t>Other</t></is></c></row>',
  ]);
  const first = TOOL_REGISTRY.extract_document({ path: source('data.xlsx', bytes), max_items: 2 });
  assert.equal(first.source_sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(first.format, 'xlsx'); assert.equal(first.method, 'bounded-ooxml');
  assert.equal(first.complete, true); assert.equal(first.total_items, 6);
  assert.deepEqual(first.items, [
    { sheet: 'First', sheet_index: 1, address: 'B3', row: 3, column: 'B', kind: 'text', value: 'Label' },
    { sheet: 'First', sheet_index: 1, address: 'D3', row: 3, column: 'D', kind: 'number', value: '1.234567890123456789' },
  ]);
  const rest = TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, start: 3, max_items: 4 });
  assert.deepEqual(rest.items.map(x => [x.sheet, x.address, x.kind]), [['First','F3','boolean'], ['First','G3','formula'], ['First','H3','formula'], ['Second','AA9','text']]);
  assert.deepEqual(rest.items[2], { sheet: 'First', sheet_index: 1, address: 'H3', row: 3, column: 'H', kind: 'formula', formula: 'NOW()', cached_value: null, cached_kind: null });
  assert.equal(rest.items[3].sheet_index, 2);
  assert(rest.warnings.some(x => /cached|recalculat/i.test(x)));
  assert.equal(rest.has_more, false); assert.equal(rest.source_sha256, first.source_sha256);
  writeFileSync(join(root, 'data.xlsx'), xlsxZip([]));
  assert.match(TOOL_REGISTRY.read_document_excerpt({ handle: first.handle }).error, /Source changed/);
});

test('XLSX empty sheets and shared strings have explicit provenance', () => {
  const bytes = xlsxZip(['', '<row r="2"><c r="C2" t="s"><v>0</v></c></row>'], {
    'xl/sharedStrings.xml': `<sst xmlns="${XML}"><si><r><t>A</t></r><r><t>B</t></r></si></sst>`,
  });
  const result = TOOL_REGISTRY.extract_document({ path: source('shared.xlsx', bytes) });
  assert.deepEqual(result.items, [{ sheet: 'Second', sheet_index: 2, address: 'C2', row: 2, column: 'C', kind: 'text', value: 'AB' }]);
  assert(result.warnings.some(x => /empty sheet/i.test(x)));
  const empty = TOOL_REGISTRY.extract_document({ path: source('empty.xlsx', xlsxZip([''])) });
  assert.deepEqual(empty.items, []); assert.equal(empty.complete, true);
});

test('library-generated styled XLSX extracts cells without interpreting styles', () => {
  const path = join(import.meta.dirname, 'fixtures/openpyxl-styled.xlsx');
  const result = TOOL_REGISTRY.extract_document({ path });
  assert.equal(result.complete, true, JSON.stringify(result));
  assert.deepEqual(result.items.map(({ sheet, address, kind, value }) => [sheet, address, kind, value]),
    [['Styled', 'B2', 'text', 'Library cell'], ['Styled', 'C2', 'number', '42']]);
  assert(result.warnings.some(w => /format|date/i.test(w)));
});
test('library-generated XLSX cannot launder macro or external-link relationship into accepted styles', () => {
  const base = readFileSync(join(import.meta.dirname, 'fixtures/openpyxl-styled.xlsx'));
  const zip = zipParts(base, () => {});
  const parts = Object.fromEntries(zip.names.map(name => [name, zip.read(name)]));
  const macro = docxZip({ ...parts, 'xl/vbaProject.bin': 'macro' });
  const rel = 'xl/_rels/workbook.xml.rels';
  const external = docxZip({ ...parts, [rel]: parts[rel].replace('</Relationships>',
    '<Relationship Id="external" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/externalLink" Target="https://example.invalid/data" TargetMode="External"/></Relationships>') });
  for (const [i, bytes] of [macro, external].entries()) {
    const result = TOOL_REGISTRY.extract_document({ path: source(`styled-unsafe-${i}.xlsx`, bytes) });
    assert.equal(result.complete, false);
    assert.equal(result.handle, undefined);
  }
});
test('XLSX rejects unsafe packages, invalid coordinates and bombs without handles', () => {
  const cases = [
    Buffer.from('not zip'),
    xlsxZip([''], { 'xl/vbaProject.bin': 'macro' }),
    xlsxZip([''], { 'xl/externalLinks/externalLink1.xml': 'link' }),
    xlsxZip([''], { '../evil': 'unsafe' }),
    xlsxZip([''], { 'xl/sharedStrings.xml': `<sst xmlns="${XML}">${' '.repeat(8_000_000)}</sst>` }),
    xlsxZip(['<row r="1"><c r="A2"><v>4</v></c></row>']),
    xlsxZip(['<row r="1"><c r="A1"><v>4</v></c><c r="A1"><v>5</v></c></row>']),
    xlsxZip(['<row r="1"><c r="A1"><v>not-number</v></c></row>']),
    xlsxZip(['<row r="1"><c r="A1"><v>4</v>']),
    xlsxZip(['<!DOCTYPE worksheet [<!ENTITY x "bad">]>']),
    xlsxZip(['<row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c></row>'], { 'xl/styles.xml': '<styleSheet/>' }),
    xlsxZip(['<row r="1"><c r="XFE1"><v>1</v></c></row>']),
  ];
  for (const [i, bytes] of cases.entries()) {
    const result = TOOL_REGISTRY.extract_document({ path: source(`unsafe-${i}.xlsx`, bytes) });
    assert.equal(result.complete, false, `case ${i}: ${JSON.stringify(result)}`);
    assert.equal(result.handle, undefined);
  }
});

test('XLSX rejects misplaced cell structures and unreferenced worksheet parts', () => {
  const xml = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const misplaced = xlsxZip([''], { 'xl/worksheets/sheet1.xml': `<worksheet xmlns="${xml}"><c r="A1"><v>7</v></c><sheetData/></worksheet>` });
  const extra = xlsxZip([''], { 'xl/worksheets/sheet2.xml': `<worksheet xmlns="${xml}"><sheetData/></worksheet>` });
  for (const [i, bytes] of [misplaced, extra].entries()) {
    assert.equal(TOOL_REGISTRY.extract_document({ path: source(`misplaced-${i}.xlsx`, bytes) }).complete, false);
  }
});

test('XLSX bounds aggregate rich inline cell text across runs', () => {
  const text = 'x'.repeat(5_000);
  const bytes = xlsxZip([`<row r="1"><c r="A1" t="inlineStr"><is><r><t>${text}</t></r><r><t>${text}</t></r></is></c></row>`]);
  assert.equal(TOOL_REGISTRY.extract_document({ path: source('rich-too-long.xlsx', bytes) }).complete, false);
});

test('XLSX refuses workbook external-reference declarations even without an external part', () => {
  const xml = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const body = `<workbook xmlns="${xml}" xmlns:r="${rel}"><sheets><sheet name="First" sheetId="1" r:id="rId1"/></sheets><externalReferences><externalReference r:id="bad"/></externalReferences></workbook>`;
  const bytes = xlsxZip([''], { 'xl/workbook.xml': body });
  assert.equal(TOOL_REGISTRY.extract_document({ path: source('external-declaration.xlsx', bytes) }).complete, false);
});

test('XLSX refuses external workbook relationships and cancellation without leaking values', () => {
  const rel = `<Relationships xmlns="${PKGREL}"><Relationship Id="rId1" Type="${REL}/worksheet" Target="https://private.example" TargetMode="External"/></Relationships>`;
  const bytes = xlsxZip([''], { 'xl/_rels/workbook.xml.rels': rel });
  assert.equal(TOOL_REGISTRY.extract_document({ path: source('external.xlsx', bytes) }).complete, false);
  const abort = new AbortController(); abort.abort();
  const cancelled = TOOL_REGISTRY.extract_document({ path: source('cancel.xlsx', xlsxZip()) }, { signal: abort.signal });
  assert.match(cancelled.error, /cancelled/);
  assert(!JSON.stringify(cancelled).includes('Hello'));
});
