// Keyword terms shared by EDITH's local searches (saved sessions, memories):
// whole words, lower case, common words dropped, a plural "s" removed.
const STOP_WORDS = new Set(("the and for are but not you your with this that from have has had was were will would can could " +
  "should what when where which who how all any into out our its it's they them then than there their about just also " +
  "please edith host result to of in on at is it be as an or by do if me my we us so up am i'm").split(" "));

export function tokenize(text) {
  const words = String(text ?? "").normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}_]+/u);
  const terms = [];
  for (let word of words) {
    if (word.length < 2 || word.length > 40 || STOP_WORDS.has(word)) continue;
    if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) word = word.slice(0, -1);
    terms.push(word);
  }
  return terms;
}

// A query term matches a word exactly, or as a prefix when it is long enough
// to be meaningful ("restart" finds "restarting"; "art" never finds "start").
export const PREFIX_MIN = 4;
export function termMatches(term, word) {
  return word === term || (term.length >= PREFIX_MIN && word.startsWith(term));
}
