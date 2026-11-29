// How extract_document pages a document: a reader that only follows what each
// page says comes next must end up with every item exactly once.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOOL_REGISTRY } from '../src/tools.js';
import { boundToolResult } from '../src/tool-results.js';
import { MAX_TOOL_RESULT_CHARS } from '../src/constants.js';
import { readBuiltInSkills } from '../src/extensions.js';
import { basicDocx, paragraph } from './fixtures/docx-package.js';
import { xlsxZip } from './fixtures/xlsx-package.js';
import { pptxZip, slide, shape } from './fixtures/pptx-package.js';
import { pdfFixture } from './fixtures/pdf-package.js';

const root = mkdtempSync(join(tmpdir(), 'edith-paging-'));
// file() writes the documents of the tests that name their folder workspace.
const workspace = root;
test.after(() => rmSync(root, { recursive: true, force: true }));
function source(name, content) { const path = join(root, name); writeFileSync(path, content); return path; }

// Reads a document the way a model does: the first call, then whatever each
// page names as its continuation. `bound` stands in for the tool-result
// budget. Returns every item it was given, in the order it was given them.
async function readByFollowingPages(path, { firstArgs = {}, bound = boundToolResult } = {}) {
  const items = [], pages = [];
  let slices = '';
  let page = bound(await TOOL_REGISTRY.extract_document({ path, ...firstArgs }));
  const { handle, total_items: total } = page;
  for (let calls = 1; ; calls++) {
    assert.equal(page.error, undefined);
    assert.ok(calls <= 2_000, 'paging never ends');
    assert.ok(JSON.stringify(page).length <= MAX_TOOL_RESULT_CHARS, 'a page fits the tool-result budget');
    assert.equal(page.total_items, total);
    assert.equal(page.start, items.length + 1, 'a page starts at the first item not yet returned');
    pages.push(page);
    items.push(...page.items);
    if (page.item_json !== undefined) {
      assert.deepEqual(page.items, [], 'a slice of an item is the whole page');
      assert.equal(page.item_offset, slices.length, 'a slice starts where the previous one ended');
      assert.doesNotMatch(page.item_json, /[\uD800-\uDBFF]$/, 'a slice never ends inside a surrogate pair');
      slices += page.item_json;
      assert.ok(slices.length <= page.item_chars);
      if (page.next_offset === undefined) {
        assert.equal(slices.length, page.item_chars, 'the last slice ends the item');
        items.push(JSON.parse(slices));
        slices = '';
      }
    }
    assert.equal(page.next_start !== undefined, page.has_more, 'a page with more to come says where it continues');
    if (!page.has_more) break;
    assert.ok(page.items.length || page.item_json, 'a page with more to come is never empty');
    const next = { handle, start: page.next_start, ...(page.next_offset === undefined ? {} : { offset: page.next_offset }) };
    page = bound(await TOOL_REGISTRY.read_document_excerpt(next));
  }
  assert.equal(slices, '', 'no item is left unfinished');
  assert.equal(items.length, total);
  return { items, pages };
}

const CSV_HEADER = 'ID,Summary,Detail,Notes,History,Steps,Log,Reply';
const csvRow = (index, cells) => ({ row: index + 2, start_line: index + 2, end_line: index + 2, cells });
function csvDocument(rows) {
  const text = [CSV_HEADER, ...rows.map((cells) => cells.join(','))].join('\n');
  return { text, expected: rows.map((cells, index) => csvRow(index, cells)) };
}
const wideCells = (id, length) => [id, ...'abcdefg'.split('').map((letter) => letter.repeat(length))];
// A ticket export whose first row and a later row are larger than one page.
function ticketExport() {
  const rows = Array.from({ length: 60 }, (_, index) =>
    [`T-${index + 1}`, `Summary ${index + 1}`, `Detail ${index + 1} ${'d'.repeat(200)}`, '', 'opened', 'none', 'ok', 'sent']);
  rows[0] = wideCells('T-1', 6_700);
  rows[40] = wideCells('T-41', 7_900);
  return csvDocument(rows);
}

test('CSV: a row larger than one page, first or later, is returned in slices and nothing is skipped or repeated', async () => {
  const { text, expected } = ticketExport();
  const path = source('tickets.csv', text);
  const first = TOOL_REGISTRY.extract_document({ path });
  assert.equal(first.error, undefined);
  assert.ok(first.handle, 'an oversized first row still gives a handle');
  assert.deepEqual(first.items, []);
  assert.equal(first.item_offset, 0);
  assert.match(first.note, /Item 1 is larger than one page/);
  assert.match(first.note, new RegExp(`start 1 and offset ${first.next_offset}`));
  const { items, pages } = await readByFollowingPages(path);
  assert.deepEqual(items, expected);
  assert.ok(pages.filter((page) => page.item_json !== undefined).length >= 4, 'both oversized rows took several slices');
  const later = TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, start: 41 });
  assert.equal(later.error, undefined);
  assert.equal(later.item_chars, JSON.stringify(expected[40]).length);
  assert.equal(later.next_start, 41);
});

test('CSV: the row that used to refuse the whole document (two 6,700-character cells first) is simply read', async () => {
  const rows = [['T-1', 'x'.repeat(6_700), 'y'.repeat(6_700), '', '', '', '', ''], ['T-2', 'short', 'row', '', '', '', '', '']];
  const { text, expected } = csvDocument(rows);
  const first = TOOL_REGISTRY.extract_document({ path: source('two-wide-cells.csv', text) });
  assert.ok(first.handle);
  assert.deepEqual(first.items, expected);
  assert.equal(first.has_more, false);
});

test('DOCX: 300 paragraphs, the first one quote-heavy, arrive once each in three calls or fewer', async () => {
  const texts = Array.from({ length: 300 }, (_, index) => `Paragraph ${index + 1} ${'lorem ipsum '.repeat(25)}`.trim());
  texts[0] = '"'.repeat(7_000);
  const path = source('report.docx', basicDocx(texts.map((text) => paragraph(text.replaceAll('"', '&quot;'))).join('')));
  const { items, pages } = await readByFollowingPages(path);
  assert.deepEqual(items, texts.map((text, index) => ({ section: 1, paragraph: index + 1, text })));
  assert.ok(pages.length > 1 && pages.length <= 3, `${pages.length} calls`);
});

const textCell = (address, text) => `<c r="${address}" t="inlineStr"><is><t>${text}</t></is></c>`;

test('XLSX: a 1,000-cell sheet is read in three calls or fewer, every value with its sheet, row and column', async () => {
  const columns = 'ABCDEFGHIJ'.split('');
  const value = (column, row) => `${column}${row} value`;
  const body = Array.from({ length: 100 }, (_, index) =>
    `<row r="${index + 1}">${columns.map((column) => textCell(`${column}${index + 1}`, value(column, index + 1))).join('')}</row>`).join('');
  const { items, pages } = await readByFollowingPages(source('thousand.xlsx', xlsxZip([body])));
  assert.deepEqual(items, Array.from({ length: 100 }, (_, index) =>
    ({ sheet: 'First', row: index + 1, cells: Object.fromEntries(columns.map((column) => [column, value(column, index + 1)])) })));
  assert.ok(pages.length <= 3, `${pages.length} calls`);
});

test('XLSX: rows of every sheet arrive once and in order, with formulas, sparse cells and a row wider than a page', async () => {
  const note = 'note '.repeat(12).trim();
  const sheetBody = (label) => Array.from({ length: 400 }, (_, index) => {
    const row = index + 1;
    return `<row r="${row}">${textCell(`A${row}`, `${label} name ${row}`)}<c r="B${row}"><v>${index * 1.5}</v></c>` +
      `<c r="D${row}"><f>B${row}*2</f><v>${index * 3}</v></c><c r="E${row}" t="b"><v>${row % 2}</v></c>${textCell(`G${row}`, note)}</row>`;
  }).join('');
  const sheetRows = (sheet) => Array.from({ length: 400 }, (_, index) => ({ sheet, row: index + 1, cells: {
    A: `${sheet} name ${index + 1}`, B: String(index * 1.5), D: { formula: `B${index + 1}*2`, cached_value: String(index * 3) },
    E: (index + 1) % 2 === 1, G: note } }));
  const wide = 'ABCDEFGH'.split('');
  const wideRow = `<row r="900">${wide.map((column) => textCell(`${column}900`, column.toLowerCase().repeat(7_000))).join('')}</row>`;
  const path = source('rows.xlsx', xlsxZip([sheetBody('First') + wideRow, sheetBody('Second')]));
  const expected = [...sheetRows('First'),
    { sheet: 'First', row: 900, cells: Object.fromEntries(wide.map((column) => [column, column.toLowerCase().repeat(7_000)])) },
    ...sheetRows('Second')];
  const { items, pages } = await readByFollowingPages(path);
  assert.deepEqual(items, expected);
  assert.ok(pages.some((page) => page.item_json !== undefined), 'the wide row came in slices');
  assert.ok(pages[0].warnings.some((warning) => /cached/i.test(warning)));
});

test('PPTX: every paragraph of every slide arrives once, in order', async () => {
  const text = (slideNumber, shapeNumber) => `Slide ${slideNumber} block ${shapeNumber} ${'point '.repeat(60)}`.trim();
  const slides = Array.from({ length: 60 }, (_, index) => slide([1, 2, 3].map((shapeNumber) => shape(text(index + 1, shapeNumber))).join('')));
  const path = source('deck.pptx', pptxZip(slides));
  const expected = slides.flatMap((_, index) => [1, 2, 3].map((shapeNumber) =>
    ({ slide: index + 1, slide_id: String(256 + index), kind: 'text', shape: shapeNumber, paragraph: 1, text: text(index + 1, shapeNumber) })));
  const { items, pages } = await readByFollowingPages(path);
  assert.deepEqual(items, expected);
  assert.ok(pages.length > 1);
});

test('PDF: every page arrives once, in order', async () => {
  const texts = Array.from({ length: 30 }, (_, index) => `Page${index + 1}${'x'.repeat(4_000)}`);
  const path = source('pages.pdf', pdfFixture({ pages: texts, width: 100_000 }));
  const { items, pages } = await readByFollowingPages(path);
  assert.deepEqual(items, texts.map((text, index) => ({ page: index + 1, text })));
  assert.ok(pages.length > 1);
});

test('a line whose JSON form is larger than any page is read in slices, between ordinary lines', async () => {
  // Control characters take six characters each in JSON.
  const lines = ['before', '\u0001'.repeat(8_000), 'after'];
  const { items, pages } = await readByFollowingPages(source('control.txt', lines.join('\n')));
  assert.deepEqual(items, lines.map((text, index) => ({ line: index + 1, text })));
  assert.deepEqual(pages.map((page) => page.items.length), [1, ...pages.slice(1, -1).map(() => 0), 1]);
  assert.equal(pages.at(-1).has_more, false);
});

test('slices keep surrogate pairs whole wherever the page boundary falls', async () => {
  // Quotes between the emoji make the boundary land on every position of a
  // pair across these paddings (without the guard, several split one).
  const emoji = '"😀'.repeat(2_600);
  const quoted = `"${emoji.replaceAll('"', '""')}"`;
  for (let padding = 1; padding <= 8; padding++) {
    const expected = [csvRow(0, ['a'.repeat(padding), emoji, emoji, emoji, emoji, emoji, emoji, 'end']), csvRow(1, ['2', '', '', '', '', '', '', 'end'])];
    const text = `${CSV_HEADER}\n${'a'.repeat(padding)},${Array(6).fill(quoted).join(',')},end\n2,,,,,,,end`;
    const path = source(`emoji-${padding}.csv`, text);
    assert.deepEqual((await readByFollowingPages(path)).items, expected);
    // The same holds when the result budget shortens a slice further.
    assert.deepEqual((await readByFollowingPages(path, { bound: (page) => boundToolResult(page, 2_500) })).items, expected);
  }
});

test('a page shortened to fit the tool-result budget still continues at the right place', async () => {
  const { text, expected } = ticketExport();
  const tight = (page) => boundToolResult(page, 2_500);
  const { items, pages } = await readByFollowingPages(source('tight.csv', text), { bound: tight });
  assert.deepEqual(items, expected);
  assert.ok(pages.some((page) => page.truncated && page.items.length), 'pages of whole rows were shortened');
  assert.ok(pages.some((page) => page.truncated && page.item_json), 'slices were shortened');
});

test('a page of one item that cannot fit the result budget is refused, not returned empty with the same start', () => {
  const page = { handle: 'h', items: [{ line: 4, text: 'x'.repeat(2_000) }], start: 4, total_items: 9, has_more: true, next_start: 5 };
  const bounded = boundToolResult(page, 500);
  assert.equal(bounded.result_omitted, true);
  assert.equal(bounded.next_start, undefined);
});

test('offset is checked: it must lie inside an existing item', () => {
  const { text, expected } = ticketExport();
  const first = TOOL_REGISTRY.extract_document({ path: source('offsets.csv', text) });
  const read = (args) => TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, ...args });
  assert.match(read({ start: 1, offset: -1 }).error, /offset must be 0 or more/);
  assert.match(read({ start: 1, offset: 1.5 }).error, /offset must be 0 or more/);
  assert.match(read({ start: 1, offset: JSON.stringify(expected[0]).length }).error, /past the end of the item/);
  assert.match(read({ start: expected.length + 1, offset: 5 }).error, /existing item/);
  const rest = read({ start: 2, offset: 10 });
  assert.equal(rest.item_json, JSON.stringify(expected[1]).slice(10));
  assert.equal(rest.next_start, 3);
  assert.equal(rest.next_offset, undefined);
});

test('a page fills its character budget by default, and max_items caps it', async () => {
  const lines = Array.from({ length: 900 }, (_, index) => `line ${index + 1}`);
  const path = source('lines.txt', lines.join('\n'));
  const whole = TOOL_REGISTRY.extract_document({ path });
  assert.equal(whole.items.length, 900);
  assert.equal(whole.has_more, false);
  assert.equal(whole.next_start, undefined);
  const capped = TOOL_REGISTRY.extract_document({ path, max_items: 25 });
  assert.equal(capped.items.length, 25);
  assert.equal(capped.next_start, 26);
  const next = TOOL_REGISTRY.read_document_excerpt({ handle: capped.handle, start: capped.next_start, max_items: 500 });
  assert.deepEqual(next.items.map((item) => item.line), Array.from({ length: 500 }, (_, index) => index + 26));
  assert.equal(next.next_start, 526);
  for (const invalid of [0, 10_001, 2.5]) assert.match(TOOL_REGISTRY.extract_document({ path, max_items: invalid }).error, /max_items must be 1 to 10000/);
});

test('the first page carries the method and warnings; later pages do not repeat them', () => {
  const body = Array.from({ length: 30 }, (_, index) => `<row r="${index + 1}"><c r="A${index + 1}"><f>1+${index}</f><v>${index + 1}</v></c></row>`).join('');
  const first = TOOL_REGISTRY.extract_document({ path: source('formulas.xlsx', xlsxZip([body])), max_items: 10 });
  assert.equal(first.method, 'bounded-ooxml');
  assert.ok(first.warnings.some((warning) => /not recalculated/.test(warning)));
  const later = TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, start: first.next_start });
  assert.equal(later.items.length, 20);
  assert.equal(later.source_sha256, first.source_sha256);
  assert.equal(later.complete, first.complete);
  assert.equal('warnings' in later, false);
  assert.equal('method' in later, false);
  const csv = TOOL_REGISTRY.extract_document({ path: source('header.csv', 'ID,Name\n1,a\n2,b\n3,c'), max_items: 1 });
  assert.deepEqual(TOOL_REGISTRY.read_document_excerpt({ handle: csv.handle, start: 2 }).header, ['ID', 'Name'], 'CSV rows keep their header beside them');
});

test('read_file points a PDF or Office file to extract_document, and other binary files to run_shell', () => {
  const binary = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0xff, 0xfe, 0, 1, 2, 3]);
  for (const name of ['report.pdf', 'letter.docx', 'Budget.XLSX', 'deck.pptx']) {
    const result = TOOL_REGISTRY.read_file({ path: source(name, binary) });
    assert.match(result.error, /extract_document/, name);
    assert.doesNotMatch(result.error, /run_shell/, name);
  }
  const other = TOOL_REGISTRY.read_file({ path: source('archive.bin', binary) });
  assert.match(other.error, /binary data/);
  assert.doesNotMatch(other.error, /extract_document/);
});

test('an unsupported format names every format that is supported, PDF included', () => {
  const result = TOOL_REGISTRY.extract_document({ path: source('old.xls', 'x') });
  assert.match(result.error, /text, CSV, TSV, PDF, DOCX, XLSX and PPTX/);
});

test('the data-entry skill reads spreadsheets with extract_document, not a shell converter', () => {
  const skill = readBuiltInSkills().find((item) => item.name === 'data-entry');
  assert.match(skill.content, /For \.xlsx use extract_document/);
  assert.doesNotMatch(skill.content, /available converter/);
});

function file(name, content) {
  const path = join(workspace, name);
  writeFileSync(path, content);
  return path;
}

function spyOn(t, name) {
  const spy = t.mock.method(fs, name);
  syncBuiltinESMExports();
  return { spy, restore() { spy.mock.restore(); syncBuiltinESMExports(); } };
}

// 15. Parsed documents are cached by content hash for excerpt paging.
test("read_document_excerpt reuses the parsed document for the same content", (t) => {
  const path = file("paged.docx", basicDocx(Array.from({ length: 30 }, (_, i) => paragraph(`P${i}`)).join("")));
  const first = TOOL_REGISTRY.extract_document({ path, max_items: 5 });
  const inflate = spyOn(t, "readFileSync");
  try {
    const next = TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, start: 6, max_items: 5 });
    assert.deepEqual(next.items.map((item) => item.text), ["P5", "P6", "P7", "P8", "P9"]);
    assert.equal(inflate.spy.mock.callCount(), 1, "only the hash check reads the file");
  } finally { inflate.restore(); }
});
