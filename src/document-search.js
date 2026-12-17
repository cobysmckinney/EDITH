// Finding text in an extracted document (extract_document with query): a
// plain, case-insensitive match over the items already parsed, so a phrase
// on page 37 or invoice 4471 on some sheet is found in one call. No regular
// expressions: a pattern from the model could take quadratic time.
//
// Text is folded before it is compared: letters to lower case, every run of
// white space (a PDF line break, a non-breaking space) to one space, curly
// quotes to straight ones, dashes to "-", soft hyphens dropped. A match is
// reported where it is in the original text.

const FOLDED = new Map([
  ["‘", "'"], ["’", "'"], ["‛", "'"], ["′", "'"],
  ["“", "\""], ["”", "\""], ["„", "\""], ["″", "\""],
  ["‐", "-"], ["‑", "-"], ["‒", "-"], ["–", "-"], ["—", "-"], ["―", "-"], ["−", "-"],
  ["ς", "σ"], // The word-final form of sigma has the same uppercase letter.
  ["­", ""],
]);
const SPACE = /\s/;
export const MAX_QUERY_CHARS = 200;
const DEFAULT_MATCHES = 20;
const SNIPPET_CONTEXT = 80;

// { text, map }: the folded text and, for each of its characters, where the
// original character it came from starts.
export function foldText(text) {
  let folded = "";
  const map = [];
  let inSpace = false;
  const space = (at) => {
    if (!inSpace && folded) { folded += " "; map.push(at); }
    inSpace = true;
  };
  for (let at = 0; at < text.length;) {
    const code = text.charCodeAt(at);
    // ASCII, most of any document, without building a string per character.
    if (code < 0x80) {
      if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) space(at);
      else { inSpace = false; folded += code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 0x20) : text[at]; map.push(at); }
      at++;
      continue;
    }
    const char = String.fromCodePoint(text.codePointAt(at));
    if (SPACE.test(char)) space(at);
    else {
      const replaced = FOLDED.get(char) ?? char.toLowerCase();
      // A dropped soft hyphen doesn't separate two runs of whitespace.
      if (replaced) inSpace = false;
      for (let index = 0; index < replaced.length; index++) map.push(at);
      folded += replaced;
    }
    at += char.length;
  }
  return { text: folded, map };
}

export function searchQuery(value) {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_QUERY_CHARS) {
    throw new Error(`query must be 1 to ${MAX_QUERY_CHARS} characters of text.`);
  }
  const folded = foldText(value.trim()).text.trimEnd();
  if (!folded) throw new Error("query must contain text to find.");
  // The longest run of ASCII letters or digits: an item whose lower-cased
  // text lacks it cannot match, which skips folding most of a long document.
  // Only ASCII, where lower-casing a whole text and each character agree
  // (a Greek final sigma does not).
  const probe = (folded.match(/[a-z0-9]+/g) ?? []).reduce((longest, run) => (run.length > longest.length ? run : longest), "");
  return { text: value.trim(), folded, probe };
}

// The searchable texts of one item: [{ text, where }], where says which
// part of the item it is (a sheet column, a CSV column, a formula).
function fields(item, header) {
  if (typeof item.text === "string") return [{ text: item.text, where: {} }];
  if (Array.isArray(item.cells)) {
    return item.cells.map((text, index) => ({ text: String(text), where: { column: header?.[index] ?? index + 1 } }));
  }
  if (item.cells && typeof item.cells === "object") {
    return Object.entries(item.cells).flatMap(([column, value]) => {
      if (value && typeof value === "object") {
        return [{ text: String(value.cached_value ?? ""), where: { column } }, { text: String(value.formula ?? ""), where: { column, in: "formula" } }];
      }
      return [{ text: String(value ?? ""), where: { column } }];
    });
  }
  return [];
}

// Where an item is, without its content.
function location(item) {
  const { text: _text, cells: _cells, ...rest } = item;
  return rest;
}

const SOFT_HYPHEN = "\u00ad";

// Whether text may hold the query's probe. Folding drops soft hyphens, so
// they are dropped here too: "instal(soft hyphen)lation" holds "installation".
function mayHold(text, probe) {
  const lowered = text.toLowerCase();
  return (lowered.includes(SOFT_HYPHEN) ? lowered.replaceAll(SOFT_HYPHEN, "") : lowered).includes(probe);
}

// Original-text bounds of every occurrence of query in text.
function occurrences(text, query) {
  if (query.probe && !mayHold(text, query.probe)) return [];
  const { text: folded, map } = foldText(text);
  const found = [];
  for (let at = folded.indexOf(query.folded); at >= 0; at = folded.indexOf(query.folded, at + query.folded.length)) {
    const end = at + query.folded.length;
    found.push({ start: map[at], end: end < map.length ? map[end] : text.length });
  }
  return found;
}

function snippet(text, { start, end }) {
  let from = Math.max(0, start - SNIPPET_CONTEXT);
  let to = Math.min(text.length, end + SNIPPET_CONTEXT);
  // Include both halves of a surrogate pair straddling either edge.
  if (from && (text.charCodeAt(from) & 0xfc00) === 0xdc00) from--;
  if (to < text.length && (text.charCodeAt(to - 1) & 0xfc00) === 0xd800) to++;
  return `${from > 0 ? "…" : ""}${text.slice(from, to).replace(/\s+/g, " ").trim()}${to < text.length ? "…" : ""}`;
}

// Matches of query in parsed.items, the first `limit` of them that fit in
// pageChars of JSON. Each match is one item part with the query in it:
// { start, location, occurrences, snippet }; start is the item's index for
// read_document_excerpt.
export function searchItems(parsed, query, { limit = DEFAULT_MATCHES, pageChars, check }) {
  const matches = [];
  let total = 0, used = 2, full = false;
  parsed.items.forEach((item, index) => {
    check();
    for (const field of fields(item, parsed.header)) {
      const found = occurrences(field.text, query);
      if (!found.length) continue;
      total++;
      if (full || matches.length >= limit) continue;
      const match = { start: index + 1, location: { ...location(item), ...field.where }, occurrences: found.length, snippet: snippet(field.text, found[0]) };
      used += JSON.stringify(match).length + 1;
      if (used > pageChars) { full = true; continue; }
      matches.push(match);
    }
  });
  return { matches, total };
}

export function searchNote(query, { shown, total, complete }) {
  const partial = complete ? "" : " Extraction was partial (see warnings), so text in the omitted parts was not searched.";
  if (!total) return `No match for "${query}" in ${complete ? "the whole document" : "the text that could be extracted"}.${partial}`;
  const more = shown < total ? ` Showing the first ${shown} of ${total}; use a longer query to narrow them.` : "";
  return `Pass a match's start to read_document_excerpt to read around it.${more}${partial}`;
}
