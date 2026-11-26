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
import { parsePdf } from './pdf-extraction.js';

// Office files with images are often several MB; the ZIP reader's per-part
// and total decompression limits remain the zip-bomb protection.
const MAX_BYTES = 25_000_000;
const MAX_RECORDS = 10_000;
const MAX_ITEM_CHARS = 8_000;
const MAX_OUTPUT_CHARS = 12_000;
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
  if (isPrivateConfigFile(path)) throw new Error('EDITH private configuration is not exposed to the model.');
  const stats = statSync(path);
  if (!stats.isFile()) throw new Error('Path is not a regular file.');
  if (stats.size > MAX_BYTES) throw new Error(`Document exceeds the ${MAX_BYTES} byte extraction limit.`);
  const bytes = readFileSync(path);
  check(signal, deadline);
  if (bytes.length > MAX_BYTES) throw new Error('Document changed or exceeds the extraction limit.');
  return { bytes, sha: createHash('sha256').update(bytes).digest('hex') };
}
function lines(text, signal, deadline) {
  const parts = text ? text.split(/\r\n|\n|\r/) : [];
  if (parts.length > 1 && parts.at(-1) === '') parts.pop();
  if (parts.length > MAX_RECORDS) throw new Error('Document exceeds the line limit.');
  return parts.map((value, index) => {
    check(signal, deadline);
    if (value.length > MAX_ITEM_CHARS) throw new Error('Document line exceeds the extraction item limit.');
    return { line: index + 1, text: value };
  });
}
function csv(text, separator, signal, deadline) {
  if (!text) return { items: [], header: null };
  const rows = [];
  let cells = [], cell = '', state = 'start', line = 1, rowStart = 1;
  const addCell = () => { cells.push(cell); cell = ''; if (cells.length > 200) throw new Error('CSV column limit exceeded.'); };
  const addRow = (endLine) => {
    addCell();
    if (rows.length >= MAX_RECORDS) throw new Error('CSV row limit exceeded.');
    rows.push({ row: rows.length + 1, start_line: rowStart, end_line: endLine, cells });
    cells = []; rowStart = endLine + 1; state = 'start';
  };
  for (let i = 0; i < text.length; i++) {
    if ((i & 1023) === 0) check(signal, deadline);
    const c = text[i];
    if (c === '\n' || c === '\r') {
      const newline = c === '\r' && text[i + 1] === '\n' ? '\r\n' : c;
      const physical = line++;
      if (state === 'quoted') { cell += newline; if (newline.length === 2) i++; }
      else { addRow(physical); if (newline.length === 2) i++; }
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
  if (cells.length || cell || !/[\r\n]$/.test(text)) addRow(line);
  const header = rows.shift()?.cells ?? null;
  if (header && JSON.stringify(header).length > 1_000) throw new Error('CSV header exceeds the extraction output limit.');
  // A blank line at the end of the file is not a record with one empty cell.
  while (header && header.length > 1 && rows.length && rows.at(-1).cells.length === 1 && rows.at(-1).cells[0] === '') rows.pop();
  for (const row of rows) if (row.cells.length !== header.length) throw new Error(`Malformed CSV: inconsistent column count at row ${row.row}.`);
  return { header, items: rows };
}
function parse(bytes, format, signal, deadline) {
  if (format === 'pdf') return parsePdf(bytes, () => check(signal, deadline));
  if (format === 'docx') return parseDocx(bytes, () => check(signal, deadline));
  if (format === 'xlsx') return parseXlsx(bytes, () => check(signal, deadline));
  if (format === 'pptx') return parsePptx(bytes, () => check(signal, deadline));
  // UTF-8 (with or without BOM), UTF-16 with BOM, or the ANSI code page that
  // Excel uses for "CSV" exports on Windows.
  const { text, encoding } = decodeText(bytes);
  if (text.includes('\0')) throw new Error('Binary data is not supported as text.');
  const encodingWarnings = encoding === 'utf-8' || encoding.startsWith('utf-16') ? {} :
    { warnings: [`Decoded as ${encoding} because the file is not valid UTF-8; check special characters.`] };
  if (format === 'text') return { items: lines(text, signal, deadline), header: null, encoding, ...encodingWarnings };
  return { ...csv(text, format === 'tsv' ? '\t' : ',', signal, deadline), encoding, ...encodingWarnings };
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
    if (used > MAX_OUTPUT_CHARS) break;
    items.push(item);
  }
  return items;
}
// An item too large for a page is returned as consecutive slices of its JSON
// text. Joined in order they are the item, so nothing is cut off or skipped.
function itemSlice(data, start, offset) {
  const json = JSON.stringify(data.items[start - 1]);
  if (offset >= json.length) throw new Error('offset is past the end of the item.');
  let end = Math.min(json.length, offset + MAX_OUTPUT_CHARS);
  // The slice is quoted again inside the result; shrink until that fits too.
  for (let size; (size = JSON.stringify(json.slice(offset, end)).length) > MAX_OUTPUT_CHARS;) {
    end = offset + Math.max(1, Math.floor((end - offset) * MAX_OUTPUT_CHARS / size) - 1);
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
export function extractDocument(args = {}, context = {}) {
  if (typeof args.path === 'string' && extname(args.path).toLowerCase() === '.pdf') return extractPdfDocument(args, context);
  try {
    if (typeof args.path !== 'string' || !args.path.trim()) throw new Error('extract_document needs a path.');
    const path = resolveAbsPath(args.path);
    const format = formats.get(extname(path).toLowerCase());
    if (!format) throw new Error('Unsupported document format; text, CSV, TSV, DOCX, XLSX and PPTX only.');
    const count = bound(args.max_items, 10, 20, 'max_items');
    const deadline = Date.now() + TIME_MS;
    const { bytes, sha } = load(path, context.signal, deadline);
    const parsed = cachedParse(sha, format, () => parse(bytes, format, context.signal, deadline));
    const handle = randomUUID();
    const data = { path, sha, format, method: ['docx', 'xlsx', 'pptx'].includes(format) ? 'bounded-ooxml' : format === 'text' ? 'utf8-lines' : 'utf8-rfc4180', ...parsed };
    const output = page(data, 1, count);
    check(context.signal, deadline);
    if (handles.size >= MAX_HANDLES) handles.delete(handles.keys().next().value);
    handles.set(handle, { path, sha, format });
    return { handle, source_sha256: sha, format, method: data.method, header: data.header,
      complete: parsed.complete ?? true, warnings: parsed.warnings ?? (parsed.items.length ? [] : ['No extractable content.']), ...output };
  } catch (error) { return { error: error.message, complete: false, warnings: ['Extraction unavailable.'] }; }
}
export function readDocumentExcerpt(args = {}, context = {}) {
  if (handles.get(args.handle)?.format === 'pdf') return readPdfExcerpt(args, context);
  try {
    const entry = handles.get(args.handle);
    if (!entry) throw new Error('Unknown or expired document handle; extract again.');
    const start = bound(args.start, 1, MAX_RECORDS, 'start');
    const count = bound(args.max_items, 10, 20, 'max_items');
    const deadline = Date.now() + TIME_MS;
    const { bytes, sha } = load(entry.path, context.signal, deadline);
    if (sha !== entry.sha) throw new Error('Source changed since extraction; extract again.');
    const data = cachedParse(sha, entry.format, () => parse(bytes, entry.format, context.signal, deadline));
    if (start > data.items.length + 1) throw new Error('Excerpt start is past the end.');
    const result = page(data, start, count, itemOffset(args.offset));
    check(context.signal, deadline);
    return { handle: args.handle, source_sha256: sha, format: entry.format,
      method: ['docx', 'xlsx', 'pptx'].includes(entry.format) ? 'bounded-ooxml' : entry.format === 'text' ? 'utf8-lines' : 'utf8-rfc4180', header: data.header,
      complete: data.complete ?? true, warnings: data.warnings ?? (data.items.length ? [] : ['No extractable content.']), ...result };
  } catch (error) { return { error: error.message, complete: false, warnings: ['Excerpt unavailable.'] }; }
}

async function pdfResult(args, context, excerpt) {
  try {
    const entry = excerpt ? handles.get(args.handle) : null;
    const path = entry?.path ?? resolveAbsPath(args.path);
    const start = excerpt ? bound(args.start, 1, MAX_RECORDS, 'start') : 1;
    const count = bound(args.max_items, 10, 20, 'max_items');
    const deadline = Date.now() + PDF_TIME_MS;
    const { bytes, sha } = load(path, context.signal, deadline);
    if (excerpt && sha !== entry.sha) throw new Error('Source changed since extraction; extract again.');
    const parsed = await cachedParse(sha, 'pdf', () => parsePdf(bytes, () => check(context.signal, deadline), context.signal, deadline));
    if (excerpt && start > parsed.items.length + 1) throw new Error('Excerpt start is past the end.');
    const output = page(parsed, start, count, excerpt ? itemOffset(args.offset) : 0);
    check(context.signal, deadline);
    const handle = excerpt ? args.handle : randomUUID();
    if (!excerpt) {
      if (handles.size >= MAX_HANDLES) handles.delete(handles.keys().next().value);
      handles.set(handle, { path, sha, format: 'pdf' });
    }
    return { handle, source_sha256: sha, format: 'pdf', method: 'pdf-text-layer',
      header: null, complete: parsed.complete, warnings: parsed.warnings, ...output };
  } catch (error) {
    return { error: error.message, complete: false, warnings: [excerpt ? 'Excerpt unavailable.' : 'Extraction unavailable.'] };
  }
}
function extractPdfDocument(args, context) { return pdfResult(args, context, false); }
function readPdfExcerpt(args, context) { return pdfResult(args, context, true); }
