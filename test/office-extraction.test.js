// Office files (DOCX, XLSX, PPTX): size limits that name themselves, and
// content that is either extracted or reported as left out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOOL_REGISTRY } from '../src/tools.js';
import { contentTypes, documentXml, docxZip, paragraph } from './fixtures/docx-package.js';
import { xlsxZip } from './fixtures/xlsx-package.js';
import { pptxZip, slide, shape } from './fixtures/pptx-package.js';

const root = mkdtempSync(join(tmpdir(), 'edith-office-'));
test.after(() => rmSync(root, { recursive: true, force: true }));
function source(name, bytes) { const path = join(root, name); writeFileSync(path, bytes); return path; }
const extract = (name, bytes, args = {}) => TOOL_REGISTRY.extract_document({ path: source(name, bytes), ...args });
const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
// Whitespace between elements: makes a part large without adding content.
const padding = bytes => ' '.repeat(bytes);
const PART_LIMIT = 8_000_000;

// rows x 10 columns (A to J) of numbers.
function grid(rows) {
  let xml = '';
  for (let r = 1; r <= rows; r++) {
    xml += `<row r="${r}">`;
    for (const column of 'ABCDEFGHIJ') xml += `<c r="${column}${r}"><v>${r}</v></c>`;
    xml += '</row>';
  }
  return xml;
}
const worksheet = (dimension, body) => `<worksheet xmlns="${SHEET}"><dimension ref="${dimension}"/><sheetData>${body}</sheetData></worksheet>`;

test('a workbook over the cell limit is cut off there and reported as partial, not refused', () => {
  const second = '<row r="1"><c r="A1"><v>7</v></c></row>';
  const bytes = xlsxZip([grid(1), second], { 'xl/worksheets/sheet1.xml': worksheet('A1:J1001', grid(1001)) });
  const result = extract('thousand-and-one-rows.xlsx', bytes, { max_items: 1 });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.equal(result.total_items, 10_000);
  assert.equal(result.complete, false);
  const warning = result.warnings.find(text => /Cell limit reached/.test(text));
  assert.match(warning, /only the first 10,000 cells were extracted, ending at J1000 of sheet 1 \(First\)/);
  assert.match(warning, /The rest of sheet 1 \(First\), whose declared range is A1:J1001, and 1 later sheet \(Second\) omitted\./);
  const last = TOOL_REGISTRY.read_document_excerpt({ handle: result.handle, start: 10_000 });
  assert.deepEqual(last.items.map(item => [item.sheet, item.address, item.value]), [['First', 'J1000', '1000']]);
  assert.equal(last.has_more, false);
  assert.equal(last.complete, false);
});

test('a workbook of exactly the cell limit is complete, and a limit reached on a sheet boundary names both sheets', () => {
  const exact = extract('exact.xlsx', xlsxZip([grid(1000)]));
  assert.equal(exact.total_items, 10_000);
  assert.equal(exact.complete, true, JSON.stringify(exact.warnings));
  assert(!exact.warnings.some(text => /limit/i.test(text)));
  const boundary = extract('boundary.xlsx', xlsxZip([grid(1000), '<row r="4"><c r="B4"><v>1</v></c></row>']));
  assert.equal(boundary.total_items, 10_000);
  assert.equal(boundary.complete, false);
  assert(boundary.warnings.some(text => /ending at J1000 of sheet 1 \(First\)\. The rest of sheet 2 \(Second\) omitted\./.test(text)), JSON.stringify(boundary.warnings));
});

test('sheets after the cell limit are still checked, though not read', () => {
  const orphan = xlsxZip([grid(1001), ''], { 'xl/worksheets/sheet3.xml': `<worksheet xmlns="${SHEET}"><sheetData/></worksheet>` });
  assert.equal(extract('orphan-after-limit.xlsx', orphan).error, 'Malformed or unsafe XLSX package.');
});

test('a sheet too large to read is left out by name and the other sheets are extracted', () => {
  const small = '<row r="1"><c r="A1" t="inlineStr"><is><t>Summary</t></is></c></row>';
  const result = extract('one-big-sheet.xlsx', xlsxZip([grid(2) + padding(PART_LIMIT), small]));
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.equal(result.complete, false);
  assert.deepEqual(result.items.map(item => [item.sheet, item.address, item.value]), [['Second', 'A1', 'Summary']]);
  const warning = result.warnings.find(text => /^Sheet 1 \(First\) omitted/.test(text));
  assert.match(warning, /XLSX part xl\/worksheets\/sheet1\.xml is too large to read: 8,000,\d{3} bytes of XML, over the 8,000,000-byte limit for one part\./);
  assert(!JSON.stringify(result).includes('DOCX'));
  const only = extract('only-big-sheet.xlsx', xlsxZip([grid(2) + padding(PART_LIMIT)]));
  assert.deepEqual(only.items, []);
  assert.equal(only.complete, false);
  assert(only.warnings.some(text => /^Sheet 1 \(First\) omitted/.test(text)));
  assert(!only.warnings.includes('No extractable content.'));
});

test('sheets that would pass the total a single extraction may read are left out by name', () => {
  const sheet = number => `<row r="1"><c r="A1"><v>${number}</v></c></row>${padding(6_000_000)}`;
  const strings = `<sst xmlns="${SHEET}">${padding(6_000_000)}</sst>`;
  const result = extract('three-big-parts.xlsx', xlsxZip([sheet(1), sheet(2)], { 'xl/sharedStrings.xml': strings }));
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.deepEqual(result.items.map(item => item.value), ['1']);
  assert.equal(result.complete, false);
  assert(result.warnings.some(text => /^Sheet 2 \(Second\) omitted: XLSX package is too large to read: its parts hold more than the 16,000,000 bytes of XML one extraction may read\./.test(text)),
    JSON.stringify(result.warnings));
});

test('XLSX limits name themselves instead of calling the workbook malformed or unsafe', () => {
  const long = 'x'.repeat(8_001);
  const sheets = Array.from({ length: 33 }, (_, i) => i + 1);
  const cases = [
    [xlsxZip([`<row r="2"><c r="C2" t="inlineStr"><is><t>${long}</t></is></c></row>`]),
      'XLSX text limit exceeded: cell C2 of sheet 1 (First) holds more than 8,000 characters.'],
    [xlsxZip(['<row r="1"><c r="A1" t="s"><v>1</v></c></row>'], { 'xl/sharedStrings.xml': `<sst xmlns="${SHEET}"><si><t>ok</t></si><si><t>${long}</t></si></sst>` }),
      'XLSX text limit exceeded: shared string 2 is longer than 8,000 characters.'],
    [xlsxZip([''], { 'xl/workbook.xml': `<workbook xmlns="${SHEET}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map(i => `<sheet name="S${i}" sheetId="${i}" r:id="rId${i}"/>`).join('')}</sheets></workbook>` }),
      'XLSX sheet limit exceeded: the workbook has more than 32 sheets.'],
    [xlsxZip([''], { 'xl/sharedStrings.xml': `<sst xmlns="${SHEET}">${padding(PART_LIMIT)}</sst>` }),
      /^XLSX part xl\/sharedStrings\.xml is too large to read: 8,000,\d{3} bytes of XML, over the 8,000,000-byte limit for one part\.$/],
  ];
  for (const [i, [bytes, expected]] of cases.entries()) {
    const result = extract(`limit-${i}.xlsx`, bytes);
    assert.equal(result.handle, undefined, `case ${i}`);
    assert.equal(result.complete, false, `case ${i}`);
    if (typeof expected === 'string') assert.equal(result.error, expected, `case ${i}`);
    else assert.match(result.error, expected, `case ${i}`);
  }
});

test('more shared strings than extracted cells are accepted', () => {
  const strings = Array.from({ length: 10_050 }, (_, i) => `<si><t>s${i}</t></si>`).join('');
  const result = extract('many-strings.xlsx', xlsxZip(['<row r="1"><c r="A1" t="s"><v>10049</v></c></row>'],
    { 'xl/sharedStrings.xml': `<sst xmlns="${SHEET}">${strings}</sst>` }));
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.equal(result.items[0].value, 's10049');
  assert.equal(result.complete, true);
});

test('DOCX and PPTX limits and refusals name their own format and limit', () => {
  const entries = { '[Content_Types].xml': contentTypes };
  const tooBig = extract('big-body.docx', docxZip({ ...entries, 'word/document.xml': documentXml(paragraph('text') + padding(PART_LIMIT)) }));
  assert.match(tooBig.error, /^DOCX part word\/document\.xml is too large to read: 8,000,\d{3} bytes of XML, over the 8,000,000-byte limit for one part\.$/);
  const longParagraph = extract('long-paragraph.docx', docxZip({ ...entries, 'word/document.xml': documentXml(paragraph('ok') + paragraph('x'.repeat(8_001))) }));
  assert.equal(longParagraph.error, 'DOCX paragraph 2 exceeds the extraction item limit of 8,000 characters.');
  const manyParagraphs = extract('many-paragraphs.docx', docxZip({ ...entries, 'word/document.xml': documentXml(paragraph('p').repeat(10_001)) }));
  assert.equal(manyParagraphs.error, 'DOCX paragraph limit exceeded: more than 10,000 paragraphs with text.');
  const longSlideText = extract('long-text.pptx', pptxZip([slide(shape('ok')), slide(shape('x'.repeat(8_001)))]));
  assert.equal(longSlideText.error, 'PPTX paragraph on slide 2 exceeds the extraction item limit of 8,000 characters.');
  const bigSlide = extract('big-slide.pptx', pptxZip([slide(shape('ok') + padding(PART_LIMIT))]));
  assert.match(bigSlide.error, /^PPTX part ppt\/slides\/slide1\.xml is too large to read: /);
  assert.equal(extract('broken.pptx', pptxZip([slide(shape('bad &'))])).error, 'Malformed or unsafe PPTX package.');
  assert.equal(extract('not-a-zip.pptx', Buffer.from('not a zip, but long enough to hold a directory')).error, 'Malformed or unsafe PPTX package.');
  assert.equal(extract('broken.xlsx', xlsxZip(['<row r="1"><c r="A1"><v>4</v>'])).error, 'Malformed or unsafe XLSX package.');
  assert.equal(extract('not-a-zip.xlsx', Buffer.from('not a zip, but long enough to hold a directory')).error, 'Malformed or unsafe XLSX package.');
  assert.equal(extract('not-a-zip.docx', Buffer.from('not a zip, but long enough to hold a directory')).error, 'Malformed or unsafe DOCX package.');
});

const body = xml => extract(`body-${bodies++}.docx`, docxZip({ '[Content_Types].xml': contentTypes, 'word/document.xml': documentXml(xml) }));
let bodies = 0;
const run = xml => `<w:r>${xml}</w:r>`;
const text = value => `<w:t xml:space="preserve">${value}</w:t>`;

test('DOCX tab stops are formatting, and tab characters in a run are text', () => {
  const stops = '<w:pPr><w:tabs><w:tab w:val="left" w:pos="2880"/><w:tab w:val="right" w:pos="9360"/></w:tabs></w:pPr>';
  const result = body(`<w:p>${stops}${run(text('Invoice total'))}</w:p><w:p>${stops}</w:p>` +
    `<w:p>${stops}${run(text('Item') + '<w:tab/>' + text('4.00'))}${run('<w:ptab w:relativeTo="margin" w:alignment="right" w:leader="none"/>' + text('paid'))}</w:p>`);
  assert.deepEqual(result.items, [
    { section: 1, paragraph: 1, text: 'Invoice total' },
    { section: 1, paragraph: 3, text: 'Item\t4.00\tpaid' },
  ]);
  assert.equal(result.complete, true);
  assert.deepEqual(result.warnings, []);
});

test('DOCX non-breaking hyphens and symbols with a Unicode code are kept as text', () => {
  const result = body(`<w:p>${run(text('state') + '<w:noBreakHyphen/>' + text('of') + '<w:noBreakHyphen/>' + text('the art, co') + '<w:softHyphen/>' + text('operate '))}` +
    `${run('<w:sym w:font="Segoe UI Symbol" w:char="2713"/>')}</w:p>`);
  assert.deepEqual(result.items, [{ section: 1, paragraph: 1, text: 'state‑of‑the art, cooperate ✓' }]);
  assert.equal(result.complete, true);
  assert.deepEqual(result.warnings, []);
});

test('DOCX symbol-font characters are marked where they stood and the result is partial', () => {
  const degree = '<w:sym w:font="Symbol" w:char="F0B0"/>', arrow = '<w:sym w:font="Wingdings" w:char="F0E0"/>';
  const result = body(`<w:p>${run(text('5') + degree + text('C ') + arrow + '<w:sym w:font="Symbol"/>')}</w:p>`);
  assert.deepEqual(result.items, [{ section: 1, paragraph: 1, text: '5�C ��' }]);
  assert.equal(result.complete, false);
  assert.deepEqual(result.warnings, ['Symbol-font characters omitted: 3 characters of Symbol, Wingdings have no text form and are shown as �.']);
  assert.equal(TOOL_REGISTRY.read_document_excerpt({ handle: result.handle }).complete, false);
});

test('DOCX equations are reported as left out', () => {
  const math = '<m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><m:r><m:t>x=1</m:t></m:r></m:oMath>';
  const result = body(`<w:p>${run(text('Solve '))}${math}${run(text(' now'))}</w:p>`);
  assert.deepEqual(result.items, [{ section: 1, paragraph: 1, text: 'Solve  now' }]);
  assert.equal(result.complete, false);
  assert.deepEqual(result.warnings, ['Equations omitted.']);
});

test('DOCX bounds a paragraph made of breaks and tabs like one made of text', () => {
  const result = body(`<w:p>${run('<w:br/>'.repeat(4_001) + '<w:tab/>'.repeat(4_000))}</w:p>`);
  assert.equal(result.error, 'DOCX paragraph 1 exceeds the extraction item limit of 8,000 characters.');
});

// Rewrites the uncompressed size a ZIP records for one member, in its local
// header and in the central directory.
function declareSize(zip, name, size) {
  const bytes = Buffer.from(zip), needle = Buffer.from(name);
  for (let at = bytes.indexOf(needle); at !== -1; at = bytes.indexOf(needle, at + 1)) {
    if (at >= 30 && bytes.readUInt32LE(at - 30) === 0x04034b50) bytes.writeUInt32LE(size, at - 8);
    if (at >= 46 && bytes.readUInt32LE(at - 46) === 0x02014b50) bytes.writeUInt32LE(size, at - 22);
  }
  return bytes;
}

test('a part is charged when it is read: unread XML costs nothing, and a part that lies about its size is refused', () => {
  const entries = { '[Content_Types].xml': contentTypes, 'word/document.xml': documentXml(paragraph('Body')) };
  const unread = extract('unread-large-part.docx', docxZip({ ...entries, 'word/unread.xml': padding(PART_LIMIT + 1) }));
  assert.equal(unread.error, undefined, JSON.stringify(unread));
  assert.equal(unread.items[0].text, 'Body');
  const bomb = docxZip({ '[Content_Types].xml': contentTypes, 'word/document.xml': documentXml(paragraph('Body') + padding(9_000_000)) });
  assert.equal(extract('lying-size.docx', declareSize(bomb, 'word/document.xml', 1_000)).error, 'Malformed or unsafe DOCX package.');
});
