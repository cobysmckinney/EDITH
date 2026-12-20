// Undo for a memory the learning loop saved, offered on its chat notice
// ("Orion saved a memory: X"). Only a memory the loop created can be undone:
// the list names those (name, saved time and revision, never their text), and a
// memory that changed since is left alone.
import { join } from "node:path";
import { readMemory, memoryRevision, deleteMemory, deleteMemoryAsync } from "../memory.js";
import { libraryStore } from "./library-store.js";
import { botKnowledge } from "../bot-knowledge.js";

const MAX_UNDOABLE = 50;

// The list on the store layer (src/core/store.js), as a record: a damaged
// list is set aside as memory-undo.json.unreadable-<time> and read as empty
// (those memories stay; only their Undo is gone). Changed under its lock, as
// every chat and run of the learning loop adds to it.
function parseList(text) {
  const list = JSON.parse(text);
  if (!Array.isArray(list)) throw new Error("Not a list of learned memories.");
  return list;
}
const undoStore = () => libraryStore({ name: "memory-undo", path: join(botKnowledge().learning, "memory-undo.json"), kind: "record", parse: parseList,
  format: (list) => JSON.stringify(list), empty: () => [] });

const validEntries = (list) => list.filter((item) => typeof item?.name === "string" && Number.isSafeInteger(item.stamp));

function undoable() {
  try { return validEntries(undoStore().read()); } catch { return []; }
}

function changeUndoable(change) {
  undoStore().update((stored) => change(validEntries(stored)));
}

async function changeUndoableAsync(change) {
  await undoStore().updateAsync((stored) => change(validEntries(stored)));
}

// Records a memory the loop just created. Returns its stamp (the saved time
// in milliseconds), which the notice carries back to undoLearnedMemory.
export function rememberLearnedMemory(saved) {
  const entry = { name: saved.name, stamp: Date.parse(saved.updated), revision: memoryRevision(saved) };
  changeUndoable((list) => [...list.filter((item) => item.name !== entry.name), entry].slice(-MAX_UNDOABLE));
  return entry.stamp;
}

const withoutEntry = (name, stamp) => list => list.filter(item => item.name !== name || item.stamp !== stamp);

// Deletes the memory the loop created. If it had replaced another memory,
// that one is current again (`reactivated`, see deleteMemory).
export function undoLearnedMemory(name, stamp) {
  const revision = checkUndoable(name, stamp);
  const { reactivated } = deleteMemory(name, revision);
  changeUndoable(withoutEntry(name, stamp));
  return { action: "memory_deleted", name, reactivated: reactivated ?? null };
}

// The same for the desktop's main process: waiting for another process's
// lock on the memory or the list never holds up the window (#915).
export async function undoLearnedMemoryAsync(name, stamp) {
  const revision = checkUndoable(name, stamp);
  const { reactivated } = await deleteMemoryAsync(name, revision);
  await changeUndoableAsync(withoutEntry(name, stamp));
  return { action: "memory_deleted", name, reactivated: reactivated ?? null };
}

// Older entries carry just the stamp. For both formats pass the revision we
// checked to the delete so an edit while waiting for the lock is caught too.
function checkUndoable(name, stamp) {
  const memory = readMemory(name);
  if (!memory) throw new Error("That memory is already gone.");
  const entry = undoable().find(item => item.name === name && item.stamp === stamp);
  const revision = memoryRevision(memory);
  if (!entry || Date.parse(memory.updated) !== stamp || (entry.revision !== undefined && entry.revision !== revision)) {
    throw new Error("This memory changed after Orion saved it. Edit or forget it on the Memory page.");
  }
  return revision;
}
