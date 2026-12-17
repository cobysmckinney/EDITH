import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { TOOL_REGISTRY } from '../src/tools.js';
import { xlsxZip } from './fixtures/xlsx-package.js';
import { readFileSync } from 'node:fs';
import { zipParts } from '../src/ooxml-package.js';
import { docxZip } from './fixtures/docx-package.js';
const root = mkdtempSync(join(tmpdir(), 'edith-xlsx-'));
// The moved tests name this folder workspace (file()) or fixture.
const workspace = root;
const fixture = root;
test.after(() => rmSync(root, { recursive: true, force: true }));
const XML = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKGREL = 'http://schemas.openxmlformats.org/package/2006/relationships';
function source(name, bytes) { const path = join(root, name); writeFileSync(path, bytes); return path; }
test('XLSX preserves sheet identities, rows, columns and cell values across pages', () => {
  const bytes = xlsxZip([
    '<row r="3"><c r="B3" t="inlineStr"><is><t>Label</t></is></c><c r="D3"><v>1.234567890123456789</v></c><c r="F3" t="b"><v>1</v></c><c r="G3"><f>D3*2</f><v>2.469</v></c><c r="H3"><f>NOW()</f></c></row>',
    '<row r="9"><c r="AA9" t="inlineStr"><is><t>Other</t></is></c></row>',
  ]);
  const first = TOOL_REGISTRY.extract_document({ path: source('data.xlsx', bytes), max_items: 1 });
  assert.equal(first.source_sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(first.format, 'xlsx'); assert.equal(first.method, 'bounded-ooxml');
  assert.equal(first.complete, true); assert.equal(first.total_items, 2);
  // One item per sheet row; numbers stay the strings the file holds.
  assert.deepEqual(first.items, [{ sheet: 'First', row: 3, cells: {
    B: 'Label', D: '1.234567890123456789', F: true,
    G: { formula: 'D3*2', cached_value: '2.469' }, H: { formula: 'NOW()', cached_value: null },
  } }]);
  assert.deepEqual(Object.keys(first.items[0].cells), ['B', 'D', 'F', 'G', 'H']);
  assert(first.warnings.some(x => /cached|recalculat/i.test(x)));
  assert.equal(first.next_start, 2);
  const rest = TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, start: first.next_start });
  assert.deepEqual(rest.items, [{ sheet: 'Second', row: 9, cells: { AA: 'Other' } }]);
  assert.equal(rest.has_more, false); assert.equal(rest.source_sha256, first.source_sha256);
  writeFileSync(join(root, 'data.xlsx'), xlsxZip([]));
  assert.match(TOOL_REGISTRY.read_document_excerpt({ handle: first.handle }).error, /Source changed/);
});

test('XLSX empty sheets and shared strings have explicit provenance', () => {
  const bytes = xlsxZip(['', '<row r="2"><c r="C2" t="s"><v>0</v></c></row>'], {
    'xl/sharedStrings.xml': `<sst xmlns="${XML}"><si><r><t>A</t></r><r><t>B</t></r></si></sst>`,
  });
  const result = TOOL_REGISTRY.extract_document({ path: source('shared.xlsx', bytes) });
  assert.deepEqual(result.items, [{ sheet: 'Second', row: 2, cells: { C: 'AB' } }]);
  assert(result.warnings.some(x => /empty sheet/i.test(x)));
  const empty = TOOL_REGISTRY.extract_document({ path: source('empty.xlsx', xlsxZip([''])) });
  assert.deepEqual(empty.items, []); assert.equal(empty.complete, true);
});

test('ISO dates and empty formula caches survive extraction without changing zeros or text', () => {
  const body = '<row r="1">' +
    '<c r="A1" t="d"><v>2026-12-17</v></c><c r="B1" t="d"><v>2026-12-17T08:30:12.125</v></c>' +
    '<c r="C1"><f>SUM(A2:A5)</f><v/></c><c r="D1" t="b"><f>A2&gt;1</f></c>' +
    '<c r="E1" t="s"><f>A2</f><v></v></c><c r="F1" t="n"><v/></c>' +
    '<c r="G1" t="b"><v>0</v></c><c r="H1"><f>2-2</f><v>0</v></c>' +
    '<c r="I1" t="str"><f>""</f><v/></c><c r="J1" t="d"><f>NOW()</f><v>2026-12-17T08:00:00Z</v></c></row>';
  const result = TOOL_REGISTRY.extract_document({ path: source('dates-and-formulas.xlsx', xlsxZip([body])) });
  assert.equal(result.complete, true, JSON.stringify(result));
  assert.deepEqual(result.items[0].cells, {
    A: '2026-12-17', B: '2026-12-17T08:30:12.125', C: { formula: 'SUM(A2:A5)', cached_value: null },
    D: { formula: 'A2>1', cached_value: null }, E: { formula: 'A2', cached_value: null },
    G: false, H: { formula: '2-2', cached_value: '0' }, I: { formula: '""', cached_value: '' },
    J: { formula: 'NOW()', cached_value: '2026-12-17T08:00:00Z' },
  });
  assert.ok(result.warnings.some(warning => /no cached value/i.test(warning)));
  for (const [type, value] of [['s', '999'], ['b', '2'], ['n', 'not-a-number'], ['other', '1']]) {
    const invalid = xlsxZip([`<row r="1"><c r="A1" t="${type}"><f>1+1</f><v>${value}</v></c></row>`]);
    const rejected = TOOL_REGISTRY.extract_document({ path: source(`bad-cache-${type}.xlsx`, invalid) });
    assert.equal(rejected.handle, undefined);
    assert.equal(rejected.complete, false);
  }
});

test('library-generated styled XLSX extracts cells without interpreting styles', () => {
  const path = join(import.meta.dirname, 'fixtures/openpyxl-styled.xlsx');
  const result = TOOL_REGISTRY.extract_document({ path });
  assert.equal(result.complete, true, JSON.stringify(result));
  assert.deepEqual(result.items, [{ sheet: 'Styled', row: 2, cells: { B: 'Library cell', C: '42' } }]);
  assert(result.warnings.some(w => /format|date/i.test(w)));
});
test('workbook, worksheet, styles and property relationships can name exact paths from the package root', () => {
  const zip = zipParts(readFileSync(join(import.meta.dirname, 'fixtures/openpyxl-styled.xlsx')), () => {});
  const parts = Object.fromEntries(zip.names.map(name => [name, zip.read(name)]));
  for (const [file, prefix] of [['_rels/.rels', '/'], ['xl/_rels/workbook.xml.rels', '/xl/']]) {
    parts[file] = parts[file].replaceAll(/Target="(?!\/)/g, `Target="${prefix}`);
  }
  const extract = (name, changes = {}) => TOOL_REGISTRY.extract_document({ path: source(name, docxZip({ ...parts, ...changes })) });
  const result = extract('absolute-targets.xlsx');
  assert.equal(result.complete, true, JSON.stringify(result));
  assert.deepEqual(result.items, [{ sheet: 'Styled', row: 2, cells: { B: 'Library cell', C: '42' } }]);
  for (const [index, replacement] of ['//xl/workbook.xml', '../xl/workbook.xml', '/xl/../xl/workbook.xml'].entries()) {
    const invalid = extract(`invalid-root-${index}.xlsx`, { '_rels/.rels': parts['_rels/.rels'].replace('/xl/workbook.xml', replacement) });
    assert.equal(invalid.handle, undefined);
    assert.equal(invalid.complete, false);
  }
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

const XLSX_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

const OFFICE_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

const PACKAGE_REL = "http://schemas.openxmlformats.org/package/2006/relationships";

const CONTENT_TYPES = "http://schemas.openxmlformats.org/package/2006/content-types";

function file(name, content) {
  const path = join(workspace, name);
  writeFileSync(path, content);
  return path;
}

function excelLikeWorkbook({ drawing = false } = {}) {
  const types = `<Types xmlns="${CONTENT_TYPES}"><Default Extension="xml" ContentType="application/xml"/>` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="bin" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.printerSettings"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
    '<Override PartName="/xl/calcChain.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml"/></Types>';
  return xlsxZip(['<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><f>1+1</f><v>2</v></c></row>'], {
    "[Content_Types].xml": types,
    "xl/workbook.xml": `<workbook xmlns="${XLSX_NS}" xmlns:r="${OFFICE_REL}"><sheets><sheet name="First" sheetId="1" r:id="rId1"/></sheets><definedNames><definedName name="_xlnm.Print_Area" localSheetId="0">First!$A$1:$B$1</definedName></definedNames></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${OFFICE_REL}/worksheet" Target="worksheets/sheet1.xml"/>` +
      `<Relationship Id="rId2" Type="${OFFICE_REL}/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId3" Type="${OFFICE_REL}/calcChain" Target="calcChain.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<sst xmlns="${XLSX_NS}"><si><t>Shared text</t></si></sst>`,
    "xl/calcChain.xml": `<calcChain xmlns="${XLSX_NS}"><c r="B1" i="1"/></calcChain>`,
    "xl/printerSettings/printerSettings1.bin": Buffer.from([1, 2, 3, 0, 4]),
    "xl/worksheets/_rels/sheet1.xml.rels": `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${OFFICE_REL}/printerSettings" Target="../printerSettings/printerSettings1.bin"/>` +
      `<Relationship Id="rId2" Type="${OFFICE_REL}/hyperlink" Target="https://example.test/" TargetMode="External"/></Relationships>`,
    ...(drawing ? { "xl/drawings/drawing1.xml": "<xdr:wsDr xmlns:xdr=\"urn:x\"/>" } : {}),
  }, { flags: 0x0006 });
}

test("Excel-style XLSX with calcChain, printer settings, sheet rels and defined names is extracted", () => {
  const result = TOOL_REGISTRY.extract_document({ path: file("excel.xlsx", excelLikeWorkbook()) });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.equal(result.complete, true, JSON.stringify(result.warnings));
  assert.deepEqual(result.items, [{ sheet: "First", row: 1, cells: { A: "Shared text", B: { formula: "1+1", cached_value: "2" } } }]);
  const drawing = TOOL_REGISTRY.extract_document({ path: file("drawing.xlsx", excelLikeWorkbook({ drawing: true })) });
  assert.equal(drawing.error, undefined, JSON.stringify(drawing));
  assert.equal(drawing.complete, false);
  assert.ok(drawing.warnings.some((warning) => /xl\/drawings\/drawing1\.xml/.test(warning)));
  assert.deepEqual(Object.keys(drawing.items[0].cells), ["A", "B"]);
});

test("spreadsheets with filled-down formulas, phonetic readings and a trailing blank CSV line are read", () => {
  const folder = join(fixture, "documents");
  mkdirSync(folder, { recursive: true });
  const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const shared = join(folder, "shared.xlsx");
  writeFileSync(shared, xlsxZip([
    '<row r="1"><c r="A1"><v>1</v></c><c r="B1"><f t="shared" ref="B1:B2" si="0">A1*2</f><v>2</v></c></row>' +
    '<row r="2"><c r="A2"><v>3</v></c><c r="B2"><f t="shared" si="0"/><v>6</v></c></row>',
  ]));
  const cells = TOOL_REGISTRY.extract_document({ path: shared });
  assert.equal(cells.error, undefined);
  const follower = cells.items.find((item) => item.row === 2).cells.B;
  assert.equal(follower.cached_value, "6");
  assert.match(follower.formula, /B1: A1\*2/);
  assert.ok(cells.warnings.some((warning) => /Shared formulas/.test(warning)));

  const phonetic = join(folder, "phonetic.xlsx");
  writeFileSync(phonetic, xlsxZip(['<row r="1"><c r="A1" t="s"><v>0</v></c></row>'], {
    "xl/sharedStrings.xml": `<sst xmlns="${main}"><si><t>東京</t><rPh sb="0" eb="2"><t>トウキョウ</t></rPh></si></sst>`,
  }));
  const reading = TOOL_REGISTRY.extract_document({ path: phonetic });
  assert.equal(reading.items?.[0]?.cells.A, "東京", reading.error);

  const csv = join(folder, "trailing.csv");
  writeFileSync(csv, "a,b\r\n1,2\r\n\r\n");
  const rows = TOOL_REGISTRY.extract_document({ path: csv });
  assert.equal(rows.error, undefined);
  assert.equal(rows.total_items, 1);
});

test("text Excel stored with _xHHHH_ escapes is read as the characters it stands for (#658)", () => {
  const bytes = xlsxZip([
    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>_x0041_ part</t></is></c>' +
    '<c r="D1" t="inlineStr"><is><r><t>_x005F_x0041_ kept, _x00</t></r><r><t>41_ not joined</t></r></is></c>' +
    '<c r="E1" t="inlineStr"><is><t>bell _x0007_ stays</t></is></c><c r="F1" t="str"><f>A1</f><v>as _x0041_ written</v></c></row>',
  ], { "xl/sharedStrings.xml": `<sst xmlns="${XML}"><si><t>line one_x000D_\nline two</t></si><si><r><t>rich _x00</t></r><r><t>E9_ _x00E9_</t></r></si></sst>` });
  const result = TOOL_REGISTRY.extract_document({ path: source("escapes.xlsx", bytes) });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.deepEqual(result.items[0].cells, {
    A: "line one\r\nline two", B: "rich _x00E9_ \u00e9", C: "A part", D: "_x0041_ kept, _x0041_ not joined", E: "bell _x0007_ stays",
    F: { formula: "A1", cached_value: "as _x0041_ written" },
  });
});

test("a sheet's relationship id is found by its namespace, whatever prefix the workbook uses (#659)", () => {
  const workbook = (declaration, attribute) => ({ "xl/workbook.xml":
    `<workbook xmlns="${XML}" ${declaration}><sheets><sheet name="First" sheetId="1" ${attribute}="rId1"/></sheets></workbook>` });
  const read = (name, extra) => TOOL_REGISTRY.extract_document({ path: source(name, xlsxZip(undefined, extra)) });
  const other = read("other-prefix.xlsx", workbook(`xmlns:rel="${REL}"`, "rel:id"));
  assert.equal(other.error, undefined, JSON.stringify(other));
  assert.deepEqual(other.items, [{ sheet: "First", row: 1, cells: { A: "Hello" } }]);
  assert.deepEqual(read("usual-prefix.xlsx", workbook(`xmlns:r="${REL}"`, "r:id")).items, other.items);
  // An attribute that is only named r:id, in another namespace or in none, is not a relationship id.
  assert.match(read("unrelated-namespace.xlsx", workbook('xmlns:r="urn:example:not-relationships"', "r:id")).error, /Malformed or unsafe XLSX package/);
  assert.match(read("no-namespace.xlsx", workbook("", "id")).error, /Malformed or unsafe XLSX package/);
});
