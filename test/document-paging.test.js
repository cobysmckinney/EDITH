// How extract_document pages a document: a reader that only follows what each
// page says comes next must end up with every item exactly once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TOOL_REGISTRY } from '../src/tools.js';
import { boundToolResult } from '../src/tool-results.js';
import { MAX_TOOL_RESULT_CHARS } from '../src/constants.js';
import { basicDocx, paragraph } from './fixtures/docx-package.js';
import { xlsxZip } from './fixtures/xlsx-package.js';
import { pptxZip, slide, shape } from './fixtures/pptx-package.js';
import { pdfFixture } from './fixtures/pdf-package.js';

const root = mkdtempSync(join(tmpdir(), 'edith-paging-'));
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

const csvRow = (index, cells) => ({ row: index + 2, start_line: index + 2, end_line: index + 2, cells });
function csvDocument(rows) {
  const text = ['ID,Summary,Detail', ...rows.map((cells) => cells.join(','))].join('\n');
  return { text, expected: rows.map((cells, index) => csvRow(index, cells)) };
}
// A ticket export whose first row and a later row are larger than one page.
function ticketExport() {
  const rows = Array.from({ length: 60 }, (_, index) => [`T-${index + 1}`, `Summary ${index + 1}`, `Detail ${index + 1} ${'d'.repeat(200)}`]);
  rows[0] = ['T-1', 'x'.repeat(6_700), 'y'.repeat(6_700)];
  rows[40] = ['T-41', 'p'.repeat(7_900), 'q'.repeat(7_900)];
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

test('DOCX: a quote-heavy first paragraph does not refuse the document, and every paragraph arrives once', async () => {
  const texts = Array.from({ length: 80 }, (_, index) => `Paragraph ${index + 1} ${'lorem ipsum '.repeat(30)}`.trim());
  texts[0] = '"'.repeat(7_000);
  const path = source('quotes.docx', basicDocx(texts.map((text) => paragraph(text.replaceAll('"', '&quot;'))).join('')));
  const first = TOOL_REGISTRY.extract_document({ path });
  assert.ok(first.handle);
  const { items, pages } = await readByFollowingPages(path);
  assert.deepEqual(items, texts.map((text, index) => ({ section: 1, paragraph: index + 1, text })));
  assert.ok(pages.length > 3);
});

test('XLSX: every cell of every sheet arrives once, in order', async () => {
  const cell = (address, text) => `<c r="${address}" t="inlineStr"><is><t>${text}</t></is></c>`;
  const sheetRows = (label) => Array.from({ length: 120 }, (_, index) =>
    `<row r="${index + 1}">${cell(`A${index + 1}`, `${label} name ${index + 1}`)}<c r="B${index + 1}"><v>${index * 1.5}</v></c>${cell(`C${index + 1}`, 'note '.repeat(12).trim())}</row>`).join('');
  const path = source('cells.xlsx', xlsxZip([sheetRows('First'), sheetRows('Second')]));
  const expected = ['First', 'Second'].flatMap((sheet, sheetIndex) => Array.from({ length: 120 }, (_, index) => [
    { sheet, sheet_index: sheetIndex + 1, address: `A${index + 1}`, row: index + 1, column: 'A', kind: 'text', value: `${sheet} name ${index + 1}` },
    { sheet, sheet_index: sheetIndex + 1, address: `B${index + 1}`, row: index + 1, column: 'B', kind: 'number', value: String(index * 1.5) },
    { sheet, sheet_index: sheetIndex + 1, address: `C${index + 1}`, row: index + 1, column: 'C', kind: 'text', value: 'note '.repeat(12).trim() },
  ]).flat());
  const { items } = await readByFollowingPages(path, { firstArgs: { max_items: 20 } });
  assert.deepEqual(items, expected);
});

test('PPTX: every paragraph of every slide arrives once, in order', async () => {
  const text = (slideNumber, shapeNumber) => `Slide ${slideNumber} block ${shapeNumber} ${'point '.repeat(60)}`.trim();
  const slides = Array.from({ length: 30 }, (_, index) => slide([1, 2, 3].map((shapeNumber) => shape(text(index + 1, shapeNumber))).join('')));
  const path = source('deck.pptx', pptxZip(slides));
  const expected = slides.flatMap((_, index) => [1, 2, 3].map((shapeNumber) =>
    ({ slide: index + 1, slide_id: String(256 + index), kind: 'text', shape: shapeNumber, paragraph: 1, text: text(index + 1, shapeNumber) })));
  const { items, pages } = await readByFollowingPages(path);
  assert.deepEqual(items, expected);
  assert.ok(pages.length > 2);
});

test('PDF: every page arrives once, in order', async () => {
  const texts = Array.from({ length: 24 }, (_, index) => `Page${index + 1}${'x'.repeat(3_000)}`);
  const path = source('pages.pdf', pdfFixture({ pages: texts, width: 100_000 }));
  const { items, pages } = await readByFollowingPages(path);
  assert.deepEqual(items, texts.map((text, index) => ({ page: index + 1, text })));
  assert.ok(pages.length > 2);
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
  // pair across these paddings (without the guard, padding 3 splits one).
  const emoji = '"😀'.repeat(2_600);
  for (let padding = 1; padding <= 8; padding++) {
    const expected = [csvRow(0, ['a'.repeat(padding), emoji, emoji]), csvRow(1, ['2', 'plain', 'row'])];
    const quoted = `"${emoji.replaceAll('"', '""')}"`;
    const text = `ID,Summary,Detail\n${'a'.repeat(padding)},${quoted},${quoted}\n2,plain,row`;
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
