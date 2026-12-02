// The Markdown subset write_document turns into a Word document, parsed into
// blocks of styled runs. Searches for closing delimiters remember what they
// found and what they failed to find, so a line full of unmatched "*", "["
// or "<" is not scanned again for every one of them.
//
// Blocks: heading { level, lines }, paragraph { lines }, quote { lines },
// item { ordered, level, list, start, lines }, table { align, header, rows },
// code { lines: [string] } and rule. lines is an array of run arrays (a
// single newline in a paragraph is a line break). A run is
// { text, bold, italic, code, link }.

const PUNCTUATION = /[!-/:-@[-`{-~]/;
const WORD_CHARACTER = /[\p{L}\p{N}]/u;
const LINK_SCHEMES = /^(?:https?:\/\/|mailto:)[^\s<>"]+$/i;
const MAX_LINK_CHARS = 2_000;
const MAX_LIST_LEVEL = 8;

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
// The heading's text is taken whole and trimmed in code (headingText): a lazy
// capture before [ \t]*$ is quadratic in a long run of inner spaces.
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const ITEM = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const QUOTE = /^ {0,3}>[ \t]?(.*)$/;
// A table's separator row is checked cell by cell (startsTable): one pattern
// for the whole row has adjacent runs of optional blanks, which backtrack
// cubically on a long line that is almost a separator.
const SEPARATOR_CHARACTERS = /^[ \t|:-]*$/;
const SEPARATOR_CELL = /^:?-+:?$/;

function sameStyle(a, b) {
  return a.bold === b.bold && a.italic === b.italic && a.code === b.code && a.link === b.link;
}

function pushRun(runs, text, style) {
  if (!text) return;
  const last = runs.at(-1);
  if (last && sameStyle(last, style)) last.text += text;
  else runs.push({ text, bold: Boolean(style.bold), italic: Boolean(style.italic), code: Boolean(style.code), link: style.link ?? null });
}

const usableLink = (url) => url.length <= MAX_LINK_CHARS && LINK_SCHEMES.test(url);

// Searches in one text. Openers are met left to right, so the next "]" (or
// ")" or ">") after one opener is reused for the openers before it, and an
// emphasis marker with no valid closer after some position has none after
// any later position either: whether a closer is valid depends only on the
// characters around it.
function scanner(text) {
  const next = new Map();
  const noCloserAfter = new Map();
  // `from` only grows for each character, so -1 stays true.
  const nextOf = (char, from) => {
    const known = next.get(char);
    if (known !== undefined && (known < 0 || known >= from)) return known;
    const found = text.indexOf(char, from);
    next.set(char, found);
    return found;
  };
  // Where the emphasis opened at `at` with `marker` closes, or -1. "_" only
  // opens and closes at word boundaries, so snake_case stays as written.
  const closingEmphasis = (at, marker) => {
    const char = marker[0];
    const width = marker.length;
    if (!text[at + width] || /\s/.test(text[at + width])) return -1;
    if (char === "_" && at > 0 && WORD_CHARACTER.test(text[at - 1])) return -1;
    if (at >= (noCloserAfter.get(marker) ?? Infinity)) return -1;
    for (let from = at + width; ;) {
      const found = text.indexOf(marker, from);
      if (found < 0) { noCloserAfter.set(marker, at); return -1; }
      // A single "*" inside "**bold**" is not the closing one.
      if (width === 1 && text[found + 1] === char) { from = found + 2; continue; }
      const after = text[found + width];
      if (!/\s/.test(text[found - 1]) && found > at + width &&
          !(char === "_" && after && WORD_CHARACTER.test(after))) return found;
      from = found + width;
    }
  };
  // The (url) after the "]" at `close`, as { url, end }, or null. Every "["
  // before one "]" shares it, so it is read once for all of them.
  const targets = new Map();
  const targetAfter = (close) => {
    if (targets.has(close)) return targets.get(close);
    const end = text[close + 1] === "(" ? nextOf(")", close + 2) : -1;
    // An optional "title" after the address is dropped.
    const url = end < 0 ? "" : text.slice(close + 2, end).trim().split(/\s+/)[0] ?? "";
    const target = usableLink(url) ? { url, end: end + 1 } : null;
    targets.set(close, target);
    return target;
  };
  // [label](url) or <url> at `at`, or null.
  const linkAt = (at) => {
    if (text[at] === "<") {
      const end = nextOf(">", at + 1);
      const url = end < 0 ? "" : text.slice(at + 1, end);
      return url && usableLink(url) && /^https?:/i.test(url) ? { label: url, url, end: end + 1 } : null;
    }
    const close = nextOf("]", at + 1);
    const target = close < 0 ? null : targetAfter(close);
    const label = target ? text.slice(at + 1, close) : "";
    return label ? { label, ...target } : null;
  };
  return { closingEmphasis, linkAt };
}

function markerAt(text, at) {
  const char = text[at];
  let width = 0;
  while (text[at + width] === char && width < 3) width++;
  return char.repeat(width);
}

const EMPHASIS = { 1: { italic: true }, 2: { bold: true }, 3: { bold: true, italic: true } };

export function parseInline(text, style = {}, runs = []) {
  const { closingEmphasis, linkAt } = scanner(text);
  let literal = "";
  const flush = () => { pushRun(runs, literal, style); literal = ""; };
  for (let at = 0; at < text.length;) {
    const char = text[at];
    if (char === "\\" && PUNCTUATION.test(text[at + 1] ?? "")) { literal += text[at + 1]; at += 2; continue; }
    if (char === "`") {
      const ticks = markerAt(text, at);
      const end = text.indexOf(ticks, at + ticks.length);
      if (end > at + ticks.length) {
        flush();
        const inner = text.slice(at + ticks.length, end);
        pushRun(runs, /^ .* $/.test(inner) ? inner.slice(1, -1) : inner, { ...style, code: true });
        at = end + ticks.length;
        continue;
      }
      literal += ticks; at += ticks.length; continue;
    }
    if ((char === "[" || char === "<") && !style.link) {
      const link = linkAt(at);
      if (link) {
        flush();
        parseInline(link.label, { ...style, link: link.url }, runs);
        at = link.end;
        continue;
      }
    }
    if (char === "*" || char === "_") {
      const marker = markerAt(text, at);
      const end = closingEmphasis(at, marker);
      if (end > 0) {
        flush();
        parseInline(text.slice(at + marker.length, end), { ...style, ...EMPHASIS[marker.length] }, runs);
        at = end + marker.length;
        continue;
      }
      literal += marker; at += marker.length; continue;
    }
    literal += char; at++;
  }
  flush();
  return runs;
}

// Cells of a pipe-table row: outer pipes dropped, "\|" kept as a pipe.
function tableCells(line) {
  let body = line.trim();
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|") && !body.endsWith("\\|")) body = body.slice(0, -1);
  const cells = [];
  let cell = "";
  for (let at = 0; at < body.length; at++) {
    if (body[at] === "\\" && body[at + 1] === "|") { cell += "|"; at++; }
    else if (body[at] === "|") { cells.push(cell.trim()); cell = ""; }
    else cell += body[at];
  }
  cells.push(cell.trim());
  return cells;
}

function alignment(cell) {
  const left = cell.startsWith(":"), right = cell.endsWith(":");
  return left && right ? "center" : right ? "right" : left ? "left" : null;
}

const indentWidth = (space) => space.replace(/\t/g, "    ").length;

// A pipe-table header: a line with "|" over a separator row with as many
// cells ("a | b" over "---" is a paragraph and a rule).
function startsTable(line, next) {
  if (!line.includes("|") || next === undefined || !SEPARATOR_CHARACTERS.test(next)) return false;
  const cells = tableCells(next);
  return cells.every((cell) => SEPARATOR_CELL.test(cell)) && cells.length === tableCells(line).length;
}

function startsBlock(line, next) {
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || ITEM.test(line) || QUOTE.test(line) ||
    startsTable(line, next);
}

// Consecutive list items share a list (and its numbering) until another
// kind of block. Nesting follows indentation: deeper than the item above is
// one level further in.
class ListContext {
  constructor() { this.reset(); this.count = 0; }
  reset() { this.indents = []; this.list = null; this.start = null; }
  item(indent, ordered, number) {
    if (this.list === null) { this.list = ++this.count; this.start = ordered ? number : 1; }
    while (this.indents.length && indent < this.indents.at(-1)) this.indents.pop();
    if (!this.indents.length || indent > this.indents.at(-1)) this.indents.push(indent);
    return { list: this.list, start: this.start, level: Math.min(this.indents.length - 1, MAX_LIST_LEVEL) };
  }
}

function readFence(lines, at) {
  const fence = FENCE.exec(lines[at])[1];
  const code = [];
  let line = at + 1;
  for (; line < lines.length && !lines[line].trimStart().startsWith(fence); line++) code.push(lines[line]);
  return { block: { type: "code", lines: code }, next: line + 1 };
}

function readTable(lines, at) {
  const header = tableCells(lines[at]);
  const align = tableCells(lines[at + 1]).map(alignment);
  const rows = [];
  let line = at + 2;
  for (; line < lines.length && lines[line].includes("|") && lines[line].trim(); line++) {
    const cells = tableCells(lines[line]);
    rows.push(header.map((_, column) => parseInline(cells[column] ?? "")));
  }
  return { block: { type: "table", align: header.map((_, column) => align[column] ?? null),
    header: header.map((cell) => parseInline(cell)), rows }, next: line };
}

// Lines that continue the block started at `at` (paragraph text, or an
// indented line under a list item), up to a blank line or another block.
function continuation(lines, at, { indented }) {
  const taken = [];
  let line = at;
  for (; line < lines.length; line++) {
    const text = lines[line];
    if (!text.trim() || startsBlock(text, lines[line + 1])) break;
    if (indented && !/^[ \t]/.test(text)) break;
    taken.push(text.trim());
  }
  return { taken, next: line };
}

const isBlank = (character) => character === " " || character === "\t";
const trimBlankEnd = (text, end = text.length) => { while (end && isBlank(text[end - 1])) end--; return text.slice(0, end); };

// A heading's text without trailing blanks and an optional closing run of
// "#" ("Title ##" is "Title"; "##" alone is empty). Scanned from the end, so
// the time stays linear however long the line's runs of spaces are.
function headingText(raw = "") {
  const text = trimBlankEnd(raw);
  let hashes = text.length;
  while (hashes && text[hashes - 1] === "#") hashes--;
  if (!hashes) return "";
  if (hashes === text.length || !isBlank(text[hashes - 1])) return text;
  return trimBlankEnd(text, hashes);
}

export function parseMarkdown(markdown) {
  const lines = String(markdown).replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  const lists = new ListContext();
  for (let at = 0; at < lines.length;) {
    const line = lines[at];
    if (!line.trim()) { at++; continue; }
    const item = ITEM.exec(line);
    if (!item || RULE.test(line)) lists.reset();
    if (FENCE.test(line)) { const { block, next } = readFence(lines, at); blocks.push(block); at = next; continue; }
    const heading = HEADING.exec(line);
    if (heading) {
      const text = headingText(heading[2]);
      blocks.push({ type: "heading", level: heading[1].length, lines: [parseInline(text)] });
      at++; continue;
    }
    if (RULE.test(line)) { blocks.push({ type: "rule" }); at++; continue; }
    if (startsTable(line, lines[at + 1])) {
      const { block, next } = readTable(lines, at); blocks.push(block); at = next; continue;
    }
    if (item) {
      const ordered = /\d/.test(item[2]);
      const place = lists.item(indentWidth(item[1]), ordered, ordered ? Number.parseInt(item[2], 10) : 1);
      const { taken, next } = continuation(lines, at + 1, { indented: true });
      blocks.push({ type: "item", ordered, ...place, lines: [item[3].trim(), ...taken].map((text) => parseInline(text)) });
      at = next; continue;
    }
    if (QUOTE.test(line)) {
      const quoted = [];
      for (; at < lines.length && QUOTE.test(lines[at]); at++) quoted.push(QUOTE.exec(lines[at])[1].trim());
      blocks.push({ type: "quote", lines: quoted.map((text) => parseInline(text)) });
      continue;
    }
    const { taken, next } = continuation(lines, at + 1, { indented: false });
    blocks.push({ type: "paragraph", lines: [line.trim(), ...taken].map((text) => parseInline(text)) });
    at = next;
  }
  return blocks;
}

// The text a block's line shows, without Markdown markers.
export const runsText = (runs) => runs.map((run) => run.text).join("");
