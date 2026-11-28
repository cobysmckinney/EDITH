// Undo for a memory the learning loop saved, offered on its chat notice
// ("Wingman saved a memory: X"). Only a memory the loop created can be undone:
// the list below names those (name and saved time, never their text), and a
// memory that changed since is left alone.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readMemory, deleteMemory } from "../memory.js";
import { LEARNING_DIR, atomicWrite } from "./skill-store.js";

const UNDO_PATH = join(LEARNING_DIR, "memory-undo.json");
const MAX_UNDOABLE = 50;

function undoable() {
  try {
    const list = JSON.parse(readFileSync(UNDO_PATH, "utf8"));
    return Array.isArray(list) ? list.filter((item) => typeof item?.name === "string" && Number.isSafeInteger(item.stamp)) : [];
  } catch { return []; }
}

// Records a memory the loop just created. Returns its stamp (the saved time
// in milliseconds), which the notice carries back to undoLearnedMemory.
export function rememberLearnedMemory(saved) {
  const entry = { name: saved.name, stamp: Date.parse(saved.updated) };
  atomicWrite(UNDO_PATH, JSON.stringify([...undoable().filter((item) => item.name !== entry.name), entry].slice(-MAX_UNDOABLE)));
  return entry.stamp;
}

// The stamp to undo `memory` with, or null when it cannot be undone (it was
// not created by the loop, or it changed since).
export function learnedMemoryStamp(memory, list = undoable()) {
  const stamp = Date.parse(memory?.updated ?? "");
  return list.some((item) => item.name === memory?.name && item.stamp === stamp) ? stamp : null;
}

// Deletes the memory the loop created. If it had replaced another memory,
// that one is current again (`reactivated`, see deleteMemory).
export function undoLearnedMemory(name, stamp) {
  const memory = readMemory(name);
  if (!memory) throw new Error("That memory is already gone.");
  const current = learnedMemoryStamp(memory);
  if (current === null || current !== stamp) {
    throw new Error("This memory changed after Wingman saved it. Edit or forget it on the Memory page.");
  }
  const { reactivated } = deleteMemory(name);
  atomicWrite(UNDO_PATH, JSON.stringify(undoable().filter((item) => item.name !== name)));
  return { action: "memory_deleted", name, reactivated: reactivated ?? null };
}
