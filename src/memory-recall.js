// A query-local graph over the candidate records. Nothing to sync or delete
// alongside the Markdown files. Only the per-file features are cached.
import { rankTerms, termMatches, tokenize } from "./search-terms.js";
import { oneLine } from "./plain-text.js";

const MAX_TERMS = 32;
const MAX_ENTITY_RECORDS = 4;

// Keep an ISO day/month together. Otherwise "2026-03-01" can recall an
// unrelated room 03 and ticket 01. A month is also a prefix of its days.
// Keep equipment and ticket IDs atomic too. The final underscore stops
// ordinary prefix matching from conflating PRN01 with PRN010.
export function recallTerms(text) {
  return tokenize(String(text ?? "")
    .replace(/\b(\d{4})-(\d\d)(?:-(\d\d))?\b/g, "_ymd_$1$2$3")
    .replace(/\b[a-zA-Z]{2,16}-?\d{2,12}\b/g, id => id.replace("-", "_") + "_"));
}

export function recallQuery(text) {
  const words = [...new Set(recallTerms(text))];
  const order = words.find(word => ["latest", "newest", "oldest", "earliest"].includes(word));
  const terms = order && words.length > 1 ? words.filter(word => word !== order) : words;
  // A long pasted document must not multiply every word by every saved word.
  return { terms: terms.length <= MAX_TERMS ? terms : [...terms.slice(0, MAX_TERMS / 2), ...terms.slice(-MAX_TERMS / 2)],
    direction: !order ? 0 : order === "oldest" || order === "earliest" ? 1 : -1 };
}

// Conservative links: an identifier like PRN01 or AC-492, or a full
// capitalized name like Maya Chen. No links on single words or numbers.
function entities(text) {
  const keys = new Set();
  // Look ahead so "Contact Maya Chen" also indexes "Maya Chen".
  for (const [, key] of text.matchAll(/(?<![\p{L}\p{N}_])(?=([a-zA-Z]{2,16}-?\d{2,12}|\p{Lu}\p{Ll}{1,30} \p{Lu}\p{Ll}{1,30})(?![\p{L}\p{N}_]))/gu)) {
    keys.add(key.toLowerCase());
    if (keys.size >= 32) break;
  }
  return keys;
}

export function memoryFeatures({ name, description, content }) {
  const title = name + "\n" + description;
  return { head: new Set(recallTerms(title)), body: [...new Set(recallTerms(content))],
    entities: entities(title + "\n" + content) };
}

export function matchesOnlyScope({ memory, matches }) {
  if (!matches.length || !(memory.project || memory.application)) return false;
  const scope = recallTerms([memory.project, memory.application].join(" "));
  return matches.every(term => scope.includes(term));
}

export function memoryDate(memory) {
  const date = memory.observed_at || memory.updated;
  // The updated field in a hand-written note can be arbitrary text.
  return /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d\.\d{3}Z)?$/.test(date) && Number.isFinite(Date.parse(date)) ? date : "";
}

function timeOrder(a, b, direction) {
  if (!a || !b) return Number(Boolean(b)) - Number(Boolean(a));
  return direction * a.localeCompare(b);
}

// A bridge needs independent evidence at BOTH ends: "Harbor" -> PRN01
// and PRN01 -> "toner". Never walk a second hop, use an entity as a hub,
// combine scopes, or let a partial match outrank an equally good direct hit.
function connect(entries, documents) {
  const matched = new Map(entries.map(entry => [entry.memory, entry]));
  const groups = new Map();
  // Count even the non-matching records when deciding whether a name
  // is distinctive enough to use. Only matching records can be linked.
  for (const { item: { memory, entities } } of documents) {
    for (const key of entities) {
      const group = [memory.project, memory.application, key].join(":");
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(memory);
    }
  }
  for (const group of groups.values()) {
    if (group.length < 2 || group.length > MAX_ENTITY_RECORDS) continue;
    const hits = group.map(memory => matched.get(memory)).filter(Boolean);
    for (const a of hits) for (const b of hits) {
      if (a === b) continue;
      const coverage = new Set([...a.matches, ...b.matches]).size;
      if (coverage <= Math.max(a.matched, b.matched)) continue;
      if (coverage > a.coverage || (coverage === a.coverage && b.score > a.partner.score)) {
        a.coverage = coverage;
        a.partner = { name: b.memory.name, score: b.score };
      }
    }
  }
}

export function rankRecall({ terms, direction }, documents) {
  const entries = rankTerms(terms, documents).map(({ item, score, matched, matches }) => ({
    memory: item.memory, date: memoryDate(item.memory), score, matched, matches, coverage: matched,
  }));
  if (terms.length > 1 && entries.length > 1) connect(entries, documents);
  entries.sort((a, b) => b.coverage - a.coverage || b.matched - a.matched ||
    (direction && timeOrder(a.date, b.date, direction)) ||
    b.score - a.score ||
    Number(b.memory.provenance === "user-explicit") - Number(a.memory.provenance === "user-explicit") ||
    timeOrder(a.date, b.date, -1) || a.memory.name.localeCompare(b.memory.name));
  return entries.map(({ memory, score, matched, matches, coverage, partner }) =>
    ({ memory, score, matched, matches, coverage, partner: partner?.name }));
}

// Slide overlapping windows across long records. Count distinct query words,
// so repetition in the introduction cannot bury the answer near the end.
export function memoryPassage(content, terms, limit, focus) {
  const text = oneLine(content);
  if (limit < 4) return text.slice(0, Math.max(0, limit)).toWellFormed();
  if (text.length <= limit) return text;
  const width = limit - 2;
  const margin = Math.floor(width / 5);
  const count = words => terms.filter(term => words.some(word => termMatches(term, word))).length;
  let best = focus ? Math.max(0, Math.min(text.length - width, Math.floor((focus.start + focus.end - width) / 2))) : 0;
  let most = -1;
  for (let offset = 0; !focus; offset += Math.floor(width / 2)) {
    const start = Math.min(offset, text.length - width);
    const end = start + width;
    const hits = count(recallTerms(text.slice(start, end)));
    // Prefer the same hits away from a cut so the value immediately
    // following a keyword (or its negation just before it) survives.
    const inside = count(recallTerms(text.slice(start ? start + margin : 0, end < text.length ? end - margin : end)));
    const score = hits * (terms.length + 1) + inside;
    if (score > most) { best = start; most = score; }
    if (inside === terms.length || end === text.length) break;
  }
  const end = best + width;
  return (best ? "…" : "") + text.slice(best, end).toWellFormed() + (end < text.length ? "…" : "");
}
