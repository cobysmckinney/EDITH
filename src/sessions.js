import {
  readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync, unlinkSync,
  lstatSync, chmodSync, openSync, closeSync, fsyncSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { renameWithRetry } from "./store-file.js";
import { defineStore, jsonObjectParser } from "./core/store.js";
import { DATA_DIR_LABEL } from "./data-dir.js";
import { Worker } from "node:worker_threads";
import { isDeepStrictEqual } from "node:util";
import {
  SESSION_DIR, MAX_SESSION_BYTES, MAX_SESSION_MESSAGES, SESSION_TITLE_CHARS, CUSTOM_TITLE_CHARS, MAX_TOOL_CALLS, OPEN_CHATS_PATH,
  HISTORY_MAX_CONVERSATIONS, HISTORY_MAX_BYTES, SESSION_ID_PATTERN,
} from "./constants.js";
import { isInternalUserMessage } from "./context.js";
import { validTaskEvidence } from './task-evidence.js';
import { validOpenTask } from './agent/continuation.js';
import { validPostId } from './agent/host-posts.js';
// Per-task feature state (the batch ledger's taskBatch, for example).
import { validateFeatureSessionFields, featureSessionKeepKey, featureSessionKeepFields } from './features/session-fields.js';
import { processAlive, PROCESS_STARTED_AT } from './process-owner.js';
import { normalizeTaskNotes } from './task-notes.js';
import { normalizeDirectory } from './workspace.js';
import { forgetIndexedSessions } from './learning/session-index-store.js';
import { readStoredListing, writeStoredListing } from './session-listing-store.js';
import { isRecord as record } from './is-record.js';
import { removeConversationResults, sweepToolResults } from './result-store.js';
import { pruneFileChanges } from './file-undo-store.js';
import { jobIdsForPruning } from './schedule.js';
import { isBotId } from "./bot-tasks.js";

// The desktop checks session ids with this too (src/desktop/ids.js).
export { SESSION_ID_PATTERN };
const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
// The file-name prefix lets a job find its runs from a directory listing.
const SCHEDULED_PREFIX = "scheduled-";

// Save times only move forward within a process, so two saves in the same
// millisecond keep their order wherever sessions are sorted by savedAt (#450).
let lastSavedAtMs = 0;
function nextSavedAt() {
  lastSavedAtMs = Math.max(Date.now(), lastSavedAtMs + 1);
  return new Date(lastSavedAtMs).toISOString();
}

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

function titleLine(messages) {
  for (const message of messages) {
    if (message?.role !== "user" || typeof message.content !== "string" || isInternalUserMessage(message.content)) continue;
    const line = message.content.split(/\r?\n/).find((entry) => entry.trim());
    const trimmed = line?.trim().replace(/^\/[a-z]+\s*/i, "");
    if (trimmed) return trimmed;
  }
  return "(no user message yet)";
}

function shortenTitle(line) {
  return line.length > SESSION_TITLE_CHARS ? `${line.slice(0, SESSION_TITLE_CHARS - 3)}...` : line;
}

export function sessionTitle(messages) {
  return shortenTitle(titleLine(messages));
}

// A name the user gives a conversation: one line of 1 to CUSTOM_TITLE_CHARS
// characters, control characters and runs of spaces turned into one space.
export function cleanConversationTitle(value) {
  if (typeof value !== "string") throw new Error("Enter a name for the conversation.");
  const title = value.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!title || title.length > CUSTOM_TITLE_CHARS) throw new Error(`Enter a name of 1 to ${CUSTOM_TITLE_CHARS} characters.`);
  return title;
}

// Whether a record keeps its conversation from History's budget (Keep). A
// save the user made before Keep existed (a manual save: neither a recovery
// record, an automatic save nor a scheduled run) carries no flag and was
// promised never to be removed automatically: it counts as kept.
function keptOf(payload) {
  if (typeof payload.kept === "boolean") return payload.kept;
  return payload.recovery !== true && payload.automatic !== true && typeof payload.scheduled !== "string";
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
    // Tool groups this message's turn loaded (src/agent/root-frame.js); 6.4
    // drops the field, which only places their tools in a request.
    if (message.role === "user" && Array.isArray(message.tool_groups)) {
      const groups = message.tool_groups.filter((id) => typeof id === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(id)).slice(0, 32);
      if (groups.length) clean.tool_groups = groups;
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

export function serializeSession({ messages, summary = "", model = "", toolMode = "bridge", workspace = process.cwd(), conversationId = "", plan = [], activeSkills = [], taskEvidence = null, taskUpdate = null, taskWorkspace = null, openTask = null, toolGroups = [], approvalMode = null, taskNotes = [], directory = null, title, customTitle = false, kept, ...rest }) {
  if (typeof summary !== "string" || typeof model !== "string" || typeof workspace !== "string" ||
      typeof conversationId !== "string" || (conversationId && !SESSION_ID_PATTERN.test(conversationId)) ||
      !["bridge", "native"].includes(toolMode)) throw new Error("Invalid session metadata or tool mode.");
  const safeMessages = validateSessionMessages(messages);
  const evidence = validTaskEvidence(taskEvidence);
  // Said as what it is, not as a fault of the workspace bound to the record.
  if (!evidence && taskEvidence != null && taskWorkspace != null) throw new Error('Invalid task evidence metadata: the task record cannot be saved.');
  const bound = validTaskWorkspace(taskWorkspace, evidence);
  const featureFields = validateFeatureSessionFields(rest, evidence?.taskId);
  // customTitle: the title is a name the user gave the conversation (renamed
  // in the sidebar or in History), not one taken from its first message.
  let named = null;
  if (customTitle === true) { try { named = cleanConversationTitle(title); } catch { /* not a usable name: derived below */ } }
  return {
    version: 1, savedAt: nextSavedAt(),
    title: named ?? (typeof title === "string" && title.trim() ? title.trim().slice(0, SESSION_TITLE_CHARS) : sessionTitle(safeMessages)),
    ...(named ? { customTitle: true } : {}), ...(typeof kept === "boolean" ? { kept } : {}),
    model, workspace, toolMode, summary, conversationId, plan: bound?.plan ?? (evidence ? [] : validPlan(plan)),
    activeSkills: bound ? bound.methods.map(method => method.name) : (evidence ? [] : validSkillNames(activeSkills)),
    taskEvidence: evidence, taskUpdate: validTaskUpdate(taskUpdate, evidence), taskWorkspace: bound, ...featureFields,
    ...(validPostId(rest.lastPostId) ? { lastPostId: rest.lastPostId } : {}),
    // The unfinished task a plain message continues (src/agent/continuation.js).
    ...(validOpenTask(openTask, evidence?.taskId) ? { openTask: validOpenTask(openTask, evidence.taskId) } : {}),
    toolGroups: validToolGroupIds(toolGroups), ...(["ask", "auto", "plan"].includes(approvalMode) ? { approvalMode } : {}),
    // The folder the chat chose to work in (src/workspace.js); absent when it
    // worked in `workspace`, the directory Orion was started from.
    ...(normalizeDirectory(directory) ? { directory: normalizeDirectory(directory) } : {}),
    taskNotes: normalizeTaskNotes(taskNotes), messages: safeMessages,
  };
}

// Compact JSON: checkpoints rewrite the whole file at every tool boundary.
// Pretty-printed files from older versions still load.
function sessionText(payload) {
  const text = JSON.stringify(payload);
  if (Buffer.byteLength(text, "utf8") > MAX_SESSION_BYTES) throw new Error(`Session exceeds ${MAX_SESSION_BYTES} byte limit. Start /new or reduce context.`);
  return text;
}

const temporaryPath = () => join(SESSION_DIR, `.session-${process.pid}-${randomUUID()}.tmp`);

function removeTemporary(temporary) {
  try { unlinkSync(temporary); } catch (err) { if (err.code !== "ENOENT") throw err; }
}

// The order of the saves of each session id in this process. A save that
// finishes writing after a later one is in place (an asynchronous checkpoint
// overtaken by a save at a turn boundary, a release or a delete) is dropped
// instead of putting older state back.
const saveOrder = new Map();
function beginSave(id) {
  const order = saveOrder.get(id) ?? { issued: 0, placed: 0 };
  saveOrder.set(id, order);
  return ++order.issued;
}
const overtaken = (id, serial) => saveOrder.get(id).placed > serial;
function markPlaced(id, serial) {
  const order = saveOrder.get(id);
  order.placed = Math.max(order.placed, serial);
}

// What a listing shows of a session: the fields History, the desktop, the
// terminal's /sessions and pruning read, never the task state (#525). A
// feature's field that keeps a record (a bot's chat) is listed too.
// session: a loaded session or a payload as written, recovery, owner and
// kept already settled.
const LISTED_FIELDS = ["title", "customTitle", "savedAt", "model", "workspace", "directory", "toolMode", "conversationId", "scheduled", "automatic"];
function listedMetadata(id, session, messageCount) {
  const listed = {};
  for (const field of [...LISTED_FIELDS, ...featureSessionKeepFields()]) if (session[field] != null) listed[field] = session[field];
  if (session.scheduled && session.scheduledBot !== undefined) listed.scheduledBot = session.scheduledBot;
  // Through JSON, like the file: a copy that holds exactly what was written.
  return { ...JSON.parse(JSON.stringify(listed)), recovery: session.recovery, owner: structuredClone(session.owner), kept: session.kept,
    id, file: sessionPath(id), messageCount };
}

// What a listing shows of a session, from the payload as it is written.
function writtenMetadata(id, payload) {
  return listedMetadata(id, { ...payload, recovery: payload.recovery === true,
    owner: Object.hasOwn(payload, "owner") ? payload.owner : { unknown: true }, kept: keptOf(payload) }, payload.messages.length);
}

const DIRECTORY_SYNC_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EISDIR", "EBADF"]);

// Flushes a folder's entries to disk, where the file system can.
function syncDirectory(path) {
  let fd;
  try { fd = openSync(path, "r"); fsyncSync(fd); }
  catch (error) { if (!DIRECTORY_SYNC_UNSUPPORTED.has(error?.code)) throw error; }
  finally { if (fd !== undefined) closeSync(fd); }
}

// Puts a completely written temporary file in place as the file of session id.
function placeSession(id, temporary, payload, serial, metadata = writtenMetadata(id, payload)) {
  const file = sessionPath(id);
  renameWithRetry(temporary, file);
  markPlaced(id, serial);
  // Persist the directory entry on POSIX. Windows directory fsync is not
  // supported by Node; power-loss durability there requires platform testing.
  // The file is already in place, so a file system that cannot sync a folder
  // (some network and FUSE mounts; Windows, where the request-budget
  // scenario stands in for Linux) does not make the save fail.
  if (process.platform !== "win32") syncDirectory(SESSION_DIR);
  rememberWritten(id, file, metadata);
  return { id, file, payload };
}

function writeSession(id, payload, metadata) {
  const text = sessionText(payload);
  const serial = beginSave(id);
  ensureSessionDir();
  const temporary = temporaryPath();
  let fd, placed = false;
  try {
    fd = openSync(temporary, "wx", 0o600);
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    const saved = placeSession(id, temporary, payload, serial, metadata);
    placed = true;
    return saved;
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (!placed) removeTemporary(temporary);
  }
}

// --- Writing off the main thread ---------------------------------------------
// A checkpoint during a task (saveRecoveryAsync) must not hold the thread that
// also runs the desktop app. The file is written with asynchronous I/O, and a
// large conversation is also serialized in a worker thread (session-writer.js).

// Conversations from this size on are serialized in the worker: below it,
// copying the conversation to the worker costs about what it saves.
const WORKER_MIN_CHARS = 500_000;

function conversationChars(messages) {
  let total = 0;
  for (const message of messages) {
    total += message.content?.length ?? 0;
    for (const call of message.tool_calls ?? []) total += call.function.arguments.length;
  }
  return total;
}

let writer = null;
let writerUnavailable = false;
let writerJob = 0;
const writerJobs = new Map();

function failWriterJobs(error) {
  writer = null;
  for (const job of writerJobs.values()) job.reject(Object.assign(error, { writerFailed: true }));
  writerJobs.clear();
}

function sessionWriter() {
  if (writer) return writer;
  const worker = new Worker(new URL("./session-writer.js", import.meta.url));
  worker.on("message", ({ job, error, code }) => {
    const waiting = writerJobs.get(job);
    writerJobs.delete(job);
    // The worker keeps the process alive only while a write is waiting.
    if (!writerJobs.size) worker.unref();
    if (!waiting) return;
    if (error) waiting.reject(Object.assign(new Error(error), code ? { code } : {}));
    else waiting.resolve();
  });
  worker.on("error", (error) => { if (writer === worker) failWriterJobs(error); });
  worker.on("exit", () => { if (writer === worker) failWriterJobs(new Error("The session writer stopped.")); });
  worker.unref();
  writer = worker;
  return worker;
}

// Rejects with writerFailed set when the worker itself failed (the write is
// then done on this thread), and with the error of the write otherwise.
function writeInWorker(temporary, payload) {
  return new Promise((resolve, reject) => {
    const job = ++writerJob;
    try {
      const worker = sessionWriter();
      writerJobs.set(job, { resolve, reject });
      worker.ref();
      // The payload is copied here, so later changes to the state cannot reach the file.
      worker.postMessage({ job, temporary, payload, maxBytes: MAX_SESSION_BYTES });
    } catch (error) {
      writerJobs.delete(job);
      reject(Object.assign(error, { writerFailed: true }));
    }
  });
}

async function writeOnThisThread(temporary, payload) {
  const text = sessionText(payload);
  const handle = await open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(text, "utf8");
    await handle.sync();
  } finally { await handle.close(); }
}

// Writes the payload to a new temporary file and resolves its path.
async function writeTemporary(payload) {
  if (!writerUnavailable && conversationChars(payload.messages) >= WORKER_MIN_CHARS) {
    const temporary = temporaryPath();
    try { await writeInWorker(temporary, payload); return temporary; }
    catch (error) {
      removeTemporary(temporary);
      if (!error.writerFailed) throw error;
      writerUnavailable = true;
    }
  }
  const temporary = temporaryPath();
  try { await writeOnThisThread(temporary, payload); return temporary; }
  catch (error) { removeTemporary(temporary); throw error; }
}

function sessionFileNames() {
  try { return readdirSync(SESSION_DIR).filter((name) => name.endsWith(".json")); }
  catch (err) { if (err.code === "ENOENT") return []; throw err; }
}

// New runs name the bot as well as the job, so cancelling the job cannot
// reassign its conversation. Explicit null belongs to the main Orion bot.
// Older records only have the job and need a schedule lookup for recall.
function scheduledFields(scheduled, scheduledBot) {
  if (typeof scheduled !== "string" || !JOB_ID_PATTERN.test(scheduled)) throw new Error("Invalid scheduled job id.");
  if (scheduledBot === undefined) return { scheduled };
  if (scheduledBot !== null && !isBotId(scheduledBot)) throw new Error("Invalid scheduled bot id.");
  return { scheduled, scheduledBot };
}

// Saves the conversation as a new session. A save never fails because of a
// count: History's budget (pruneToBudget) removes the oldest conversations
// that are not kept, and never one the user kept.
// options.scheduledJob marks a scheduled run's session, pruned per job by
// pruneScheduledSessions. options.automatic marks a save Orion made by itself
// (a chat closing with recovery turned off): unlike a save the user asked
// for, it is replaced by a later record that holds the same conversation
// (removeRedundantCopies).
export function saveSession(state, { scheduledJob, scheduledBot, automatic = false } = {}) {
  const payload = serializeSession({ ...state, conversationId: state.conversationId || makeSessionId() });
  if (scheduledJob !== undefined) {
    const run = scheduledFields(scheduledJob, scheduledBot);
    return writeSession(`${SCHEDULED_PREFIX}${scheduledJob}-${makeSessionId()}`, { ...payload, ...run });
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

// A conversation's saved tool results (src/result-store.js) go with its
// last record: conversations is the conversation ids of records just
// removed, and a folder goes only when no record of it is left.
function dropStoredResults(conversations) {
  if (!conversations.length) return;
  let remaining;
  try { remaining = new Set(listSessions().map((entry) => entry.conversationId || entry.id)); } catch { return; }
  const gone = new Set(conversations.filter(id => !remaining.has(id)));
  for (const id of gone) removeConversationResults(id);
  if (gone.size) pruneFileChanges({ conversations: gone });
}

// Interrupted runs leave checkpoints. A running process's checkpoint and
// anything kept or reopened by the user are outside the job's rotation.
function prunableRun(entry, jobId, openChats) {
  return entry.scheduled === jobId && !entry.kept && !openChats.has(entry.id) &&
    !(entry.recovery && ownerAlive(entry.owner));
}

// Keeps the newest `keep` sessions of one scheduled job, counting the
// checkpoints its interrupted runs left (ids sort by time after their prefix).
export function pruneScheduledSessions(jobId, keep, newestId) {
  if (typeof jobId !== "string" || !JOB_ID_PATTERN.test(jobId)) throw new Error("Invalid scheduled job id.");
  const openChats = openChatRecords();
  if (!openChats) return;
  // A clock correction must never discard the session just saved.
  const time = ({ id, recovery }) => id.slice(recovery ? id.indexOf("-") + 1 : SCHEDULED_PREFIX.length + jobId.length + 1);
  const sessions = listSessions().filter(entry => prunableRun(entry, jobId, openChats))
    .sort((a, b) => Number(a.id === newestId) - Number(b.id === newestId) || time(a).localeCompare(time(b)));
  const removed = [];
  const conversations = [];
  try {
    for (const session of sessions.slice(0, Math.max(0, sessions.length - keep))) {
      // Recheck the file before deletion, even if the listing came from cache.
      let current;
      try { current = loadSession(session.id); } catch { continue; }
      if (!prunableRun(current, jobId, openChats)) continue;
      conversations.push(current.conversationId || current.id);
      try { unlinkSync(sessionPath(session.id)); } catch (err) { if (err.code !== "ENOENT") throw err; }
      removed.push(session.id);
    }
  } finally { forgetIndexed(removed); dropStoredResults(conversations); }
}

// A session file that cannot be read (empty, cut short, garbage: not a JSON
// object) is damaged. The store layer (src/core/store.js, kind "session")
// moves it to sessions/unreadable, all of them kept, and reports
// store_unreadable with the store's name only; History counts them
// (unreadableSessionCount). A readable file of another version or shape is
// not damaged (a newer release may have written it): it is left in place
// and only skipped, as before. Sessions are up to MAX_SESSION_BYTES, so they
// are set aside, never copied.
const parseSessionFile = jsonObjectParser("Not a session file.");

const sessionStore = (file) => defineStore({ name: "session", path: file, kind: "session", parse: parseSessionFile, empty: () => null });

export const UNREADABLE_SESSIONS_DIR = join(SESSION_DIR, "unreadable");

// How many session files were set aside as unreadable, and where people
// find them.
export function unreadableSessions() {
  let count = 0;
  try { count = readdirSync(UNREADABLE_SESSIONS_DIR, { withFileTypes: true }).filter((entry) => entry.isFile()).length; }
  catch { /* none set aside */ }
  return { count, folder: `${DATA_DIR_LABEL}/sessions/unreadable` };
}

// A session file as stored (raw: every field, those this version does not
// know too) and as this version reads it (session: validated, with the
// listing's defaults for recovery, owner and kept filled in).
function readStoredSession(id) {
  const file = sessionPath(id);
  const stats = lstatSync(file);
  if (!stats.isFile() || stats.size > MAX_SESSION_BYTES) throw new Error("Session must be a regular file within the size limit.");
  const { value: payload, incident } = sessionStore(file).check();
  if (incident) throw Object.assign(new Error("This conversation could not be read; it was moved to sessions/unreadable."), { code: "ESESSIONUNREADABLE" });
  if (payload === null) throw Object.assign(new Error("Session not found."), { code: "ENOENT" });
  if (payload.version !== 1) throw new Error("Unsupported session version.");
  const validated = serializeSession({ ...payload, workspace: payload.workspace ?? "", conversationId: payload.conversationId || id });
  const session = { ...validated, savedAt: typeof payload.savedAt === "string" ? payload.savedAt : stats.mtime.toISOString(),
    recovery: payload.recovery === true, owner: Object.hasOwn(payload, "owner") ? payload.owner : { unknown: true },
    ...(typeof payload.scheduled === "string" && JOB_ID_PATTERN.test(payload.scheduled)
      ? scheduledFields(payload.scheduled, payload.scheduledBot) : {}),
    ...(payload.automatic === true && payload.recovery !== true ? { automatic: true } : {}), kept: keptOf(payload) };
  return { raw: payload, session };
}

// Changes a few top-level fields of a stored record in place (a name, Keep,
// a released owner): the file as it was, every field a newer release wrote
// and every message as stored, plus the change. The record was validated
// when it was read; nothing this version only fills in for a listing
// (owner, recovery, kept) is written (#909). The record keeps its date: a
// file without savedAt gets the one it was listed under (its old mtime).
function rewriteStoredSession(id, { raw, session }, change) {
  const payload = { ...raw, ...(typeof raw.savedAt === "string" ? {} : { savedAt: session.savedAt }), ...change };
  return writeSession(id, payload, writtenMetadata(id, { ...session, ...change }));
}

export function loadSession(id, { redactTitle } = {}) {
  const { raw, session } = readStoredSession(id);
  if (redactTitle) {
    // A cut inside a credential can hide its shape from the redactor. Use the
    // whole source line for automatic titles and the original field for older
    // or named records. The title shown locally stays exactly as saved.
    const line = titleLine(session.messages);
    if (!session.customTitle && session.title === shortenTitle(line)) session.title = shortenTitle(redactTitle(line));
    else {
      const source = typeof raw.title === "string" ? raw.title.trim() : session.title;
      session.title = redactTitle(source).slice(0, session.customTitle ? CUSTOM_TITLE_CHARS : SESSION_TITLE_CHARS);
    }
  }
  return { ...session, id, file: sessionPath(id) };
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
// reads only the files that changed since any Orion process last listed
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
  return `${stats.mtimeNs}:${stats.size}:${stats.ino}:${stats.isFile()}:${stats.ctimeNs}`;
}

// A file this process just wrote is listed from what was written, so the
// next listing does not read a possibly large conversation back to show its
// title. Any later change to the file changes its key and is read as before.
function rememberWritten(id, file, metadata) {
  const name = `${id}.json`;
  const stored = storedInListing(metadata);
  if (stored || metadataCache.get(name)?.stored) storedListingStale = true;
  try { metadataCache.set(name, { key: fileKey(file), metadata, stored }); }
  catch { forgetCached(name); }
}

function sessionMetadata(name, uncached) {
  let key;
  try { key = fileKey(join(SESSION_DIR, name)); } catch { forgetCached(name); return null; }
  const cached = metadataCache.get(name);
  if (cached?.key === key && (!cached.metadata || `${cached.metadata.id}.json` === name)) return cached.metadata;
  if (uncached) {
    // Until the metadata is read we know only when the file last changed.
    uncached.push({ name, key, modified: BigInt(key.split(":", 1)[0]) });
    return null;
  }
  return readMetadata(name, key);
}

function readMetadata(name, key) {
  let metadata = null;
  try {
    const id = name.slice(0, -5);
    const session = loadSession(id);
    metadata = listedMetadata(id, session, session.messages.length);
  } catch { /* A damaged file was moved to sessions/unreadable (counted there); others of another version or size are skipped. */ }
  const stored = storedInListing(metadata);
  if (stored || metadataCache.get(name)?.stored) storedListingStale = true;
  metadataCache.set(name, { key, metadata, stored });
  return metadata;
}

function listing(maxReads) {
  let names;
  try { names = sessionFileNames(); } catch { return { sessions: [], incomplete: false }; }
  loadStoredListing();
  const present = new Set(names);
  for (const name of metadataCache.keys()) if (!present.has(name)) forgetCached(name);
  const sessions = [], uncached = [];
  for (const name of names) {
    const metadata = sessionMetadata(name, uncached);
    if (metadata) sessions.push(metadata);
  }
  const incomplete = uncached.length > maxReads;
  if (incomplete) uncached.sort((a, b) => Number(b.modified - a.modified));
  for (const { name, key } of uncached.slice(0, maxReads)) {
    const metadata = readMetadata(name, key);
    if (metadata) sessions.push(metadata);
  }
  saveStoredListing();
  sessions.sort((a, b) => b.savedAt.localeCompare(a.savedAt) || b.id.localeCompare(a.id));
  return { sessions, incomplete };
}

export function listSessions() {
  return listing(Infinity).sessions.map(metadata => structuredClone(metadata));
}

// Recall needs only identity, ownership and ordering, never the raw titles
// in History. Bound the work to fill a cold listing as well as the index.
export function recallCandidates(maxReads) {
  const { sessions, incomplete } = listing(maxReads);
  return { incomplete, sessions: sessions.map(({ id, conversationId, botChat, scheduled, scheduledBot }) =>
    ({ id, conversationId, botChat, scheduled, scheduledBot, key: metadataCache.get(`${id}.json`)?.key })) };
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
    throw new Error("Recovery belongs to a running Orion process or has unknown ownership. Close that conversation/process or inspect the record before resuming or deleting it.");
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
// Orion process may prune (the desktop quitting, a scheduled run, the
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
// A record Orion wrote by itself is removed once nothing reopens from it and
// the newest record of the same conversation holds every message it holds,
// in the same order. A save the user asked for, a record a process may still
// be writing, the record an open chat reopens from, a feature's kept record
// (a bot's chat) and a conversation that went on differently in two records
// are all left alone.
const writtenUnasked = (entry) => !entry.scheduled && (entry.automatic === true || (entry.recovery === true && !ownerAlive(entry.owner)));

// A kept record is not made redundant by one that is not: removing it would
// drop the conversation's Keep.
function holdsWholeConversation(newer, older) {
  return (!older.kept || newer.kept) && (!older.summary || older.summary === newer.summary) && older.messages.length <= newer.messages.length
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

// --- History's budget -----------------------------------------------------------
// Every conversation is kept until the user deletes it, within one budget:
// HISTORY_MAX_CONVERSATIONS conversations and HISTORY_MAX_BYTES of session
// files. Past either, the oldest conversations that may go are removed, whole,
// until both hold again. One may go when it is not kept (Keep, or a save made
// before Keep existed), does not belong to an existing job (pruned per job), and
// none of its records is held by a running Orion, reopened by an open desktop
// chat or kept by a feature (a bot's chat conversation).

// Conversation storage and limits (Settings, Data and transfer). Scheduled
// runs' sessions take space but are not counted as conversations.
export function historyStorage() {
  const sessions = listSessions();
  const conversations = groupSessionsByConversation(sessions).filter((group) => !group.scheduled);
  return {
    unreadable: unreadableSessions(),
    conversations: conversations.length, kept: conversations.filter((group) => group.kept).length,
    bytes: sessions.reduce((total, entry) => total + sessionFileBytes(entry.id), 0),
    limits: { conversations: HISTORY_MAX_CONVERSATIONS, bytes: HISTORY_MAX_BYTES },
  };
}

// Read again before removal: a listing alone is never permission to delete.
function mayPruneRecord(id, openChats, scheduled) {
  if (openChats.has(id)) return false;
  try {
    const current = loadSession(id);
    return !current.kept && current.scheduled === scheduled && !(current.recovery && ownerAlive(current.owner));
  } catch { return false; }
}

function pruneToBudget(openChats, limits) {
  const sessions = listSessions();
  const groups = groupSessionsByConversation(sessions);
  let count = groups.filter((group) => !group.scheduled).length;
  let bytes = sessions.reduce((total, entry) => total + sessionFileBytes(entry.id), 0);
  const within = () => count <= limits.conversations && bytes <= limits.bytes;
  if (within()) return;
  const featureKept = new Set(sessions.map((entry) => entry.id));
  for (const entry of withoutKeptRecords(sessions)) featureKept.delete(entry.id);
  const byId = new Map(sessions.map((entry) => [entry.id, entry]));
  const jobs = bytes > limits.bytes && sessions.some((entry) => entry.scheduled) ? jobIdsForPruning() : null;
  const mayGo = (group) => !group.kept && group.ids.every((id) => {
    const entry = byId.get(id);
    return !openChats.has(id) && !featureKept.has(id) && entry.scheduled === group.scheduled && !(entry.recovery && ownerAlive(entry.owner));
  });
  const removed = [];
  const conversations = [];
  try {
    // Oldest first: groups come newest first.
    for (const group of [...groups].reverse()) {
      if (within()) break;
      // A removed job will never run its own rotation again. Its runs
      // count only toward the byte limit, even after the job is gone.
      if (group.scheduled && (bytes <= limits.bytes || !jobs || jobs.has(group.scheduled))) continue;
      if (!mayGo(group) || !group.ids.every((id) => mayPruneRecord(id, openChats, group.scheduled))) continue;
      for (const id of group.ids) {
        const size = sessionFileBytes(id);
        try { unlinkSync(sessionPath(id)); } catch (err) { if (err.code !== "ENOENT") throw err; }
        removed.push(id);
        bytes -= size;
      }
      conversations.push(group.conversationId || group.id);
      if (!group.scheduled) count--;
    }
  } finally { forgetIndexed(removed); dropStoredResults(conversations); }
}

// Housekeeping at startup and whenever a chat lets go of its record: removes
// temporary files of writers that died, copies made redundant (above) and,
// past History's budget, the oldest conversations that may go. It runs in any
// Orion process, the desktop app or not. The name is from when only the
// newest ten closed conversations survived it. limits: for tests.
export function pruneRecoverySessions({ openChats = openChatRecords(), limits = { conversations: HISTORY_MAX_CONVERSATIONS, bytes: HISTORY_MAX_BYTES } } = {}) {
  pruneAbandonedTemps();
  pruneFileChanges();
  if (openChats === null) return;
  removeRedundantCopies(openChats);
  pruneToBudget(openChats, limits);
  try { sweepToolResults({ saved: new Set(listSessions().map((entry) => entry.conversationId || entry.id)) }); } catch { /* next time */ }
}

// Names a saved conversation or keeps it (History): changes { title } (a
// name the user gave it) or { kept }. Each of the records `ids` that no
// running Orion holds is rewritten with the change; its date and contents
// stay as they were. A record a running chat holds is that chat's to write:
// the desktop gives the change to the chat. Returns { updated, held }: how
// many records were rewritten and how many were left to the process holding them.
export function updateSavedConversation(ids, changes = {}) {
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== "string")) throw new Error("Invalid conversation.");
  const keys = Object.keys(changes);
  if (keys.length !== 1 || !["title", "kept"].includes(keys[0])) throw new Error("Invalid conversation change.");
  if (keys[0] === "kept" && typeof changes.kept !== "boolean") throw new Error("Invalid conversation change.");
  const update = keys[0] === "title" ? { title: cleanConversationTitle(changes.title), customTitle: true } : { kept: changes.kept };
  let updated = 0, held = 0;
  for (const id of ids) {
    const stored = readStoredSession(id);
    const payload = stored.session;
    if (payload.recovery && ownerAlive(payload.owner)) { held++; continue; }
    if (update.customTitle ? payload.customTitle === true && payload.title === update.title : payload.kept === update.kept) continue;
    rewriteStoredSession(id, stored, update);
    updated++;
  }
  return { updated, held };
}

// Recovery ids this process wrote, with the owner token it wrote them under.
// A checkpoint to one of these skips re-reading its own (possibly large) file.
const ownedRecoveries = new Map();

function assertRecoveryWritable(id, ownerToken) {
  if (ownedRecoveries.get(id) === ownerToken || !existsSync(sessionPath(id))) return;
  const existing = loadSession(id);
  if (!existing.recovery) throw new Error("Refusing to replace a manual save with recovery data.");
  if (existing.owner?.pid !== process.pid || existing.owner?.token !== ownerToken) {
    throw new Error("Recovery belongs to another instance (possibly a running Orion process). Use a fresh checkpoint ID; old files are never reclaimed.");
  }
}

// state.scheduled: the job of a scheduled or bot run, kept on its checkpoint.
function recoveryPayload(state, id, ownerToken) {
  if (typeof ownerToken !== "string" || !ownerToken) throw new Error("Recovery requires an instance owner token.");
  assertRecoveryWritable(id, ownerToken);
  const { scheduled, scheduledBot, ...conversation } = state;
  const run = scheduled === undefined ? {} : scheduledFields(scheduled, scheduledBot);
  return { ...serializeSession({ ...conversation, conversationId: conversation.conversationId || id }), recovery: true,
    ...run, owner: { pid: process.pid, token: ownerToken, startedAt: PROCESS_STARTED_AT } };
}

export function saveRecovery(state, id, ownerToken) {
  // No prune here: checkpoints run at every tool boundary, and pruning parses
  // every session file. New recovery records only appear per conversation, so
  // startup and releaseRecovery prune often enough.
  const saved = writeSession(id, recoveryPayload(state, id, ownerToken));
  ownedRecoveries.set(id, ownerToken);
  return saved;
}

// The same checkpoint without holding the thread while it is written. The
// state is validated and copied before this returns, so what is saved is the
// conversation as it was at the call. Resolves once the record is on disk and
// in place, with superseded: true when a later save of the same record (a
// turn boundary, a release, a delete) was put in place first: the newer state
// is then the one on disk.
export async function saveRecoveryAsync(state, id, ownerToken) {
  const payload = recoveryPayload(state, id, ownerToken);
  const metadata = writtenMetadata(id, payload);
  const serial = beginSave(id);
  ensureSessionDir();
  const temporary = await writeTemporary(payload);
  let placed = false;
  try {
    if (overtaken(id, serial)) return { id, file: sessionPath(id), payload, superseded: true };
    const saved = placeSession(id, temporary, payload, serial, metadata);
    placed = true;
    ownedRecoveries.set(id, ownerToken);
    return saved;
  } finally { if (!placed) removeTemporary(temporary); }
}

// One entry per conversation. Resuming never rewrites an existing record, so
// a resumed conversation continues in a new recovery record that shares the
// original's conversationId; listing each record would show duplicates. The
// newest record represents the conversation, and ids lists every record so
// all of them can be deleted together. Expects listSessions' newest-first order.
// kept: any record keeps the conversation (Keep). bytes: what its records
// take on disk, as of the last listing.
export function groupSessionsByConversation(sessions) {
  const groups = new Map();
  for (const session of sessions) {
    const key = session.conversationId || session.id;
    const group = groups.get(key);
    if (!group) groups.set(key, { ...session, ids: [session.id], kept: session.kept === true, bytes: sessionFileBytes(session.id) });
    else { group.ids.push(session.id); group.kept ||= session.kept === true; group.bytes += sessionFileBytes(session.id); }
  }
  return [...groups.values()];
}

// What a listing shows of one saved session (no messages), or null when it
// cannot be read. Served from the listing's cache, so a file that has not
// changed is not read again.
export function savedSessionInfo(id) {
  try { sessionPath(id); } catch { return null; }
  loadStoredListing();
  const metadata = sessionMetadata(`${id}.json`);
  return metadata ? structuredClone(metadata) : null;
}

export function releaseRecovery(id, ownerToken) {
  if (!id || !existsSync(sessionPath(id))) return;
  const stored = readStoredSession(id);
  const payload = stored.session;
  if (!payload.recovery || payload.owner?.pid !== process.pid || payload.owner?.token !== ownerToken) return;
  ownedRecoveries.delete(id);
  rewriteStoredSession(id, stored, { owner: null });
  pruneRecoverySessions();
}

export function deleteSession(id, ownerToken) {
  const session = loadSession(id);
  assertRecoveryAvailable(session, ownerToken);
  ownedRecoveries.delete(id);
  // A checkpoint of this record still being written must not bring it back.
  markPlaced(id, beginSave(id));
  unlinkSync(session.file);
  forgetIndexed([id]);
  dropStoredResults([session.conversationId || id]);
  return session.file;
}
