// Keyword recall over saved conversations: a small inverted index in
// ~/.edith/index/sessions.json (term counts per session file), refreshed
// incrementally by file size and modification time, and ranked with BM25.
// Snippets are read from the session file at query time and redacted.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_DIR, SESSION_DIR } from "../constants.js";
import { loadSession } from "../sessions.js";
import { HOST_RESULT_PREFIX, isInternalUserMessage } from "../context.js";
import { atomicWrite } from "./skill-store.js";
import { redactText } from "./redact.js";
import { tokenize, termMatches } from "../search-terms.js";

export const INDEX_DIR = join(CONFIG_DIR, "index");
const INDEX_PATH = join(INDEX_DIR, "sessions.json");
// 2: documents record unresolved task actions.
const INDEX_VERSION = 2;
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

// The searchable text of each message: what the user and EDITH wrote, plus
// tool results (bounded and redacted). Images and internal notes are skipped.
export function messageTexts(messages = []) {
  const out = [];
  for (const message of messages) {
    const text = textOf(message?.content);
    if (!text.trim()) continue;
    if (message.role === "user") {
      if (text.trimStart().startsWith(HOST_RESULT_PREFIX)) out.push({ role: "tool", text: toolText(text) });
      else if (!isInternalUserMessage(text)) out.push({ role: "user", text: redactText(text) });
    } else if (message.role === "assistant") out.push({ role: "assistant", text: redactText(text) });
    else if (message.role === "tool") out.push({ role: "tool", text: toolText(text) });
  }
  return out;
}

function readIndex() {
  try {
    const data = JSON.parse(readFileSync(INDEX_PATH, "utf8"));
    if (data?.version === INDEX_VERSION && data.docs && typeof data.docs === "object") return data;
  } catch {}
  return { version: INDEX_VERSION, docs: {} };
}

// Actions of the session's saved task that never reached a verified state
// (and were not excluded): work that may still be unfinished.
export function unresolvedActions(taskEvidence) {
  if (!taskEvidence || !Array.isArray(taskEvidence.actions)) return 0;
  const excluded = new Set(Array.isArray(taskEvidence.excludedActionIds) ? taskEvidence.excludedActionIds : []);
  return taskEvidence.actions.filter((action) => action?.state !== "verified" && !excluded.has(action?.id)).length;
}

function indexDocument(id, stats) {
  const session = loadSession(id);
  const counts = new Map();
  let length = 0;
  for (const { text } of messageTexts(session.messages)) {
    for (const term of tokenize(text)) { counts.set(term, (counts.get(term) ?? 0) + 1); length++; }
  }
  for (const term of tokenize(session.title)) { counts.set(term, (counts.get(term) ?? 0) + 2); length += 2; }
  const tf = Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]).slice(0, MAX_TERMS_PER_DOC));
  return { mtimeMs: stats.mtimeMs, size: stats.size, title: session.title, savedAt: session.savedAt,
    conversationId: session.conversationId || id, scheduled: Boolean(session.scheduled), recovery: session.recovery === true,
    unresolved: unresolvedActions(session.taskEvidence), length, tf };
}

// Brings the index in line with the session folder: new and changed files
// (by size and modification time) are (re)indexed, newest first and at most
// maxReindex per call; removed ones are dropped. Returns { index, changed,
// pending }, pending being the changed sessions left for a later refresh.
export function refreshSessionIndex({ maxReindex = MAX_REINDEX_PER_REFRESH } = {}) {
  const index = readIndex();
  let names = [];
  try { names = readdirSync(SESSION_DIR).filter((name) => name.endsWith(".json")).sort().slice(-MAX_DOCS); } catch {}
  const present = new Set();
  let changed = 0, reindexed = 0, pending = 0;
  for (const name of names.reverse()) {
    const id = name.slice(0, -5);
    present.add(id);
    let stats;
    try { stats = statSync(join(SESSION_DIR, name)); } catch { continue; }
    const doc = index.docs[id];
    if (doc && doc.mtimeMs === stats.mtimeMs && doc.size === stats.size) continue;
    if (reindexed >= maxReindex) { pending++; continue; }
    reindexed++;
    try { index.docs[id] = indexDocument(id, stats); }
    catch { index.docs[id] = { mtimeMs: stats.mtimeMs, size: stats.size, invalid: true, length: 0, tf: {} }; }
    changed++;
  }
  for (const id of Object.keys(index.docs)) if (!present.has(id)) { delete index.docs[id]; changed++; }
  if (changed) atomicWrite(INDEX_PATH, JSON.stringify(index));
  return { index, changed, pending };
}

// BM25 over the indexed sessions.
export function rankSessions(index, query, { k1 = 1.2, b = 0.75 } = {}) {
  const terms = [...new Set(tokenize(query))];
  const docs = Object.entries(index.docs).filter(([, doc]) => !doc.invalid);
  if (!terms.length || !docs.length) return [];
  const average = docs.reduce((sum, [, doc]) => sum + doc.length, 0) / docs.length || 1;
  // Own entries only: "constructor" is a word in a query, not Object's.
  const count = (doc, term) => (Object.hasOwn(doc.tf, term) ? doc.tf[term] : 0);
  const idf = new Map(terms.map((term) => {
    const frequency = docs.filter(([, doc]) => count(doc, term)).length;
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

function snippets(id, query, limit = 3) {
  const terms = tokenize(query);
  let texts;
  try { texts = messageTexts(loadSession(id).messages); } catch { return []; }
  const found = [];
  // What the user and EDITH said first; tool output only if nothing else matches.
  for (const roles of [["user", "assistant"], ["tool"]]) {
    for (const { role, text } of texts) {
      if (found.length >= limit || !roles.includes(role)) continue;
      const lower = text.toLowerCase();
      const at = terms.map((term) => lower.indexOf(term)).filter((position) => position >= 0).sort((x, y) => x - y)[0];
      if (at === undefined) continue;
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
  const { index, pending } = refreshSessionIndex();
  const seen = new Set();
  const results = [];
  for (const { id, doc, score } of rankSessions(index, query)) {
    if (seen.has(doc.conversationId)) continue;
    seen.add(doc.conversationId);
    results.push({ session_id: id, title: doc.title, date: doc.savedAt, score: Number(score.toFixed(3)),
      ...(doc.scheduled ? { scheduled: true } : {}), ...(doc.unresolved ? { unresolved: doc.unresolved } : {}), snippets: snippets(id, query) });
    if (results.length >= count) break;
  }
  return { query, results, indexed: Object.keys(index.docs).length,
    ...(results.some((result) => result.unresolved) ? { note: "unresolved: task actions in that session never verified; the task may be unfinished (session_read to check)." } : {}),
    ...(pending ? { pending, pending_note: `${pending} older sessions are not indexed yet; search again to include them.` } : {}) };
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
  try { session = loadSession(sessionId); } catch { throw new Error(`No readable saved session ${JSON.stringify(sessionId.slice(0, 160))}.`); }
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
