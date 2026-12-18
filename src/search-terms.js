// Keyword terms shared by Wingman's local searches (saved sessions, memories):
// whole words, lower case, common words dropped, a plural "s" removed.
const STOP_WORDS = new Set(("the and for are but not you your with this that from have has had was were will would can could " +
  "should what when where which who how all any into out our its it's they them then than there their about just also " +
  "please edith wingman host result to of in on at is it be as an or by do if me my we us so up am i'm").split(" "));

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

// Ranks documents { item, head: Set|array of terms, body: array of terms }
// against a query: each query term found in the head counts 3, in the body up
// to 3 (one per occurrence), weighted by how rare the term is among the
// documents. Returns [{ item, score, matched }] (matched: distinct query terms
// found), best first and in input order on ties.
export function rankDocuments(query, documents) {
  return rankTerms([...new Set(tokenize(query))], documents);
}

// Memory recall also needs to know which distinct terms each record covers.
export function rankTerms(terms, documents) {
  if (!terms.length) return [];
  const hits = (term, { head, body }) => {
    let inHead = false;
    for (const word of head) if (termMatches(term, word)) { inHead = true; break; }
    let inBody = 0;
    for (const word of body) if (termMatches(term, word) && ++inBody >= 3) break;
    return { inHead, inBody };
  };
  const scored = documents.map((document) => ({ document, found: terms.map((term) => hits(term, document)) }));
  const frequency = terms.map((_, index) => scored.filter(({ found }) => found[index].inHead || found[index].inBody).length);
  const idf = frequency.map((count) => Math.log(1 + (documents.length + 1) / (count + 0.5)));
  return scored.map(({ document, found }) => {
    let score = 0;
    const matches = [];
    found.forEach(({ inHead, inBody }, index) => {
      if (!inHead && !inBody) return;
      matches.push(terms[index]);
      score += idf[index] * ((inHead ? 3 : 0) + inBody);
    });
    return { item: document.item, score, matched: matches.length, matches };
  }).filter((entry) => entry.score > 0).sort((a, b) => b.score - a.score);
}
