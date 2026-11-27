// Strict, bounded DOCX subset: the document body's paragraphs and tables.
// The package (ZIP, XML, content types) is read by src/ooxml-package.js.
import { zipParts, parseXml, declaresPart, createWarnings, inFormat, bad, grouped, MAX_ITEMS, MAX_ITEM_CHARS } from './ooxml-package.js';

const WORD = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const MATH = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const MAIN = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const NO_TEXT_FORM = '�';
const wordAttribute = (tag, name) => Object.values(tag.attributes).find(attribute => attribute.uri === WORD && attribute.local === name)?.value;
// <w:sym> names one glyph of a font. A symbol font (Symbol, Wingdings) numbers
// its glyphs in the private use area, which means nothing without that font:
// those are shown as U+FFFD and counted in lost, so the result is reported as
// partial. Any other code is the Unicode character itself.
function symbolText(tag, lost) {
  const hex = wordAttribute(tag, 'char') ?? '';
  const code = /^[0-9a-f]{1,6}$/i.test(hex) ? parseInt(hex, 16) : -1;
  const control = code < 0x20 || (code >= 0x7f && code < 0xa0);
  const surrogateOrPrivate = (code >= 0xd800 && code < 0xf900) || code >= 0xf0000;
  if (!control && !surrogateOrPrivate) return String.fromCodePoint(code);
  lost.count++;
  lost.fonts.add((wordAttribute(tag, 'font') ?? '').replace(/[^\w .-]/g, '').slice(0, 40) || 'an unnamed font');
  return NO_TEXT_FORM;
}
export function parseDocx(bytes, check) {
  return inFormat('DOCX', () => readDocx(bytes, check));
}
function readDocx(bytes, check) {
  const zip = zipParts(bytes, check, 'DOCX');
  if (!declaresPart(zip.read('[Content_Types].xml'), '/word/document.xml', MAIN, check, 'DOCX')) bad();
  const items = [], warnings = createWarnings();
  const omitted = { incomplete: true };
  let section = 1, paragraphNumber = 0, tableNumber = 0, tableDepth = 0, row = 0, cell = 0, inCell = false;
  let paragraph = null, depth = 0, textDepth = 0, inBody = false, root = false, bodyFound = false, skippedDepth = 0, nextSection = false;
  const stack = [];
  const add = () => {
    if (paragraph?.text && inBody) {
      if (items.length >= MAX_ITEMS) throw new Error(`DOCX paragraph limit exceeded: more than ${grouped(MAX_ITEMS)} paragraphs with text.`);
      const location = inCell ? { section, table: tableNumber, row, cell, paragraph: paragraph.number } :
        { section, paragraph: paragraph.number };
      items.push({ ...location, text: paragraph.text });
    }
    paragraph = null;
  };
  const append = (text) => {
    paragraph.text += text;
    if (paragraph.text.length > MAX_ITEM_CHARS) throw new Error(`DOCX paragraph ${paragraph.number} exceeds the extraction item limit of ${grouped(MAX_ITEM_CHARS)} characters.`);
  };
  const lostSymbols = { count: 0, fonts: new Set() };
  parseXml(zip.read('word/document.xml'), {
    open(tag) {
      const word = tag.uri === WORD ? tag.local : '';
      stack.push(word); depth++;
      if (depth === 1) { if (word !== 'document') bad(); root = true; }
      if (depth === 2 && word === 'body') { if (bodyFound) bad(); inBody = true; bodyFound = true; }
      if (!inBody) return;
      if (skippedDepth) return;
      if (word === 'ins' || word === 'del' || word === 'moveFrom' || word === 'moveTo' || word === 'moveFromRangeStart' || word === 'moveToRangeStart' || word.endsWith('PrChange')) {
        warnings.add('Tracked changes omitted; review original document.', omitted);
        skippedDepth = depth; return;
      }
      if (word === 'drawing' || word === 'object' || word === 'pict' || word === 'altChunk' || word === 'txbxContent') {
        warnings.add('Embedded content omitted.', omitted); skippedDepth = depth; return;
      }
      // Tables are numbered in document order; a table nested in a cell
      // belongs to that cell and does not move the row and cell counters.
      if (word === 'tbl') { if (tableDepth === 0) { tableNumber++; row = 0; } tableDepth++; }
      if (word === 'tr' && tableDepth === 1) { row++; cell = 0; }
      if (word === 'tc' && tableDepth === 1) { cell++; inCell = true; }
      if (tag.uri === MATH && (tag.local === 'oMath' || tag.local === 'oMathPara')) {
        warnings.add('Equations omitted.', omitted); skippedDepth = depth; return;
      }
      if (word === 'p') { paragraphNumber++; paragraph = { number: paragraphNumber, text: '' }; }
      if (word === 't' && paragraph) textDepth = depth;
      if ((word === 'br' || word === 'cr') && paragraph) append('\n');
      // Characters written as elements. They count only inside a run:
      // <w:tab> under <w:tabs> is a tab stop of the paragraph, not a tab.
      if (!paragraph || stack.at(-2) !== 'r') return;
      if (word === 'tab' || word === 'ptab') append('\t');
      // An optional hyphen (softHyphen) shows only where a line breaks, so it adds nothing.
      if (word === 'noBreakHyphen') append('‑');
      if (word === 'sym') append(symbolText(tag, lostSymbols));
    },
    text(value) {
      if (!skippedDepth && textDepth && paragraph) append(value);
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
  }, check, 'DOCX');
  if (!root || !bodyFound) bad();
  if (lostSymbols.count) {
    warnings.add(`Symbol-font characters omitted: ${grouped(lostSymbols.count)} character${lostSymbols.count === 1 ? '' : 's'} of ${[...lostSymbols.fonts].slice(0, 3).join(', ')}${lostSymbols.fonts.size > 3 ? ' and other fonts' : ''} have no text form and are shown as ${NO_TEXT_FORM}.`, omitted);
  }
  if (zip.names.some(name => /^word\/(header|footer)\d*\.xml$/i.test(name))) warnings.add('Headers and footers omitted.', omitted);
  if (zip.names.some(name => /^word\/(media|embeddings)\//.test(name))) warnings.add('Embedded content omitted.', omitted);
  if (zip.names.some(name => /^word\/(footnotes|endnotes|comments)\.xml$/i.test(name))) warnings.add('Footnotes, endnotes or comments omitted.', omitted);
  if (!items.length) warnings.add('No extractable content.');
  return { items, header: null, complete: warnings.complete, warnings: warnings.list() };
}
