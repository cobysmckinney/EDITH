// The composer's text and cursor, as plain values. Every edit is a pure
// function from one { text, cursor } to the next, so the terminal interface
// (src/tui/controller.js) can be tested without a terminal. The cursor is an
// index into text; text may hold newlines (Alt+Enter, a trailing \, a paste).

export const emptyDraft = () => ({ text: "", cursor: 0 });

const clampCursor = (draft, cursor) => ({ ...draft, cursor: Math.max(0, Math.min(draft.text.length, cursor)) });

// Typed or pasted text. Carriage returns become newlines and other control
// characters (escape sequences that slipped through) are dropped.
export function insertText(draft, value) {
  const clean = String(value).replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "");
  if (!clean) return draft;
  const text = draft.text.slice(0, draft.cursor) + clean + draft.text.slice(draft.cursor);
  return { text, cursor: draft.cursor + clean.length };
}

export function deleteBackward(draft) {
  if (!draft.cursor) return draft;
  return { text: draft.text.slice(0, draft.cursor - 1) + draft.text.slice(draft.cursor), cursor: draft.cursor - 1 };
}

export function deleteForward(draft) {
  if (draft.cursor >= draft.text.length) return draft;
  return { ...draft, text: draft.text.slice(0, draft.cursor) + draft.text.slice(draft.cursor + 1) };
}

// Start of the word before the cursor (Ctrl+W, Ctrl+Left).
function wordStart(text, cursor) {
  let index = cursor;
  while (index > 0 && /\s/.test(text[index - 1])) index--;
  while (index > 0 && !/\s/.test(text[index - 1])) index--;
  return index;
}

function wordEnd(text, cursor) {
  let index = cursor;
  while (index < text.length && /\s/.test(text[index])) index++;
  while (index < text.length && !/\s/.test(text[index])) index++;
  return index;
}

export function deleteWordBackward(draft) {
  const start = wordStart(draft.text, draft.cursor);
  return { text: draft.text.slice(0, start) + draft.text.slice(draft.cursor), cursor: start };
}

const lineStart = (text, cursor) => text.lastIndexOf("\n", cursor - 1) + 1;
const lineEnd = (text, cursor) => { const end = text.indexOf("\n", cursor); return end === -1 ? text.length : end; };

// Ctrl+U: the current line up to the cursor. Ctrl+K: from the cursor on.
export function deleteToLineStart(draft) {
  const start = lineStart(draft.text, draft.cursor);
  return { text: draft.text.slice(0, start) + draft.text.slice(draft.cursor), cursor: start };
}

export function deleteToLineEnd(draft) {
  return { ...draft, text: draft.text.slice(0, draft.cursor) + draft.text.slice(lineEnd(draft.text, draft.cursor)) };
}

export const moveLeft = (draft) => clampCursor(draft, draft.cursor - 1);
export const moveRight = (draft) => clampCursor(draft, draft.cursor + 1);
export const moveWordLeft = (draft) => clampCursor(draft, wordStart(draft.text, draft.cursor));
export const moveWordRight = (draft) => clampCursor(draft, wordEnd(draft.text, draft.cursor));
export const moveLineStart = (draft) => clampCursor(draft, lineStart(draft.text, draft.cursor));
export const moveLineEnd = (draft) => clampCursor(draft, lineEnd(draft.text, draft.cursor));

export const onFirstLine = (draft) => !draft.text.slice(0, draft.cursor).includes("\n");
export const onLastLine = (draft) => !draft.text.slice(draft.cursor).includes("\n");

// Up and Down inside a multi-line draft keep the column where they can.
export function moveVertical(draft, direction) {
  const { text, cursor } = draft;
  const start = lineStart(text, cursor);
  const column = cursor - start;
  if (direction < 0) {
    if (!start) return draft;
    const previousStart = lineStart(text, start - 1);
    return { ...draft, cursor: Math.min(previousStart + column, start - 1) };
  }
  const end = lineEnd(text, cursor);
  if (end >= text.length) return draft;
  const nextEnd = lineEnd(text, end + 1);
  return { ...draft, cursor: Math.min(end + 1 + column, nextEnd) };
}

// Submitted lines, newest last, browsed with Up and Down. The draft being
// typed when browsing starts is kept and comes back past the newest entry.
export function createHistory(limit = 100) {
  const entries = [];
  let index = -1;
  let saved = null;
  return {
    add(text) {
      if (!text.trim()) return;
      if (entries.at(-1) !== text) entries.push(text);
      if (entries.length > limit) entries.shift();
      index = -1;
      saved = null;
    },
    // Returns the draft to show, or null when there is nothing further.
    previous(draft) {
      if (!entries.length || index === 0) return null;
      if (index === -1) { saved = draft; index = entries.length; }
      index--;
      return { text: entries[index], cursor: entries[index].length };
    },
    next() {
      if (index === -1) return null;
      index++;
      if (index >= entries.length) {
        index = -1;
        const back = saved ?? emptyDraft();
        saved = null;
        return back;
      }
      return { text: entries[index], cursor: entries[index].length };
    },
    reset() { index = -1; saved = null; },
  };
}
