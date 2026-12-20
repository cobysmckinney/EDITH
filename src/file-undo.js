// File history is available to the desktop user only. Tool calls can add a
// receipt after a successful change. They cannot choose a receipt to undo.
// The renderer supplies only its id. Paths and bytes come from local records,
// never from a restored chat, tool arguments supplied to IPC, or an export.
import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { decideApproval, loadApprovalRules } from "./approvals.js";
import { botKnowledge } from "./bot-knowledge.js";
import { atomicWriteFile, fileRevision, fileRevisionOnDisk } from "./file-writes.js";
import {
  MAX_UNDO_FILE_BYTES, UNDO_KEEP_MS, belongsTo, readBefore, saveFileChange, updateFileChanges, validActionId, validUndoScope,
} from "./file-undo-store.js";
import { toolDisabled } from "./machine-policy.js";
import { describeDestructivePath, describeProtection } from "./paths.js";
import { runInWorkspace } from "./workspace.js";

class UndoProblem extends Error {}
const changed = () => new UndoProblem("The file changed, moved or is unavailable. Orion left it alone.");
const unavailable = () => new UndoProblem("This file change is no longer available.");

// Include exact file identity (NTFS can exceed Number's safe range), mode,
// ownership and modification time in addition to checking the bytes. A file
// re-created by somebody else with the same text must also be left alone.
function stamp(path, links = 1n) {
  const stats = lstatSync(path, { bigint: true });
  if (!stats.isFile() || stats.nlink !== links || !stats.ino || stats.size > MAX_UNDO_FILE_BYTES) throw changed();
  return fileRevision([stats.dev, stats.ino, stats.birthtimeNs, stats.mtimeNs, stats.size, stats.uid, stats.gid, stats.mode].join(":"));
}

function folderStamp(path) {
  const parent = dirname(path);
  const stats = lstatSync(parent, { bigint: true });
  if (!stats.isDirectory() || !stats.ino || realpathSync.native(parent) !== parent) throw changed();
  return fileRevision([stats.dev, stats.ino, stats.birthtimeNs].join(":"));
}

function inspect(path) {
  const key = stamp(path);
  const stats = lstatSync(path);
  const revision = fileRevisionOnDisk(path, stats);
  if (stamp(path) !== key || realpathSync.native(path) !== path) throw changed();
  return { key, stats, revision };
}

// A missing backup must never make a completed tool call look unsuccessful.
// Capture the owning bot before an async write yields. The action id already
// includes the task (or subtask) and sequence. Revisions use the exact bytes,
// including a byte order mark and the original line endings.
export function beforeFileChange(context, path, before) {
  if (!validActionId(context.actionId)) return null;
  const scope = { conversationId: context.conversationId, botId: botKnowledge().id };
  // A specialist run reopens without a bound bot. Its ordinary bot chat
  // has a different conversation id, so neither can restore this copy.
  if (context.scheduled && scope.botId !== null) return null;
  if (!validUndoScope(scope)) return null;
  try {
    const beforeStamp = stamp(path);
    const originalPath = realpathSync.native(path);
    const shared = { ...scope, actionId: context.actionId, beforeStamp };
    if (before) {
      if (before.length > MAX_UNDO_FILE_BYTES) return null;
      return { ...shared, kind: "edit", path: originalPath, before, beforeRevision: fileRevision(before), bytes: before.length };
    }
    const { revision, stats } = inspect(originalPath);
    return { ...shared, kind: "move", originalPath, originalFolder: folderStamp(originalPath), revision, bytes: stats.size };
  } catch { return null; }
}

export async function rememberFileChange(pending, result) {
  if (!pending) return result;
  try {
    const { before, ...entry } = pending;
    const move = entry.kind === "move";
    const path = move ? realpathSync.native(result.destination) : entry.path;
    const { key, revision } = inspect(path);
    if (move) {
      if (entry.beforeStamp !== key || entry.revision !== revision || lstatSync(entry.originalPath, { throwIfNoEntry: false })) return result;
    } else if (revision !== result.revision || revision === entry.beforeRevision) return result;
    await saveFileChange({ ...entry, id: randomUUID(), path, afterStamp: key, revision, savedAt: Date.now() }, before);
  } catch { /* Best effort. The file change itself succeeded. */ }
  return result;
}

const iso = ms => new Date(ms).toISOString();
function view({ id, actionId, kind, path, originalPath, bytes, savedAt, undoneAt }) {
  return { id, actionId, kind, path, ...(kind === "move" ? { originalPath } : {}), bytes,
    savedAt: iso(savedAt), expiresAt: iso(savedAt + UNDO_KEEP_MS), ...(undoneAt === undefined ? {} : { undoneAt: iso(undoneAt) }) };
}

const visible = (entries, scope) => entries.filter(entry => belongsTo(entry, scope)).map(view);

// The store lock can outlive the chat that asked for it. Recheck the user's
// review against exactly the list being changed, after the last await.
function checkReview(review, entries, scope) {
  if (review && !review(visible(entries, scope))) {
    throw new UndoProblem("The conversation or its files changed. Reopen Action history when this conversation is idle.");
  }
}

export async function listFileChanges(scope) {
  if (!validUndoScope(scope)) throw unavailable();
  let changes;
  try {
    await updateFileChanges(entries => { changes = visible(entries, scope); });
    return changes;
  } catch { throw new UndoProblem("Could not read file changes. Try again."); }
}

export async function clearFileChanges(scope, review) {
  if (!validUndoScope(scope)) throw unavailable();
  let count = 0;
  try {
    await updateFileChanges(entries => {
      checkReview(review, entries, scope);
      const kept = entries.filter(entry => !belongsTo(entry, scope));
      count = entries.length - kept.length;
      return count ? kept : undefined;
    });
    return count;
  } catch (error) {
    if (error instanceof UndoProblem) throw error;
    throw new UndoProblem("Could not clear all the file backups. Try again.");
  }
}

// The user explicitly confirms in the desktop. Recheck today's machine and
// file rules for the reverse operation, including both ends of a move.
function checkAllowed({ kind, path, originalPath }) {
  const move = kind === "move";
  const blocked = move ? describeDestructivePath(path) || describeDestructivePath(originalPath) : describeProtection(path);
  const tool = move ? { name: "move_path", args: { source: path, destination: originalPath } }
    : { name: "edit_file", args: { path } };
  if (blocked || toolDisabled(tool.name) || decideApproval(tool, { rules: loadApprovalRules().rules, alwaysConfirm: true }).decision === "deny") {
    throw new UndoProblem("Orion’s current file protections or rules prevent this change.");
  }
}

// An exclusive hard link cannot overwrite a new occupant of the old name.
// Only after verifying both names do we remove the current one. Filesystems
// without hard links lose this convenience, never the file.
function moveBack({ path, originalPath, originalFolder, afterStamp }) {
  if (folderStamp(originalPath) !== originalFolder || lstatSync(originalPath, { throwIfNoEntry: false })) {
    throw new UndoProblem("The original folder changed or the original name is taken. Nothing moved.");
  }
  try { linkSync(path, originalPath); }
  catch { throw new UndoProblem("Could not restore the original name without overwriting another file. Nothing moved."); }
  try {
    if (stamp(originalPath, 2n) !== afterStamp || stamp(path, 2n) !== afterStamp) throw changed();
    unlinkSync(path);
  } catch {
    try {
      if (stamp(originalPath, 2n) === afterStamp && stamp(path, 2n) === afterStamp) unlinkSync(originalPath);
    } catch { /* The user must check both locations. */ }
    throw new UndoProblem("Could not confirm the move. Check both locations before continuing.");
  }
}

function restore(entry) {
  checkAllowed(entry);
  let current;
  try { current = inspect(entry.path); } catch { throw changed(); }
  if (current.key !== entry.afterStamp || current.revision !== entry.revision) throw changed();
  if (entry.kind === "move") return moveBack(entry);
  let bytes;
  try { bytes = readBefore(entry); }
  catch { throw new UndoProblem("The backup is missing or changed. Orion left the current file alone."); }
  atomicWriteFile(entry.path, bytes, { ...current.stats, revision: entry.revision });
}

export async function undoFileChange(scope, id, review) {
  if (!validUndoScope(scope)) throw unavailable();
  let undoneAt;
  try {
    await updateFileChanges(entries => {
      checkReview(review, entries, scope);
      const entry = entries.find(item => item.id === id && belongsTo(item, scope));
      if (!entry || entry.undoneAt !== undefined) throw unavailable();
      runInWorkspace(scope, () => restore(entry));
      undoneAt = Date.now();
      entry.undoneAt = undoneAt;
      // Atomic replacement creates a new file id. A preceding edit in this
      // chat can follow only if it produced the exact file we just restored.
      const restored = inspect(entry.originalPath ?? entry.path);
      if (restored.revision !== (entry.beforeRevision ?? entry.revision)) throw changed();
      const prior = entries.find(item => item.undoneAt === undefined && belongsTo(item, scope)
        && item.path === (entry.originalPath ?? entry.path) && item.afterStamp === entry.beforeStamp && item.revision === restored.revision);
      if (prior) prior.afterStamp = restored.key;
      return entries;
    });
    return { id, undoneAt: iso(undoneAt) };
  } catch (error) {
    if (undoneAt !== undefined) throw new UndoProblem("The file was restored but the result could not be confirmed. Check the file before continuing.");
    if (error instanceof UndoProblem) throw error;
    throw new UndoProblem("Could not undo this change. Check the file and try again.");
  }
}
