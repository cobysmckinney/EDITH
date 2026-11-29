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
import { pptxZip, slide, shape, P, R } from './fixtures/pptx-package.js';
import { powerpointDeck, slideXml, textShape, transition } from './fixtures/powerpoint-package.js';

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
  // Items are sheet rows: 10,000 cells are 1,000 rows of 10.
  assert.equal(result.total_items, 1_000);
  assert.equal(result.complete, false);
  const warning = result.warnings.find(text => /Cell limit reached/.test(text));
  assert.match(warning, /only the first 10,000 cells were extracted, ending at J1000 of sheet 1 \(First\)/);
  assert.match(warning, /The rest of sheet 1 \(First\), whose declared range is A1:J1001, and 1 later sheet \(Second\) omitted\./);
  const last = TOOL_REGISTRY.read_document_excerpt({ handle: result.handle, start: 1_000 });
  assert.deepEqual(last.items.map(item => [item.sheet, item.row, item.cells.J]), [['First', 1000, '1000']]);
  assert.equal(last.has_more, false);
  assert.equal(last.complete, false);
});

test('a workbook of exactly the cell limit is complete, and a limit reached on a sheet boundary names both sheets', () => {
  const exact = extract('exact.xlsx', xlsxZip([grid(1000)]));
  assert.equal(exact.total_items, 1_000);
  assert.equal(exact.complete, true, JSON.stringify(exact.warnings));
  assert(!exact.warnings.some(text => /limit/i.test(text)));
  const boundary = extract('boundary.xlsx', xlsxZip([grid(1000), '<row r="4"><c r="B4"><v>1</v></c></row>']));
  assert.equal(boundary.total_items, 1_000);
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
  assert.deepEqual(result.items.map(item => [item.sheet, item.row, item.cells]), [['Second', 1, { A: 'Summary' }]]);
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
  assert.deepEqual(result.items.map(item => item.cells.A), ['1']);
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
  assert.equal(result.items[0].cells.A, 's10049');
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

// --- Decks as PowerPoint saves them --------------------------------------
const PRESENTATION_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.';
const PACKAGE_RELS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const rels = entries => `<Relationships xmlns="${PACKAGE_RELS}">${entries.map(([id, type, target, mode]) =>
  `<Relationship Id="${id}" Type="${type.includes(':') ? type : `${R}/${type}`}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`).join('')}</Relationships>`;
const texts = result => result.items.map(item => [item.slide, item.kind, item.text]);
const UNORDERED = 'Slide visual order, layout formatting, animations, hidden state and speaker attribution are not inferred.';

test('a deck with the parts and extension lists PowerPoint 2013 and later write is extracted', () => {
  const result = extract('powerpoint.pptx', powerpointDeck(), { max_items: 20 });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.ok(result.handle);
  assert.deepEqual(texts(result), [[1, 'text', 'Quarterly review'], [1, 'text', 'Revenue grew'], [1, 'note', 'Mention the forecast'],
    [2, 'text', 'By region'], [2, 'table_cell', 'Region'], [2, 'table_cell', 'Sales']]);
  assert.deepEqual(result.items.filter(item => item.slide === 1 && item.kind === 'text').map(item => item.shape), [1, 2]);
  // Comments and the chart are not read, and the result says so by name.
  assert.equal(result.complete, false);
  assert.deepEqual(result.warnings, [
    'Presentation layouts, masters, themes and metadata are omitted; formatting and inherited text are not extracted.',
    'Images omitted; inspect original slides.',
    'Presentation parts not extracted (comments, charts, diagrams, media or other unsupported content) omitted: ppt/comments/comment1.xml, ppt/charts/chart1.xml, ppt/embeddings/Microsoft_Excel_Worksheet.xlsx.',
    'Charts and unsupported graphics omitted.',
    UNORDERED,
  ]);
  assert(!JSON.stringify(result).includes('Reviewer comment'));
});

test('each thing PowerPoint adds to a deck is accepted on its own and leaves the result complete', () => {
  const p15 = 'http://schemas.microsoft.com/office/powerpoint/2012/main', p14 = 'http://schemas.microsoft.com/office/powerpoint/2010/main';
  const overrides = `<Override PartName="/ppt/presentation.xml" ContentType="${PRESENTATION_TYPE}presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="${PRESENTATION_TYPE}slide+xml"/>`;
  const presentationRels = extra => rels([['rId1', 'slide', 'slides/slide1.xml'], ...extra]);
  const presentation = extensions => `<p:presentation xmlns:p="${P}" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:extLst>${extensions}</p:extLst></p:presentation>`;
  const variants = {
    'extension list in presentation.xml': { presentation: presentation(`<p:ext uri="{EFAFB233-063F-42B5-8137-9DF3F51BA10A}"><p15:sldGuideLst xmlns:p15="${p15}"/></p:ext>`) },
    'extension lists in a slide': { slides: [slideXml(textShape(2, 'Title 1', 'Hello'))] },
    'emf, gif, wmf and bin content types': { types: `<Types xmlns="${CONTENT_TYPES}"><Default Extension="bin" ContentType="${PRESENTATION_TYPE}printerSettings"/>` +
      `<Default Extension="emf" ContentType="image/x-emf"/><Default Extension="gif" ContentType="image/gif"/><Default Extension="wmf" ContentType="image/x-wmf"/>${overrides}</Types>` },
    'commentAuthors.xml': { rels: presentationRels([['rId2', 'commentAuthors', 'commentAuthors.xml']]),
      extra: { 'ppt/commentAuthors.xml': `<p:cmAuthorLst xmlns:p="${P}"/>` } },
    'revisionInfo.xml': { rels: presentationRels([['rId2', 'http://schemas.microsoft.com/office/2015/10/relationships/revisionInfo', 'revisionInfo.xml']]),
      extra: { 'ppt/revisionInfo.xml': '<p1510:revInfo xmlns:p1510="http://schemas.microsoft.com/office/powerpoint/2015/10/main"/>' } },
    'docMetadata/LabelInfo.xml': { extra: { 'docMetadata/LabelInfo.xml': '<clbl:labelList xmlns:clbl="http://schemas.microsoft.com/office/2020/mipLabelMetadata"/>',
      '_rels/.rels': rels([['rId1', 'officeDocument', 'ppt/presentation.xml'], ['rId2', 'http://schemas.microsoft.com/office/2020/02/relationships/classificationlabels', 'docMetadata/LabelInfo.xml']]) } },
    'a transition with a duration': { slides: [slideXml(textShape(2, 'Title 1', 'Hello'), transition)] },
    'sections': { presentation: presentation(`<p:ext uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}"><p14:sectionLst xmlns:p14="${p14}">` +
      '<p14:section name="Intro" id="{0A1B2C3D-0000-4000-8000-000000000001}"><p14:sldIdLst><p14:sldId id="256"/></p14:sldIdLst></p14:section></p14:sectionLst></p:ext>') },
  };
  for (const [name, { slides, ...options }] of Object.entries(variants)) {
    const result = extract(`${name.replace(/[^a-z]+/gi, '-')}.pptx`, pptxZip(slides, options));
    assert.equal(result.error, undefined, `${name}: ${JSON.stringify(result)}`);
    assert.deepEqual(texts(result), [[1, 'text', 'Hello']], name);
    assert.equal(result.complete, true, `${name}: ${JSON.stringify(result.warnings)}`);
    assert.deepEqual(result.warnings, [UNORDERED], name);
  }
});

test('an extension this reader does not know is named, and nothing inside an extension list is read as slide text', () => {
  const future = '<p:extLst><p:ext uri="{00000000-0000-4000-8000-000000000000}"><x:future xmlns:x="urn:example:future"><a:p><a:r><a:t>inside the extension</a:t></a:r></a:p></x:future></p:ext></p:extLst>';
  const body = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr>${future}</p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Visible</a:t></a:r></a:p></p:txBody></p:sp>`;
  const result = extract('unknown-extension.pptx', pptxZip([slide(body)]));
  assert.deepEqual(texts(result), [[1, 'text', 'Visible']]);
  assert.equal(result.items[0].paragraph, 1);
  assert.equal(result.complete, false);
  assert(result.warnings.includes('PowerPoint extension data omitted: future.'), JSON.stringify(result.warnings));
});

test('alternate content is read in its fallback form, and the result says a newer feature was left out', () => {
  const mc = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
  const alternate = `<mc:AlternateContent xmlns:mc="${mc}"><mc:Choice xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" Requires="a14">${shape('equation as math')}</mc:Choice>` +
    `<mc:Fallback>${shape('equation as fallback')}</mc:Fallback></mc:AlternateContent>`;
  const result = extract('alternate.pptx', pptxZip([slide(shape('Before') + alternate + shape('After'))]));
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.deepEqual(result.items.map(item => [item.shape, item.paragraph, item.text]), [[1, 1, 'Before'], [2, 1, 'equation as fallback'], [3, 1, 'After']]);
  assert.equal(result.complete, false);
  assert(result.warnings.some(warning => /needs a newer PowerPoint feature .* omitted; the fallback saved for older versions is extracted\./.test(warning)), JSON.stringify(result.warnings));
});

test('a deck with an object that links out, can run or is embedded is still refused', () => {
  const slideRels = extra => parts => {
    parts['ppt/slides/_rels/slide2.xml.rels'] = rels([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'], ['rId3', 'chart', '../charts/chart1.xml'], ...extra]);
  };
  const replace = (name, from, to) => parts => {
    assert(parts[name].includes(from), `${name} does not hold ${from}`);
    parts[name] = parts[name].replace(from, to);
  };
  const variants = {
    'OLE object part': parts => { parts['ppt/embeddings/oleObject1.bin'] = Buffer.from('ole'); },
    'ActiveX part': parts => { parts['ppt/activeX/activeX1.xml'] = '<ax:ocx xmlns:ax="http://schemas.microsoft.com/office/2006/activeX"/>'; },
    'embedded file that is not a workbook': parts => { parts['ppt/embeddings/Microsoft_Word_Document.docm'] = Buffer.from('doc'); },
    'macro project': parts => { parts['ppt/vbaProject.bin'] = Buffer.from('macro'); },
    'OLE relationship': slideRels([['rId9', 'oleObject', '../embeddings/Microsoft_Excel_Worksheet.xlsx']]),
    'package relationship': slideRels([['rId9', 'package', '../embeddings/Microsoft_Excel_Worksheet.xlsx']]),
    'control relationship': slideRels([['rId9', 'control', '../charts/chart1.xml']]),
    'relationship to a part outside the file': slideRels([['rId9', 'comments', 'https://example.test/comments.xml', 'External']]),
    'unknown relationship to a part that is not there': slideRels([['rId9', 'tags', '../tags/tag1.xml']]),
    'unknown relationship to a slide': slideRels([['rId9', 'tags', 'slide1.xml']]),
    'slide nothing refers to': parts => { parts['ppt/slides/slide9.xml'] = parts['ppt/slides/slide2.xml']; },
    'picture that embeds a part that is not a picture': replace('ppt/slides/slide2.xml', '</p:spTree>', '<p:pic><p:blipFill><a:blip r:embed="rId3"/></p:blipFill></p:pic></p:spTree>'),
    'picture type declared as something else': replace('[Content_Types].xml', 'image/x-emf', 'application/octet-stream'),
    'png declared as something else': replace('[Content_Types].xml', '<Default Extension="gif" ContentType="image/gif"/>', '<Default Extension="png" ContentType="text/plain"/>'),
  };
  for (const [name, change] of Object.entries(variants)) {
    const result = extract(`refused-${name.replace(/[^a-z]+/gi, '-')}.pptx`, powerpointDeck(parts => { change(parts); }));
    assert.match(result.error ?? '', /^(Unsupported PPTX package parts or relationships; no content extracted\.|Malformed or unsafe PPTX package\.)$/, `${name}: ${JSON.stringify(result)}`);
    assert.equal(result.handle, undefined, name);
    assert.equal(result.complete, false, name);
  }
});
