// Read-only strict XLSX subset; shared ZIP inflation and namespace-aware XML limits.
import { zipParts, parseXml, ExtractionLimit, grouped } from './docx-extraction.js';
const S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const P = 'http://schemas.openxmlformats.org/package/2006/relationships';
const T = 'http://schemas.openxmlformats.org/package/2006/content-types';
const M = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';
const W = 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';
const O = 'application/vnd.openxmlformats-officedocument.';
const inertParts = new Map([
  ['xl/styles.xml', [`${R}/styles`, `${O}spreadsheetml.styles+xml`]],
  ['xl/theme/theme1.xml', [`${R}/theme`, `${O}theme+xml`]],
  ['docProps/core.xml', ['http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', 'application/vnd.openxmlformats-package.core-properties+xml']],
  ['docProps/app.xml', [`${R}/extended-properties`, `${O}extended-properties+xml`]],
]);
const CORE_PARTS = new Set(['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/sharedStrings.xml']);
const SHEET_PART = /^xl\/worksheets\/sheet[1-9][0-9]*\.xml$/;
// Parts that can link outside the file or carry active content stay refused.
const DENIED_PART = /^xl\/externalLinks\/|activeX|\/embeddings\/|oleObject|^xl\/connections\.xml$|^xl\/queryTables\//i;
const DENIED_RELATIONSHIP = /\/(externalLink|externalLinkPath|oleObject|package|control|connections|xlMacrosheet|xlIntlMacrosheet|vbaProject)$/;
// Parts Excel writes into ordinary workbooks that hold no cell content:
// formula calculation order, printer settings, worksheet relationships
// (hyperlinks, printer settings), extra themes and custom metadata.
const SILENT_PARTS = [/^xl\/calcChain\.xml$/, /^xl\/printerSettings\/printerSettings[1-9]\d*\.bin$/,
  /^xl\/worksheets\/_rels\/sheet[1-9]\d*\.xml\.rels$/, /^xl\/theme\/theme[1-9]\d*\.xml$/,
  /^docProps\/(custom\.xml|thumbnail\.\w+)$/, /^customXml\//, /^xl\/metadata\.xml$/];
const fail = () => { throw new Error('Malformed or unsafe XLSX package.'); };
const attr = (tag, name) => tag.attributes[name]?.value;
const local = (tag, uri) => tag.uri === uri ? tag.local : '';
// Each limit bounds what one workbook can make EDITH hold or do. Going over
// one is reported by name; none of them means the workbook is damaged.
// MAX_CELLS bounds the result: a larger workbook is cut off there and
// reported as partial, not refused. The shared string table has to be read
// whole (any cell may name any entry); its XML is already bounded by the ZIP
// reader's limit for one part, and MAX_SHARED_STRINGS bounds its entries.
const MAX_CELLS = 10_000, MAX_TEXT = 8_000, MAX_SHEETS = 32, MAX_SHARED_STRINGS = 200_000;
const overLimit = message => { throw new Error(message); };
// Thrown (it is not an error) to stop reading a sheet when MAX_CELLS is
// reached. range: the extent that sheet declares for itself, if any.
class CellLimit { constructor(range) { this.range = range; } }
function xmlRead(xml, open, text, close, check) {
  const stack = [];
  parseXml(xml, {
    open(tag) { const parent = stack.at(-1) ?? ''; stack.push(tag.local); open?.(tag, parent, stack.length); },
    text(value) { text?.(value, stack.at(-1), stack.length); },
    close(tag) { close?.(tag, stack.at(-1), stack.length); stack.pop(); },
  }, check, 'XLSX');
}
function relationships(xml, check) {
  const result = new Map(); let root = false;
  xmlRead(xml, (tag, parent, depth) => {
    if (depth === 1) { if (local(tag, P) !== 'Relationships') fail(); root = true; }
    else if (depth === 2) {
      if (parent !== 'Relationships' || local(tag, P) !== 'Relationship') fail();
      const id = attr(tag, 'Id'), type = attr(tag, 'Type'), target = attr(tag, 'Target');
      if (!id || !type || !target || attr(tag, 'TargetMode') || result.has(id)) fail();
      result.set(id, { type, target });
    } else fail();
  }, null, null, check);
  if (!root) fail();
  return result;
}
function sharedStrings(xml, check) {
  // phonetic: inside <rPh>, a reading aid (furigana) that is not cell text.
  const strings = []; let current = null, root = false, phonetic = false;
  xmlRead(xml, (tag, parent, depth) => {
    const name = local(tag, S);
    if (depth === 1) { if (name !== 'sst') fail(); root = true; }
    if (depth === 2 && parent === 'sst' && name === 'si') {
      current = '';
      if (strings.length >= MAX_SHARED_STRINGS) overLimit(`XLSX shared string limit exceeded: more than ${grouped(MAX_SHARED_STRINGS)} shared strings.`);
    }
    if (name === 'si' && depth !== 2 || name === 't' && current === null) fail();
    if (name === 'rPh') phonetic = true;
  }, (value, name) => {
    if (name === 't' && current !== null && !phonetic) {
      current += value;
      if (current.length > MAX_TEXT) overLimit(`XLSX text limit exceeded: shared string ${strings.length + 1} is longer than ${grouped(MAX_TEXT)} characters.`);
    }
  }, (tag, name, depth) => {
    if (name === 'rPh') phonetic = false;
    if (depth === 2 && name === 'si') { strings.push(current); current = null; }
  }, check);
  if (!root) fail();
  return strings;
}
// Reads one sheet's cells into items; throws CellLimit when MAX_CELLS stops it.
function parseSheet(xml, name, index, shared, items, warnings, check) {
  let root = false, inData = false, row = 0, cell = null, capture = '', captureText = false, count = 0, range = null;
  // Addresses of the current row. A cell's row must be the current row and
  // rows only increase, so a duplicate can only be in the same row.
  const seen = new Set();
  // A filled-down formula is written once, in its first cell; the cells
  // below carry an empty <f t="shared" si="N"/> that refers to it.
  const sharedFormulas = new Map();
  const tooLong = () => overLimit(`XLSX text limit exceeded: cell ${cell.address} of sheet ${index} (${name}) holds more than ${grouped(MAX_TEXT)} characters.`);
  xmlRead(xml, (tag, parent, depth) => {
    const n = local(tag, S);
    if (depth === 1) { if (n !== 'worksheet') fail(); root = true; }
    if (n === 'dimension' && parent === 'worksheet' && /^[A-Z]{1,3}[1-9]\d{0,6}(:[A-Z]{1,3}[1-9]\d{0,6})?$/.test(attr(tag, 'ref') ?? '')) range = attr(tag, 'ref');
    if (n === 'sheetData') { if (inData || parent !== 'worksheet') fail(); inData = true; }
    if (n === 'row') { if (!inData || parent !== 'sheetData') fail();
      const r = Number(attr(tag, 'r'));
      if (!Number.isInteger(r) || r <= row || r > 1_048_576) fail(); row = r; seen.clear();
    }
    if (n === 'c') {
      if (!inData || parent !== 'row' || cell) fail();
      const address = attr(tag, 'r'), match = /^([A-Z]{1,3})([1-9][0-9]*)$/.exec(address ?? '');
      if (!match || Number(match[2]) !== row || seen.has(address)) fail();
      let col = 0; for (const ch of match[1]) col = col * 26 + ch.charCodeAt(0) - 64;
      if (col > 16384) fail(); seen.add(address);
      cell = { sheet: name, sheet_index: index, address, row, column: match[1], type: attr(tag, 't') ?? 'n', value: null, formula: null, hasValue: false };
    }
    if (cell && (n === 'v' || n === 'f' || n === 't')) {
      if (n === 't' && parent !== 'is' && parent !== 'r') return;
      if (n === 'f') cell.sharedIndex = attr(tag, 't') === 'shared' ? attr(tag, 'si') ?? null : null;
      capture = ''; captureText = true;
    }
  }, (value) => { if (captureText) { capture += value; if (capture.length > MAX_TEXT) tooLong(); } },
  (tag, n) => {
    if (!cell) { if (n === 'sheetData') inData = false; return; }
    if (n === 'v') { cell.value = capture; cell.hasValue = true; captureText = false; }
    if (n === 'f') {
      cell.formula = capture; captureText = false;
      if (cell.sharedIndex !== null) {
        if (capture) sharedFormulas.set(cell.sharedIndex, { address: cell.address, formula: capture });
        else {
          const first = sharedFormulas.get(cell.sharedIndex);
          if (!first) fail();
          cell.formula = `(shared formula of ${first.address}: ${first.formula})`;
          warnings.add('Shared formulas are shown as written in their first cell; their references are relative to that cell.');
        }
      }
    }
    if (n === 't' && captureText) { cell.value = (cell.value ?? '') + capture; if (cell.value.length > MAX_TEXT) tooLong(); cell.hasValue = true; captureText = false; }
    if (n !== 'c') return;
    if (cell.formula !== null && cell.formula.length > MAX_TEXT) tooLong();
    const { type, formula, value, hasValue, sharedIndex: _sharedIndex, ...location } = cell;
    cell = null;
    if (!hasValue && formula === null) return;
    // The cap bounds the result. Stop here and let the caller report the
    // rest as omitted, instead of refusing a workbook that is only large.
    if (items.length >= MAX_CELLS) throw new CellLimit(range);
    let kind, decoded;
    if (type === 's') {
      if (!/^(0|[1-9]\d*)$/.test(value ?? '') || !Number.isSafeInteger(Number(value)) || shared[Number(value)] === undefined) fail();
      kind = 'text'; decoded = shared[Number(value)];
    } else if (type === 'inlineStr' || type === 'str') { kind = 'text'; decoded = value ?? ''; }
    else if (type === 'b') { if (value !== '0' && value !== '1') fail(); kind = 'boolean'; decoded = value === '1'; }
    else if (type === 'n') { if (hasValue && !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) fail(); kind = 'number'; decoded = value; }
    else if (type === 'e') { kind = 'error'; decoded = value; warnings.add('Spreadsheet error cells are not computed values.'); }
    else fail();
    if (formula !== null) {
      if (!formula) fail();
      items.push({ ...location, kind: 'formula', formula, cached_value: hasValue ? decoded : null, cached_kind: hasValue ? kind : null });
      warnings.add('Formula results are cached values only; formulas are not recalculated.');
      if (!hasValue) warnings.add('Formula has no cached value.');
    } else items.push({ ...location, kind, value: decoded });
    count++;
  }, check);
  if (!root || inData || cell) fail();
  if (!count) warnings.add(`Empty sheet ${index}; no extractable cells.`);
}
const firstFive = names => `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}`;
// last: the last cell extracted; stopped: the sheet being read at the limit;
// unread: the names of the sheets after it.
function cellLimitWarning(last, stopped, unread) {
  const later = unread.length ? ` and ${unread.length} later sheet${unread.length === 1 ? '' : 's'} (${firstFive(unread)})` : '';
  return `Cell limit reached: only the first ${grouped(MAX_CELLS)} cells were extracted, ending at ${last.address} of sheet ${last.sheet_index} (${last.sheet}). ` +
    `The rest of sheet ${stopped.index} (${stopped.name})${stopped.range ? `, whose declared range is ${stopped.range},` : ''}${later} omitted.`;
}
// Unknown parts are never read. Inert ones are skipped (with a warning when
// they may hold content such as charts or comments); linking or active parts
// (VBA is refused by zipParts) fail closed.
function skippedParts(names) {
  const skipped = [];
  for (const name of names) {
    if (CORE_PARTS.has(name) || inertParts.has(name) || SHEET_PART.test(name)) continue;
    if (DENIED_PART.test(name)) fail();
    if (!SILENT_PARTS.some(pattern => pattern.test(name))) skipped.push(name);
  }
  return skipped;
}
export function parseXlsx(bytes, check) {
  const zip = zipParts(bytes, check, 'XLSX');
  const skipped = skippedParts(zip.names);
  const names = new Set(zip.names);
  let main = false; const declared = new Map();
  xmlRead(zip.read('[Content_Types].xml'), (tag, parent, depth) => {
    const n = local(tag, T);
    if (depth === 1) { if (n !== 'Types') fail(); main = true; }
    else if (depth === 2 && parent === 'Types' && n === 'Override') {
      const part = attr(tag, 'PartName'), type = attr(tag, 'ContentType');
      if (!part?.startsWith('/') || declared.has(part) || !names.has(part.slice(1))) fail();
      declared.set(part, type);
    } else if (depth === 2 && n === 'Default' && attr(tag, 'Extension') && attr(tag, 'ContentType')) {
      // Defaults (xml, rels, bin, png...) are inert; the workbook and sheets require explicit overrides.
    } else fail();
  }, null, null, check);
  if (!main || declared.get('/xl/workbook.xml') !== M) fail();
  const rootRels = relationships(zip.read('_rels/.rels'), check);
  if (![...rootRels.values()].some(r => r.type === `${R}/officeDocument` && r.target === 'xl/workbook.xml')) fail();
  const rels = relationships(zip.read('xl/_rels/workbook.xml.rels'), check);
  const inertReferenced = new Set();
  for (const [path, [type, contentType]] of inertParts) {
    const source = path.startsWith('docProps/') ? rootRels : rels;
    const target = path.startsWith('docProps/') ? path : path.slice(3);
    const matches = [...source.values()].filter(r => r.type === type && r.target === target);
    if (matches.length > 1 || (names.has(path) !== (matches.length === 1)) ||
        (names.has(path) && declared.get(`/${path}`) !== contentType)) fail();
    if (matches.length) {
      // Parse inert XML for well-formedness/DTD and bounds; do not render its contents.
      xmlRead(zip.read(path), null, null, null, check);
      inertReferenced.add(path);
    }
  }
  // Other package relationships (custom properties, thumbnails) are not followed.
  if ([...rootRels.values()].filter(r => r.type === `${R}/officeDocument`).length !== 1 ||
      [...rootRels.values(), ...rels.values()].some(r => DENIED_RELATIONSHIP.test(r.type))) fail();
  let root = false, sheets = []; const sheetNames = new Set();
  xmlRead(zip.read('xl/workbook.xml'), (tag, parent, depth) => {
    const n = local(tag, S);
    if (depth === 1) { if (n !== 'workbook') fail(); root = true; }
    // Defined names (print areas, named ranges) are not extracted and are harmless.
    if (n === 'externalReferences' || n === 'externalReference' || n === 'oleLink' || n === 'ddeLink') fail();
    if (n === 'sheet' && parent === 'sheets') {
      const name = attr(tag, 'name'), id = tag.attributes[`${R}/id`]?.value ?? tag.attributes['r:id']?.value;
      if (!name || name.length > 128 || sheetNames.has(name) || !id) fail();
      if (sheets.length >= MAX_SHEETS) overLimit(`XLSX sheet limit exceeded: the workbook has more than ${MAX_SHEETS} sheets.`);
      sheetNames.add(name); sheets.push({ name, id });
    }
  }, null, null, check);
  if (!root || !sheets.length) fail();
  const shared = names.has('xl/sharedStrings.xml') ? sharedStrings(zip.read('xl/sharedStrings.xml'), check) : [];
  const items = [], warnings = new Set(); const referenced = new Set();
  // stopped: the sheet being read when the cell limit was reached; the
  // sheets after it are checked like the others but not read (unread).
  let stopped = null, sheetsLeftOut = false; const unread = [];
  for (const [i, sheet] of sheets.entries()) {
    check();
    const rel = rels.get(sheet.id);
    if (rel && /\/(chartsheet|dialogsheet)$/.test(rel.type)) {
      warnings.add(`Chart or dialog sheet ${i + 1} (${sheet.name}) omitted; it has no cells.`);
      continue;
    }
    if (!rel || rel.type !== `${R}/worksheet` || !/^(?:\/xl\/worksheets\/|worksheets\/)sheet[1-9][0-9]*\.xml$/.test(rel.target)) fail();
    const path = rel.target.startsWith('/xl/') ? rel.target.slice(1) : `xl/${rel.target}`;
    if (referenced.has(path) || declared.get(`/${path}`) !== W) fail();
    referenced.add(path);
    if (stopped) { unread.push(sheet.name); continue; }
    try { parseSheet(zip.read(path), sheet.name, i + 1, shared, items, warnings, check); }
    catch (reason) {
      // A sheet too large to read costs that sheet, not the whole workbook.
      if (reason instanceof ExtractionLimit) warnings.add(`Sheet ${i + 1} (${sheet.name}) omitted: ${reason.message}`);
      else if (reason instanceof CellLimit) stopped = { index: i + 1, name: sheet.name, range: reason.range };
      else throw reason;
      sheetsLeftOut = true;
    }
  }
  if (stopped) warnings.add(cellLimitWarning(items.at(-1), stopped, unread));
  if (zip.names.some(n => SHEET_PART.test(n) && !referenced.has(n))) fail();
  if ([...rels.entries()].some(([id, r]) => r.type === `${R}/worksheet` && !sheets.some(s => s.id === id))) fail();
  if (skipped.length) {
    warnings.add(`Workbook parts not extracted (charts, drawings, comments or other unsupported content) omitted: ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ` and ${skipped.length - 5} more` : ''}.`);
  }
  if (!items.length && !sheetsLeftOut) warnings.add('No extractable content.');
  warnings.add('Cell formatting and date interpretation are not extracted; numeric values remain lexical strings.');
  return { items, header: null, complete: ![...warnings].some(w => /omitted/i.test(w)), warnings: [...warnings] };
}
