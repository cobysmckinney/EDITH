// The package layer of the Office readers (src/docx-extraction.js,
// src/xlsx-extraction.js, src/pptx-extraction.js): a strict, bounded ZIP
// reader, the XML walker, the relationship and content-type readers, the one
// rule for parts a reader has no use for, and the limits they share. ZIP
// entries are never extracted to disk and document code never runs. Each
// refusal names the format it was reading. write_document's writer
// (src/documents/) uses the same names, namespaces and part limit, so what
// Wingman writes is what these readers accept.
import { crc32, inflateRawSync } from 'node:zlib';
import { TextDecoder } from 'node:util';
import { SaxesParser } from 'saxes';

const decoder = new TextDecoder('utf-8', { fatal: true });
// Names and parts are UTF-8; anything else is a malformed package.
const utf8 = bytes => { try { return decoder.decode(bytes); } catch { return bad(); } };

export const CONTENT_TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
export const PACKAGE_RELATIONSHIPS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
// officeDocument relationships: the types (…/officeDocument, …/worksheet) and the r: attributes.
export const RELATIONSHIPS_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
export const HYPERLINK_RELATIONSHIP = `${RELATIONSHIPS_NS}/hyperlink`;

// What one extraction returns at most: items (paragraphs, cells, slide
// text) and characters in one item. Going over one is reported by name; it
// does not mean the file is damaged.
export const MAX_ITEMS = 10_000;
export const MAX_ITEM_CHARS = 8_000;

// Zip-bomb limits. They are charged when a part is read, because inflating is
// the cost: a part no reader asks for (media, a pivot cache, a chart) is never
// inflated, so only its compressed bytes count, and the file size limit bounds
// those. One part may inflate to MAX_PART bytes and one extraction to
// MAX_TOTAL; a part read twice is charged twice. At these sizes inflating,
// checking and parsing everything takes about a second, inside the caller's
// time limit, and holds a few tens of megabytes for the length of the call.
const MAX_TOTAL = 16_000_000;
const MAX_PART = 8_000_000;
// The readers refuse a package with more parts, and the writer writes no more.
export const MAX_PACKAGE_PARTS = 2_048;
// General-purpose flags: bit 1-2 deflate level (Office writes 0x0006), bit 3
// sizes in a trailing data descriptor, bit 11 UTF-8 names. Everything else,
// including bit 0 (encryption), bit 6 (strong encryption) and bit 13 (masked
// headers), is refused.
const ALLOWED_FLAGS = 0x0002 | 0x0004 | 0x0008 | 0x0800;
const DESCRIPTOR_FLAG = 0x0008;
const DESCRIPTOR_SIGNATURE = 0x08074b50;

// A structural refusal, thrown anywhere below a reader. The format is named
// where it is known (inFormat): "Malformed or unsafe XLSX package."
class Malformed extends Error {}
export const bad = () => { throw new Malformed(); };
export function inFormat(format, run) {
  try { return run(); } catch (error) {
    throw error instanceof Malformed ? new Error(`Malformed or unsafe ${format} package.`) : error;
  }
}
// A sound package that is larger than a limit. The message names the limit,
// so nobody is told that a file which is only big is damaged or unsafe.
export class ExtractionLimit extends Error {}
const tooLarge = message => { throw new ExtractionLimit(message); };
export const grouped = number => number.toLocaleString('en-US');
// "a, b, c, d, e and 2 more"
export const firstFive = names => `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}`;

// --- ZIP ----------------------------------------------------------------------

const u16 = (b, p) => { if (p < 0 || p + 2 > b.length) bad(); return b.readUInt16LE(p); };
const u32 = (b, p) => { if (p < 0 || p + 4 > b.length) bad(); return b.readUInt32LE(p); };

// A name a package part may have: the readers refuse every other, and the
// writer never writes one.
export function isPackagePartName(name) {
  return /^[A-Za-z0-9_\[\]./+-]+$/.test(name) && !name.startsWith('/') && !name.includes('..') &&
    !name.includes('\\') && !name.split('/').includes('') && !/(^|\/)([^/]*vba[^/]*|[\w.-]+\.exe)$/i.test(name);
}

// Local metadata that cannot change a member's name, encoding or size:
// NTFS, extended timestamps, Info-ZIP UNIX fields and Office growth padding.
const LOCAL_METADATA = new Set([0x000a, 0x5455, 0x5855, 0x7855, 0x7875, 0xa220]);
// Neither directory can supply ZIP64 sizes, encryption or a second path.
const UNSUPPORTED_FIELDS = new Set([0x0001, 0x0017, 0x7075, 0x9901]);

function checkExtraFields(bytes, start, end, local) {
  while (start < end) {
    if (start + 4 > end) bad();
    const tag = u16(bytes, start), length = u16(bytes, start + 2);
    if (UNSUPPORTED_FIELDS.has(tag) || (local && !LOCAL_METADATA.has(tag))) bad();
    start += 4 + length;
    if (start > end) bad();
  }
}

// The local header repeats the central directory fields, except that with a
// data descriptor (bit 3) CRC and sizes may be zero there.
function localHeaderMatches(bytes, offset, central) {
  const { flags, method, crc, compressed, size, nameLen } = central;
  if (u32(bytes, offset) !== 0x04034b50 || u16(bytes, offset + 6) !== flags ||
      u16(bytes, offset + 8) !== method || u16(bytes, offset + 26) !== nameLen) return false;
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

function zipDirectory(bytes, check, format) {
  // Do not accept prepended/trailing data, ZIP64, encrypted or overlapping members.
  if (bytes.length < 22 || u32(bytes, bytes.length - 22) !== 0x06054b50) bad();
  const end = bytes.length - 22;
  const count = u16(bytes, end + 10);
  if (u16(bytes, end + 4) || u16(bytes, end + 6) || u16(bytes, end + 8) !== count ||
      u16(bytes, end + 20) || u32(bytes, end + 12) === 0xffffffff) bad();
  if (count > MAX_PACKAGE_PARTS) tooLarge(`${format} package has ${grouped(count)} files; the extraction limit is ${grouped(MAX_PACKAGE_PARTS)}.`);
  const dirSize = u32(bytes, end + 12), dir = u32(bytes, end + 16);
  if (dir + dirSize !== end) bad();
  const entries = new Map();
  let cursor = dir, inflated = 0;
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
    const centralName = bytes.subarray(cursor + 46, cursor + 46 + nameLen);
    checkExtraFields(bytes, cursor + 46 + nameLen, next - comment, false);
    const name = utf8(centralName);
    if (!isPackagePartName(name) || entries.has(name)) bad();
    if (!localHeaderMatches(bytes, offset, { flags, method, crc, compressed, size, nameLen })) bad();
    const nameEnd = offset + 30 + nameLen;
    const dataStart = nameEnd + u16(bytes, offset + 28);
    if (dataStart + compressed > dir || !bytes.subarray(offset + 30, nameEnd).equals(centralName)) bad();
    checkExtraFields(bytes, nameEnd, dataStart, true);
    const memberEnd = flags & DESCRIPTOR_FLAG ? descriptorEnd(bytes, dataStart + compressed, { crc, compressed, size }) : dataStart + compressed;
    if (memberEnd > dir) bad();
    ranges.push([offset, memberEnd]);
    entries.set(name, { method, size, crc, start: dataStart, compressed });
    cursor = next;
  }
  ranges.sort((a, b) => a[0] - b[0]);
  if (cursor !== end || (ranges.at(-1)?.[1] ?? 0) !== dir ||
      ranges.some((range, i) => range[0] !== (i ? ranges[i - 1][1] : 0))) bad();
  // A part's bytes, inflated and checked against its recorded size and CRC.
  const inflate = part => {
    check();
    const input = bytes.subarray(part.start, part.start + part.compressed);
    let output;
    try { output = part.method === 8 ? inflateRawSync(input, { maxOutputLength: part.size + 1 }) : input; }
    catch { bad(); }
    check();
    if (output.length !== part.size || crc32(output) !== part.crc) bad();
    return output;
  };
  return { read(name) {
    const part = entries.get(name);
    if (!part) bad();
    if (part.size > MAX_PART) tooLarge(`${format} part ${name} is too large to read: ${grouped(part.size)} bytes of XML, over the ${grouped(MAX_PART)}-byte limit for one part.`);
    if (inflated + part.size > MAX_TOTAL) tooLarge(`${format} package is too large to read: its parts hold more than the ${grouped(MAX_TOTAL)} bytes of XML one extraction may read.`);
    inflated += part.size;
    return utf8(inflate(part));
  },
  // A binary part (a picture) of at most `limit` bytes, for a caller that
  // shows it. The extraction readers never ask for one.
  bytes(name, limit) {
    const part = entries.get(name);
    if (!part) bad();
    if (part.size > limit) tooLarge(`${format} part ${name} is too large to show: ${grouped(part.size)} bytes, over the ${grouped(limit)}-byte limit.`);
    return Buffer.from(inflate(part));
  },
  size: name => entries.get(name)?.size ?? null,
  names: [...entries.keys()] };
}

// The parts of a package: names, and read(name) for one part's text.
// format: the name used in refusal messages (DOCX, XLSX or PPTX; OOXML when not given).
export function zipParts(bytes, check, format = 'OOXML') {
  const zip = inFormat(format, () => zipDirectory(bytes, check, format));
  return { names: zip.names, read: name => inFormat(format, () => zip.read(name)),
    // For display only (the artifact previews): a picture's bytes and size.
    bytes: (name, limit) => inFormat(format, () => zip.bytes(name, limit)), size: zip.size };
}

// --- XML ----------------------------------------------------------------------

// Namespace-aware and bounded; a document type declaration is refused.
export function parseXml(xml, callbacks, check, format = 'OOXML') {
  inFormat(format, () => readXml(xml, callbacks, check));
}
function readXml(xml, callbacks, check) {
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

const attribute = (tag, name) => tag.attributes[name]?.value;

// A tag's relationship id (usually written r:id): its id attribute in the
// relationships namespace, whatever prefix the part gives that namespace.
// The parser names attributes as written; each carries its uri and local name.
export const relationshipId = (tag) => Object.values(tag.attributes).find((item) => item.uri === RELATIONSHIPS_NS && item.local === 'id')?.value;

// --- Relationships --------------------------------------------------------------

// A .rels part: id -> { type, target }. Every relationship has an id of its
// own, a type and a target inside the package (Internal by default). Options for
// what a format accepts besides: hyperlinks (a hyperlink relationship may
// point anywhere; it is marked hyperlink and never followed) and
// strictTargets (a target is a path inside the package: relative, or
// package-absolute with one leading /, as pptxgenjs writes chart targets;
// no : \ ? or #).
export function readRelationships(xml, check, format, options = {}) {
  return inFormat(format, () => relationshipsOf(xml, check, format, options));
}
function relationshipsOf(xml, check, format, { hyperlinks = false, strictTargets = false }) {
  const rels = new Map(); let depth = 0, root = false;
  parseXml(xml, {
    open(tag) {
      depth++;
      if (depth === 1) { if (tag.uri !== PACKAGE_RELATIONSHIPS_NS || tag.local !== 'Relationships') bad(); root = true; return; }
      if (depth !== 2 || tag.uri !== PACKAGE_RELATIONSHIPS_NS || tag.local !== 'Relationship') bad();
      const id = attribute(tag, 'Id'), type = attribute(tag, 'Type'), target = attribute(tag, 'Target');
      if (!id || !type || target === undefined || rels.has(id)) bad();
      if (hyperlinks && type === HYPERLINK_RELATIONSHIP) { rels.set(id, { type, target, hyperlink: true }); return; }
      const mode = attribute(tag, 'TargetMode');
      if (!target || (mode !== undefined && mode !== 'Internal')) bad();
      if ((strictTargets || mode === 'Internal') && (/[:\\?#]/.test(target) || target.startsWith('//'))) bad();
      rels.set(id, { type, target });
    },
    close() { depth--; },
  }, check, format);
  if (!root) bad();
  return rels;
}

// The relationships part of a package part: "ppt/slides/_rels/slide1.xml.rels"
// for "ppt/slides/slide1.xml", and "_rels/.rels" for the package itself ("").
export function relationshipsPartOf(part) {
  if (!part) return '_rels/.rels';
  const at = part.lastIndexOf('/');
  return `${part.slice(0, at + 1)}_rels/${part.slice(at + 1)}.rels`;
}

// The part a relationship's target names, from the part that holds the
// relationship ("../media/image1.png" from "ppt/slides/slide1.xml" is
// "ppt/media/image1.png"). A target with a leading / is package-absolute
// (pptxgenjs writes chart targets that way); any other is relative to the
// source part's folder. `refuse`, when given, is called for a target that
// climbs out of the package or has an empty, "." or unusual segment (the
// strict readers); without it those segments are skipped (the previews).
export function resolveRelationshipTarget(source, target, refuse) {
  const absolute = target.startsWith('/');
  const segments = (source && !absolute ? source.slice(0, source.lastIndexOf('/') + 1) : '').split('/').filter(Boolean);
  for (const segment of (absolute ? target.slice(1) : target).split('/')) {
    if (segment === '..') { if (!segments.length) refuse?.(); segments.pop(); }
    else if (segment === '.' || !segment) refuse?.();
    else { if (!/^[A-Za-z0-9_.-]+$/.test(segment)) refuse?.(); segments.push(segment); }
  }
  return segments.join('/');
}

// --- Content types ----------------------------------------------------------------

// [Content_Types].xml, read strictly: a Types root whose children are only
// Override and Default. An override names a part of this package (once) and
// a default declares the type of an extension. Returns { overrides: part name
// (without the leading /) -> type, defaults: extension -> type }.
// strictDefaults: an extension is letters and digits, declared once, and the
// ones in `knownDefaults` have that type (or one of a list of types). overrideTypes: an override
// must carry a content type. absentOverrides: an override naming a part the
// package does not have is passed over (pptxgenjs declares a slide master
// for every slide); it declares nothing that is read.
export function readContentTypes(xml, names, check, format, options = {}) {
  return inFormat(format, () => contentTypesOf(xml, names, check, format, options));
}
function contentTypesOf(xml, names, check, format, { overrideTypes = true, strictDefaults = false, knownDefaults = {}, absentOverrides = false }) {
  const overrides = new Map(), defaults = new Map(); let depth = 0, root = false;
  parseXml(xml, {
    open(tag) {
      depth++;
      if (depth === 1) { if (tag.uri !== CONTENT_TYPES_NS || tag.local !== 'Types') bad(); root = true; return; }
      if (depth !== 2 || tag.uri !== CONTENT_TYPES_NS) bad();
      if (tag.local === 'Override') {
        const part = attribute(tag, 'PartName'), type = attribute(tag, 'ContentType');
        if (absentOverrides && part?.startsWith('/') && isPackagePartName(part.slice(1)) && !names.has(part.slice(1)) && type) return;
        if (!part?.startsWith('/') || !names.has(part.slice(1)) || overrides.has(part.slice(1)) || (overrideTypes && !type)) bad();
        overrides.set(part.slice(1), type);
      } else if (tag.local === 'Default') {
        const given = attribute(tag, 'Extension'), type = attribute(tag, 'ContentType');
        if (!given || !type) bad();
        // A default only declares a type for an extension (emf, gif, bin...);
        // each part is still judged by its own name.
        const extension = strictDefaults ? given.toLowerCase() : given;
        if (strictDefaults && (!/^[a-z0-9]+$/.test(extension) || defaults.has(extension) ||
          (knownDefaults[extension] &&![knownDefaults[extension]].flat().includes(type)))) bad();
        defaults.set(extension, type);
      } else bad();
    },
    close() { depth--; },
  }, check, format);
  if (!root) bad();
  return { overrides, defaults };
}

// Whether [Content_Types].xml declares `part` with `type` anywhere, and
// nothing more: the DOCX reader's whole use of it.
export function declaresPart(xml, part, type, check, format) {
  let found = false;
  parseXml(xml, { open(tag) {
    if (tag.uri === CONTENT_TYPES_NS && tag.local === 'Override' && attribute(tag, 'PartName') === part && attribute(tag, 'ContentType') === type) found = true;
  } }, check, format);
  return found;
}

// --- Parts a reader has no use for --------------------------------------------------

// The one rule for them: they are never read. One that can link outside the
// file or run (refused) refuses the package (refuse()); one that holds no
// content (silent) is passed over; any other is returned, for a warning that
// names it. known: the parts the reader reads or judges itself.
export function unreadParts(names, { known, refused, silent, refuse }) {
  const unread = [];
  for (const name of names) {
    if (known(name)) continue;
    if (refused(name)) refuse();
    if (!silent.some(pattern => pattern.test(name))) unread.push(name);
  }
  return unread;
}

// --- Warnings ---------------------------------------------------------------------------

// The warnings of one extraction, each once and in order. A warning that says
// something was left out is added with { incomplete: true }; the extraction
// is complete when there is none.
export function createWarnings() {
  const warnings = new Map();
  return {
    add(text, { incomplete = false } = {}) { warnings.set(text, Boolean(warnings.get(text)) || incomplete); },
    get complete() { return ![...warnings.values()].some(Boolean); },
    list: () => [...warnings.keys()],
  };
}
