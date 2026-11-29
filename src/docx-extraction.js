// Strict, bounded OOXML subset: never extract ZIP entries to disk or execute document code.
import { inflateRawSync } from 'node:zlib';
import { TextDecoder } from 'node:util';
import { SaxesParser } from 'saxes';

const decoder = new TextDecoder('utf-8', { fatal: true });
const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const PKG = 'http://schemas.openxmlformats.org/package/2006/content-types';
const MAIN = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
// Zip-bomb limits apply to the XML parts EDITH may decompress. Media and other
// binary members are never inflated, so only their compressed bytes count
// (bounded by the file size limit).
const MAX_TOTAL = 4_000_000;
const MAX_PART = 2_000_000;
const MAX_ENTRIES = 2_048;
const TEXT_PART = /\.(xml|rels)$/i;
// General-purpose flags: bit 1-2 deflate level (Office writes 0x0006), bit 3
// sizes in a trailing data descriptor, bit 11 UTF-8 names. Everything else,
// including bit 0 (encryption), bit 6 (strong encryption) and bit 13 (masked
// headers), is refused.
const ALLOWED_FLAGS = 0x0002 | 0x0004 | 0x0008 | 0x0800;
const DESCRIPTOR_FLAG = 0x0008;
const DESCRIPTOR_SIGNATURE = 0x08074b50;
const MAX_ITEMS = 10_000;
const MAX_TEXT = 8_000;
const bad = () => { throw new Error('Malformed or unsafe DOCX package.'); };
const u16 = (b, p) => { if (p < 0 || p + 2 > b.length) bad(); return b.readUInt16LE(p); };
const u32 = (b, p) => { if (p < 0 || p + 4 > b.length) bad(); return b.readUInt32LE(p); };
function crc32(bytes) {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ -1) >>> 0;
}
// The local header repeats the central directory fields, except that with a
// data descriptor (bit 3) CRC and sizes may be zero there.
function localHeaderMatches(bytes, offset, central) {
  const { flags, method, crc, compressed, size, nameLen } = central;
  if (u32(bytes, offset) !== 0x04034b50 || u16(bytes, offset + 6) !== flags ||
      u16(bytes, offset + 8) !== method || u16(bytes, offset + 26) !== nameLen || u16(bytes, offset + 28)) return false;
  const fields = [[14, crc], [18, compressed], [22, size]];
  return fields.every(([at, expected]) => {
    const value = u32(bytes, offset + at);
    return value === expected || ((flags & DESCRIPTOR_FLAG) !== 0 && value === 0);
  });
}

// End of the member's data descriptor, which must repeat the central values.
function descriptorEnd(bytes, dataEnd, { crc, compressed, size }) {
  const start = u32(bytes, dataEnd) === DESCRIPTOR_SIGNATURE ? dataEnd + 4 : dataEnd;
  if (u32(bytes, start) !== crc || u32(bytes, start + 4) !== compressed || u32(bytes, start + 8) !== size) bad();
  return start + 12;
}

// limits: { maxTotal, maxPart } raise the XML size limits for a caller that
// only displays a file (the artifact previews); extraction keeps the defaults.
export function zipParts(bytes, check, { maxTotal = MAX_TOTAL, maxPart = MAX_PART } = {}) {
  // Do not accept prepended/trailing data, ZIP64, encrypted or overlapping members.
  if (bytes.length < 22 || u32(bytes, bytes.length - 22) !== 0x06054b50) bad();
  const end = bytes.length - 22;
  const count = u16(bytes, end + 10);
  if (u16(bytes, end + 4) || u16(bytes, end + 6) || u16(bytes, end + 8) !== count ||
      u16(bytes, end + 20) || count > MAX_ENTRIES || u32(bytes, end + 12) === 0xffffffff) bad();
  const dirSize = u32(bytes, end + 12), dir = u32(bytes, end + 16);
  if (dir + dirSize !== end) bad();
  const entries = new Map();
  let cursor = dir, total = 0;
  const ranges = [];
  for (let i = 0; i < count; i++) {
    check();
    if (u32(bytes, cursor) !== 0x02014b50 || cursor + 46 > end) bad();
    const flags = u16(bytes, cursor + 8), method = u16(bytes, cursor + 10);
    const crc = u32(bytes, cursor + 16), compressed = u32(bytes, cursor + 20), size = u32(bytes, cursor + 24);
    const nameLen = u16(bytes, cursor + 28), extra = u16(bytes, cursor + 30), comment = u16(bytes, cursor + 32);
    const offset = u32(bytes, cursor + 42);
    const unixType = (u32(bytes, cursor + 38) >>> 16) & 0xf000;
    const next = cursor + 46 + nameLen + extra + comment;
    if (next > end || !nameLen || (flags & ~ALLOWED_FLAGS) || (method !== 0 && method !== 8) ||
        compressed > bytes.length || offset >= dir || (unixType && unixType !== 0x8000) || u16(bytes, cursor + 34)) bad();
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    if (TEXT_PART.test(name) || name === '[Content_Types].xml') {
      if (size > maxPart) bad();
      total += size;
      if (total > maxTotal) bad();
    }
    // A folder entry ("ppt/") holds nothing: some writers add them, Office
    // does not. It is checked like any member and then left out.
    const folder = name.endsWith('/') && size === 0 && compressed <= 2;
    const path = folder ? name.slice(0, -1) : name;
    if (!/^[A-Za-z0-9_\[\]./+-]+$/.test(name) || name.startsWith('/') || name.includes('..') ||
        name.includes('\\') || path.split('/').includes('') || entries.has(name) ||
        /(^|\/)([^/]*vba[^/]*|[\w.-]+\.exe)$/i.test(name)) bad();
    if (!localHeaderMatches(bytes, offset, { flags, method, crc, compressed, size, nameLen })) bad();
    const dataStart = offset + 30 + nameLen;
    if (dataStart + compressed > dir || !bytes.subarray(offset + 30, dataStart).equals(bytes.subarray(cursor + 46, cursor + 46 + nameLen))) bad();
    const memberEnd = flags & DESCRIPTOR_FLAG ? descriptorEnd(bytes, dataStart + compressed, { crc, compressed, size }) : dataStart + compressed;
    if (memberEnd > dir) bad();
    ranges.push([offset, memberEnd]);
    if (!folder) entries.set(name, { method, size, crc, start: dataStart, compressed });
    cursor = next;
  }
  if (cursor !== end || ranges.sort((a, b) => a[0] - b[0]).some((range, i) => range[0] !== (i ? ranges[i - 1][1] : 0))) bad();
  // A member's bytes, inflated and checked against its recorded size and CRC.
  const inflate = (name, limit) => {
    const part = entries.get(name);
    if (!part || part.size > limit) bad();
    check();
    const input = bytes.subarray(part.start, part.start + part.compressed);
    let output;
    try { output = part.method === 8 ? inflateRawSync(input, { maxOutputLength: part.size + 1 }) : input; }
    catch { bad(); }
    check();
    if (output.length !== part.size || crc32(output) !== part.crc) bad();
    return output;
  };
  return {
    read: (name) => decoder.decode(inflate(name, maxPart)),
    // A binary member (a picture) for display only, of at most `limit` bytes.
    bytes: (name, limit) => Buffer.from(inflate(name, limit)),
    size: (name) => entries.get(name)?.size ?? null,
    names: [...entries.keys()],
  };
}
export function parseXml(xml, callbacks, check) {
  const parser = new SaxesParser({ xmlns: true });
  parser.on('doctype', bad);
  parser.on('opentag', callbacks.open ?? (() => {}));
  parser.on('text', callbacks.text ?? (() => {}));
  parser.on('closetag', callbacks.close ?? (() => {}));
  parser.on('error', bad);
  for (let i = 0; i < xml.length; i += 4096) { check(); parser.write(xml.slice(i, i + 4096)); }
  parser.close();
  check();
}
export function parseDocx(bytes, check) {
  const zip = zipParts(bytes, check);
  let isDocx = false;
  parseXml(zip.read('[Content_Types].xml'), { open(tag) {
    if (tag.uri === PKG && tag.local === 'Override' && tag.attributes.PartName?.value === '/word/document.xml' && tag.attributes.ContentType?.value === MAIN) isDocx = true;
  } }, check);
  if (!isDocx) bad();
  const items = [], warnings = new Set();
  let section = 1, paragraphNumber = 0, tableNumber = 0, tableDepth = 0, row = 0, cell = 0, inCell = false;
  let paragraph = null, depth = 0, textDepth = 0, inBody = false, root = false, bodyFound = false, skippedDepth = 0, nextSection = false;
  const stack = [];
  const add = () => {
    if (paragraph?.text && inBody) {
      if (items.length >= MAX_ITEMS) throw new Error('DOCX paragraph limit exceeded.');
      const location = inCell ? { section, table: tableNumber, row, cell, paragraph: paragraph.number } :
        { section, paragraph: paragraph.number };
      items.push({ ...location, text: paragraph.text });
    }
    paragraph = null;
  };
  parseXml(zip.read('word/document.xml'), {
    open(tag) {
      const word = tag.uri === WORD ? tag.local : '';
      stack.push(word); depth++;
      if (depth === 1) { if (word !== 'document') bad(); root = true; }
      if (depth === 2 && word === 'body') { if (bodyFound) bad(); inBody = true; bodyFound = true; }
      if (!inBody) return;
      if (skippedDepth) return;
      if (word === 'ins' || word === 'del' || word === 'moveFrom' || word === 'moveTo' || word === 'moveFromRangeStart' || word === 'moveToRangeStart' || word.endsWith('PrChange')) {
        warnings.add('Tracked changes omitted; review original document.');
        skippedDepth = depth; return;
      }
      if (word === 'drawing' || word === 'object' || word === 'pict' || word === 'altChunk' || word === 'txbxContent') {
        warnings.add('Embedded content omitted.'); skippedDepth = depth; return;
      }
      // Tables are numbered in document order; a table nested in a cell
      // belongs to that cell and does not move the row and cell counters.
      if (word === 'tbl') { if (tableDepth === 0) { tableNumber++; row = 0; } tableDepth++; }
      if (word === 'tr' && tableDepth === 1) { row++; cell = 0; }
      if (word === 'tc' && tableDepth === 1) { cell++; inCell = true; }
      if (word === 'p') { paragraphNumber++; paragraph = { number: paragraphNumber, text: '' }; }
      if (word === 't' && paragraph) textDepth = depth;
      if (word === 'tab' && paragraph) paragraph.text += '\t';
      if ((word === 'br' || word === 'cr') && paragraph) paragraph.text += '\n';
    },
    text(value) {
      if (!skippedDepth && textDepth && paragraph) {
        paragraph.text += value;
        if (paragraph.text.length > MAX_TEXT) throw new Error('DOCX paragraph exceeds the extraction item limit.');
      }
    },
    close(tag) {
      const word = stack.pop();
      if (skippedDepth) { if (depth === skippedDepth) skippedDepth = 0; depth--; return; }
      if (word === 't' && textDepth === depth) textDepth = 0;
      if (word === 'p') { add(); if (nextSection) { section++; nextSection = false; } }
      if (word === 'tc' && tableDepth === 1) inCell = false;
      if (word === 'tbl' && tableDepth > 0) tableDepth--;
      if (word === 'sectPr') { if (paragraph) nextSection = true; else section++; }
      if (word === 'body') inBody = false;
      depth--;
    },
  }, check);
  if (!root || !bodyFound) bad();
  if (zip.names.some(name => /^word\/(header|footer)\d*\.xml$/i.test(name))) warnings.add('Headers and footers omitted.');
  if (zip.names.some(name => /^word\/(media|embeddings)\//.test(name))) warnings.add('Embedded content omitted.');
  if (zip.names.some(name => /^word\/(footnotes|endnotes|comments)\.xml$/i.test(name))) warnings.add('Footnotes, endnotes or comments omitted.');
  if (!items.length) warnings.add('No extractable content.');
  return { items, header: null, complete: ![...warnings].some(w => /omitted/i.test(w)), warnings: [...warnings] };
}
