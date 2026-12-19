// The chat's task_notes: findings and their sources, kept beside the
// conversation and repeated in the turn context, so they survive compaction.
export const MAX_TASK_NOTES = 30;
export const MAX_NOTE_TEXT = 500;
const MAX_NOTE_SOURCE = 300;

// Notes saved with a session or sent by the model, bounded and cleaned.
export function normalizeTaskNotes(notes) {
  if (!Array.isArray(notes)) return [];
  return notes.filter((note) => typeof note?.text === "string" && note.text.trim()).slice(-MAX_TASK_NOTES).map((note) => ({
    text: note.text.replace(/\s+/g, " ").trim().slice(0, MAX_NOTE_TEXT),
    ...(typeof note.source === "string" && note.source.trim() ? { source: note.source.replace(/\s+/g, " ").trim().slice(0, MAX_NOTE_SOURCE) } : {}),
  }));
}

// Applies one task_notes call; throws with a message the model can act on.
export function updateTaskNotes(notes, args = {}) {
  if (args.action === "clear") return [];
  if (args.action === "remove") {
    if (!Number.isInteger(args.number) || args.number < 1 || args.number > notes.length) {
      throw new Error(notes.length ? `number must be between 1 and ${notes.length}.` : "There are no notes to remove.");
    }
    return notes.filter((_, index) => index !== args.number - 1);
  }
  if (args.action !== "add") throw new Error("action must be add, remove or clear.");
  const [note] = normalizeTaskNotes([{ text: args.text, source: args.source }]);
  if (!note) throw new Error("add needs text.");
  if (notes.length >= MAX_TASK_NOTES) throw new Error(`You already have ${MAX_TASK_NOTES} notes here. Remove or merge some first.`);
  return [...notes, note];
}

export function formatTaskNotes(notes) {
  return notes.map((note, index) => `${index + 1}. ${note.text}${note.source ? ` (source: ${note.source})` : ""}`).join("\n");
}
