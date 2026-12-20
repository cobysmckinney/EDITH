// Persistent memory across sessions: one Markdown file per memory in
// ~/.edith/memory with a small front matter header. The index (names and
// one-line descriptions) goes into every request; full text is read on
// demand with memory_search.
import { readdirSync, lstatSync, mkdirSync, chmodSync } from "node:fs";
import { createHash } from "node:crypto";
import { setImmediate as yieldToHost } from "node:timers/promises";
import { join } from "node:path";
import { libraryStore } from "./learning/library-store.js";
import { SESSION_ID_PATTERN as CONVERSATION_PATTERN } from "./constants.js";
import { botCache, botKnowledge, knowledgeDirectory } from "./bot-knowledge.js";
import { rankTerms, tokenize } from "./search-terms.js";
import { memoryFeatures, memoryPassage, rankRecall, recallQuery, recallTerms } from "./memory-recall.js";
import { prepareEmbeddingModel } from "./memory-embedding.js";
import { encodeMemory, queryWords, semanticCandidates, semanticMatches } from "./memory-semantic.js";
import { oneLine, holdsControlCharacters } from "./plain-text.js";
import { toolDefinition, param } from "./features/tool-definition.js";
import { containsSecret, redactText, REDACTED } from "./learning/redact.js";

export const MEMORY_TYPES = ["user", "preference", "project", "reference", "fact"];
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_MEMORIES = 500;
const MAX_CONTENT_CHARS = 8_000;
const MAX_DESCRIPTION_CHARS = 200;
const MAX_INDEX_CHARS = 6_000;
const MAX_SEARCH_OUTPUT_CHARS = 40_000;
const MEMORY_PREVIEW_CHARS = 300;
const SECRET_PATTERN = /\bsk-[A-Za-z0-9_-]{20,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bgh[pousr]_[A-Za-z0-9]{30,}|\bxox[baprs]-[A-Za-z0-9-]{10,}/;
// The learning loop's check (src/learning/redact.js) also catches
// assignments such as "password = hunter2" and keeps prose such as "the
// password is in 1Password". The older token patterns stay as they were.
const holdsSecret = (text) => SECRET_PATTERN.test(text) || containsSecret(text);
const SCOPE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DATE_PATTERN = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
function scope(value) {
  if (value !== undefined && (typeof value !== 'string' || !SCOPE_PATTERN.test(value))) throw new Error('Invalid or private memory scope; use a short project/application slug.');
  return value;
}
function observedDate(value) {
  if (value !== undefined && (typeof value !== 'string' || !DATE_PATTERN.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString() !== value)) throw new Error('Invalid observed_at date.');
  return value;
}

function ensureMemoryDir() {
  const { memory } = botKnowledge();
  mkdirSync(knowledgeDirectory(memory), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(memory, 0o700);
}

export function parseMemory(text, fallbackName = "") {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  const fields = {};
  for (const line of (match?.[1] ?? "").split(/\r?\n/)) {
    const field = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (field) fields[field[1]] = field[2].trim();
  }
  return {
    name: fields.name || fallbackName,
    description: fields.description || "",
    type: MEMORY_TYPES.includes(fields.type) ? fields.type : "fact",
    updated: fields.updated || "",
    provenance: ['user-explicit', 'inferred', 'legacy'].includes(fields.provenance) ? fields.provenance : 'legacy',
    project: SCOPE_PATTERN.test(fields.project ?? '') ? fields.project : undefined,
    application: SCOPE_PATTERN.test(fields.application ?? '') ? fields.application : undefined,
    observed_at: DATE_PATTERN.test(fields.observed_at ?? '') ? fields.observed_at : undefined,
    status: ['active', 'replaced'].includes(fields.status) ? fields.status : 'active',
    replaces: NAME_PATTERN.test(fields.replaces ?? '') ? fields.replaces : undefined,
    replaced_by: NAME_PATTERN.test(fields.replaced_by ?? '') ? fields.replaced_by : undefined,
    learned_from: CONVERSATION_PATTERN.test(fields.learned_from ?? '') ? fields.learned_from : undefined,
    content: (match ? match[2] : text).trim(),
  };
}

// A memory's file as the store layer reads it: its text, unchanged. A file
// that is not a memory any more (control characters: garbage; a front matter
// block that starts but never ends: cut short) is damaged. Empty is damaged
// too (the layer's rule): no memory is ever written empty. A damaged file is
// set aside as <name>.md.unreadable-<time> and its last good copy,
// <name>.md.bak, put back; 6.4 lists only *.md, so neither shows up there.
// Text without a front matter block is a hand-written memory, not damage.
// The same check runs on the text being written (format), so a save never
// leaves a file the next read sets aside (#989).
function checkMemoryText(text) {
  if (holdsControlCharacters(text)) throw new Error("The memory file holds control characters.");
  if (/^---\r?\n/.test(text) && !/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.test(text)) throw new Error("The memory file's header is cut short.");
  return text;
}

const memoryPath = name => join(botKnowledge().memory, `${name}.md`);
const memoryStore = (name) => libraryStore({ name: "memory", path: memoryPath(name), parse: checkMemoryText, format: checkMemoryText, empty: () => null });

function formatMemory(memory) {
  const metadata = ['provenance', 'project', 'application', 'observed_at', 'status', 'replaces', 'replaced_by', 'learned_from']
    .filter(key => memory[key] !== undefined).map(key => `${key}: ${memory[key]}\n`).join('');
  return `---\nname: ${memory.name}\ndescription: ${memory.description}\ntype: ${memory.type}\nupdated: ${memory.updated}\n${metadata}---\n\n${memory.content}\n`;
}

// Parsed records keyed by each file's identity, size and change times,
// so the per-request memory index and repeated lookups do not re-read
// and re-parse every file. Saves and deletes invalidate it; external edits
// change the key.
const parsedCache = botCache(() => ({ key: null, records: [] }));

function invalidateMemoryCache() {
  const cache = parsedCache();
  cache.key = null;
  cache.generation = Symbol();
  cache.prepared = false;
  cache.records = [];
}

function memoryFiles() {
  let names;
  const directory = botKnowledge().memory;
  try { names = readdirSync(knowledgeDirectory(directory)).filter((name) => name.endsWith(".md")); } catch { return []; }
  const files = [];
  for (const file of names.sort()) {
    const name = file.slice(0, -3);
    if (!NAME_PATTERN.test(name)) continue;
    const path = join(directory, file);
    try {
      const stats = lstatSync(path);
      if (stats.isFile() && stats.nlink === 1) files.push({ name, path, stamp: `${name}:${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}` });
    } catch {}
  }
  return files;
}

function parsedMemories() {
  const files = memoryFiles();
  const key = files.map((file) => file.stamp).join("|");
  const cache = parsedCache();
  if (cache.key === key) return cache.records;
  const records = [];
  for (const { name, path } of files) {
    try {
      const text = memoryStore(name).read();
      if (text !== null) records.push({ ...parseMemory(text, name), name, path });
    } catch {}
  }
  cache.key = key;
  cache.records = records;
  cache.generation = Symbol();
  cache.prepared = false;
  return records;
}

// Whether `successor` is a stored record that retires `previous`.
const retires = (successor, previous) => Boolean(successor) && successor.replaces === previous.name && successor.name !== previous.name &&
  successor.project === previous.project && successor.application === previous.application;

export function listMemories() {
  // Copies, because the reverse-link derivation below and callers mutate them.
  const memories = parsedMemories().map((memory) => ({ ...memory }));
  // The successor is the single commit record for a replacement. Derive the
  // reverse link rather than writing the predecessor in a second transaction.
  // Every stored successor retires its predecessor whatever its own state: in
  // a chain A <- B <- C, B retires A although C has retired B.
  const byName = new Map(memories.map(memory => [memory.name, memory]));
  const successorOf = new Map();
  for (const successor of memories) {
    const previous = byName.get(successor.replaces);
    if (previous && retires(successor, previous) && !successorOf.has(previous.name)) successorOf.set(previous.name, successor.name);
  }
  for (const memory of memories) {
    // A link stored in the file (an edit of a retired record writes it) holds
    // while that successor does; once it is deleted the memory is current again.
    const successor = retires(byName.get(memory.replaced_by), memory) ? memory.replaced_by : successorOf.get(memory.name);
    if (successor) { memory.status = 'replaced'; memory.replaced_by = successor; }
    else if (memory.replaced_by) { memory.status = 'active'; memory.replaced_by = undefined; }
  }
  return memories;
}

export function readMemory(name) {
  return listMemories().find((memory) => memory.name === name) ?? null;
}

// A request uses one consistent read for its index, changes and excerpts.
// The opaque token lets a turn reuse its ranking without holding the files.
export function memoryView() {
  const memories = listMemories();
  return { memories, generation: parsedCache().generation };
}

// A hand edit may leave the timestamp alone. Compare the values in the
// file, excluding reverse links and status derived from other files.
export function memoryRevision(memory) {
  const { description, type, updated, content, provenance, project, application, observed_at, replaces, learned_from } = memory;
  return createHash("sha256").update(JSON.stringify([description, type, updated, content, provenance,
    project, application, observed_at, replaces, learned_from])).digest("hex");
}

const staleMemory = () => Object.assign(new Error("This memory changed elsewhere. Reopen Memory and review the latest copy before trying again."), { code: "ESTALE" });

function checkRevision(text, expected) {
  if (expected === undefined) return;
  const actual = text === null ? null : memoryRevision(parseMemory(text));
  if (expected !== actual) throw staleMemory();
}

// A new successor retires the original without changing its file. Check
// that derived link too, under the original's lock, before acting on it.
function checkSuccessor(memory) {
  const current = readMemory(memory.name);
  if (!current || current.status !== memory.status || current.replaced_by !== memory.replaced_by) throw staleMemory();
}

// origin.learnedFrom: the conversation the learning loop took this memory
// from. It is the host's record, not something a model can set through
// memory_save, and later edits keep it.
export function saveMemory(fields, options) {
  const { saved, lockName, change } = memoryToSave(fields, options);
  try { memoryStore(lockName).update(change); }
  catch (error) { throw error.code === "ESTALE" ? error : new Error(SAVE_FAILED); }
  finally { invalidateMemoryCache(); }
  return saved;
}

// saveMemory for the desktop's main process: waiting for the file's lock
// never holds up the window (#915).
export async function saveMemoryAsync(fields, options) {
  const { saved, lockName, change } = memoryToSave(fields, options);
  try { await updateMemoryAsync(lockName, change); }
  catch (error) { throw error.code === "ESTALE" ? error : new Error(SAVE_FAILED); }
  finally { invalidateMemoryCache(); }
  return saved;
}

const SAVE_FAILED = 'Memory storage failed; no replacement committed.';
const DELETE_FAILED = 'Memory storage failed; nothing was deleted.';

// The proposed memory and the check to run under the file lock.
function memoryToSave({ name, description, type = "fact", content, provenance, project, application, observed_at, replaces, ...unsupported }, { learnedFrom, expectedRevision } = {}) {
  if (Object.keys(unsupported).length) throw new Error('Unsupported memory fields; contradiction invalidation requires host-verified source and value evidence.');
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) throw new Error("name must be lowercase letters, digits and dashes (1-64), like home-address or prefers-short-replies.");
  if (!MEMORY_TYPES.includes(type)) throw new Error(`type must be one of ${MEMORY_TYPES.join(", ")}.`);
  if (typeof content !== "string" || !content.trim() || content.length > MAX_CONTENT_CHARS) throw new Error(`content must be 1-${MAX_CONTENT_CHARS} characters.`);
  if (typeof description !== "string" || !description.trim()) throw new Error("description must be a one-line summary.");
  if (holdsControlCharacters(content)) throw new Error("content holds control characters (such as terminal color codes); remove them and save again.");
  // Checked on the text as given, before the description is cut to one line.
  if (holdsSecret(content) || holdsSecret(description)) throw new Error("This looks like a credential. Orion does not store secrets in memory.");
  const memories = listMemories();
  const existing = memories.find((memory) => memory.name === name) ?? null;
  // A memory saved before this check may still hold a secret, which the
  // model only ever sees as <redacted>. Saving that copy back would erase it.
  if (existing && (holdsSecret(existing.content) || holdsSecret(existing.description)) && (content.includes(REDACTED) || description.includes(REDACTED)))
    throw new Error(`${name} holds text that looks like a credential, which Orion hides from the model. The user can edit or forget it on the Memory page.`);
  if (provenance !== undefined && !['user-explicit', 'inferred'].includes(provenance)) throw new Error('Invalid memory provenance; verified observation cannot be declared by a model.');
  scope(project); scope(application); observedDate(observed_at);
  if (learnedFrom !== undefined && (typeof learnedFrom !== 'string' || !CONVERSATION_PATTERN.test(learnedFrom))) throw new Error('Invalid conversation id.');
  if (existing?.observed_at && observed_at && observed_at < existing.observed_at)
    throw new Error('Older memory observation cannot overwrite a newer record.');
  if (existing?.provenance === 'user-explicit' && provenance !== 'user-explicit')
    throw new Error('Inferred memory cannot overwrite an explicit record.');
  const replaced = replaces === undefined ? null : memories.find((memory) => memory.name === replaces) ?? null;
  if (replaces && existing && existing.replaces !== replaces) throw new Error('Replacement needs a new name.');
  // Saving a successor again with the same `replaces` is an update: its
  // predecessor is already marked replaced, by this very memory.
  const alreadyReplacedByThis = existing?.replaces === replaces && replaced?.replaced_by === name;
  if (replaces !== undefined && (!NAME_PATTERN.test(replaces) || replaces === name || !replaced || (replaced.status !== 'active' && !alreadyReplacedByThis) ||
      (project ?? existing?.project) !== replaced.project || (application ?? existing?.application) !== replaced.application))
    throw new Error('Replacement must name an active memory in the same scope.');
  if (replaced?.provenance === 'user-explicit' && provenance !== 'user-explicit')
    throw new Error('Inferred memory cannot replace an explicit record.');

  if (!existing && memories.length >= MAX_MEMORIES) throw new Error(`Memory is full (${MAX_MEMORIES}). Delete outdated memories first.`);
  const memory = { name, description: oneLine(description, MAX_DESCRIPTION_CHARS), type, updated: new Date().toISOString(), content: content.trim(),
    provenance: provenance ?? existing?.provenance ?? 'inferred', project: project ?? existing?.project, application: application ?? existing?.application,
    observed_at: observed_at ?? existing?.observed_at, status: existing?.status ?? 'active', replaces: replaces ?? existing?.replaces,
    replaced_by: existing?.replaced_by, learned_from: learnedFrom ?? existing?.learned_from };
  // Provenance and date checks apply to the record we just read. Another
  // writer can change it (or claim a free name) before we get the lock.
  const revision = expectedRevision === undefined ? (existing ? memoryRevision(existing) : null) : expectedRevision;
  const change = text => {
    checkRevision(text, revision);
    ensureMemoryDir();
    return formatMemory(memory);
  };
  const saved = { ...memory, path: memoryPath(name), created: !existing };
  if (!replaced || alreadyReplacedByThis) return { saved, lockName: name, change };
  // Two proposals can use different new names for the same original.
  // Serialize them on that original and commit only the successor file.
  const replacedRevision = memoryRevision(replaced);
  return { saved, lockName: replaced.name, change(text) {
    checkRevision(text, replacedRevision);
    checkSuccessor(replaced);
    memoryStore(name).update(change, { waitMs: 0 });
  } };
}

// Deleting B from a chain A <- B <- C must not bring A back as current: C
// takes over B's link first, in one write, so a crash in between leaves A
// retired. Deleting the current end of a chain does make the memory it
// replaced current again; the result names it (`reactivated`) so the caller
// can say so, or delete that one too.
export function deleteMemory(name, expectedRevision) {
  const deletion = memoryDeletion(name, expectedRevision);
  memoryStore(name).update(deletion.change);
  return deletion.result();
}

// deleteMemory for the desktop's main process (#915).
export async function deleteMemoryAsync(name, expectedRevision) {
  const deletion = memoryDeletion(name, expectedRevision);
  await updateMemoryAsync(name, deletion.change);
  return deletion.result();
}

async function updateMemoryAsync(name, change) {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      return await memoryStore(name).updateAsync(change, { waitMs: Math.max(0, deadline - Date.now()) });
    } catch (error) {
      if (error.code !== "ELOCKED" || Date.now() >= deadline) throw error;
      // The successor was busy. Drop the first lock and yield before
      // rechecking both files. Never hold either lock across an await.
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
}

// Check the memory being forgotten under its lock, then check and relink
// its successor without waiting on a second lock. A conflict must leave
// the original chain intact, including when a user edits the middle link.
function memoryDeletion(name, expectedRevision) {
  const memories = listMemories();
  const memory = memories.find((entry) => entry.name === name);
  if (!memory) throw new Error(`No memory named ${name}.`);
  const previous = memories.find((entry) => entry.name === memory.replaces && entry.replaced_by === name);
  const successor = memories.find((entry) => entry.name === memory.replaced_by && entry.replaces === name);
  const revision = expectedRevision ?? memoryRevision(memory);
  const successorRevision = successor && memoryRevision(successor);
  let result;
  const change = text => {
    checkRevision(text, revision);
    checkSuccessor(memory);
    if (successor) {
      try {
        memoryStore(successor.name).update(current => {
          checkRevision(current, successorRevision);
          // Deleting the oldest link detaches its successor. Otherwise
          // reusing the name would immediately retire a different memory.
          // Keep the rest of the header and the body exactly as written.
          return current.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, header =>
            header.replace(/^replaces:[^\r\n]*(\r?\n)/gm, previous ? `replaces: ${previous.name}$1` : ""));
        }, { waitMs: 0 });
      } catch (error) {
        if (error.code === "ESTALE" || error.code === "ELOCKED") throw error;
        throw new Error(DELETE_FAILED);
      }
    }
    try { memoryStore(memory.name).remove(); } finally { invalidateMemoryCache(); }
    termCache.delete(memory.name);
    const reactivated = previous && !successor && readMemory(previous.name)?.status === 'active' ? previous.name : undefined;
    result = { ...memory, reactivated };
    // The file is gone. Return undefined so the store leaves it empty.
  };
  return { change, result: () => result };
}

// Whether a memory belongs to the given project/application context (an
// unscoped memory belongs everywhere).
function inScope(memory, context = {}) {
  return memory.status === 'active' && (!memory.project || memory.project === context.project) &&
    (!memory.application || memory.application === context.application);
}

// "project=alpha, application=portal", or "" for an unscoped memory.
export function scopeLabel(memory) {
  return [memory.project && `project=${memory.project}`, memory.application && `application=${memory.application}`].filter(Boolean).join(", ");
}

const hasScope = (context) => Boolean(context.project || context.application);

// A query without a project or application searches every scope (results
// carry their scope); with one, only that scope and unscoped memories.
// Keep one set of search terms per name. A hand edit can leave both the
// updated header and the length alone, so compare the actual indexed text.
const termCache = new Map();
function memoryTerms({ name, description, content }) {
  const cached = termCache.get(name);
  if (cached && cached.description === description && cached.content === content) return cached.terms;
  if (termCache.size >= 2 * MAX_MEMORIES) termCache.clear();
  const terms = memoryFeatures({ name, description, content });
  termCache.set(name, { description, content, terms });
  return terms;
}

// A full store can contain four million characters. Prepare cold caches
// in slices on agent calls, letting the desktop respond and Stop take
// effect. The caller reads the current records again after any yield.
export async function prepareMemorySearch(query, signal) {
  signal?.throwIfAborted();
  if (!queryWords(query)) return;
  const memories = listMemories().filter(memory => memory.status === "active");
  const cache = parsedCache();
  if (cache.prepared) return;
  const { generation } = cache;
  if (memories.length && !await prepareEmbeddingModel()) return;
  signal?.throwIfAborted();
  if (generation !== parsedCache().generation) return;
  let started = performance.now();
  for (const memory of memories) {
    encodeMemory(memory, memoryTerms(memory));
    if (performance.now() - started >= 8) {
      await yieldToHost(undefined, { signal });
      if (generation !== parsedCache().generation) return;
      started = performance.now();
    }
  }
  cache.prepared = true;
}

// Scope and observation date can change without an edit to the indexed text.
function memoryDocuments(memories) {
  return memories.map(memory => {
    const features = memoryTerms(memory);
    const { head, body, entities } = features;
    const metadata = recallTerms([memory.project, memory.application, memory.observed_at?.slice(0, 10)].join(" "));
    return { item: { memory, entities, features }, head: [...head, ...metadata], body };
  });
}

export function rankMemories(query, memories) {
  const documents = memoryDocuments(memories);
  const parsed = recallQuery(query);
  return semanticMatches(query, documents, rankRecall(parsed, documents), parsed.terms);
}

// The Memory page already has the text. Let it apply its own filters to
// current matches without sending vectors, paths or another copy of a note.
export async function relatedMemories(query) {
  if (typeof query !== "string" || !query.trim() || query.length > 512) throw new Error("Invalid memory query.");
  if (!queryWords(query)) return [];
  await prepareMemorySearch(query);
  const documents = memoryDocuments(listMemories().filter(memory => memory.status === "active"));
  const { terms } = recallQuery(query);
  // A literal hit hidden by a page filter must not suppress other matches.
  // Keep partial word evidence so "bank account" cannot suggest a river bank.
  const partial = rankTerms(terms, documents).filter(hit => hit.matched < terms.length)
    .map(({ item, matched, matches }) => ({ memory: item.memory, matched, matches }));
  return semanticCandidates(query, documents, terms, partial)
    .map(({ memory }) => ({ name: memory.name, revision: memoryRevision(memory) }));
}

function searchEntries(query, limit, context) {
  const hasTerms = tokenize(query).length > 0;
  const everyScope = hasTerms && !hasScope(context);
  const memories = listMemories().filter(memory => everyScope ? memory.status === 'active' : inScope(memory, context));
  if (!hasTerms) return memories.slice(0, limit).map(memory => ({ memory }));
  return rankMemories(query, memories).slice(0, limit);
}

export function searchMemories(query, limit = 8, context = {}) {
  return searchEntries(query, limit, context).map(entry => entry.memory);
}

// One line per scope outside the context: how many memories it holds and
// how to search it, so scoped memories are discoverable without listing them.
function scopeCounts(memories, context) {
  const counts = new Map();
  for (const memory of memories) {
    if (memory.status !== 'active' || inScope(memory, context)) continue;
    const label = scopeLabel(memory);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return counts;
}

function scopeSummaryLines(counts) {
  return [...counts].sort((a, b) => a[0].localeCompare(b[0])).slice(0, 40).map(([label, count]) =>
    `- ${count} ${count === 1 ? "memory" : "memories"} for ${label}; search with memory_search ${label.replace(", ", " ")}`);
}

// The index that goes into the stable context block.
export function memoryIndexText(memories = listMemories(), context = {}) {
  return indexText(memories.filter(memory => inScope(memory, context)), scopeCounts(memories, context));
}

function indexText(memories, scopes) {
  const scoped = scopeSummaryLines(scopes);
  if (!memories.length && !scoped.length) {
    return "No saved memories yet. Save durable facts about the user with memory_save when you learn them.";
  }
  const lines = [];
  let used = 0, omitted = 0;
  for (const memory of [...memories].sort((a, b) => b.updated.localeCompare(a.updated))) {
    const detail = memory.provenance === 'legacy' ? '' : `; ${memory.provenance}${memory.observed_at ? `, observed ${memory.observed_at}` : ''}`;
    const line = `- ${memory.name} (${memory.type}): ${redactText(memory.description)}${detail}`;
    if (used + line.length > MAX_INDEX_CHARS) { omitted++; continue; }
    used += line.length + 1;
    lines.push(line);
  }
  if (omitted) lines.push(`[${omitted} older memories not listed; find them with memory_search.]`);
  if (scoped.length) lines.push("Scoped memories (not listed; memory_search with a query also searches them):", ...scoped);
  return lines.join("\n");
}

// The memory index as of one moment, kept for a conversation so the request
// prefix that carries it stays the same (and prompt caches keep hitting)
// when memories are saved mid-conversation. memoryChangesText lists what
// was added since, for the varying end of the request. Once an entry it
// lists is edited, replaced, deleted or moved to another scope, in Orion or
// by hand, the snapshot no longer holds (memorySnapshotHolds) and the caller
// takes a new one, so the old entry is not sent again.
export function memorySnapshot(memories = listMemories(), context = {}) {
  const scoped = memories.filter(memory => inScope(memory, context));
  const scopes = scopeCounts(memories, context);
  return { text: indexText(scoped, scopes), scopes, versions: new Map(scoped.map(memory => [memory.name, snapshotVersion(memory)])) };
}

// What an index entry shows, with its time and scope. A hand edit may leave
// `updated` alone; one that changes only the body leaves the entry true.
const snapshotVersion = (memory) => JSON.stringify([memory.updated, memory.type, memory.description, memory.provenance,
  memory.observed_at, memory.project, memory.application]);

// A changed count also invalidates the prefix, including the last memory
// leaving a scope. New entries and scopes can go after the prefix.
export function memorySnapshotHolds(snapshot, memories = listMemories(), context = {}) {
  if (!snapshot) return false;
  const counts = scopeCounts(memories, context);
  for (const [label, count] of snapshot.scopes) if (counts.get(label) !== count) return false;
  const current = new Map(memories.filter(memory => inScope(memory, context)).map(memory => [memory.name, memory]));
  for (const [name, version] of snapshot.versions) {
    const memory = current.get(name);
    if (!memory || snapshotVersion(memory) !== version) return false;
  }
  return true;
}

const MAX_CHANGES_CHARS = 2_000;
export function memoryChangesText(snapshot, memories = listMemories(), context = {}) {
  if (!snapshot) return "";
  const current = memories.filter(memory => inScope(memory, context));
  const lines = [];
  for (const memory of [...current].sort((a, b) => b.updated.localeCompare(a.updated))) {
    const before = snapshot.versions.get(memory.name);
    if (before === snapshotVersion(memory)) continue;
    lines.push(`- ${memory.name} (${memory.type}): ${redactText(memory.description)} [${before === undefined ? "new" : "updated"}]`);
  }
  const names = new Set(current.map(memory => memory.name));
  for (const name of snapshot.versions.keys()) if (!names.has(name)) lines.push(`- ${name}: deleted`);
  const addedScopes = scopeCounts(memories, context);
  for (const label of snapshot.scopes.keys()) addedScopes.delete(label);
  lines.push(...scopeSummaryLines(addedScopes));
  if (!lines.length) return "";
  const kept = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length > MAX_CHANGES_CHARS) break;
    used += line.length + 1;
    kept.push(line);
  }
  if (kept.length < lines.length) kept.push(`[${lines.length - kept.length} more changes; find them with memory_search.]`);
  return "MEMORY CHANGES SINCE THE MEMORY LIST ABOVE WAS TAKEN (these supersede it)\n" + kept.join("\n");
}

// What memory_search shows the model. A memory saved before the credential
// check may hold a secret: the file keeps it for the user, and the model
// gets it redacted and marked so.
function publicMemory({ name, description, type, updated, content, provenance, project, application, observed_at, status, replaces, replaced_by }) {
  const shown = { description: redactText(description), content: redactText(content) };
  const redacted = shown.description !== description || shown.content !== content;
  return { name, description: shown.description, type, updated, content: shown.content, provenance, project, application, observed_at, status,
    replaces, replaced_by, ...(project || application ? { scope: scopeLabel({ project, application }) } : {}), ...(redacted ? { redacted: true } : {}) };
}

export function memorySaveTool(args = {}) {
  try {
    const saved = saveMemory(args);
    return { action: saved.created ? "memory_created" : "memory_updated", name: saved.name };
  } catch (error) { return { error: error.message }; }
}

export function memorySearchTool(args = {}, { signal } = {}) {
  if (typeof args.name === "string" && args.name) {
    const memory = readMemory(args.name);
    return memory ? { count: 1, memories: [publicMemory(memory)] } : { count: 0, memories: [], note: `No memory named ${args.name}.` };
  }
  if (signal && args.query) return prepareMemorySearch(args.query, signal).then(() => {
    signal.throwIfAborted();
    return memorySearchResults(args);
  });
  return memorySearchResults(args);
}

function memorySearchResults(args) {
  const limit = Math.min(Math.max(Math.floor(Number(args.max_results) || 8), 1), 25);
  const memories = searchEntries(args.query, limit, { project: args.project, application: args.application });
  return fitSearchResults(memories, recallQuery(args.query).terms);
}

// Up to 25 memories of 8,000 characters would overflow the tool result
// budget. Later (lower-ranked) results keep a preview; read one in full by name.
function fitSearchResults(memories, terms) {
  let used = 0;
  let shortened = 0;
  const fitted = memories.map((entry) => {
    const memory = publicMemory(entry.memory);
    if (entry.semantic) memory.match = entry.matched ? "hybrid" : "semantic";
    const size = JSON.stringify(memory).length;
    if (used + size <= MAX_SEARCH_OUTPUT_CHARS) {
      used += size;
      return memory;
    }
    shortened++;
    const preview = { ...memory, content: memoryPassage(memory.content, terms, MEMORY_PREVIEW_CHARS, entry.focus), content_truncated: true };
    used += JSON.stringify(preview).length;
    return preview;
  });
  return { count: fitted.length, memories: fitted,
    ...(shortened ? { note: `${shortened} lower-ranked memories show only a ${MEMORY_PREVIEW_CHARS}-character preview (content_truncated). Read one in full with memory_search name.` } : {}) };
}

export function memoryDeleteTool(args = {}) {
  try {
    const { reactivated } = deleteMemory(args.name);
    return { action: "memory_deleted", name: args.name, ...(reactivated ? { reactivated,
      note: `${reactivated}, which this memory had replaced, is current again. Delete it too if it should also be forgotten.` } : {}) };
  } catch (error) { return { error: error.message }; }
}

export const MEMORY_TOOL_DEFINITIONS = [
  toolDefinition("memory_save",
    "Save or update a durable memory. Do not save secrets, private paths, one-off task state or unverified model claims as observations. Reusing a name edits it; replaces links to an obsolete named memory.",
    {
      name: param.string("Short slug: lowercase letters, digits and dashes, like prefers-morning-meetings."),
      description: param.string("One-line summary shown in the memory index."),
      type: param.string("user: who they are; preference: how they like things done; project: ongoing work; reference: where to find things; fact: anything else.", { enum: MEMORY_TYPES }),
      content: param.string("The memory itself, with enough context to be useful months from now."),
      provenance: param.string("User explicitly stated this, or an unverified inference. Never label model output verified.", { enum: ['user-explicit', 'inferred'] }),
      project: param.string("Optional project slug for a fact that holds only there; the index then counts it under that scope."),
      application: param.string("Optional application slug for a fact that holds only there; the index then counts it under that scope."),
      observed_at: param.string("Optional actual observation date in UTC ISO milliseconds; not a verification claim."),
      replaces: param.string("Optional existing name to retire while keeping it inspectable/deletable."),
    }, ["name", "description", "type", "content"], {
      approval: "never",
      // Subagents never get it (src/agent/subagents.js).
      subagents: false,
    }),
  toolDefinition("memory_search",
    "Read saved memories. An exact name can open a replaced record for correction or deletion. A query finds active records across all scopes unless filtered by project or application. Results show scope.",
    {
      name: param.string("Exact memory name from the index."),
      query: param.string("Words or a short phrase. Semantic matches suggest related meanings."),
      max_results: param.integer("Default 8, at most 25.", { minimum: 1 }),
      project: param.string("Exact project slug: only that project's and unscoped memories."),
      application: param.string("Exact application slug: only that application's and unscoped memories."),
    }, null),
  toolDefinition("memory_delete",
    "Delete a saved memory that is wrong or outdated, or that the user asked you to forget.",
    { name: param.string("Exact memory name.") }, ["name"], {
      // Subagents never get it (src/agent/subagents.js).
      subagents: false,
    }),
];
