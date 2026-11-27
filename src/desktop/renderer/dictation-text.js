// Tidies what the speech model heard before it goes in the message box.
// removeFillers takes out hesitation sounds (um, uh, erm, hmm, ...) with
// the commas around them, and capitalizes a sentence that started with one.
// Real words such as "like" or "so" are never removed: they can carry meaning.
const FILLER_WORD = String.raw`(?:u+h+m*|u+m+|erm+|er|h+m+|mm+)`;
const FILLER = new RegExp(String.raw`(^|[\s,;]+)${FILLER_WORD}(?=$|[\s,.;:!?])[,;]?`, 'gi');
const MARK = '\u0001';

// A filler that was a sentence of its own ("Done. Um.") leaves no stray stop.
const dropOrphanStops = text => text.replace(new RegExp(`([.!?])(\\s*)${MARK}\\s*[.!?]+`, 'g'), `$1$2${MARK}`);
const capitalizeAfterMarks = text => text.replace(new RegExp(`(^|[.!?]\\s*)${MARK}\\s*([a-z])`, 'g'),
  (_match, before, letter) => `${before}${MARK}${letter.toUpperCase()}`);

export function removeFillers(text) {
  const marked = String(text ?? '').replace(FILLER, (_match, lead) => `${lead ? ' ' : ''}${MARK}`);
  if (!marked.includes(MARK)) return marked;
  return capitalizeAfterMarks(dropOrphanStops(marked))
    .replaceAll(MARK, '')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/[,;]+([.!?])/g, '$1')
    .replace(/^[\s,.;:]+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// options: { removeFillers } from the user's dictation preferences.
export function cleanDictation(text, { removeFillers: strip = true } = {}) {
  const trimmed = String(text ?? '').trim();
  return strip ? removeFillers(trimmed) : trimmed;
}
