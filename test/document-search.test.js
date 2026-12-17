// extract_document with query: finding text in a PDF, Office file or CSV in
// one call, with where it is and a start that read_document_excerpt reads
// around.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TOOL_REGISTRY } from '../src/tools.js';
import { foldText, searchQuery, searchItems } from '../src/document-search.js';
import { basicDocx, paragraph } from './fixtures/docx-package.js';
import { xlsxZip } from './fixtures/xlsx-package.js';
import { pdfFixture } from './fixtures/pdf-package.js';
import { temporaryFolder } from './helpers/fixture-home.js';

const root = temporaryFolder('wingman-document-search-');
function source(name, content) { const path = join(root, name); writeFileSync(path, content); return path; }
const { extract_document: extract, read_document_excerpt: excerpt } = TOOL_REGISTRY;

test('a phrase on page 37 of a PDF is found in one call, and its start reads that page', async () => {
  const pages = Array.from({ length: 40 }, (_, index) => `Page ${index + 1} covers routine matters.`);
  pages[36] = 'Page 37: The Termination Clause allows either party to end it.';
  const path = source('contract.pdf', pdfFixture({ pages, width: 600 }));
  const found = await extract({ path, query: 'termination clause' });
  assert.equal(found.error, undefined);
  assert.equal(found.complete, true);
  assert.equal(found.total_matches, 1);
  assert.equal(found.matches.length, 1);
  const [match] = found.matches;
  assert.equal(match.location.page, 37);
  assert.match(match.snippet, /The Termination Clause allows/);
  assert.equal(match.occurrences, 1);
  assert.match(found.note, /read_document_excerpt/);
  assert.equal(found.items, undefined, 'a search returns matches, not a page of items');
  const around = await excerpt({ handle: found.handle, start: match.start, max_items: 1 });
  assert.equal(around.items[0].page, 37);
  assert.match(around.items[0].text, /Termination Clause/);
});

test('matching ignores case, line breaks, curly quotes and dashes, and reports DOCX locations', () => {
  const path = source('policy.docx', basicDocx(paragraph('Introduction') +
    '<w:p><w:r><w:t>The vendor’s</w:t></w:r><w:r><w:br/><w:t>NOTICE   period is 30–60 days.</w:t></w:r></w:p>' +
    '<w:tbl><w:tr><w:tc>' + paragraph('Notice period in a table') + '</w:tc></w:tr></w:tbl>'));
  const found = extract({ path, query: "vendor's notice period is 30-60" });
  assert.equal(found.total_matches, 1);
  assert.deepEqual(found.matches[0].location, { section: 1, paragraph: 2 });
  assert.match(found.matches[0].snippet, /^The vendor’s NOTICE period is 30–60 days\.$/, 'the snippet is the original text');
  const both = extract({ path, query: 'NOTICE PERIOD' });
  assert.equal(both.total_matches, 2);
  assert.deepEqual(both.matches[1].location, { section: 1, table: 1, row: 1, cell: 1, paragraph: 3 });
  assert.equal(excerpt({ handle: both.handle, start: both.matches[1].start, max_items: 1 }).items[0].text, 'Notice period in a table');
});

test('which sheet mentions invoice 4471: XLSX and CSV matches name the cell', () => {
  const xlsx = source('books.xlsx', xlsxZip([
    '<row r="1"><c r="A1" t="inlineStr"><is><t>Invoice</t></is></c></row><row r="2"><c r="A2"><v>4470</v></c></row>',
    '<row r="1"><c r="A1" t="inlineStr"><is><t>Customer</t></is></c><c r="B1" t="inlineStr"><is><t>Ref</t></is></c></row>' +
      '<row r="5"><c r="A5" t="inlineStr"><is><t>Acme</t></is></c><c r="B5" t="inlineStr"><is><t>INV-4471</t></is></c></row>',
  ]));
  const found = extract({ path: xlsx, query: 'invoice 4471' });
  assert.equal(found.total_matches, 0, 'the words must be together');
  const ref = extract({ path: xlsx, query: '4471' });
  assert.deepEqual(ref.matches.map((match) => match.location), [{ sheet: 'Second', row: 5, column: 'B' }]);
  assert.equal(ref.matches[0].snippet, 'INV-4471');
  assert.deepEqual(excerpt({ handle: ref.handle, start: ref.matches[0].start, max_items: 1 }).items[0].cells, { A: 'Acme', B: 'INV-4471' });
  const csv = source('ledger.csv', 'ID,Memo\n1,paid invoice 4471 late\n2,other\n');
  const row = extract({ path: csv, query: 'Invoice 4471' });
  assert.deepEqual(row.header, ['ID', 'Memo']);
  // CSV rows are numbered as extract_document numbers them, the header being row 1.
  assert.deepEqual(row.matches[0].location, { row: 2, start_line: 2, end_line: 2, column: 'Memo' });
  assert.equal(excerpt({ handle: row.handle, start: row.matches[0].start, max_items: 1 }).items[0].row, 2);
});

test('a search with no match says whether the whole document was searched', () => {
  const whole = extract({ path: source('whole.docx', basicDocx(paragraph('Only this.'))), query: 'termination' });
  assert.equal(whole.total_matches, 0);
  assert.equal(whole.complete, true);
  assert.match(whole.note, /No match for "termination" in the whole document\./);
  const partial = extract({ path: source('partial.docx', basicDocx(paragraph('Visible text.') +
    '<w:p><w:r><w:drawing><w:t>Hidden in a drawing</w:t></w:drawing></w:r></w:p>')), query: 'termination' });
  assert.equal(partial.complete, false);
  assert.match(partial.note, /in the text that could be extracted/);
  assert.match(partial.note, /Extraction was partial/);
});

test('max_items caps the matches, total_matches counts them all, and bad queries are refused', () => {
  const path = source('many.txt', Array.from({ length: 50 }, (_, index) => `line ${index} has the word apple twice: apple`).join('\n'));
  const found = extract({ path, query: 'APPLE', max_items: 3 });
  assert.equal(found.matches.length, 3);
  assert.equal(found.total_matches, 50);
  assert.equal(found.matches[0].occurrences, 2);
  assert.deepEqual(found.matches.map((match) => match.start), [1, 2, 3]);
  assert.match(found.note, /first 3 of 50/);
  assert.equal(extract({ path, query: 'apple' }).matches.length, 20, 'twenty matches by default');
  for (const query of ['', '   ', 'x'.repeat(201), 7, '­']) {
    const refused = extract({ path, query });
    assert.match(refused.error, /query must/, JSON.stringify(query));
    assert.equal(refused.handle, undefined);
  }
});

test('the matches fit one page however many there are, and a long document is searched in time', () => {
  const line = `${'x '.repeat(1_900)}apple${' y'.repeat(1_900)}`;
  const path = source('wide.txt', Array.from({ length: 400 }, () => line).join('\n'));
  const started = Date.now();
  const found = extract({ path, query: 'apple', max_items: 10_000 });
  assert.equal(found.error, undefined);
  assert.ok(JSON.stringify(found).length < 60_000);
  assert.ok(found.matches.length > 20 && found.matches.length < 400, String(found.matches.length));
  assert.equal(found.total_matches, 400);
  assert.ok(Date.now() - started < 3_000, `took ${Date.now() - started} ms`);
});

test('folding maps every folded character back to the original text', () => {
  const { text, map } = foldText('  Straße  İs “quoted” — ok­!');
  assert.equal(text, "straße i̇s \"quoted\" - ok!");
  assert.equal(map.length, text.length);
  assert.equal(map[0], 2, 'leading space is dropped');
  assert.equal(searchQuery('ΟΔΟΣ').probe, '', 'no ASCII probe for a Greek query');
  const greek = extract({ path: source('greek.txt', 'Η οδος είναι ΟΔΟΣ'), query: 'ΟΔΟΣ' });
  assert.equal(greek.total_matches, 1);
  assert.equal(greek.matches[0].occurrences, 2, 'a final sigma matches its uppercase form');
});

test('an invisible soft hyphen does not split whitespace in a phrase or add a space to the query', () => {
  const path = source('spaced.txt', 'One \u00ad  two\nOne two');
  for (const query of ['one two', 'one \u00ad two', 'one two \u00ad']) {
    assert.equal(extract({ path, query }).total_matches, 2, query);
  }
  assert.throws(() => searchQuery('\u00ad \u00ad'), /contain text/);
});

test('a search snippet keeps a whole character at both edges of its context', () => {
  const text = 'start 😀' + 'a'.repeat(79) + 'needle' + 'b'.repeat(79) + '😀 end';
  const match = extract({ path: source('context.txt', text), query: 'needle' }).matches[0];
  assert.ok(match.snippet.isWellFormed());
  assert.equal(match.snippet, '…' + text.slice(6, -4) + '…');
});

test('a word with a soft hyphen inside it is found by the whole word (#656)', () => {
  const items = [{ text: 'Follow the instal\u00adlation guide.' }, { text: 'They co\u00adop\u00ader\u00adate. Invoice 4471\u00ad22 is due.' }, { text: 'Nothing here.' }];
  const find = (query) => searchItems({ items }, searchQuery(query), { pageChars: 10_000, check: () => {} });
  for (const [query, start] of [['installation', 1], ['Installation guide', 1], ['cooperate', 2], ['447122', 2], ['instal', 1]]) {
    const found = find(query);
    assert.equal(found.total, 1, query);
    assert.equal(found.matches[0].start, start, query);
  }
  assert.match(find('installation').matches[0].snippet, /instal\u00adlation guide/, 'the snippet is the original text');
  assert.equal(find('installer').total, 0);
  const path = source('hyphenated.txt', 'Intro.\nFollow the instal\u00adlation guide.\n');
  const found = extract({ path, query: 'installation' });
  assert.equal(found.total_matches, 1);
  assert.doesNotMatch(found.note, /No match/);
  assert.equal(extract({ path, query: 'in\u00adstallation' }).total_matches, 1, 'a soft hyphen in the query is dropped too');
});
