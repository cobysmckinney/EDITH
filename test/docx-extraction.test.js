import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { TOOL_REGISTRY } from '../src/tools.js';
import { basicDocx, contentTypes, documentXml, docxZip, paragraph } from './fixtures/docx-package.js';
const root = mkdtempSync(join(tmpdir(), 'edith-docx-'));
// file() writes the documents of the tests that name their folder workspace.
const workspace = root;
test.after(() => rmSync(root, { recursive: true, force: true }));
function source(name, bytes) { const path = join(root, name); writeFileSync(path, bytes); return path; }
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('DOCX retains body paragraph and table cell locations across excerpt pages', () => {
  const body = `${paragraph('One')}<w:tbl><w:tr><w:tc>${paragraph('A')}</w:tc><w:tc>${paragraph('B')}</w:tc></w:tr></w:tbl><w:p/><w:sectPr/>${paragraph('Two')}`;
  const bytes = basicDocx(body);
  const result = TOOL_REGISTRY.extract_document({ path: source('body.docx', bytes), max_items: 1 });
  assert.equal(result.source_sha256, hash(bytes));
  assert.equal(result.format, 'docx');
  assert.equal(result.complete, true);
  assert.deepEqual(result.items, [{ section: 1, paragraph: 1, text: 'One' }]);
  assert.deepEqual(result.warnings, []);
  const next = TOOL_REGISTRY.read_document_excerpt({ handle: result.handle, start: 2 });
  assert.deepEqual(next.items, [
    { section: 1, table: 1, row: 1, cell: 1, paragraph: 2, text: 'A' },
    { section: 1, table: 1, row: 1, cell: 2, paragraph: 3, text: 'B' },
    { section: 2, paragraph: 5, text: 'Two' },
  ]);
  assert.equal(next.source_sha256, hash(bytes));
  assert.equal(next.has_more, false);
});

test('DOCX refuses hostile packages and malformed XML without a handle', () => {
  const entries = { '[Content_Types].xml': contentTypes, 'word/document.xml': documentXml(paragraph('safe')) };
  const cases = [
    docxZip({ ...entries, '../escape': 'danger' }),
    docxZip({ ...entries, 'word/vbaProject.bin': 'macro' }),
    docxZip({ ...entries, 'word/vbaData.xml': 'macro' }),
    docxZip({ ...entries, 'word/document.xml': documentXml(paragraph('safe') + ' '.repeat(8_000_000)) }),
    docxZip({ ...entries, 'word/document.xml': '<w:document><w:body><w:p>' }),
    docxZip({ ...entries, 'word/document.xml': documentXml('<!DOCTYPE x [<!ENTITY x "oops">]><w:p/>') }),
    docxZip({ ...entries }, { trailing: Buffer.from('appended') }),
    (() => { const b = docxZip(entries); b[48] ^= 1; return b; })(), // CRC / compressed stream mismatch
    Buffer.from('not a zip'),
  ];
  for (const [index, bytes] of cases.entries()) {
    const result = TOOL_REGISTRY.extract_document({ path: source(`hostile-${index}.docx`, bytes) });
    assert.equal(result.complete, false, `case ${index}: ${JSON.stringify(result)}`);
    assert.equal(result.handle, undefined);
  }
});

test('DOCX warns and omits revisions, headers, footers and embedded content', () => {
  const xml = documentXml(`${paragraph('visible')}<w:ins>${paragraph('secret revision')}</w:ins><w:p><w:r><w:drawing/></w:r></w:p>`);
  const bytes = docxZip({ '[Content_Types].xml': contentTypes, 'word/document.xml': xml,
    'word/header1.xml': documentXml(paragraph('header')), 'word/footer1.xml': documentXml(paragraph('footer')),
    'word/media/image1.png': Buffer.from('image') });
  const result = TOOL_REGISTRY.extract_document({ path: source('warnings.docx', bytes) });
  assert.equal(result.complete, false);
  assert.deepEqual(result.items, [{ section: 1, paragraph: 1, text: 'visible' }]);
  assert(result.warnings.some(w => /Tracked changes/.test(w)));
  assert(result.warnings.some(w => /Headers and footers/.test(w)));
  assert(result.warnings.some(w => /Embedded/.test(w)));
  assert(!JSON.stringify(result).includes('secret revision'));
  const excerpt = TOOL_REGISTRY.read_document_excerpt({ handle: result.handle });
  assert.equal(excerpt.complete, false);
  assert.deepEqual(excerpt.items, result.items);
});

test('DOCX excerpt rejects changed source and cancellation without leaking text', () => {
  const path = source('changed.docx', basicDocx(paragraph('private text')));
  const first = TOOL_REGISTRY.extract_document({ path });
  assert.equal(first.complete, true);
  writeFileSync(path, basicDocx(paragraph('different private text')));
  assert.match(TOOL_REGISTRY.read_document_excerpt({ handle: first.handle }).error, /Source changed/);
  const abort = new AbortController(); abort.abort();
  const cancelled = TOOL_REGISTRY.extract_document({ path }, { signal: abort.signal });
  assert.match(cancelled.error, /cancelled/);
  assert(!JSON.stringify(cancelled).includes('private text'));
});

test('DOCX accepts ordinary ZIP file permissions without accepting links', () => {
  const bytes = basicDocx(paragraph('regular'));
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  bytes.writeUInt32LE(0x81a40000, central + 38); // Unix regular file mode 0100644
  const result = TOOL_REGISTRY.extract_document({ path: source('permissions.docx', bytes) });
  assert.equal(result.complete, true);
  assert.equal(result.items[0].text, 'regular');
  bytes.writeUInt32LE(0xa1ff0000, central + 38); // symlink
  assert.equal(TOOL_REGISTRY.extract_document({ path: source('link.docx', bytes) }).complete, false);
});

test('DOCX section break inside a paragraph belongs to the preceding section', () => {
  const body = `<w:p><w:r><w:t>Before</w:t></w:r><w:pPr><w:sectPr/></w:pPr></w:p>${paragraph('After')}`;
  const result = TOOL_REGISTRY.extract_document({ path: source('section.docx', basicDocx(body)) });
  assert.deepEqual(result.items, [{ section: 1, paragraph: 1, text: 'Before' },
    { section: 2, paragraph: 2, text: 'After' }]);
});

function file(name, content) {
  const path = join(workspace, name);
  writeFileSync(path, content);
  return path;
}

// 3. Office-saved ZIP flags, data descriptors and common workbook parts.
test("DOCX with Office general-purpose flags or data descriptors is extracted", () => {
  const entries = { "[Content_Types].xml": contentTypes, "word/document.xml": documentXml(paragraph("Office saved")) };
  for (const [name, options] of [["flags", { flags: 0x0006 }], ["descriptor", { descriptor: true }],
    ["descriptor-unsigned", { descriptor: true, signature: false }], ["utf8", { flags: 0x0806 }]]) {
    const result = TOOL_REGISTRY.extract_document({ path: file(`${name}.docx`, docxZip(entries, options)) });
    assert.equal(result.error, undefined, `${name}: ${JSON.stringify(result)}`);
    assert.equal(result.items[0].text, "Office saved");
  }
  const encrypted = TOOL_REGISTRY.extract_document({ path: file("encrypted.docx", docxZip(entries, { flags: 0x0001 })) });
  assert.match(encrypted.error, /Malformed or unsafe/);
});

test("documents larger than 1 MB with media are extracted", () => {
  const media = Buffer.alloc(3_000_000, 7);
  const bytes = docxZip({ "[Content_Types].xml": contentTypes, "word/document.xml": documentXml(paragraph("Big file")), "word/media/image1.png": media }, { method: 0 });
  assert.ok(bytes.length > 1_000_000);
  const result = TOOL_REGISTRY.extract_document({ path: file("big.docx", bytes) });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.equal(result.items[0].text, "Big file");
  const bomb = docxZip({ "[Content_Types].xml": contentTypes, "word/document.xml": documentXml(paragraph("x") + " ".repeat(8_000_000)) });
  assert.match(TOOL_REGISTRY.extract_document({ path: file("bomb.docx", bomb) }).error, /too large to read/);
});
