import {
  readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync,
  lstatSync, chmodSync, openSync, closeSync, fsyncSync, renameSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  SESSION_DIR, MAX_SESSION_BYTES, MAX_SESSION_MESSAGES, SESSION_TITLE_CHARS, MAX_TOOL_CALLS, OPEN_CHATS_PATH,
} from "./constants.js";
import { isInternalUserMessage } from "./context.js";
import { validTaskEvidence } from './task-evidence.js';
// Per-task feature state (the batch ledger's taskBatch). Only used inside
// functions: features/index.js reaches this module back through learning/.
import { validateFeatureSessionFields, featureSessionKeepKey } from './features/index.js';
import { processAlive, PROCESS_STARTED_AT } from './process-owner.js';
import { normalizeTaskNotes } from './task-notes.js';
import { normalizeDirectory } from './workspace.js';
import { forgetIndexedSessions } from './learning/session-index-store.js';
import { readStoredListing, writeStoredListing } from './session-listing-store.js';

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/;
const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
// The file-name prefix lets a job find its runs from a directory listing.
const SCHEDULED_PREFIX = "scheduled-";
const record = (value) => value && typeof value === "object" && !Array.isArray(value);

export function makeSessionId(date = new Date()) {
  return `${date.toISOString().replace(/[:.]/g, "-").replace("Z", "")}-${randomUUID()}`;
}

export function sessionPath(id) {
  if (typeof id !== "string" || !SESSION_ID_PATTERN.test(id)) {
    throw new Error(`Invalid session id: ${JSON.stringify(id)}.`);
  }
  return join(SESSION_DIR, `${id}.json`);
}

export function ensureSessionDir() {
  mkdirSync(SESSION_DIR, { recursive: true, mode: 0o700 });
  if (!lstatSync(SESSION_DIR).isDirectory()) throw new Error("Session directory must not be a symlink.");
  if (process.platform !== "win32") chmodSync(SESSION_DIR, 0o700);
  return SESSION_DIR;
}

export function sessionTitle(messages) {
  for (const message of messages) {
    if (message?.role !== "user" || typeof message.content !== "string" || isInternalUserMessage(message.content)) continue;
    const line = message.content.split(/\r?\n/).find((entry) => entry.trim());
    const trimmed = line?.trim().replace(/^\/[a-z]+\s*/i, "");
    if (trimmed) return trimmed.length > SESSION_TITLE_CHARS ? `${trimmed.slice(0, SESSION_TITLE_CHARS - 3)}...` : trimmed;
  }
  return "(no user message yet)";
}

const MESSAGE_ROLES = new Set(["user", "assistant", "tool"]);
const ASSISTANT_METADATA = ["refusal", "reasoning_content", "reasoning_details", "extra_content"];
const optionalText = (value) => value == null || typeof value === "string";

function hasValidMessageShape(message) {
  if (!record(message) || !MESSAGE_ROLES.has(message.role)) return false;
  if (!optionalText(message.content) || message.function_call !== undefined) return false;
  return message.role !== "assistant" || (optionalText(message.refusal) && optionalText(message.reasoning_content));
}

function hasObjectArguments(text) {
  try { return record(JSON.parse(text)); } catch { return false; }
}

// A call ID must be unique among the calls still waiting for their results.
function isValidToolCall(call, pending) {
  return record(call) && call.type === "function" && typeof call.id === "string" && call.id !== "" && !pending.has(call.id)
    && record(call.function) && typeof call.function.name === "string" && call.function.name !== ""
    && typeof call.function.arguments === "string" && hasObjectArguments(call.function.arguments);
}

// Reject malformed groups instead of filtering/truncating them into a different
// conversation. IDs need only be unique within a single pending call group.
export function validateSessionMessages(messages) {
  if (!Array.isArray(messages) || messages.length > MAX_SESSION_MESSAGES) {
    throw new Error(`Session messages must be an array of at most ${MAX_SESSION_MESSAGES} messages.`);
  }
  const pending = new Set();
  return messages.map((message, index) => {
    const invalid = () => { throw new Error(`Invalid session message/tool-call structure at index ${index}.`); };
    if (!hasValidMessageShape(message)) invalid();
    // Tool results must directly follow the assistant message that requested them.
    if (pending.size && message.role !== "tool") invalid();
    const clean = { role: message.role, content: message.content ?? null };
    if (message.role === "tool") {
      if (!pending.delete(message.tool_call_id) || typeof message.content !== "string") invalid();
      clean.tool_call_id = message.tool_call_id;
    } else if (message.tool_call_id !== undefined) invalid();
    if (message.tool_calls !== undefined) {
      if (message.role !== "assistant" || !Array.isArray(message.tool_calls) || message.tool_calls.length > MAX_TOOL_CALLS) invalid();
      clean.tool_calls = message.tool_calls.map((call) => {
        if (!isValidToolCall(call, pending)) invalid();
        pending.add(call.id);
        // Provider-specific signatures can live on calls as well as messages.
        return structuredClone(call);
      });
    }
    if (message.role === "user" && typeof message.sent_at === "string" && !Number.isNaN(Date.parse(message.sent_at))) {
      clean.sent_at = message.sent_at;
    }
    if (message.role === "user" && Array.isArray(message.attachments)) {
      clean.attachments = message.attachments.slice(0, 10).filter((item) => record(item) && typeof item.path === "string" && typeof item.name === "string")
        .map(({ name, path, mime, kind, size }) => ({ name: name.slice(0, 200), path: path.slice(0, 4096), mime: String(mime ?? "").slice(0, 120),
          kind: ["image", "text", "file"].includes(kind) ? kind : "file", size: Number.isSafeInteger(size) ? size : 0 }));
    }
    if (message.role === "assistant") {
      for (const field of ASSISTANT_METADATA) {
        if (message[field] !== undefined) clean[field] = structuredClone(message[field]);
      }
    }
    // The conversation cannot end with requested calls that have no results.
    if (index === messages.length - 1 && pending.size) invalid();
    return clean;
  });
}

// Task state saved beside the messages. Invalid entries are dropped rather
// than failing the whole session: they are a convenience, not history.
const PLAN_STATUSES = new Set(["pending", "in_progress", "done", "blocked"]);
function validPlan(plan) {
  if (!Array.isArray(plan)) return [];
  return plan.slice(0, 30).filter((item) => record(item) && typeof item.text === "string" && item.text.trim() && PLAN_STATUSES.has(item.status))
    .map((item) => ({ text: item.text.slice(0, 200), status: item.status }));
}
// A personal skill is named after its file, and nothing stops a file from
// being called "weekly report.md", "inbox.v2.md" or "Prüfung.md". Any such
// name can be stored: up to 64 characters, no control characters and no path
// separators.
const storableSkillName = (name) => typeof name === "string" && name.trim() !== "" && name.length <= 64 && !/[\x00-\x1f\x7f\\/]/.test(name);
function validSkillNames(names) {
  return Array.isArray(names) ? names.filter(storableSkillName).slice(0, 20) : [];
}

// Loaded on-demand tool group ids (src/toolsets.js); unknown ids are dropped on restore.
function validToolGroupIds(ids) {
  return Array.isArray(ids) ? [...new Set(ids.filter((id) => typeof id === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(id)))].slice(0, 32) : [];
}

function validTaskUpdate(update, taskEvidence) {
  if (update == null) return null;
  if (!record(update) || !taskEvidence || update.taskId !== taskEvidence.taskId ||
      typeof update.text !== 'string' || !update.text.trim() || update.text.length > 50000 ||
      !['received', 'applied', 'cancelled'].includes(update.status) ||
      Object.keys(update).some(key => !['taskId', 'text', 'status'].includes(key))) {
    throw new Error('Invalid task update metadata.');
  }
  return { taskId: update.taskId, text: update.text, status: update.status };
}

function validTaskWorkspace(value, evidence) {
  if (value == null) return null;
  if (!record(value) || !evidence || value.taskId !== evidence.taskId || !Array.isArray(value.methods) || value.methods.length > 20 ||
      Object.keys(value).some(key => !['taskId', 'plan', 'methods'].includes(key))) throw new Error('Invalid task workspace metadata.');
  // A method whose name cannot be stored (a file name over 64 characters) is
  // left out, like an unstorable active skill. It must not fail the
  // checkpoint: that refuses every change for the rest of the task.
  const methods = value.methods.filter(method => !record(method) || typeof method.name !== 'string' || storableSkillName(method.name)).map(method => {
    if (!record(method) || !record(method.input) ||
        !storableSkillName(method.name) || method.input.name !== method.name ||
        method.receipt !== 'skill_loaded' || Object.keys(method.input).some(key => key !== 'name') ||
        Object.keys(method).some(key => !['name', 'input', 'receipt'].includes(key))) throw new Error('Invalid task method metadata.');
    return { name: method.name, input: { name: method.name }, receipt: method.receipt };
  });
  return { taskId: value.taskId, plan: validPlan(value.plan), methods };
}

export function serializeSession({ messages, summary = "", model = "", toolMode = "bridge", workspace = process.cwd(), conversationId = "", plan = [], activeSkills = [], taskEvidence = null, taskUpdate = null, taskWorkspace = null, toolGroups = [], approvalMode = null, taskNotes = [], directory = null, title, ...rest }) {
  if (typeof summary !== "string" || typeof model !== "string" || typeof workspace !== "string" ||
      typeof conversationId !== "string" || (conversationId && !SESSION_ID_PATTERN.test(conversationId)) ||
      !["bridge", "native"].includes(toolMode)) throw new Error("Invalid session metadata or tool mode.");
  const safeMessages = validateSessionMessages(messages);
  const evidence = validTaskEvidence(taskEvidence);
  const bound = validTaskWorkspace(taskWorkspace, evidence);
  const featureFields = validateFeatureSessionFields(rest, evidence?.taskId);
  return {
    version: 1, savedAt: new Date().toISOString(),
    title: typeof title === "string" && title.trim() ? title.trim().slice(0, SESSION_TITLE_CHARS) : sessionTitle(safeMessages),
    model, workspace, toolMode, summary, conversationId, plan: bound?.plan ?? (evidence ? [] : validPlan(plan)),
    activeSkills: bound ? bound.methods.map(method => method.name) : (evidence ? [] : validSkillNames(activeSkills)),
    taskEvidence: evidence, taskUpdate: validTaskUpdate(taskUpdate, evidence), taskWorkspace: bound, ...featureFields,
    toolGroups: validToolGroupIds(toolGroups), ...(["ask", "auto", "plan"].includes(approvalMode) ? { approvalMode } : {}),
    // The folder the chat chose to work in (src/workspace.js); absent when it
    // worked in `workspace`, the directory EDITH was started from.
    ...(normalizeDirectory(directory) ? { directory: normalizeDirectory(directory) } : {}),
    taskNotes: normalizeTaskNotes(taskNotes), messages: safeMessages,
  };
}

// Compact JSON: checkpoints rewrite the whole file at every tool boundary.
// Pretty-printed files from older versions still load.
function writeSession(id, payload) {
  const text = JSON.stringify(payload);
  if (Buffer.byteLength(text, "utf8") > MAX_SESSION_BYTES) throw new Error(`Session exceeds ${MAX_SESSION_BYTES} byte limit. Start /new or reduce context.`);
  ensureSessionDir();
  const file = sessionPath(id);
  const temporary = join(SESSION_DIR, `.session-${process.pid}-${randomUUID()}.tmp`);
  let fd;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    renameSync(temporary, file);
    // Persist the directory entry on POSIX. Windows directory fsync is not
    // supported by Node; power-loss durability there requires platform testing.
    if (process.platform !== "win32") {
      fd = openSync(SESSION_DIR, "r");
      fsyncSync(fd);
      closeSync(fd); fd = undefined;
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(temporary); } catch (err) { if (err.code !== "ENOENT") throw err; }
  }
  return { id, file, payload };
}

function sessionFileNames() {
  try { return readdirSync(SESSION_DIR).filter((name) => name.endsWith(".json")); }
  catch (err) { if (err.code === "ENOENT") return []; throw err; }
}

// Saves the conversation as a new session. There is no limit on how many
// are kept: a save never fails because of a count, and nothing the user saved
// is removed until they delete it.
// options.scheduledJob marks a scheduled run's session, pruned per job by
// pruneScheduledSessions. options.automatic marks a save EDITH made by itself
// (a chat closing with recovery turned off): unlike a save the user asked
// for, it is replaced by a later record that holds the same conversation
// (removeRedundantCopies).
export function saveSession(state, { scheduledJob, automatic = false } = {}) {
  const payload = serializeSession({ ...state, conversationId: state.conversationId || makeSessionId() });
  if (scheduledJob !== undefined) {
    if (typeof scheduledJob !== "string" || !JOB_ID_PATTERN.test(scheduledJob)) throw new Error("Invalid scheduled job id.");
    return writeSession(`${SCHEDULED_PREFIX}${scheduledJob}-${makeSessionId()}`, { ...payload, scheduled: scheduledJob });
  }
  return writeSession(makeSessionId(), automatic ? { ...payload, automatic: true } : payload);
}

// The search index (learning/session-index-store.js) holds every session's
// title and word counts, and the stored listing its title and task state.
// They go when the session goes. Best effort: removing the session has
// already succeeded, and the next search or listing drops whatever is still
// held of a session that no longer exists.
function forgetIndexed(ids) {
  try { forgetIndexedSessions(ids); } catch { /* see above */ }
  try { forgetListed(ids); } catch { /* see above */ }
}

// Keeps the newest `keep` sessions of one scheduled job (ids sort by time).
export function pruneScheduledSessions(jobId, keep) {
  if (typeof jobId !== "string" || !JOB_ID_PATTERN.test(jobId)) throw new Error("Invalid scheduled job id.");
  // The timestamp anchor keeps job "ab" from matching job "ab-c".
  const own = new RegExp(`^${SCHEDULED_PREFIX}${jobId}-\\d{4}-\\d{2}-\\d{2}T`);
  const names = sessionFileNames().filter((name) => own.test(name)).sort();
  const removed = [];
  try {
    for (const name of names.slice(0, Math.max(0, names.length - keep))) {
      try { unlinkSync(join(SESSION_DIR, name)); } catch (err) { if (err.code !== "ENOENT") throw err; }
      removed.push(name.slice(0, -5));
    }
  } finally { forgetIndexed(removed); }
}

function readPayload(id) {
  const file = sessionPath(id);
  const stats = lstatSync(file);
  if (!stats.isFile() || stats.size > MAX_SESSION_BYTES) throw new Error("Session must be a regular file within the size limit.");
  const text = readFileSync(file, "utf8");
  if (Buffer.byteLength(text, "utf8") > MAX_SESSION_BYTES) throw new Error("Session file grew beyond the size limit.");
  const payload = JSON.parse(text);
  if (!record(payload) || payload.version !== 1) throw new Error("Unsupported session version.");
  const validated = serializeSession({ ...payload, workspace: payload.workspace ?? "", conversationId: payload.conversationId || id });
  return { ...validated, savedAt: typeof payload.savedAt === "string" ? payload.savedAt : stats.mtime.toISOString(),
    recovery: payload.recovery === true, owner: Object.hasOwn(payload, "owner") ? payload.owner : { unknown: true },
    ...(typeof payload.scheduled === "string" && JOB_ID_PATTERN.test(payload.scheduled) ? { scheduled: payload.scheduled } : {}),
    ...(payload.automatic === true && payload.recovery !== true ? { automatic: true } : {}) };
}

export function loadSession(id) {
  return { ...readPayload(id), id, file: sessionPath(id) };
}

// Whether a session file with this id is on disk; its contents are not read.
export function sessionExists(id) {
  try { return existsSync(sessionPath(id)); } catch { return false; }
}

// Parsed metadata per file name, reused while the file's identity, size and
// modification time are unchanged. Invalid files are cached as null too, so
// a corrupt 8 MB file is not re-parsed on every listing.
const metadataCache = new Map();

// The cache outlives the process (session-listing-store.js), so a listing
// reads only the files that changed since any EDITH process last listed
// them. Kept there: the records nobody is writing. A record a chat is still
// working in is rewritten at every checkpoint and would rewrite the stored
// listing as often; it is stored once the chat lets go of it. Files that
// cannot be read are not stored either, so each new process (possibly a
// newer version that can read them) looks at them once.
const storedInListing = (metadata) => Boolean(metadata) && (!metadata.recovery || metadata.owner === null);
let storedListingLoaded = false;
let storedListingStale = false;

function loadStoredListing() {
  if (storedListingLoaded) return;
  storedListingLoaded = true;
  for (const [name, entry] of readStoredListing()) {
    if (!metadataCache.has(name)) metadataCache.set(name, { key: entry.key, metadata: entry.metadata, stored: true });
  }
}

// Best effort: the stored listing only saves reading files again.
function saveStoredListing() {
  if (!storedListingStale) return;
  storedListingStale = false;
  try { writeStoredListing([...metadataCache].filter(([, entry]) => entry.stored).map(([name, { key, metadata }]) => [name, { key, metadata }])); }
  catch { /* see above */ }
}

function forgetCached(name) {
  if (metadataCache.get(name)?.stored) storedListingStale = true;
  metadataCache.delete(name);
}

// Removed sessions leave the stored listing at once, like the search index.
function forgetListed(ids) {
  if (!ids.length) return;
  loadStoredListing();
  for (const id of ids) forgetCached(`${id}.json`);
  saveStoredListing();
}

// The size on disk of a session's file as of the last listing (0 when it has
// not been listed). The size is part of the file's key.
export function sessionFileBytes(id) {
  return Number(metadataCache.get(`${id}.json`)?.key.split(":")[1] ?? 0) || 0;
}

function fileKey(file) {
  const stats = lstatSync(file, { bigint: true });
  return `${stats.mtimeNs}:${stats.size}:${stats.ino}:${stats.isFile()}`;
}

function sessionMetadata(name) {
  let key;
  try { key = fileKey(join(SESSION_DIR, name)); } catch { forgetCached(name); return null; }
  const cached = metadataCache.get(name);
  if (cached?.key === key) return cached.metadata;
  let metadata = null;
  try {
    const { messages, summary, ...rest } = loadSession(name.slice(0, -5));
    metadata = { ...rest, messageCount: messages.length };
  } catch { /* Corrupt/oversize files never prevent discovery of valid sessions. */ }
  const stored = storedInListing(metadata);
  if (stored || cached?.stored) storedListingStale = true;
  metadataCache.set(name, { key, metadata, stored });
  return metadata;
}

export function listSessions() {
  let names;
  try { names = sessionFileNames(); } catch { return []; }
  loadStoredListing();
  const present = new Set(names);
  for (const name of metadataCache.keys()) if (!present.has(name)) forgetCached(name);
  const sessions = [];
  for (const name of names) {
    const metadata = sessionMetadata(name);
    if (metadata) sessions.push(structuredClone(metadata));
  }
  saveStoredListing();
  return sessions.sort((a, b) => b.savedAt.localeCompare(a.savedAt) || b.id.localeCompare(a.id));
}

// Records written by this build carry the owner's start time, so an owner
// from before the last reboot reads as dead even if its PID was reused.
function ownerAlive(owner) {
  if (owner === null) return false;
  if (!Number.isSafeInteger(owner?.pid) || owner.pid < 1) return true;
  return processAlive(owner.pid, owner.startedAt);
}

export function assertRecoveryAvailable(session, ownerToken) {
  const own = typeof ownerToken === "string" && session.owner?.token === ownerToken && session.owner?.pid === process.pid;
  if (session.recovery && !own && ownerAlive(session.owner)) {
    throw new Error("Recovery belongs to a running EDITH process or has unknown ownership. Close that conversation/process or inspect the record before resuming or deleting it.");
  }
}

function pruneAbandonedTemps() {
  let entries;
  try { entries = readdirSync(SESSION_DIR, { withFileTypes: true }); }
  catch (err) { if (err.code === "ENOENT") return; throw err; }
  for (const entry of entries) {
    const match = /^\.session-(\d+)-[0-9a-f-]{36}\.tmp$/.exec(entry.name);
    if (!entry.isFile() || !match || ownerAlive({ pid: Number(match[1]) })) continue;
    try { unlinkSync(join(SESSION_DIR, entry.name)); }
    catch (err) { if (err.code !== "ENOENT") throw err; }
  }
}

// Records a feature keeps (a bot's chat conversation): the newest record per
// key is never removed. Expects newest-first order.
function withoutKeptRecords(entries) {
  const kept = new Set();
  return entries.filter((entry) => {
    const key = featureSessionKeepKey(entry);
    if (!key || kept.has(key)) return true;
    kept.add(key);
    return false;
  });
}

// The recovery records the desktop's open chats reopen from, read from the
// saved chat list: that list is a chat's only link to its conversation. Any
// EDITH process may prune (the desktop quitting, a scheduled run, the
// terminal), so the list on disk is what all of them consult. Returns null
// when the list exists but cannot be read; nothing is pruned then.
function openChatRecords(path = OPEN_CHATS_PATH) {
  let data;
  try { data = JSON.parse(readFileSync(path, "utf8")); }
  catch (err) { return err.code === "ENOENT" ? new Set() : null; }
  if (!Array.isArray(data?.chats)) return null;
  return new Set(data.chats.map((chat) => chat?.sessionId).filter((id) => typeof id === "string"));
}

// --- Copies a newer record has made redundant -------------------------------
// No conversation is removed here: every one is kept until the user deletes
// it. What is removed is a second copy. Reopening a conversation never
// rewrites the record it is read from (see groupSessionsByConversation): it
// goes on in a new record that starts as a copy, and with recovery off every
// automatic save is a new file. Each restart of the desktop app would so
// leave one more full copy of every open chat's conversation behind.
//
// A record EDITH wrote by itself is removed once nothing reopens from it and
// the newest record of the same conversation holds every message it holds,
// in the same order. A save the user asked for, a record a process may still
// be writing, the record an open chat reopens from, a feature's kept record
// (a bot's chat) and a conversation that went on differently in two records
// are all left alone.
const writtenUnasked = (entry) => !entry.scheduled && (entry.automatic === true || (entry.recovery === true && !ownerAlive(entry.owner)));

function holdsWholeConversation(newer, older) {
  return (!older.summary || older.summary === newer.summary) && older.messages.length <= newer.messages.length
    && older.messages.every((message, index) => isDeepStrictEqual(message, newer.messages[index]));
}

// Pairs already compared and found to differ, by older record: they are not
// read again until one of the two changes.
const differingPairs = new Map();

// Reads both records again: a listing alone is never permission to delete.
function isRedundantCopy(older, newest) {
  if (older.messageCount > newest.messageCount) return false;
  const pair = `${older.savedAt} ${newest.id} ${newest.savedAt}`;
  if (differingPairs.get(older.id) === pair) return false;
  let redundant = false;
  try {
    const [current, successor] = [loadSession(older.id), loadSession(newest.id)];
    redundant = writtenUnasked(current) && current.conversationId === successor.conversationId && holdsWholeConversation(successor, current);
  } catch { /* A record that cannot be read is neither removed nor a reason to remove another. */ }
  if (redundant) differingPairs.delete(older.id); else differingPairs.set(older.id, pair);
  return redundant;
}

function removeRedundantCopies(openChats) {
  const sessions = listSessions();
  const removable = new Set(withoutKeptRecords(sessions.filter(writtenUnasked)).filter((entry) => !openChats.has(entry.id)).map((entry) => entry.id));
  const byId = new Map(sessions.map((entry) => [entry.id, entry]));
  const removed = [];
  try {
    for (const newest of groupSessionsByConversation(sessions)) {
      // A scheduled run's session is pruned per job, so it is never the
      // reason to remove another record.
      if (newest.scheduled) continue;
      for (const id of newest.ids.slice(1)) {
        if (!removable.has(id) || !isRedundantCopy(byId.get(id), newest)) continue;
        try { unlinkSync(sessionPath(id)); } catch (err) { if (err.code !== "ENOENT") throw err; }
        removed.push(id);
      }
    }
  } finally { forgetIndexed(removed); }
}

// Housekeeping at startup and whenever a chat lets go of its record: removes
// temporary files of writers that died and copies made redundant (above).
// It runs in any EDITH process, the desktop app or not, and it never removes
// a conversation: there is no limit on how many are kept. The name is from
// when only the newest ten closed conversations survived it.
export function pruneRecoverySessions({ openChats = openChatRecords() } = {}) {
  pruneAbandonedTemps();
  if (openChats === null) return;
  removeRedundantCopies(openChats);
}

// Recovery ids this process wrote, with the owner token it wrote them under.
// A checkpoint to one of these skips re-reading its own (possibly large) file.
const ownedRecoveries = new Map();

function assertRecoveryWritable(id, ownerToken) {
  if (ownedRecoveries.get(id) === ownerToken || !existsSync(sessionPath(id))) return;
  const existing = loadSession(id);
  if (!existing.recovery) throw new Error("Refusing to replace a manual save with recovery data.");
  if (existing.owner?.pid !== process.pid || existing.owner?.token !== ownerToken) {
    throw new Error("Recovery belongs to another instance (possibly a running EDITH process). Use a fresh checkpoint ID; old files are never reclaimed.");
  }
}

export function saveRecovery(state, id, ownerToken) {
  if (typeof ownerToken !== "string" || !ownerToken) throw new Error("Recovery requires an instance owner token.");
  assertRecoveryWritable(id, ownerToken);
  // No prune here: checkpoints run at every tool boundary, and pruning parses
  // every session file. New recovery records only appear per conversation, so
  // startup and releaseRecovery prune often enough.
  const saved = writeSession(id, { ...serializeSession({ ...state, conversationId: state.conversationId || id }), recovery: true,
    owner: { pid: process.pid, token: ownerToken, startedAt: PROCESS_STARTED_AT } });
  ownedRecoveries.set(id, ownerToken);
  return saved;
}

// One entry per conversation. Resuming never rewrites an existing record, so
// a resumed conversation continues in a new recovery record that shares the
// original's conversationId; listing each record would show duplicates. The
// newest record represents the conversation, and ids lists every record so
// all of them can be deleted together. Expects listSessions' newest-first order.
export function groupSessionsByConversation(sessions) {
  const groups = new Map();
  for (const session of sessions) {
    const key = session.conversationId || session.id;
    const group = groups.get(key);
    if (!group) groups.set(key, { ...session, ids: [session.id] });
    else group.ids.push(session.id);
  }
  return [...groups.values()];
}

export function releaseRecovery(id, ownerToken) {
  if (!id || !existsSync(sessionPath(id))) return;
  const payload = readPayload(id);
  if (!payload.recovery || payload.owner?.pid !== process.pid || payload.owner?.token !== ownerToken) return;
  ownedRecoveries.delete(id);
  writeSession(id, { ...payload, owner: null });
  pruneRecoverySessions();
}

export function deleteSession(id, ownerToken) {
  const session = loadSession(id);
  assertRecoveryAvailable(session, ownerToken);
  ownedRecoveries.delete(id);
  unlinkSync(session.file);
  forgetIndexed([id]);
  return session.file;
}
