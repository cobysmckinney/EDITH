// Keyword terms shared by Orion’s local searches (saved sessions, memories):
// whole words, lower case, common words dropped, a plural "s" removed.
const STOP_WORDS = new Set(("the and for are but not you your with this that from have has had was were will would can could " +
  "should what when where which who how all any into out our its it's they them then than there their about just also " +
  "please edith wingman orion host result to of in on at is it be as an or by do if me my we us so up am i'm").split(" "));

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

// For a short query a few direct comparisons cost less than hashing each
// word and slicing its possible prefixes. Stop as soon as the field is full.
function directHits(groups, { head, body }, entry) {
  for (const [term, group] of groups) {
    let inHead = 0, inBody = 0;
    for (const word of head) if (termMatches(term, word)) { inHead = 3; break; }
    for (const word of body) if (termMatches(term, word) && ++inBody === 3) break;
    if (inHead || inBody) group.push({ entry, head: inHead, body: inBody });
  }
}

function indexedHits(hits, { head, body }, entry, lengths) {
  function count(term, inHead) {
    const group = hits.get(term);
    if (!group) return;
    let hit = group.at(-1);
    if (hit?.entry !== entry) {
      hit = { entry, head: 0, body: 0 };
      group.push(hit);
    }
    if (inHead) hit.head = 3;
    else if (hit.body < 3) hit.body++;
  }
  function visit(words, inHead) {
    for (const word of words) {
      count(word, inHead);
      for (const length of lengths) {
        if (length >= word.length) break;
        count(word.slice(0, length), inHead);
      }
    }
  }
  visit(head, true);
  visit(body, false);
}

// Ranks documents { item, head: Set|array of terms, body: array of terms }
// against a query: each query term found in the head counts 3, in the body up
// to 3 (one per occurrence), weighted by how rare the term is among the
// documents. Returns [{ item, score, matched }] (matched: distinct query terms
// found), best first and in input order on ties.
export function rankDocuments(query, documents) {
  return rankTerms([...new Set(tokenize(query))], documents, false);
}

// Recall needs the matching words as well as their count.
export function rankTerms(terms, documents, includeMatches = true) {
  if (!terms.length || !documents.length) return [];
  const hits = new Map(terms.map((term) => [term, []]));
  // For a long paste, scan each document once instead of once per term.
  // A word can match both itself and prefixes of different lengths.
  const lengths = terms.length <= 16 ? null :
    [...new Set(terms.map(term => term.length).filter(n => n >= PREFIX_MIN))].sort((a, b) => a - b);
  const scored = documents.map(document => {
    const entry = { item: document.item, score: 0, matched: 0 };
    if (includeMatches) entry.matches = [];
    if (lengths) indexedHits(hits, document, entry, lengths);
    else directHits(hits, document, entry);
    return entry;
  });
  // Add in query order so floating point ties still sort in input order.
  for (const [term, group] of hits) {
    const idf = Math.log(1 + (documents.length + 1) / (group.length + 0.5));
    for (const { entry, head, body } of group) {
      entry.score += idf * (head + body);
      entry.matched++;
      if (includeMatches) entry.matches.push(term);
    }
  }
  return scored.filter(entry => entry.matched).sort((a, b) => b.score - a.score);
}
