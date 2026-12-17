// The package layer the Office readers share (src/ooxml-package.js), and
// that write_document's writer writes what it accepts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readRelationships, readContentTypes, declaresPart, unreadParts, createWarnings, zipParts, isPackagePartName,
  MAX_PACKAGE_PARTS, HYPERLINK_RELATIONSHIP, RELATIONSHIPS_NS } from '../src/ooxml-package.js';
import { zipPackage } from '../src/documents/zip-writer.js';
import { docxZip } from './fixtures/docx-package.js';

const none = () => {};
const RELS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const rels = (body) => `<Relationships xmlns="${RELS}">${body}</Relationships>`;
const types = (body) => `<Types xmlns="${TYPES}">${body}</Types>`;

test('Office ZIP entries can carry local timestamps and ownership fields without shifting their contents', () => {
  const timestamp = Buffer.from('555405000100000000', 'hex');
  const owner = Buffer.from('75780b000104e803000004e8030000', 'hex');
  const parts = { 'a.xml': '<a>One</a>', 'b.xml': '<b>Two</b>' };
  for (const method of [0, 8]) for (const descriptor of [false, true]) {
    const bytes = docxZip(parts, { method, descriptor, localExtra: Buffer.concat([timestamp, owner]), centralExtra: timestamp });
    const parsed = zipParts(bytes, none);
    for (const [name, value] of Object.entries(parts)) assert.equal(parsed.read(name), value);
  }
});

test('Office ZIP extra fields must fit and cannot introduce ZIP64, encryption or alternative paths', () => {
  const parts = { 'a.xml': '<a/>' };
  for (const hex of ['55', '5554ff00', '555401000000', '01000000', '17000000', '01990000', '75700000']) {
    for (const location of ['localExtra', 'centralExtra']) {
      const bytes = docxZip(parts, { [location]: Buffer.from(hex, 'hex') });
      assert.throws(() => zipParts(bytes, none), /Malformed or unsafe/, location + ' ' + hex);
    }
  }
  const short = docxZip(parts, { method: 0, localExtra: Buffer.from('555405000100000000', 'hex') });
  short.writeUInt16LE(0, 28);
  assert.throws(() => zipParts(short, none), /Malformed or unsafe/, 'no unaccounted bytes before the central directory');
  short.writeUInt16LE(65535, 28);
  assert.throws(() => zipParts(short, none), /Malformed or unsafe/, 'extra cannot extend into the directory');
});

test('relationships: each format states which targets it takes', () => {
  const absolute = rels(`<Relationship Id="rId1" Type="${RELATIONSHIPS_NS}/worksheet" Target="/xl/worksheets/sheet1.xml"/>`);
  const internal = absolute.replace(' Target=', ' TargetMode="Internal" Target=');
  assert.deepEqual(readRelationships(internal, none, 'XLSX'), readRelationships(absolute, none, 'XLSX'));
  for (const invalid of [internal.replace('Internal', 'External'), internal.replace('Internal', 'Unknown'),
    internal.replace('/xl/', '//server/'), internal.replace('/xl/', 'https://example.invalid/')]) {
    assert.throws(() => readRelationships(invalid, none, 'XLSX'), /Malformed or unsafe XLSX/);
  }
  assert.deepEqual([...readRelationships(absolute, none, 'XLSX')], [['rId1', { type: `${RELATIONSHIPS_NS}/worksheet`, target: '/xl/worksheets/sheet1.xml' }]]);
  // A package-absolute target (pptxgenjs writes chart targets so) is a path inside the package; "//" is not.
  assert.equal(readRelationships(absolute, none, 'PPTX', { hyperlinks: true, strictTargets: true }).get('rId1').target, '/xl/worksheets/sheet1.xml');
  const network = rels(`<Relationship Id="rId1" Type="${RELATIONSHIPS_NS}/chart" Target="//server/share/chart1.xml"/>`);
  assert.throws(() => readRelationships(network, none, 'PPTX', { hyperlinks: true, strictTargets: true }), { message: 'Malformed or unsafe PPTX package.' });
  const link = rels(`<Relationship Id="rId1" Type="${HYPERLINK_RELATIONSHIP}" Target="https://example.com/" TargetMode="External"/>`);
  assert.equal(readRelationships(link, none, 'PPTX', { hyperlinks: true, strictTargets: true }).get('rId1').hyperlink, true);
  assert.throws(() => readRelationships(link, none, 'XLSX'), { message: 'Malformed or unsafe XLSX package.' });
  for (const body of [
    `<Relationship Id="rId1" Type="t" Target="a.xml"/><Relationship Id="rId1" Type="t" Target="b.xml"/>`,
    `<Relationship Id="rId1" Type="t" Target=""/>`, `<Relationship Type="t" Target="a.xml"/>`,
    `<Relationship Id="rId1" Type="t" Target="a.xml"><x/></Relationship>`, `<Other Id="rId1" Type="t" Target="a.xml"/>`,
  ]) assert.throws(() => readRelationships(rels(body), none, 'DOCX'), { message: 'Malformed or unsafe DOCX package.' }, body);
  assert.throws(() => readRelationships('<Relationships/>', none, 'XLSX'), { message: 'Malformed or unsafe XLSX package.' });
});

test('content types: one strict reader, with the stricter defaults where a format relies on them', () => {
  const names = new Set(['xl/workbook.xml']);
  const plain = types('<Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml"/>');
  assert.deepEqual(readContentTypes(plain, names, none, 'XLSX', { overrideTypes: false }).overrides.get('xl/workbook.xml'), undefined);
  assert.throws(() => readContentTypes(plain, names, none, 'PPTX'), { message: 'Malformed or unsafe PPTX package.' });
  const strict = { strictDefaults: true, knownDefaults: { png: 'image/png' } };
  assert.equal(readContentTypes(types('<Default Extension="PNG" ContentType="image/png"/>'), names, none, 'PPTX', strict).defaults.get('png'), 'image/png');
  // An override for a part the package lacks is passed over only where a format allows it.
  const stray = types('<Override PartName="/ppt/slideMasters/slideMaster2.xml" ContentType="a"/><Override PartName="/xl/workbook.xml" ContentType="b"/>');
  assert.deepEqual([...readContentTypes(stray, names, none, 'PPTX', { absentOverrides: true }).overrides], [['xl/workbook.xml', 'b']]);
  assert.throws(() => readContentTypes(stray, names, none, 'PPTX'), { message: 'Malformed or unsafe PPTX package.' });
  assert.throws(() => readContentTypes(types('<Override PartName="/../x.xml" ContentType="a"/>'), names, none, 'PPTX', { absentOverrides: true }), { message: 'Malformed or unsafe PPTX package.' });
  // A known extension may allow several names for its type (pptxgenjs writes image/jpg).
  const jpeg = { strictDefaults: true, knownDefaults: { jpg: ['image/jpeg', 'image/jpg'] } };
  assert.equal(readContentTypes(types('<Default Extension="jpg" ContentType="image/jpg"/>'), names, none, 'PPTX', jpeg).defaults.get('jpg'), 'image/jpg');
  assert.throws(() => readContentTypes(types('<Default Extension="jpg" ContentType="image/png"/>'), names, none, 'PPTX', jpeg), { message: 'Malformed or unsafe PPTX package.' });
  for (const body of ['<Default Extension="png" ContentType="image/jpeg"/>', '<Default Extension="x-y" ContentType="a"/>',
    '<Default Extension="bin" ContentType="a"/><Default Extension="BIN" ContentType="a"/>', '<Default Extension="constructor" ContentType="a"/>']) {
    assert.throws(() => readContentTypes(types(body), names, none, 'PPTX', strict), { message: 'Malformed or unsafe PPTX package.' }, body);
  }
  for (const body of ['<Override PartName="xl/workbook.xml" ContentType="a"/>', '<Override PartName="/missing.xml" ContentType="a"/>',
    '<Override PartName="/xl/workbook.xml" ContentType="a"/><Override PartName="/xl/workbook.xml" ContentType="a"/>', '<Other/>',
    '<Default Extension="xml"/>']) {
    assert.throws(() => readContentTypes(types(body), names, none, 'XLSX', { overrideTypes: false }), { message: 'Malformed or unsafe XLSX package.' }, body);
  }
  assert.equal(declaresPart(types('<Override PartName="/word/document.xml" ContentType="main"/>'), '/word/document.xml', 'main', none, 'DOCX'), true);
  assert.equal(declaresPart(types('<Override PartName="/word/document.xml" ContentType="other"/>'), '/word/document.xml', 'main', none, 'DOCX'), false);
});

test('a part no reader uses is refused when it can link out or run, passed over when inert, and named otherwise', () => {
  const refuse = () => { throw new Error('refused'); };
  const policy = { known: name => name === 'main.xml', refused: name => /activeX/.test(name), silent: [/^customXml\//], refuse };
  assert.deepEqual(unreadParts(['main.xml', 'customXml/item1.xml', 'charts/chart1.xml'], policy), ['charts/chart1.xml']);
  assert.throws(() => unreadParts(['main.xml', 'activeX/activeX1.xml'], policy), /refused/);
});

test('completeness comes from what each warning says it left out, not from its wording', () => {
  const warnings = createWarnings();
  warnings.add('Formula results are cached values only.');
  warnings.add('A note that mentions omitted words but leaves nothing out.');
  assert.equal(warnings.complete, true);
  warnings.add('Images omitted.', { incomplete: true });
  warnings.add('Images omitted.');
  assert.equal(warnings.complete, false);
  assert.deepEqual(warnings.list(), ['Formula results are cached values only.', 'A note that mentions omitted words but leaves nothing out.', 'Images omitted.']);
});

test('refusals name the format being read', () => {
  for (const format of ['DOCX', 'XLSX', 'PPTX']) assert.throws(() => zipParts(Buffer.from('not a zip'), none, format), { message: `Malformed or unsafe ${format} package.` });
  // A part that is not UTF-8 is a malformed package, not a decoder error.
  const zip = zipParts(zipPackage({ 'a.xml': Buffer.from([0x3c, 0xff, 0x3e]) }), none, 'XLSX');
  assert.throws(() => zip.read('a.xml'), { message: 'Malformed or unsafe XLSX package.' });
});

test('the writer writes only names and package sizes the readers accept', () => {
  for (const name of ['word/document.xml', '[Content_Types].xml', '_rels/.rels', 'xl/worksheets/sheet1.xml']) assert.equal(isPackagePartName(name), true, name);
  for (const name of ['/abs.xml', '../up.xml', 'a//b.xml', 'a\\b.xml', 'word/vbaProject.bin', 'run.exe', 'ü.xml']) {
    assert.equal(isPackagePartName(name), false, name);
    assert.throws(() => zipPackage({ [name]: 'x' }), /Invalid package part name/, name);
  }
  assert.throws(() => zipPackage(Object.fromEntries(Array.from({ length: MAX_PACKAGE_PARTS + 1 }, (_, i) => [`p${i}.xml`, 'x']))), /at most 2048 parts/);
  const written = zipParts(zipPackage({ 'a.xml': '<a/>', 'b/c.xml': '<c/>' }), none, 'DOCX');
  assert.deepEqual(written.names, ['a.xml', 'b/c.xml']);
  assert.equal(written.read('b/c.xml'), '<c/>');
});
