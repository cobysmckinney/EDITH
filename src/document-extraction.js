// Bounded, read-only UTF-8 document views. Handles are ephemeral, not artifacts.
import { readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { resolveAbsPath, isPrivateConfigFile } from './paths.js';
import { decodeText } from './binary.js';
import { itemSliceNote } from './tool-results.js';
import { parseDocx } from './docx-extraction.js';
import { parseXlsx } from './xlsx-extraction.js';
import { parsePptx } from './pptx-extraction.js';
import { parsePdf, withPdfSlot } from './pdf-extraction.js';
import { MAX_ITEMS, MAX_ITEM_CHARS } from './ooxml-package.js';
import { searchQuery, searchItems, searchNote } from './document-search.js';
import { MAX_DOCUMENT_BYTES as MAX_BYTES } from './constants.js';

const MAX_RECORDS = MAX_ITEMS;
// A page of items is at most this much JSON, like read_file's and web_fetch's
// 40,000-character pages; the rest of the 60,000-character tool-result
// budget is for the handle, hash, header and warnings.
const MAX_PAGE_CHARS = 40_000;
// Leave 12,000 characters for the other fields even on a full page. A
// 200-column export can then use descriptive names on every page.
const MAX_HEADER_CHARS = 8_000;
const MAX_HANDLES = 32;
const TIME_MS = 5_000;
// Includes worker startup and loading pdf.js, not only parsing.
const PDF_TIME_MS = 15_000;
const MAX_PARSED_CACHE = 6;
const handles = new Map();
// Parsed documents by content hash, so paging with read_document_excerpt
// does not parse the whole file again for every page.
const parsedCache = new Map();
const formats = new Map([['.txt', 'text'], ['.md', 'text'], ['.log', 'text'], ['.csv', 'csv'], ['.tsv', 'tsv'], ['.docx', 'docx'], ['.xlsx', 'xlsx'], ['.pptx', 'pptx'], ['.pdf', 'pdf']]);
const methods = { text: 'utf8-lines', csv: 'utf8-rfc4180', tsv: 'utf8-rfc4180', docx: 'bounded-ooxml', xlsx: 'bounded-ooxml', pptx: 'bounded-ooxml', pdf: 'pdf-text-layer' };
// PDF and Office files: read_file cannot show them, extract_document can.
export function isBinaryDocument(path) {
  return ['pdf', 'docx', 'xlsx', 'pptx'].includes(formats.get(extname(path).toLowerCase()));
}
function cachedParse(sha, format, parseNow) {
  const key = `${sha}:${format}`;
  const cached = parsedCache.get(key);
  if (cached) {
    parsedCache.delete(key);
    parsedCache.set(key, cached);
    return cached;
  }
  const result = parseNow();
  if (result && typeof result.then === 'function') {
    return result.then(parsed => remember(key, parsed));
  }
  return remember(key, result);
}
function remember(key, parsed) {
  parsedCache.set(key, parsed);
  while (parsedCache.size > MAX_PARSED_CACHE) parsedCache.delete(parsedCache.keys().next().value);
  return parsed;
}
function check(signal, deadline) {
  if (signal?.aborted) throw new Error('Extraction cancelled.');
  if (Date.now() > deadline) throw new Error('Extraction time limit exceeded.');
}
function bound(value, fallback, maximum, label) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > maximum) throw new Error(`${label} must be 1 to ${maximum}.`);
  return value;
}
function load(path, signal, deadline) {
  check(signal, deadline);
  if (isPrivateConfigFile(path)) throw new Error('Wingman private configuration is not exposed to the model.');
  const stats = statSync(path);
  if (!stats.isFile()) throw new Error('Path is not a regular file.');
  if (stats.size > MAX_BYTES) throw new Error(`Document exceeds the ${MAX_BYTES} byte extraction limit.`);
  const bytes = readFileSync(path);
  check(signal, deadline);
  if (bytes.length > MAX_BYTES) throw new Error('Document changed or exceeds the extraction limit.');
  return { bytes, sha: createHash('sha256').update(bytes).digest('hex') };
}
// A file longer than the record limit is read up to it, as a workbook is;
// the warning names what was left out.
const recordsOmitted = (what, total, kept) => `${what} limit reached: the first ${kept.toLocaleString('en-US')} were read; ` +
  `${total === null ? 'the rest' : `${(total - kept).toLocaleString('en-US')} more`} omitted.`;
function lines(text, signal, deadline) {
  const parts = text ? text.split(/\r\n|\n|\r/) : [];
  if (parts.length > 1 && parts.at(-1) === '') parts.pop();
  const total = parts.length;
  const omitted = total > MAX_RECORDS ? recordsOmitted('Line', total, MAX_RECORDS) : null;
  if (omitted) parts.length = MAX_RECORDS;
  const items = parts.map((value, index) => {
    check(signal, deadline);
    if (value.length > MAX_ITEM_CHARS) throw new Error('Document line exceeds the extraction item limit.');
    return { line: index + 1, text: value };
  });
  return { items, omitted };
}
function csv(text, separator, signal, deadline) {
  if (!text) return { items: [], header: null };
  const rows = [];
  let cells = [], cell = '', state = 'start', line = 1, rowStart = 1;
  const addCell = () => { cells.push(cell); cell = ''; if (cells.length > 200) throw new Error('CSV column limit exceeded.'); };
  const addRow = (endLine) => {
    addCell();
    // The header and MAX_RECORDS records; a longer file is read up to there.
    if (rows.length > MAX_RECORDS) return false;
    rows.push({ row: rows.length + 1, start_line: rowStart, end_line: endLine, cells });
    cells = []; rowStart = endLine + 1; state = 'start';
    return true;
  };
  for (let i = 0; i < text.length; i++) {
    if ((i & 1023) === 0) check(signal, deadline);
    const c = text[i];
    if (c === '\n' || c === '\r') {
      const newline = c === '\r' && text[i + 1] === '\n' ? '\r\n' : c;
      const physical = line++;
      if (state === 'quoted') { cell += newline; if (newline.length === 2) i++; }
      else { if (!addRow(physical)) return csvResult(rows, true); if (newline.length === 2) i++; }
    } else if (state === 'quoted') {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') state = 'closed';
      else cell += c;
    } else if (c === separator) { addCell(); state = 'start'; }
    else if (c === '"' && state === 'start') state = 'quoted';
    else if (c === '"' || state === 'closed') throw new Error(`Malformed CSV near line ${line}.`);
    else { cell += c; state = 'plain'; }
    if (cell.length > MAX_ITEM_CHARS) throw new Error('CSV cell exceeds the extraction item limit.');
  }
  check(signal, deadline);
  if (state === 'quoted') throw new Error(`Malformed CSV: unclosed quote near line ${rowStart}.`);
  if ((cells.length || cell || !/[\r\n]$/.test(text)) && !addRow(line)) return csvResult(rows, true);
  return csvResult(rows, false);
}
function csvResult(rows, truncated) {
  const header = rows.shift()?.cells ?? null;
  if (header && JSON.stringify(header).length > MAX_HEADER_CHARS) throw new Error('CSV header exceeds the extraction output limit.');
  // A blank line at the end of the file is not a record with one empty cell.
  while (header && header.length > 1 && rows.length && rows.at(-1).cells.length === 1 && rows.at(-1).cells[0] === '') rows.pop();
  for (const row of rows) if (row.cells.length !== header.length) throw new Error(`Malformed CSV: inconsistent column count at row ${row.row}.`);
  return { header, items: rows, omitted: truncated ? recordsOmitted('CSV row', null, rows.length) + ` Rows after line ${rows.at(-1)?.end_line ?? 1} were not read.` : null };
}
// Adds what a text or CSV read left out to its result's warnings.
function withOmitted({ omitted, ...result }, warnings = []) {
  return omitted ? { ...result, complete: false, warnings: [...warnings, omitted] } : (warnings.length ? { ...result, warnings } : result);
}
// One item per sheet row with its cells keyed by column letter, so a page
// reads like the sheet and every value keeps its sheet, row and column.
function sheetRows(parsed) {
  const rows = [];
  for (const cell of parsed.items) {
    let row = rows.at(-1);
    if (!row || row.sheet !== cell.sheet || row.row !== cell.row) rows.push(row = { sheet: cell.sheet, row: cell.row, cells: {} });
    row.cells[cell.column] = cell.kind === 'formula' ? { formula: cell.formula, cached_value: cell.cached_value } : cell.value;
  }
  return { ...parsed, items: rows };
}
// A PDF is parsed in a worker: its result is a promise.
function parse(bytes, format, signal, deadline) {
  if (format === 'pdf') return parsePdf(bytes, () => check(signal, deadline), signal, deadline);
  if (format === 'docx') return parseDocx(bytes, () => check(signal, deadline));
  if (format === 'xlsx') return sheetRows(parseXlsx(bytes, () => check(signal, deadline)));
  if (format === 'pptx') return parsePptx(bytes, () => check(signal, deadline));
  // UTF-8 (with or without BOM), UTF-16 with BOM, or the ANSI code page that
  // Excel uses for "CSV" exports on Windows.
  const { text, encoding } = decodeText(bytes);
  if (text.includes('\0')) throw new Error('Binary data is not supported as text.');
  const encodingWarnings = encoding === 'utf-8' || encoding.startsWith('utf-16') ? [] :
    [`Decoded as ${encoding} because the file is not valid UTF-8; check special characters.`];
  if (format === 'text') return { ...withOmitted(lines(text, signal, deadline), encodingWarnings), header: null, encoding };
  return { ...withOmitted(csv(text, format === 'tsv' ? '\t' : ',', signal, deadline), encodingWarnings), encoding };
}
// Reuse the protected path and strict CSV parser; resume re-reads the exact file.
export function collectCsvBatch(args = {}, context = {}) {
  if (typeof args.path !== 'string' || !args.path.trim() || extname(args.path).toLowerCase() !== '.csv' ||
      typeof args.id_column !== 'string' || !args.id_column || args.id_column.length > 100) throw new Error('Batch needs a CSV path and ID column.');
  const deadline = Date.now() + TIME_MS;
  const { bytes, sha } = load(resolveAbsPath(args.path), context.signal, deadline);
  const { header, items } = parse(bytes, 'csv', context.signal, deadline);
  if (!header || items.length > 100 || new Set(header).size !== header.length) throw new Error('Batch requires a unique CSV header and at most 100 data rows.');
  const column = header.indexOf(args.id_column);
  if (column < 0) throw new Error('Batch ID column is missing.');
  const source = items.map(item => ({ id: item.cells[column], content: JSON.stringify(item.cells) }));
  if (source.some(row => !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(row.id) || row.content.length > 8000) ||
      new Set(source.map(row => row.id)).size !== source.length) throw new Error('Batch has invalid or duplicate source IDs or oversized rows.');
  check(context.signal, deadline);
  return { source, sha, header };
}
function itemOffset(value) {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 0) throw new Error('offset must be 0 or more.');
  return value;
}
// Where the next page begins; absent on the last page.
function continuation(more, nextStart, nextOffset) {
  return { has_more: more, ...(more ? { next_start: nextStart } : {}), ...(nextOffset ? { next_offset: nextOffset } : {}) };
}
// Whole items from `start` while they fit one page, at most `count` of them.
function wholeItems(data, start, count) {
  const items = [];
  let used = 1;
  for (const item of data.items.slice(start - 1, start - 1 + count)) {
    used += JSON.stringify(item).length + 1;
    if (used > MAX_PAGE_CHARS) break;
    items.push(item);
  }
  return items;
}
// An item too large for a page is returned as consecutive slices of its JSON
// text. Joined in order they are the item, so nothing is cut off or skipped.
function itemSlice(data, start, offset) {
  const json = JSON.stringify(data.items[start - 1]);
  if (offset >= json.length) throw new Error('offset is past the end of the item.');
  let end = Math.min(json.length, offset + MAX_PAGE_CHARS);
  // The slice is quoted again inside the result; shrink until that fits too.
  for (let size; (size = JSON.stringify(json.slice(offset, end)).length) > MAX_PAGE_CHARS;) {
    end = offset + Math.max(1, Math.floor((end - offset) * MAX_PAGE_CHARS / size) - 1);
  }
  // Keep a surrogate pair (an emoji, for one) in one slice.
  if (end < json.length && end - offset > 1 && (json.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
  const last = end === json.length;
  return { items: [], start, total_items: data.items.length,
    item_json: json.slice(offset, end), item_offset: offset, item_chars: json.length,
    ...continuation(!last || start < data.items.length, last ? start + 1 : start, last ? 0 : end),
    note: itemSliceNote(start, offset, end, json.length, last) };
}
function page(data, start, count, offset = 0) {
  const total = data.items.length;
  if (offset && start > total) throw new Error('offset needs the start of an existing item.');
  const items = offset ? [] : wholeItems(data, start, count);
  if (!items.length && start <= total) return itemSlice(data, start, offset);
  const end = start - 1 + items.length;
  return { items, start, total_items: total, ...continuation(end < total, end + 1) };
}
// max_items is an optional cap; without it a page holds whatever fits.
function itemCap(value) { return bound(value, MAX_RECORDS, MAX_RECORDS, 'max_items'); }
// The first page describes the extraction: its method and its warnings.
function firstPage(handle, path, sha, format, parsed, count) {
  return { handle, path, source_sha256: sha, format, method: methods[format], header: parsed.header ?? null,
    complete: parsed.complete ?? true, warnings: parsed.warnings ?? (parsed.items.length ? [] : ['No extractable content.']),
    ...page(parsed, 1, count) };
}
// Later pages do not repeat the method and warnings: the source hash is
// rechecked for every page, so they cannot have changed since the first.
function laterPage(handle, path, sha, format, parsed, start, count, offset) {
  return { handle, path, source_sha256: sha, format, ...(parsed.header ? { header: parsed.header } : {}),
    complete: parsed.complete ?? true, ...page(parsed, start, count, offset) };
}
function openHandle(path, sha, format) {
  const handle = randomUUID();
  if (handles.size >= MAX_HANDLES) handles.delete(handles.keys().next().value);
  handles.set(handle, { path, sha, format });
  return handle;
}
// With a query, max_items caps the matches instead.
const DEFAULT_MATCHES = 20;
const matchCap = (value) => bound(value, DEFAULT_MATCHES, MAX_RECORDS, 'max_items');
// A query's result: where the text occurs, instead of the first page. A
// match's start is an item index the handle reads around with
// read_document_excerpt.
function searchPage(handle, path, sha, format, parsed, query, limit, checkTime) {
  const { matches, total } = searchItems(parsed, query, { limit, pageChars: MAX_PAGE_CHARS, check: checkTime });
  const complete = parsed.complete ?? true;
  return { handle, path, source_sha256: sha, format, method: methods[format], ...(parsed.header ? { header: parsed.header } : {}),
    query: query.text, complete, warnings: parsed.warnings ?? [], total_items: parsed.items.length,
    matches, total_matches: total, note: searchNote(query.text, { shown: matches.length, total, complete }) };
}
// Checks a call's arguments before the file is read.
function checkArguments(args) {
  if (args.query === undefined) itemCap(args.max_items);
  else { matchCap(args.max_items); searchQuery(args.query); }
}
// The first page or, with a query, the matches.
function openedResult(args, path, sha, format, parsed, signal, deadline) {
  const handle = openHandle(path, sha, format);
  if (args.query === undefined) return firstPage(handle, path, sha, format, parsed, itemCap(args.max_items));
  return searchPage(handle, path, sha, format, parsed, searchQuery(args.query), matchCap(args.max_items), () => check(signal, deadline));
}
// The document a call reads: a path to extract, or the handle of an earlier extraction.
function documentOf(args, excerpt) {
  if (excerpt) {
    const entry = handles.get(args.handle);
    if (!entry) throw new Error('Unknown or expired document handle; extract again.');
    return { path: entry.path, format: entry.format, sha: entry.sha };
  }
  if (typeof args.path !== 'string' || !args.path.trim()) throw new Error('extract_document needs a path.');
  const path = resolveAbsPath(args.path);
  const format = formats.get(extname(path).toLowerCase());
  if (!format) throw new Error('Unsupported document format; text, CSV, TSV, PDF, DOCX, XLSX and PPTX only.');
  return { path, format, sha: null };
}
const unavailable = (error, excerpt) => ({ error: error.message, complete: false, warnings: [excerpt ? 'Excerpt unavailable.' : 'Extraction unavailable.'] });
// extract_document (excerpt false) or read_document_excerpt (true), for every
// format. The result is a promise when the parse is one (PDF), else a value.
function readDocument(args, context, excerpt) {
  try {
    const document = documentOf(args, excerpt);
    const start = excerpt ? bound(args.start, 1, MAX_RECORDS, 'start') : 1;
    const count = itemCap(args.max_items);
    if (!excerpt) checkArguments(args);
    const read = () => readSource(document, args, context.signal, excerpt, start, count);
    if (document.format === 'pdf') return withPdfSlot(context.signal, read).catch(error => unavailable(error, excerpt));
    return read();
  } catch (error) { return unavailable(error, excerpt); }
}
function readSource(document, args, signal, excerpt, start, count) {
  const deadline = Date.now() + (document.format === 'pdf' ? PDF_TIME_MS : TIME_MS);
  const { bytes, sha } = load(document.path, signal, deadline);
  if (excerpt && sha !== document.sha) throw new Error('Source changed since extraction; extract again.');
  const finish = parsed => {
    if (excerpt && start > parsed.items.length + 1) throw new Error('Excerpt start is past the end.');
    check(signal, deadline);
    return excerpt ? laterPage(args.handle, document.path, sha, document.format, parsed, start, count, itemOffset(args.offset))
      : openedResult(args, document.path, sha, document.format, parsed, signal, deadline);
  };
  const parsed = cachedParse(sha, document.format, () => parse(bytes, document.format, signal, deadline));
  return typeof parsed?.then === 'function' ? parsed.then(finish) : finish(parsed);
}
// A PDF's result is always a promise, its refusals too.
const settled = (result, pdf) => (pdf ? Promise.resolve(result) : result);
export function extractDocument(args = {}, context = {}) {
  const pdf = typeof args.path === 'string' && extname(args.path).toLowerCase() === '.pdf';
  return settled(readDocument(args, context, false), pdf);
}
export function readDocumentExcerpt(args = {}, context = {}) {
  return settled(readDocument(args, context, true), handles.get(args.handle)?.format === 'pdf');
}
