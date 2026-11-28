// History's search in the window: the words of a query, the parts of an
// excerpt to highlight, and which item of a conversation to scroll to once
// a found conversation opens. Plain text only; nothing here builds HTML.
import { tokenize, PREFIX_MIN } from '../../search-terms.js';

const MAX_WORDS = 12;

// The query's words as the search reads them (common words dropped, see
// src/search-terms.js), longest first so a longer word wins where two start
// at the same place.
export function searchWords(query) {
  return [...new Set(tokenize(query))].slice(0, MAX_WORDS).sort((a, b) => b.length - a.length);
}

const escape = word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Any of the words where the search matches it (termMatches in
// src/search-terms.js): at the start of a word of the text ("spool" in
// "spooler", never "art" in "start"), and a word too short to be a prefix
// only as a whole word.
const WORD_CHAR = '[\\p{L}\\p{N}_]';
const wordPattern = word => `${escape(word)}${word.length < PREFIX_MIN ? `(?!${WORD_CHAR})` : ''}`;
const wordStart = (words, flags) => new RegExp(`(?<!${WORD_CHAR})(?:${words.map(wordPattern).join('|')})`, flags);

// An excerpt of what the user or Wingman wrote, as it reads rather than as
// Markdown: links as their text, without heading marks, bold, code marks or
// table rules. (Excerpts arrive on one line, whitespace collapsed.)
export function plainExcerpt(text) {
  return String(text ?? '')
    .replace(/!?\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))*\)/g, '$1')
    .replace(/`{3,}[\w+-]*/g, ' ')
    .replace(/`+|\*\*|~~/g, '')
    .replace(/(^|\s)#{1,6}(?=\s)/g, '$1')
    .replace(/\|?\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*\|?/g, ' | ')
    .replace(/\|\s*\|/g, '|')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// text split into [{ text, hit }], hit marking the query's words.
export function highlightParts(text, words) {
  const value = String(text ?? '');
  if (!words.length || !value) return value ? [{ text: value, hit: false }] : [];
  const pattern = wordStart(words, 'giu');
  const parts = [];
  let last = 0;
  for (const match of value.matchAll(pattern)) {
    if (match.index > last) parts.push({ text: value.slice(last, match.index), hit: false });
    parts.push({ text: match[0], hit: true });
    last = match.index + match[0].length;
  }
  if (last < value.length) parts.push({ text: value.slice(last), hit: false });
  return parts;
}

// The ranges of item's text where the words start, in document order.
function wordRanges(item, words, limit = 50) {
  const document = item.ownerDocument;
  const pattern = wordStart(words, 'giu');
  const walker = document.createTreeWalker(item, 4 /* NodeFilter.SHOW_TEXT */);
  const ranges = [];
  for (let node = walker.nextNode(); node && ranges.length < limit; node = walker.nextNode()) {
    for (const match of node.data.matchAll(pattern)) {
      const range = document.createRange();
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      ranges.push(range);
      if (ranges.length >= limit) break;
    }
  }
  return ranges;
}

// Scrolls the conversation so the first of the words in item index of list
// sits a little below the top of the view (the item's top when no visible
// text has them). The item is laid out at its real size first (see
// scroll-anchor.js). Returns { release, ranges }: release lets the item be
// skipped again off screen (call it once the view has been drawn); ranges are
// the words found in it, to highlight. Null when the item is not there.
export function revealMatch(scroller, list, index, words, gap = 120) {
  const item = Number.isInteger(index) ? list?.children[index] : null;
  if (!scroller || !item) return null;
  item.style.contentVisibility = 'visible';
  const ranges = words.length ? wordRanges(item, words) : [];
  const first = ranges.map(range => range.getBoundingClientRect()).find(rect => rect.height > 0) ?? item.getBoundingClientRect();
  const view = scroller.getBoundingClientRect();
  scroller.scrollTop += first.top - view.top - Math.min(gap, (view.bottom - view.top) / 3);
  return { release: () => { item.style.contentVisibility = ''; }, ranges };
}

// Highlights the ranges (::highlight(search-hit) in style.css) for ms,
// without changing the elements React renders. Does nothing where the
// highlight API is missing.
export const SEARCH_HIGHLIGHT = 'search-hit';
export function highlightFor(ranges, ms) {
  const registry = globalThis.CSS?.highlights;
  if (!ranges.length || !registry || typeof globalThis.Highlight !== 'function') return;
  const highlight = new globalThis.Highlight(...ranges);
  registry.set(SEARCH_HIGHLIGHT, highlight);
  setTimeout(() => { if (registry.get(SEARCH_HIGHLIGHT) === highlight) registry.delete(SEARCH_HIGHLIGHT); }, ms);
}

// The index of the text that has the most of the words (the first of those),
// or -1 when none has any.
export function bestMatch(texts, words) {
  const patterns = words.map(word => wordStart([word], 'iu'));
  let best = -1, most = 0;
  texts.forEach((text, index) => {
    const value = String(text ?? '');
    const found = patterns.filter(pattern => pattern.test(value)).length;
    if (found > most) { best = index; most = found; }
  });
  return best;
}
