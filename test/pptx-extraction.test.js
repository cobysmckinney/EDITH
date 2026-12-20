import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { TOOL_REGISTRY } from '../src/tools.js';
import { pptxZip, slide, shape, table, P, R } from './fixtures/pptx-package.js';
import { readFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { docxZip } from './fixtures/docx-package.js';
import { temporaryFolder, fileWriter } from './helpers/fixture-home.js';
const root = temporaryFolder('orion-pptx-');
// file() writes the decks of the tests that name their folder workspace.
const workspace = root;
const PPTX_REL = R;
function source(name, bytes) { const path = join(root, name); writeFileSync(path, bytes); return path; }
test('PPTX preserves slide order, text blocks, table coordinates, notes and empty slides', () => {
  const bytes = pptxZip([slide(shape('Title') + table('Cell')), slide(''), slide(shape('Third'))], { notes: { 1: shape('Presenter only') } });
  const path = source('deck.pptx', bytes);
  const first = TOOL_REGISTRY.extract_document({ path, max_items: 2 });
  assert.equal(first.complete, true);
  assert.equal(first.format, 'pptx'); assert.equal(first.method, 'bounded-ooxml');
  assert.equal(first.source_sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(first.total_items, 4);
  assert.deepEqual(first.items, [
    { slide: 1, slide_id: '256', kind: 'text', shape: 1, paragraph: 1, text: 'Title' },
    { slide: 1, slide_id: '256', kind: 'table_cell', table: 1, row: 1, cell: 1, paragraph: 1, text: 'Cell' },
  ]);
  const rest = TOOL_REGISTRY.read_document_excerpt({ handle: first.handle, start: 3 });
  assert.deepEqual(rest.items, [
    { slide: 1, slide_id: '256', kind: 'note', shape: 1, paragraph: 1, text: 'Presenter only' },
    { slide: 3, slide_id: '258', kind: 'text', shape: 1, paragraph: 1, text: 'Third' },
  ]);
  assert.equal(rest.has_more, false);
  assert(first.warnings.some(x => /empty slide 2/i.test(x)));
  assert.equal(rest.source_sha256, first.source_sha256);
  writeFileSync(path, pptxZip([]));
  assert.match(TOOL_REGISTRY.read_document_excerpt({ handle: first.handle }).error, /Source changed/);
});
test('PPTX rejects malformed, macro, external relationship and bomb packages', () => {
  const cases = [Buffer.from('not zip'), pptxZip(undefined, { extra: { 'ppt/vbaProject.bin': 'macro' } }),
    pptxZip(undefined, { extra: { '../evil': 'bad' } }),
    pptxZip([slide(shape('x') + ' '.repeat(8_000_000))]),
    pptxZip([slide(shape('bad &'))]), pptxZip([slide('<!DOCTYPE foo>')]),
    pptxZip(undefined, { rels: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/slide" Target="https://private.example" TargetMode="External"/></Relationships>` }),
    pptxZip([slide(shape('x'))], { presentation: `<p:presentation xmlns:p="${P}" xmlns:r="${R}"><p:sldIdLst><p:sldId id="256" r:id="missing"/></p:sldIdLst></p:presentation>` }),
    pptxZip(undefined, { extra: { 'ppt/slides/slide2.xml': slide(shape('unrelated')) } }),
  ];
  for (const [i, bytes] of cases.entries()) {
    const result = TOOL_REGISTRY.extract_document({ path: source(`unsafe-${i}.pptx`, bytes) });
    assert.equal(result.complete, false, `case ${i}: ${JSON.stringify(result)}`);
    assert.equal(result.handle, undefined);
  }
});
test('PPTX cancellation and text item limits fail without leaking content', () => {
  const path = source('cancel.pptx', pptxZip());
  const controller = new AbortController(); controller.abort();
  const result = TOOL_REGISTRY.extract_document({ path }, { signal: controller.signal });
  assert.match(result.error, /cancelled/);
  assert(!JSON.stringify(result).includes('Hello'));
  const huge = pptxZip([slide(shape('x'.repeat(8100)))]);
  assert.equal(TOOL_REGISTRY.extract_document({ path: source('huge-text.pptx', huge) }).complete, false);
});
test('PPTX warns on image/chart markup and does not claim graphic text as a shape', () => {
  const body = '<p:pic/><p:graphicFrame><a:graphic><a:graphicData><a:p><a:r><a:t>chart-label</a:t></a:r></a:p></a:graphicData></a:graphic></p:graphicFrame>';
  const result = TOOL_REGISTRY.extract_document({ path: source('graphics.pptx', pptxZip([slide(shape('Text') + body)])) });
  assert.equal(result.complete, false);
  assert.deepEqual(result.items.map(x => x.text), ['Text']);
  assert.equal(result.items[0].slide, 1);
  assert(result.warnings.some(x => /images/i.test(x)));
  assert(result.warnings.some(x => /charts/i.test(x)));
});
test('PPTX warns about a chart even when another graphic frame contains a table', () => {
  const bytes = pptxZip([slide(table('Cell') + '<p:graphicFrame><a:graphic><a:graphicData/></a:graphic></p:graphicFrame>')]);
  const result = TOOL_REGISTRY.extract_document({ path: source('mixed.pptx', bytes) });
  assert.equal(result.complete, false);
  assert(result.warnings.some(x => /charts/i.test(x)));
  assert.equal(TOOL_REGISTRY.read_document_excerpt({ handle: result.handle }).complete, false);
});
test('library-generated PowerPoint with printer settings is extracted; the settings are never read', () => {
  const path = join(import.meta.dirname, 'fixtures/python-pptx-layout.pptx');
  const result = TOOL_REGISTRY.extract_document({ path });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.ok(result.handle);
  assert.deepEqual(result.items.map(item => [item.slide, item.kind, item.text]), [[1, 'text', 'Library slide']]);
  assert(!JSON.stringify(result.warnings).includes('printerSettings'));
});
test('PPTX preserves multi-cell table positions and coalesces text runs per paragraph', () => {
  const multi = '<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>A</a:t></a:r><a:r><a:t>B</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>C</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>';
  const result = TOOL_REGISTRY.extract_document({ path: source('table.pptx', pptxZip([slide(multi)])) });
  assert.deepEqual(result.items.map(({ row, cell, paragraph, text }) => [row, cell, paragraph, text]), [[1, 1, 1, 'AB'], [1, 2, 1, 'C']]);
});
test('PPTX refuses external hyperlink targets even without a relationship part', () => {
  const linked = slide(shape('Text') + `<p:sp><p:txBody><a:p><a:endParaRPr><a:hlinkClick r:id="rExternal"/></a:endParaRPr></a:p></p:txBody></p:sp>`);
  assert.equal(TOOL_REGISTRY.extract_document({ path: source('linked.pptx', pptxZip([linked])) }).complete, false);
});
const genuine = join(import.meta.dirname, 'fixtures/python-pptx-multislide-safe.pptx');
function repack(change) {
  const zip = readFileSync(genuine), parts = {};
  for (let p = 0; p < zip.length - 22;) {
    if (zip.readUInt32LE(p) !== 0x04034b50) break;
    const n = zip.readUInt16LE(p + 26), size = zip.readUInt32LE(p + 18);
    const name = zip.subarray(p + 30, p + 30 + n).toString();
    const compressed = zip.subarray(p + 30 + n, p + 30 + n + size);
    parts[name] = zip.readUInt16LE(p + 8) === 8 ? inflateRawSync(compressed) : compressed;
    p += 30 + n + size;
  }
  change(parts);
  return docxZip(parts);
}
test('genuine multi-slide styled deck follows slide and notes relationships with partial media coverage', () => {
  const result = TOOL_REGISTRY.extract_document({ path: genuine, max_items: 20 });
  assert.equal(result.complete, false);
  assert.ok(result.handle);
  assert.deepEqual(result.items.filter(i => i.kind === 'text').map(i => [i.slide, i.text]), [[1, 'Quarterly Title'], [2, 'Second slide body']]);
  assert.deepEqual(result.items.filter(i => i.kind === 'table_cell').map(i => [i.slide, i.row, i.cell, i.text]),
    [[1, 1, 1, 'North'], [1, 1, 2, 'South'], [1, 2, 1, '12'], [1, 2, 2, '34']]);
  assert(result.items.some(i => i.kind === 'note' && i.slide === 1 && i.text === 'Speaker detail only'));
  assert(result.warnings.some(w => /layout|master|theme/i.test(w)));
  assert(result.warnings.some(w => /image/i.test(w)));
  assert.equal(TOOL_REGISTRY.read_document_excerpt({ handle: result.handle }).complete, false);
});
test('genuine deck refuses orphan, relinked, external and active parts without handle', () => {
  const variants = [
    p => { p['ppt/slides/_rels/slide2.xml.rels'] = Buffer.from(p['ppt/slides/_rels/slide2.xml.rels'].toString().replace('../media/image1.png', '../media/missing.png')); },
    p => { p['ppt/slides/_rels/slide2.xml.rels'] = Buffer.from(p['ppt/slides/_rels/slide2.xml.rels'].toString().replace('../media/image1.png', 'https://example.test/p.png').replace('Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"', 'TargetMode="External" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"')); },
    p => { p['ppt/slideLayouts/_rels/slideLayout6.xml.rels'] = Buffer.from(p['ppt/slideLayouts/_rels/slideLayout6.xml.rels'].toString().replace('../slideMasters/slideMaster1.xml','../slideMasters/missing.xml')); },
    p => { p['ppt/slides/slide99.xml'] = p['ppt/slides/slide1.xml']; },
    p => { p['ppt/slides/slide2.xml'] = Buffer.from(p['ppt/slides/slide2.xml'].toString().replace('r:embed="rId2"','r:embed="rId1"')); },
    p => { p['ppt/notesSlides/_rels/notesSlide1.xml.rels'] = Buffer.from(p['ppt/notesSlides/_rels/notesSlide1.xml.rels'].toString().replace('../slides/slide1.xml','../slides/slide2.xml')); },
    p => { p['ppt/slideLayouts/slideLayout6.xml'] = Buffer.from('<!DOCTYPE malicious>'); },
    p => { p['ppt/vbaProject.bin'] = Buffer.from('macro'); },
  ];
  for (const [i, variant] of variants.entries()) {
    const result = TOOL_REGISTRY.extract_document({ path: source(`genuine-adversary-${i}.pptx`, repack(variant)) });
    assert.equal(result.complete, false, `case ${i}`); assert.equal(result.handle, undefined, `case ${i}`);
  }
});
test('genuine deck with an extension the reader does not know is extracted, and the extension is named', () => {
  const unknown = p => { p['ppt/slideLayouts/slideLayout6.xml'] = Buffer.from(p['ppt/slideLayouts/slideLayout6.xml'].toString().replace('</p:sldLayout>', '<p:extLst><p:ext><x:active xmlns:x="urn:unsafe"/></p:ext></p:extLst></p:sldLayout>')); };
  const result = TOOL_REGISTRY.extract_document({ path: source('genuine-unknown-extension.pptx', repack(unknown)), max_items: 20 });
  assert.ok(result.handle, JSON.stringify(result));
  assert(result.items.some(item => item.text === 'Quarterly Title'));
  assert(!JSON.stringify(result.items).includes('active'));
  assert(result.warnings.includes('PowerPoint extension data omitted: active.'), JSON.stringify(result.warnings));
});

const PACKAGE_REL = "http://schemas.openxmlformats.org/package/2006/relationships";

const file = fileWriter(workspace);

test("PPTX hyperlinks keep their text instead of failing the deck", () => {
  const linked = slide(shape("Plain") + `<p:sp><p:txBody><a:p><a:r><a:rPr><a:hlinkClick r:id="rLink"/></a:rPr><a:t>Linked text</a:t></a:r></a:p></p:txBody></p:sp>`);
  const rels = `<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rLink" Type="${PPTX_REL}/hyperlink" Target="https://example.test/page" TargetMode="External"/></Relationships>`;
  const bytes = pptxZip([linked], { extra: { "ppt/slides/_rels/slide1.xml.rels": rels }, zip: { flags: 0x0006 } });
  const result = TOOL_REGISTRY.extract_document({ path: file("linked.pptx", bytes) });
  assert.equal(result.error, undefined, JSON.stringify(result));
  assert.deepEqual(result.items.map((item) => item.text), ["Plain", "Linked text"]);
  assert.ok(result.warnings.some((warning) => /Hyperlink targets/.test(warning)));
  assert.doesNotMatch(JSON.stringify(result), /example\.test/);
});

// A deck create_artifact writes (pptxgenjs: jpg declared as image/jpg, chart
// targets with a leading "/") reads back through extract_document.
test("extract_document reads the decks Orion writes, with charts, tables, pictures and notes", async () => {
  const { validateDeckSpec, writeDeck } = await import("../src/artifacts/pptx-writer.js");
  const picture = Buffer.from("89504E470D0A1A0A0000000D4948445200000001000000010806000000" + "1F15C4890000000D49444154789C6360000002000154A24F5D0000000049454E44AE426082", "hex");
  const deck = validateDeckSpec({ slides: [
    { title: "Quarterly review", subtitle: "2026" },
    { title: "Highlights", bullets: ["Revenue up", "Costs down"], notes: "Mention the new office." },
    { title: "Numbers", table: { columns: ["Region", "Sales"], rows: [["North", "12"]] } },
    { title: "Trend", chart: { type: "bar", categories: ["Q1", "Q2"], series: [{ name: "Sales", values: [3, 5] }] } },
    { title: "Team", image: { path: "team.png" } },
  ] });
  const { bytes } = await writeDeck(deck, { title: "Review", images: new Map([["team.png", { bytes: picture, type: "png", mime: "image/png", width: 1, height: 1 }]]) });
  const result = TOOL_REGISTRY.extract_document({ path: file("written.pptx", bytes) });
  assert.equal(result.error, undefined, JSON.stringify(result));
  const texts = result.items.map((item) => item.text);
  for (const expected of ["Quarterly review", "Revenue up", "Mention the new office.", "North", "Trend", "Team"]) assert.ok(texts.includes(expected), expected);
  assert.ok(result.warnings.some((warning) => /Images omitted/.test(warning)));
});

// Every layout and chart type create_artifact offers reads back, so a deck it
// writes is never one extract_document refuses.
test("extract_document reads every layout and chart type create_artifact writes", async () => {
  const { validateDeckSpec, writeDeck, CHART_TYPES } = await import("../src/artifacts/pptx-writer.js");
  const deck = validateDeckSpec({ theme: { dark: true }, slides: [
    { layout: "title", title: "Opening", subtitle: "Plan" },
    { layout: "section", title: "Part one" },
    { title: "Prose", text: "A paragraph of text." },
    { title: "Side by side", columns: [{ heading: "Left", bullets: ["One"] }, { heading: "Right", text: "Two" }] },
    ...CHART_TYPES.map((type) => ({ title: `Chart ${type}`, chart: { type, categories: ["A", "B"], series: [{ name: "S", values: [1, 2] }] } })),
  ] });
  const { bytes } = await writeDeck(deck, { title: "Every layout" });
  const result = TOOL_REGISTRY.extract_document({ path: file("every-layout.pptx", bytes) });
  assert.equal(result.error, undefined, JSON.stringify(result));
  const texts = result.items.map((item) => item.text);
  for (const expected of ["Opening", "Part one", "A paragraph of text.", "Left", "Two", ...CHART_TYPES.map((type) => `Chart ${type}`)]) assert.ok(texts.includes(expected), expected);
});

// Each slide is inflated and charged against the package limit once, so a
// deck may hold as much XML as a document.
test("a slide's XML counts once against the extraction limit", () => {
  const bulky = (text) => slide(`${shape(text)}<!--${"x".repeat(5_000_000)}-->`);
  const result = TOOL_REGISTRY.extract_document({ path: file("bulky.pptx", pptxZip([bulky("One"), bulky("Two")])) });
  assert.equal(result.error, undefined, JSON.stringify(result).slice(0, 300));
  assert.deepEqual(result.items.map((item) => item.text), ["One", "Two"]);
});

test("a slide's relationship id is found by its namespace, whatever prefix the presentation uses (#659)", () => {
  const presentation = (declaration, attribute) =>
    `<p:presentation xmlns:p="${P}" ${declaration}><p:sldIdLst><p:sldId id="256" ${attribute}="rId1"/></p:sldIdLst></p:presentation>`;
  const read = (name, xml) => TOOL_REGISTRY.extract_document({ path: source(name, pptxZip(undefined, { presentation: xml })) });
  const other = read("other-prefix.pptx", presentation(`xmlns:rel="${R}"`, "rel:id"));
  assert.equal(other.error, undefined, JSON.stringify(other));
  assert.deepEqual(other.items.map((item) => item.text), ["Hello"]);
  assert.deepEqual(read("usual-prefix.pptx", presentation(`xmlns:r="${R}"`, "r:id")).items, other.items);
  assert.match(read("unrelated-namespace.pptx", presentation('xmlns:r="urn:example:not-relationships"', "r:id")).error, /Malformed or unsafe PPTX package/);
});

test("each shape of a group is its own shape, not more paragraphs of the shape before it", () => {
  const group = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="9" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${shape('In group A')}${shape('In group B')}</p:grpSp>`;
  const result = TOOL_REGISTRY.extract_document({ path: source('grouped.pptx', pptxZip([slide(shape('Title') + group + shape('After'))])) });
  assert.deepEqual(result.items.map(({ shape: number, paragraph, text }) => [number, paragraph, text]),
    [[1, 1, 'Title'], [2, 1, 'In group A'], [3, 1, 'In group B'], [4, 1, 'After']]);
});

test("a notes page's slide number, date, header and footer are not read as notes; the notes and the slide's own footer are", () => {
  const placeholder = (type, paragraph) => `<p:sp><p:nvSpPr><p:cNvPr id="4" name="${type}"/><p:cNvSpPr/><p:nvPr><p:ph type="${type}" idx="5"/></p:nvPr></p:nvSpPr>` +
    `<p:spPr/><p:txBody><a:bodyPr/><a:p>${paragraph}</a:p></p:txBody></p:sp>`;
  const slideNumber = placeholder('sldNum', '<a:fld id="{B6F15528-21DE-4FAA-801E-634DDDAF4B2B}" type="slidenum"><a:t>1</a:t></a:fld>');
  const notes = placeholder('sldImg', '') + placeholder('body', '<a:r><a:t>Say hello</a:t></a:r>') + slideNumber +
    placeholder('dt', '<a:fld id="{1}" type="datetime1"><a:t>12/19/2026</a:t></a:fld>') + placeholder('hdr', '<a:r><a:t>Handout</a:t></a:r>') +
    placeholder('ftr', '<a:r><a:t>Confidential</a:t></a:r>') + table('Talking points');
  const bytes = pptxZip([slide(shape('Title') + slideNumber)], { notes: { 1: notes } });
  const result = TOOL_REGISTRY.extract_document({ path: source('notes-page.pptx', bytes) });
  assert.deepEqual(result.items.map(({ kind, text }) => [kind, text]),
    [['text', 'Title'], ['text', '1'], ['note', 'Say hello'], ['table_cell', 'Talking points']]);
});
