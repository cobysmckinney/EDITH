// What a restart into an update brings back (#736): the chat that was open
// and the text in its message box. Restart hands it to the main process,
// which gives it to the next window once (its ready(); #998), since this
// window's localStorage may still be held by the process it leaves behind.
// It is also saved in localStorage, for a release before that, and read once
// by the next window (App.jsx) when main has none. The side panels come back
// on their own (workspace-layout.js keeps them).
import { readStoredText, writeStoredText } from './stored-flag.js';

export const RESTART_RESTORE_KEY = 'wingman.restartRestore';
// A restore older than this is left alone: the restart did not happen.
export const RESTORE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_DRAFT_CHARS = 100_000;

// Saves the restore; returns what Restart hands main ({ chatId, text }), or
// null when no chat is open.
export function saveRestartRestore({ chatId, text }, storage = globalThis.localStorage, now = Date.now()) {
  if (typeof chatId !== 'string' || !chatId) return null;
  const draft = typeof text === 'string' ? text.slice(0, MAX_DRAFT_CHARS) : '';
  writeStoredText(RESTART_RESTORE_KEY, JSON.stringify({ chatId, text: draft, at: now }), storage);
  return { chatId, text: draft };
}

// What the next window brings back: main's (handed: ready()'s restore), else
// the one in localStorage. The stored one is taken either way, so it never
// comes back later.
export function restoreToApply(handed, storage = globalThis.localStorage, now = Date.now()) {
  const stored = takeRestartRestore(storage, now);
  if (handed && typeof handed.chatId === 'string' && handed.chatId) return { chatId: handed.chatId, text: typeof handed.text === 'string' ? handed.text : '' };
  return stored;
}

// The saved restore, once: { chatId, text } or null. Reading clears it.
export function takeRestartRestore(storage = globalThis.localStorage, now = Date.now()) {
  const saved = readStoredText(RESTART_RESTORE_KEY, '', storage);
  if (!saved) return null;
  writeStoredText(RESTART_RESTORE_KEY, '', storage);
  try {
    const value = JSON.parse(saved);
    if (typeof value?.chatId !== 'string' || !value.chatId || !Number.isFinite(value.at)) return null;
    if (now - value.at > RESTORE_MAX_AGE_MS || value.at > now + 60_000) return null;
    return { chatId: value.chatId, text: typeof value.text === 'string' ? value.text : '' };
  } catch { return null; }
}
