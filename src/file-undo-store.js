// Local undo records never travel with a session, an export or a tool result.
// Serialize the index and its immutable before-images together under one lock.
// A crash can leave an unreferenced image, swept on the next visit.
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, readdirSync, unlinkSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isBotId, isBotJob } from "./bot-tasks.js";
import { FILE_UNDO_DIR, SESSION_ID_PATTERN } from "./constants.js";
import { defineStore } from "./core/store.js";
import { fileRevision, writeAll, writeExclusiveFile } from "./file-writes.js";
import { intactJobs } from "./schedule.js";

export const MAX_UNDO_FILE_BYTES = 4 * 1024 * 1024;
const TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_CHANGES = 100;
export const UNDO_KEEP_MS = 7 * 86_400_000;
const INDEX = join(FILE_UNDO_DIR, "changes.json");
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const validTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000 - UNDO_KEEP_MS;
const safePath = path => typeof path === "string" && path.length <= 4096 && !/[\x00-\x1f]/.test(path)
  && isAbsolute(path) && resolve(path) === path && (process.platform !== "win32" || !path.startsWith("\\\\"));

export const validUndoScope = scope => (scope?.botId === null || isBotId(scope?.botId))
  && typeof scope.conversationId === "string" && SESSION_ID_PATTERN.test(scope.conversationId);
export const validActionId = id => typeof id === "string" && /^[a-zA-Z0-9-]{1,64}:\d{1,16}$/.test(id);
export const belongsTo = (entry, scope) => entry.botId === scope.botId && entry.conversationId === scope.conversationId;

function validEntry(entry) {
  return validUndoScope(entry) && validActionId(entry.actionId) && typeof entry.id === "string" && ID.test(entry.id)
    && safePath(entry.path) && validTime(entry.savedAt) && (entry.undoneAt === undefined || validTime(entry.undoneAt))
    && Number.isInteger(entry.bytes) && entry.bytes >= 0 && entry.bytes <= MAX_UNDO_FILE_BYTES
    && digest(entry.beforeStamp) && digest(entry.afterStamp) && digest(entry.revision)
    && (entry.kind === "edit" ? entry.originalPath === undefined && digest(entry.beforeRevision)
      : entry.kind === "move" && entry.beforeRevision === undefined && safePath(entry.originalPath) && digest(entry.originalFolder));
}

function parse(text) {
  const value = JSON.parse(text);
  if (!Array.isArray(value?.changes) || !value.changes.every(validEntry)
      || new Set(value.changes.map(entry => entry.id)).size !== value.changes.length) {
    throw new Error("The file change history is unreadable.");
  }
  return value;
}

// The data root may be the compatibility link. No link or hard-linked index
// below it is ever an undo store.
function directoryReady() {
  const dir = lstatSync(FILE_UNDO_DIR, { throwIfNoEntry: false });
  if (!dir) return false;
  if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error("Invalid undo folder.");
  const file = lstatSync(INDEX, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1)) throw new Error("Invalid undo index.");
  return true;
}

const store = defineStore({ name: "file-undo", kind: "record", path: () => {
  directoryReady();
  return INDEX;
}, parse, empty: () => ({ changes: [] }) });

function backupPath(id) {
  if (!ID.test(id)) throw new Error("Invalid file change.");
  return join(FILE_UNDO_DIR, id + ".before");
}

export function readBefore(entry) {
  const path = backupPath(entry.id);
  const available = stats => stats.isFile() && stats.nlink === 1 && stats.size === entry.bytes;
  if (!available(lstatSync(path))) throw new Error("Invalid file backup.");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!available(fstatSync(fd))) throw new Error("File backup replaced.");
    const data = Buffer.alloc(entry.bytes);
    let index = 0;
    while (index < data.length) {
      const count = readSync(fd, data, index, data.length - index, null);
      if (!count) throw new Error("Incomplete file backup.");
      index += count;
    }
    if (fileRevision(data) !== entry.beforeRevision) throw new Error("File backup changed.");
    return data;
  } finally { closeSync(fd); }
}

const needsCopy = entry => entry.kind === "edit" && entry.undoneAt === undefined;
const copyIds = entries => new Set(entries.filter(needsCopy).map(entry => entry.id));

// The newest entries come first. Shared limits apply even to chats that were
// never reopened. A completed Undo keeps a receipt and drops the file bytes.
function bounded(entries) {
  const cutoff = Date.now() - UNDO_KEEP_MS;
  const kept = [];
  let used = 0;
  for (const entry of entries) {
    if (entry.savedAt <= cutoff) continue;
    if (needsCopy(entry)) used += entry.bytes;
    if (used > TOTAL_BYTES || kept.length === MAX_CHANGES) break;
    kept.push(entry);
  }
  return kept;
}

// Under the index lock. Never remove folders or follow links. Unlinking is
// safe only after the index no longer depends on a copy. A locked orphan
// gets another try on the next visit without holding up the other copies.
function sweep({ changes }, mustRemove = () => false) {
  const keep = copyIds(changes);
  let failure;
  for (const name of readdirSync(FILE_UNDO_DIR)) {
    if (!name.endsWith(".before")) continue;
    const id = name.slice(0, -7);
    if (!ID.test(id) || keep.has(id)) continue;
    try { unlinkSync(backupPath(id)); }
    catch (error) {
      if (error.code !== "ENOENT" && mustRemove(id)) failure ??= error;
    }
  }
  if (failure) throw failure;
}

function changing(change) {
  return current => {
    directoryReady();
    const kept = bounded(current.changes);
    const next = change(kept);
    if (!next && kept.length === current.changes.length) {
      sweep(current);
      return undefined;
    }
    return { ...current, changes: next ? bounded(next) : kept };
  };
}

export async function updateFileChanges(change, { create = false } = {}) {
  if (!directoryReady() && !create) { change([]); return; }
  // Report failures for copies this change drops (clear or undo), even
  // though unrelated orphans must not make the history unreadable.
  let previous;
  await store.updateAsync(changing(entries => {
    previous = copyIds(entries);
    return change(entries);
  }), { afterWrite: index => sweep(index, id => previous.has(id)) });
}

export async function saveFileChange(entry, before) {
  if (!validEntry(entry)) return;
  await updateFileChanges(entries => {
    // A pending save must not put back a bot's copies after its deletion.
    if (entry.botId && !intactJobs()?.some(job => job.id === entry.botId && isBotJob(job))) return;
    if (needsCopy(entry)) {
      // A failed index write can leave one orphan. Sweep it before adding
      // bytes so repeated failures cannot accumulate unbounded copies.
      sweep({ changes: entries }, () => true);
      writeExclusiveFile(backupPath(entry.id), fd => {
        writeAll(fd, before);
        fsyncSync(fd);
      });
    }
    return [entry, ...entries];
  }, { create: true });
}

// The synchronous session cleanup path never waits on a lock in the window.
// If another process is saving a change, queue cleanup behind that write.
export function pruneFileChanges({ conversations, botId } = {}) {
  const removed = entry => conversations?.has(entry.conversationId) || entry.botId === botId;
  const prune = entries => entries.some(removed) ? entries.filter(entry => !removed(entry)) : undefined;
  try {
    if (directoryReady()) store.update(changing(prune), { waitMs: 0, afterWrite: sweep });
  } catch (error) {
    if (error.code === "ELOCKED") updateFileChanges(prune).catch(() => {});
    // Cleanup must not change the result of deleting a conversation.
  }
}
