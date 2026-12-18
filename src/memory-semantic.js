// Neural retrieval supplements word search. Use only the candidates the
// caller already selected by status and scope. Cache vectors by the same
// per-file features as word search, never by a reusable name alone.
import { embed, similarity } from "./memory-embedding.js";
import { matchesOnlyScope } from "./memory-recall.js";
import { oneLine } from "./plain-text.js";
import { tokenize } from "./search-terms.js";

const vectors = new WeakMap();
const MAX_RESULTS = 3;
const PASSAGE = 240;

export function queryWords(text) {
  // Leave identifiers, dates and exact numbers to the word matcher. An
  // embedding is particularly bad at telling two similar IDs apart.
  if (typeof text !== "string" || !text || text.length > 512 || /\p{N}/u.test(text)) return null;
  const words = text.match(/\p{L}+/gu)?.filter(word => tokenize(word).length) ?? [];
  if (!words.length || !words.some(word => /[a-z]/i.test(word))) return null;
  return words;
}

// Keep short sentences together. A paragraph break can mark a change of
// subject, so a short final paragraph gets its own representation.
function passages(memory) {
  const chunks = [];
  let offset = 0;
  const paragraphs = (memory.content ?? "").slice(0, 8000).split(/\n+/).map(line => oneLine(line)).filter(Boolean);
  // A list of hundreds of one-word lines must not produce hundreds of
  // vectors or crowd the last item out of the index.
  for (let i = 0; i < paragraphs.length; i++) {
    let text = paragraphs[i];
    while (text.length < PASSAGE / 2 && i + 2 < paragraphs.length && text.length + paragraphs[i + 1].length < PASSAGE) {
      text += " " + paragraphs[++i];
    }
    while (text) {
      let end = Math.min(text.length, PASSAGE);
      if (end < text.length) {
        const sentence = text.lastIndexOf(". ", end - 1);
        const space = text.lastIndexOf(" ", end);
        if (sentence > PASSAGE / 2) end = sentence + 1;
        else if (space > PASSAGE / 2) end = space;
      }
      chunks.push({ start: offset, end: offset + end, text: text.slice(0, end) });
      const rest = text.slice(end).trimStart();
      offset += text.length - rest.length;
      text = rest;
    }
    offset++;
  }
  return chunks;
}

export function encodeMemory(memory, features) {
  let cached = vectors.get(features);
  if (cached) return cached;
  cached = [];
  for (const { start, end, text } of passages(memory)) {
    const body = embed(text);
    if (body) cached.push({ start, end, vector: body });
    if (!start && memory.description) {
      const summary = embed(memory.description.slice(0, 200) + " " + text);
      if (summary) cached.push({ start, end, vector: summary });
    }
  }
  vectors.set(features, cached);
  return cached;
}

function bestPassage(vector, passages) {
  let score = 0, best;
  for (const passage of passages) {
    const cosine = similarity(vector, passage.vector);
    if (cosine > score) { score = cosine; best = passage; }
  }
  return { score, best };
}

export function semanticCandidates(query, documents, terms, ranked = []) {
  if (!documents.length || !terms.length || ranked[0]?.coverage === terms.length) return [];
  const words = queryWords(query);
  const vector = words && embed(words.join(" "));
  if (!vector) return [];
  const direct = new Map(ranked.map(hit => [hit.memory, hit]));
  const remaining = new Map();
  const candidates = [];
  for (const { item: { memory, features } } of documents) {
    const hit = direct.get(memory);
    const scopeOnly = hit && matchesOnlyScope(hit);
    if (hit?.partner || (hit?.coverage >= 2 && !scopeOnly)) continue;
    let rest;
    if (hit) {
      const key = hit.matches.join(" ");
      if (!remaining.has(key)) {
        const topic = words.filter(word => !hit.matches.includes(tokenize(word)[0]));
        remaining.set(key, embed(topic.join(" ")));
      }
      rest = remaining.get(key);
      if (!rest) continue;
    }
    // For "North Star garbage collection", check the topic without
    // "North Star" if that is just the matching project name.
    const single = terms.length - (scopeOnly ? hit.matched : 0) === 1;
    const { score, best } = bestPassage(scopeOnly ? rest : vector, encodeMemory(memory, features));
    if (score < (single ? 0.54 : 0.39)) continue;
    // A shared word can dominate the cosine. For "car insurance",
    // a mechanic's note must also be related to "insurance" alone.
    if (rest && !scopeOnly && similarity(rest, best.vector) < 0.32) continue;
    const focus = { start: best.start, end: best.end };
    candidates.push({ memory, matched: 0, matches: [], coverage: 0, score, ...hit, semantic: score, focus, single });
  }
  return candidates.sort((a, b) => b.semantic - a.semantic || a.memory.name.localeCompare(b.memory.name));
}

export function semanticMatches(query, documents, ranked, terms) {
  const candidates = semanticCandidates(query, documents, terms, ranked);
  if (!candidates.length) return ranked;
  const best = candidates[0];
  // Only volunteer one high-confidence paraphrase. Ambiguous alternatives
  // remain available through explicit search.
  best.recall = best.semantic >= (best.single ? 0.60 : 0.48) &&
    best.semantic - (candidates[1]?.semantic ?? 0) >= 0.035;
  const result = ranked.filter(hit => !best.recall || hit.memory !== best.memory);
  if (best.recall) {
    const strong = result.findLastIndex(hit => hit.coverage >= 2 && !matchesOnlyScope(hit));
    result.splice(strong + 1, 0, best);
  }
  return result.concat(candidates.slice(0, MAX_RESULTS).filter(hit => !hit.matched && !hit.recall));
}
