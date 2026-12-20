// Keyword recall over saved conversations: a small inverted index in
// ~/.edith/index/sessions.json (term counts per session file), refreshed
// incrementally by file size and modification time, and ranked with BM25.
// Snippets are read from the session file at query time and redacted.
import { loadSession, recallCandidates } from "../sessions.js";
import { HOST_RESULT_PREFIX, isInternalUserMessage, startsWithMarker } from "../context.js";
import { readIndex, writeIndex } from "./session-index-store.js";
import { recallFilter } from "./recall.js";
import { redactText } from "./redact.js";
import { tokenize, termMatches } from "../search-terms.js";

const MAX_TERMS_PER_DOC = 4_000;
const MAX_TOOL_TEXT = 1_500;
const MAX_DOCS = 2_000;
// Sessions (re)indexed per refresh, newest first, so a first search over a
// large history does not read every session at once; the rest follow on
// later searches.
export const MAX_REINDEX_PER_REFRESH = 200;
export { tokenize };

const textOf = (content) => typeof content === "string" ? content
  : Array.isArray(content) ? content.filter((part) => part?.type === "text").map((part) => String(part.text ?? "")).join("\n") : "";

// Redacted before it is cut: a cut that falls inside a token leaves a piece
// too short for the redaction rules to recognise.
const toolText = (text) => redactText(text).slice(0, MAX_TOOL_TEXT);

// The text of each searchable message as it was saved, not yet redacted:
// what the user and Orion wrote, plus tool results. Images and internal
// notes are skipped.
function rawMessageTexts(messages = []) {
  const out = [];
  for (const message of messages) {
    const text = textOf(message?.content);
    if (!text.trim()) continue;
    if (message.role === "user") {
      if (startsWithMarker(text.trimStart(), HOST_RESULT_PREFIX)) out.push({ role: "tool", text });
      else if (!isInternalUserMessage(text)) out.push({ role: "user", text });
    } else if (message.role === "assistant" || message.role === "tool") out.push({ role: message.role, text });
  }
  return out;
}

// Tool results are bounded as well as redacted.
const redactedText = ({ role, text }) => role === "tool" ? toolText(text) : redactText(text);

// The searchable text of each message, redacted (tool results bounded).
export function messageTexts(messages = []) {
  return rawMessageTexts(messages).map((entry) => ({ role: entry.role, text: redactedText(entry) }));
}

// Actions of the session's saved task that never reached a verified state
// (and were not excluded): work that may still be unfinished.
export function unresolvedActions(taskEvidence) {
  if (!taskEvidence || !Array.isArray(taskEvidence.actions)) return 0;
  const excluded = new Set(Array.isArray(taskEvidence.excludedActionIds) ? taskEvidence.excludedActionIds : []);
  const subrecords = Array.isArray(taskEvidence.subrecords) ? taskEvidence.subrecords : [];
  return taskEvidence.actions.filter((action) => action?.state !== "verified" && !excluded.has(action?.id)).length +
    subrecords.reduce((sum, record) => sum + unresolvedActions(record), 0);
}

const readForRecall = id => loadSession(id, { redactTitle: redactText });

function indexDocument(id, key) {
  const session = readForRecall(id);
  const counts = new Map();
  let length = 0;
  for (const { text } of messageTexts(session.messages)) {
    for (const term of tokenize(text)) { counts.set(term, (counts.get(term) ?? 0) + 1); length++; }
  }
  for (const term of tokenize(session.title)) { counts.set(term, (counts.get(term) ?? 0) + 2); length += 2; }
  const tf = Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]).slice(0, MAX_TERMS_PER_DOC));
  return { key, title: session.title, savedAt: session.savedAt,
    conversationId: session.conversationId || id, botChat: session.botChat, scheduled: session.scheduled,
    scheduledBot: session.scheduledBot, recovery: session.recovery === true,
    unresolved: unresolvedActions(session.taskEvidence), length, tf };
}

// The listing is in save order. Give each visible conversation a place
// before any second checkpoint, regardless of the file's name or prefix.
// Spare places can keep other bots' unchanged entries warm between searches.
function selectSessions(sessions, docs, allowed, maxDocs) {
  const newest = [], earlier = [], spare = [];
  const seen = new Set();
  for (const session of sessions) {
    if (!allowed(session)) {
      if (docs[session.id]?.key === session.key) spare.push(session.id);
      continue;
    }
    const conversation = session.conversationId || session.id;
    (seen.has(conversation) ? earlier : newest).push(session);
    seen.add(conversation);
  }
  const selected = [...newest, ...earlier].slice(0, maxDocs);
  const retained = new Set(spare.slice(0, maxDocs - selected.length));
  return { selected, retained, omitted: newest.length + earlier.length - selected.length };
}

// Pending counts only changed records this bot can read. A cold listing
// may have records of unknown ownership: never report their count.
export function refreshSessionIndex({ maxReindex = MAX_REINDEX_PER_REFRESH, maxDocs = MAX_DOCS, allowed = () => true } = {}) {
  const index = readIndex();
  const { sessions, incomplete } = recallCandidates(maxReindex);
  const { selected, retained, omitted } = selectSessions(sessions, index.docs, allowed, maxDocs);
  let changed = 0, reindexed = 0, pending = 0;
  for (const { id, key } of selected) {
    retained.add(id);
    const doc = index.docs[id];
    if (doc && doc.key === key) continue;
    if (reindexed >= maxReindex) {
      // Do not rank a pending entry under its old title or bot.
      if (doc) { delete index.docs[id]; changed++; }
      pending++;
      continue;
    }
    reindexed++;
    try { index.docs[id] = indexDocument(id, key); }
    catch { index.docs[id] = { key, invalid: true, length: 0, tf: {} }; }
    changed++;
  }
  for (const id of Object.keys(index.docs)) if (!retained.has(id)) { delete index.docs[id]; changed++; }
  if (changed) writeIndex(index);
  return { index, changed, pending, omitted, incomplete };
}

// BM25 over the indexed sessions.
export function rankSessions(index, query, options) {
  return rankEntries(Object.entries(index.docs).filter(([, doc]) => !doc.invalid), [...new Set(tokenize(query))], options);
}

function rankEntries(docs, terms, { k1 = 1.2, b = 0.75 } = {}) {
  if (!terms.length || !docs.length) return [];
  const average = docs.reduce((sum, [, doc]) => sum + doc.length, 0) / docs.length || 1;
  // Own entries only: "constructor" is a word in a query, not Object's.
  const count = (doc, term) => (Object.hasOwn(doc.tf, term) ? doc.tf[term] : 0);
  const idf = new Map(terms.map((term) => {
    let frequency = 0;
    for (const [, doc] of docs) if (count(doc, term)) frequency++;
    return [term, Math.log(1 + (docs.length - frequency + 0.5) / (frequency + 0.5))];
  }));
  const scored = [];
  for (const [id, doc] of docs) {
    let score = 0;
    for (const term of terms) {
      const tf = count(doc, term);
      if (!tf) continue;
      score += idf.get(term) * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * doc.length / average));
    }
    if (score > 0) scored.push({ id, doc, score });
  }
  return scored.sort((x, y) => y.score - x.score || String(y.doc.savedAt).localeCompare(String(x.doc.savedAt)));
}

// Look up whole indexed words, including plurals and compatibility forms.
// Take the offset before normalization, which can change a word's length.
function snippetOffset(text, terms) {
  for (const match of text.matchAll(/[\p{L}\p{M}\p{N}_]+/gu)) {
    if (tokenize(match[0]).some((term) => terms.has(term))) return match.index;
  }
  return -1;
}

// Only a message that holds a term is redacted, and its snippet is cut from
// the redacted text (#526): a long session is not redacted whole for one line.
function snippets(id, terms, allowed) {
  let texts;
  try {
    const session = loadSession(id);
    if (!allowed(session)) return null;
    texts = rawMessageTexts(session.messages);
  } catch { return null; }
  const found = [];
  const wanted = new Set(terms);
  const mentions = (text) => { const lower = text.normalize("NFKC").toLowerCase(); return terms.some((term) => lower.includes(term)); };
  // What the user and Orion said first; tool output only if nothing else matches.
  for (const roles of [["user", "assistant"], ["tool"]]) {
    for (const entry of texts) {
      if (found.length === 3) return found;
      if (!roles.includes(entry.role) || !mentions(entry.text)) continue;
      const { role } = entry;
      const text = redactedText(entry);
      const at = snippetOffset(text, wanted);
      if (at < 0) continue;
      const start = Math.max(0, at - 100);
      found.push({ role, text: `${start ? "…" : ""}${text.slice(start, at + 200).replace(/\s+/g, " ").trim()}${at + 200 < text.length ? "…" : ""}` });
    }
  }
  return found;
}

// session_search: the best match per conversation (saved sessions and
// recovery checkpoints of one conversation share a conversation id).
export function searchSessions(query, limit = 5) {
  if (typeof query !== "string" || !query.trim() || query.length > 500) throw new Error("query must be 1-500 characters.");
  const count = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 10) : 5;
  const allowed = recallFilter();
  const { index, pending, omitted, incomplete } = refreshSessionIndex({ allowed });
  // Filter before scoring, deduplication and limits, so other bots' matches
  // cannot affect this bot's rankings or crowd its results out.
  const docs = Object.entries(index.docs).filter(([, doc]) => !doc.invalid && allowed(doc));
  const terms = [...new Set(tokenize(query))];
  const seen = new Set();
  const results = [];
  for (const { id, doc, score } of rankEntries(docs, terms)) {
    if (seen.has(doc.conversationId)) continue;
    const excerpts = snippets(id, terms, allowed);
    if (!excerpts) continue;
    seen.add(doc.conversationId);
    results.push({ session_id: id, title: doc.title, date: doc.savedAt, score: Number(score.toFixed(3)),
      ...(doc.scheduled ? { scheduled: true } : {}), ...(doc.unresolved ? { unresolved: doc.unresolved } : {}), snippets: excerpts });
    if (results.length >= count) break;
  }
  return { query, results, indexed: docs.length,
    ...(results.some((result) => result.unresolved) ? { note: "unresolved: task actions in that session never verified; the task may be unfinished (session_read to check)." } : {}),
    ...(pending ? { pending } : {}),
    ...(pending || incomplete ? { pending_note: "More saved sessions are being checked. Search again to include newly indexed sessions." } : {}),
    ...(omitted ? { omitted, omitted_note: "The search limit excludes some older records. The newest save of each conversation has priority." } : {}) };
}

// session_read: an excerpt of one saved session's messages, redacted and
// bounded. Tool results are shortened to a summary line. Starts at offset
// (a message index), else a little before the first message matching query,
// else at the beginning; next_offset continues where the excerpt stopped.
const READ_MAX_CHARS = 12_000;
const READ_MAX_MESSAGES = 30;
const READ_MESSAGE_CHARS = 2_000;
const READ_TOOL_CHARS = 300;
const READ_CONTEXT_BEFORE = 2;

const shorten = (text, limit) => {
  const value = text.replace(/\s+/g, " ").trim();
  return value.length > limit ? `${value.slice(0, limit)}… [${value.length} characters]` : value;
};

function firstMatch(texts, query) {
  const terms = [...new Set(tokenize(query))];
  if (!terms.length) return -1;
  return texts.findIndex(({ text }) => tokenize(text).some((word) => terms.some((term) => termMatches(term, word))));
}

export function readSessionExcerpt(sessionId, { query, offset } = {}) {
  if (typeof sessionId !== "string" || !sessionId) throw new Error("session_id is required (from session_search).");
  if (query !== undefined && (typeof query !== "string" || query.length > 500)) throw new Error("query must be at most 500 characters.");
  if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) throw new Error("offset must be a message index (0 or more).");
  let session;
  try {
    session = readForRecall(sessionId);
    if (!recallFilter()(session)) throw new Error("Unavailable session.");
  } catch { throw new Error(`No readable saved session ${JSON.stringify(sessionId.slice(0, 160))}.`); }
  const texts = messageTexts(session.messages);
  let start = offset ?? 0;
  let note;
  if (offset === undefined && query?.trim()) {
    const found = firstMatch(texts, query);
    if (found >= 0) start = Math.max(0, found - READ_CONTEXT_BEFORE);
    else note = "No message matches the query; showing the beginning.";
  }
  const messages = [];
  let used = 0;
  let index = start;
  for (; index < texts.length && messages.length < READ_MAX_MESSAGES; index++) {
    const { role, text } = texts[index];
    const shown = shorten(text, role === "tool" ? READ_TOOL_CHARS : READ_MESSAGE_CHARS);
    if (messages.length && used + shown.length > READ_MAX_CHARS) break;
    used += shown.length;
    messages.push({ index, role, text: shown });
  }
  return { session_id: sessionId, title: session.title ?? "", date: session.savedAt ?? "", total_messages: texts.length, offset: start,
    messages, ...(index < texts.length ? { next_offset: index } : {}), ...(note ? { note } : {}) };
}
